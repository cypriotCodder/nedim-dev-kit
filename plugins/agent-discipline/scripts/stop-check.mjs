// Stop hook: before Claude says "done", run the whole-project checks for what this session edited.
// - New problems send Claude back. Fixes are re-checked, up to MAX_BLOCKS times in a row.
// - Problems that were there before the session's first edit don't block, and are reported to the user.
// - A check that breaks or times out warns the user: that is not a pass.
// - Stop-and-ask (ADR-023): changes since the session started that need the user's approval, made by
//   any route, send Claude back once to ask or revert. After that, or when nobody can answer, they're
//   queued in .devkit/queue/ for review. This runs even when the session made no edits.
// Opt out per project: create .claude/guards-off (it only counts if it existed when the session started)

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checksFor, newProblems, parseProblems, runChecks } from "./checks.mjs";
import { checkSession, guardsOffActive, settle } from "./devkit.mjs";
import { openSession } from "./session.mjs";
import { warnUser } from "../skills/audit/lib/project.mjs";

const MAX_BLOCKS = 3;
const BUDGET_MS = 170000; // under the 180s timeout in hooks.json
const MAX_LINES = 40;

const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

const session = openSession(root, input.session_id);
const start = session.start();
if (guardsOffActive(root, start)) process.exit(0);

let stopAndAsk;
try {
  stopAndAsk = checkSession(root, input, session, start);
} catch (e) {
  stopAndAsk = { pending: [], madeAnyway: [], warnings: [`agent-discipline: the stop-and-ask check failed (${e.message}), so changes weren't checked against .devkit/config.json.`] };
}

const edits = session.edits();
const reports = [];
const warnings = [...stopAndAsk.warnings];
let older = 0;

for (const { check, result } of edits.length ? runChecks(checksFor(root, edits), BUDGET_MS) : []) {
  // Not exclusive: with a references setup, one config can report errors while another crashes.
  if (result.status !== "ok") {
    warnings.push(`agent-discipline: the ${check.label} didn't finish (${result.reason}), so problems may be unreported.`);
  }
  if (!result.findings) continue;
  const problems = parseProblems(result.output);
  if (!problems.length) {
    warnings.push(`agent-discipline: the ${check.label} failed without reporting any problems, so its result is unknown.`);
    continue;
  }
  const fresh = newProblems(problems, session.baseline(check.id));
  older += problems.length - fresh.length;
  if (fresh.length) reports.push({ label: check.label, problems: fresh });
}
if (older) warnings.push(`agent-discipline: ${older} problem(s) from before this session's edits were left alone.`);

const finish = (messages) => {
  session.clearEdits();
  session.setBlocks(0);
  if (messages.length) warnUser(messages.join("\n"));
  process.exit(0);
};

const describe = ({ label, problems }) => {
  const lines = problems.flatMap((p) => p.text.split("\n"));
  const extra = lines.length > MAX_LINES ? `\n…${lines.length - MAX_LINES} more lines` : "";
  return `${label}: ${problems.length} new problem(s):\n${lines.slice(0, MAX_LINES).join("\n")}${extra}`;
};

// A new turn starts a new count. Only a continuation caused by this hook adds to it.
const blocks = input.stop_hook_active ? session.blocks() : 0;
const settled = settle(root, stopAndAsk, input, session, { canBlock: blocks < MAX_BLOCKS });
warnings.push(...settled.warnings);

if (!reports.length && !settled.block) finish(warnings);
if (blocks >= MAX_BLOCKS) {
  finish([`agent-discipline: giving up after ${MAX_BLOCKS} attempts. These problems are still there:\n${reports.map(describe).join("\n\n")}`, ...warnings]);
}

session.setBlocks(blocks + 1);
const sections = [...(settled.block ? [settled.block] : []), ...reports.map(describe), ...warnings];
process.stderr.write(`${reports.length ? "Fix these before finishing" : "Before finishing"}:\n\n${sections.join("\n\n")}\n`);
process.exit(2);
