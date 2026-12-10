// PreToolUse hook (Edit|Write|MultiEdit).
// 1. Stop-and-ask: if .devkit/config.json says this edit needs the user's approval and no accepted
//    ADR approves it, asks the user, or denies and queues it when nobody can answer (ADR-023).
// 2. Captures which problems already exist before the session first touches what a check covers, so
//    Stop can tell them apart from new ones. This has to run before the edit: afterwards, Claude's
//    own errors would be recorded as old. This part never blocks the edit.
//
// A check that doesn't finish here gets an empty baseline, so Stop treats every problem as new.
// Opt out per project: create .claude/guards-off (it only counts if it existed when the session started)

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checksFor, parseProblems, projectPath, runChecks } from "./checks.mjs";
import { checkEdit, guardsOffActive, unattended } from "./devkit.mjs";
import { ALWAYS_PROTECTED, isQueuePath, pathMatcher } from "../skills/audit/lib/devkit.mjs";
import { openSession } from "./session.mjs";

const BUDGET_MS = 170000; // under the 180s timeout in hooks.json

const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const file = input.tool_input?.file_path;

if (!file) process.exit(0);
const rel = projectPath(root, file);
if (!rel) process.exit(0);

const session = openSession(root, input.session_id);
const start = session.start();
if (guardsOffActive(root, start)) process.exit(0);

// Not cleared until the answer is on its way. If this hook is killed at its timeout, Claude Code
// runs the edit without an answer, and it must not count as approved.
const warnings = [];
let stopAndAsk;
try {
  // Without a config this does nothing, so it touches no session state either.
  if (start || existsSync(join(root, ".devkit", "config.json"))) session.setCleared(rel, false);
  stopAndAsk = checkEdit(root, rel, input, session, start);
  warnings.push(...stopAndAsk.warnings);
} catch (e) {
  // The rule files must never slip through because the check broke.
  const isRuleFile = isQueuePath(rel) || ALWAYS_PROTECTED.some((g) => pathMatcher(g)(rel));
  const reason = `agent-discipline: the stop-and-ask check failed (${e.message}), and ${rel} is protected.`;
  stopAndAsk = isRuleFile ? { decision: unattended(input) ? "deny" : "ask", reason, cleared: false } : { cleared: false };
  warnings.push(`agent-discipline: the stop-and-ask check failed (${e.message}), so this edit wasn't checked against .devkit/config.json.`);
}
// Everything goes out as one JSON object at the end: two objects on stdout can't be parsed.
const reply = () => {
  if (stopAndAsk.cleared) {
    try { session.setCleared(rel, stopAndAsk.cleared); } catch (e) { warnings.push(`agent-discipline: couldn't record that this edit was cleared (${e.code || e.message}), so Stop may ask about it again.`); }
  }
  const out = {};
  if (warnings.length) out.systemMessage = warnings.join("\n");
  if (stopAndAsk.decision) out.hookSpecificOutput = { hookEventName: "PreToolUse", permissionDecision: stopAndAsk.decision, permissionDecisionReason: stopAndAsk.reason };
  if (Object.keys(out).length) process.stdout.write(JSON.stringify(out) + "\n");
  process.exit(0);
};
if (stopAndAsk.decision === "deny") reply();

const pending = checksFor(root, [rel]).filter((check) => session.baseline(check.id) === undefined);

for (const { check, result } of runChecks(pending, BUDGET_MS)) {
  const keys = result.findings ? parseProblems(result.output).map((p) => p.key) : [];
  try {
    session.saveBaseline(check.id, keys);
  } catch (e) {
    warnings.push(`agent-discipline: couldn't save the session baseline (${e.code || e.message}), so existing errors may be reported as new.`);
  }
}
reply();
