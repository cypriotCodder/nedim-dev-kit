// The stop-and-ask check as the hooks run it: what the session started from, which config and
// approvals can be trusted, and what an edit or a whole session changed that needs approval. The rules
// themselves live in skills/audit/lib/devkit.mjs, shared with the CI gate.
//
// Everything is judged against the session start, never against the disk alone: a file Claude
// changed through Bash looks like it was always there.
//
// These are local hooks. Claude can run commands as the same user, so a determined agent can reach
// the session folder in the temp directory. The hooks catch mistakes and the obvious routes around
// them, and say so when they can't check. The CI gate is what enforces the rules.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  CONFIG_FILE, DECISIONS_FILE, GUARDS_OFF, changeViolations, editViolations, enqueue, fingerprint, gitChanges, gitHead,
  gitHiddenFiles, gitIgnoreSources, gitIgnored, gitPathChanged, gitPrefix, gitSetup, gitShowBytes, hashFile, hashText, isQueuePath,
  loadConfig, parseConfig, readApprovals, readQueue,
} from "../skills/audit/lib/devkit.mjs";

const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };
const isManifest = (rel) => basename(rel) === "package.json";
const textHash = (text) => (text === null ? null : hashText(text));

// Nobody can answer a prompt here, so a change that needs approval is denied and queued. The docs
// don't say what an "ask" does under bypassPermissions, so it isn't trusted to reach anyone.
export const unattended = (input, env = process.env) =>
  env.DEVKIT_UNATTENDED === "1" || ["bypassPermissions", "dontAsk"].includes(input.permission_mode);

// Modes where an "ask" is known to show the user a prompt. In auto mode a classifier may answer it,
// so the edit still runs but Stop asks about it again. Older versions don't send the field.
const PROMPTING = ["default", "acceptEdits", "plan"];
const prompts = (input) => input.permission_mode === undefined || PROMPTING.includes(input.permission_mode);

// .claude/guards-off only counts if it was there when the session started. Created during the
// session, it's a change to a protected file, not a reason to stop checking. In a project with a
// config, a missing start record doesn't prove it was there.
export function guardsOffActive(root, start) {
  if (!existsSync(join(root, GUARDS_OFF))) return false;
  if (start) return start.guardsOff === true;
  return !existsSync(join(root, CONFIG_FILE));
}

// Recorded by the SessionStart hook, and only in projects with a config.
export function captureStart(root) {
  let topLevel = [];
  try { topLevel = readdirSync(root); } catch {}
  const record = {
    guardsOff: existsSync(join(root, GUARDS_OFF)),
    config: read(join(root, CONFIG_FILE)),
    decisions: read(join(root, DECISIONS_FILE)),
    topLevel,
    queue: [...readQueue(root)].map(([key, { path }]) => ({ key, path, hash: hashFile(join(root, path)) })),
  };
  const head = gitHead(root);
  if (head.state !== "ok") return { ...record, gitFailed: head.reason };
  const changes = gitChanges(root, head.head);
  const hidden = gitHiddenFiles(root);
  const ignored = gitIgnored(root);
  const setup = gitSetup(root);
  const failed = [changes, hidden, ignored, setup].find((r) => r.state !== "ok");
  if (failed) return { ...record, gitFailed: failed.reason };
  // Work that was already uncommitted belongs to whoever did it, not to this session.
  const dirty = {}, manifests = {};
  for (const { path, status } of changes.changes) {
    const full = join(root, path);
    dirty[path] = status === "deleted" ? null : hashFile(full);
    if (isManifest(path) && dirty[path]) manifests[path] = read(full);
  }
  return { ...record, head: head.head, dirty, manifests, hidden: hidden.files, ignored: ignored.entries, setup: setup.hashes };
}

// A file as it was when the session started: its hash, and its text for package.json files.
function startState(root, start, rel) {
  if (Object.hasOwn(start.dirty, rel)) return { hash: start.dirty[rel], text: start.manifests[rel] ?? null };
  const bytes = gitShowBytes(root, start.head, rel);
  return bytes ? { hash: hashText(bytes), text: isManifest(rel) ? bytes.toString("utf8") : null } : { hash: null, text: null };
}

// The text of a rule file to go by: as it is now if it's unchanged since the start or an approved
// edit left it this way, otherwise as it was at the start. Changing it by any other route changes
// nothing, and Stop reports the change to the protected file.
function trustedText(root, rel, startText, session) {
  const current = read(join(root, rel));
  const hash = textHash(current);
  if (hash === textHash(startText) || (hash && session.allowed(rel).some((a) => a.hash === hash))) return { text: current, fellBack: false };
  return { text: startText, fellBack: true };
}

function rules(root, start, session) {
  if (!start || typeof start.config !== "string") return { loaded: loadConfig(root), warnings: [] };
  const config = trustedText(root, CONFIG_FILE, start.config, session);
  const decisions = trustedText(root, DECISIONS_FILE, start.decisions, session);
  const warnings = [];
  if (config.fellBack) warnings.push(`agent-discipline: ${CONFIG_FILE} changed without an approved edit, so the rules from the session start still apply.`);
  if (decisions.fellBack) warnings.push(`agent-discipline: ${DECISIONS_FILE} changed without an approved edit, so only the approvals it had when the session started count.`);
  return { loaded: parseConfig(config.text), approvals: readApprovals(decisions.text), warnings };
}

// A protected file can't be approved by an ADR: that would let an ADR approve edits to itself.
const needsApproval = (violations, approvals) => violations.filter((v) => v.trigger === "protected" || !approvals.has(v.key));
const describe = (violations) => violations.map((v) => `  - ${v.key}: ${v.what}`).join("\n");

function queueAll(root, violations, session, input, state) {
  const queued = [], warnings = [];
  for (const v of violations) {
    try {
      const written = enqueue(root, v, { session: input.session_id, state });
      session.recordQueued({ key: v.key, ...written });
      queued.push(written.path);
    } catch (e) {
      warnings.push(`agent-discipline: couldn't queue ${v.key} (${e.code || e.message}), so it isn't waiting for review.`);
    }
  }
  return { queued, warnings };
}

// The file's content after Edit, MultiEdit or Write, or null when that can't be worked out, such as
// when Claude Code adjusts line endings or quotes to make the edit apply. An edit whose result is
// unknown is never cleared, so Stop judges the file.
function contentAfter(toolInput, current) {
  if (typeof toolInput.content === "string") return toolInput.content;
  const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [toolInput];
  let text = current;
  for (const e of edits) {
    if (typeof e?.old_string !== "string" || typeof e.new_string !== "string") return null;
    if (e.old_string === "") {
      if (text !== null) return null;
      text = e.new_string;
      continue;
    }
    if (text === null || !text.includes(e.old_string)) return null;
    text = e.replace_all ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, () => e.new_string);
  }
  return text;
}

// PreToolUse: what to answer for one edit. { decision: "ask" | "deny", reason } or no decision,
// warnings for the user, and whether the edit counts as approved if it runs (`cleared`).
export function checkEdit(root, rel, input, session, start) {
  const { loaded, approvals: pinned, warnings } = rules(root, start, session);
  if (loaded.state === "none") return { warnings, cleared: false };
  if (loaded.state === "broken") {
    const note = `agent-discipline: ${loaded.reason}. Stop-and-ask triggers aren't checked until it's fixed.`;
    return { warnings: [...warnings, ...(session.firstTime("devkit-config") ? [note] : [])], cleared: false };
  }
  const full = join(root, rel);
  const current = existsSync(full) ? read(full) : null;
  const after = contentAfter(input.tool_input || {}, current);
  const known = start && !start.gitFailed;
  const allowed = known ? session.allowed() : [];
  const was = known ? startState(root, start, rel) : null;
  const lastAllowed = allowed.filter((a) => a.rel === rel).at(-1);
  const violations = editViolations(loaded.config, rel, known
    ? {
        exists: was.hash !== null || Boolean(lastAllowed),
        before: lastAllowed?.content ?? was.text,
        after,
        topLevelExists: (top) => start.topLevel.includes(top) || allowed.some((a) => a.rel.split("/")[0] === top),
      }
    : { exists: current !== null, before: current, after, topLevelExists: (top) => existsSync(join(root, top)) });
  const approvals = pinned ?? readApprovals(read(join(root, DECISIONS_FILE)));
  const pending = needsApproval(violations, approvals);

  // Clearing an edit records the whole file as approved, so the file must be in a state the session
  // already accounted for. Otherwise a small edit would approve whatever Bash did to it before.
  const hash = hashFile(full);
  const clean = known && (hash === was.hash || allowed.some((a) => a.rel === rel && a.hash === hash));
  // What PostToolUse may record: exactly the content judged here, nothing written in between.
  const clearable = clean && after !== null ? hashText(after) : false;

  if (!pending.length) return { warnings, cleared: clearable };
  if (unattended(input)) {
    const q = queueAll(root, pending, session, input, "denied");
    return {
      decision: "deny",
      reason: `agent-discipline: this edit needs the user's approval, and nobody is here to give it, so it's queued for review in .devkit/queue/:\n${describe(pending)}\nDon't make this change another way. Carry on with work that doesn't depend on it.`,
      warnings: [...warnings, ...q.warnings],
      cleared: false,
    };
  }
  return {
    decision: "ask",
    reason: `agent-discipline: this edit needs your approval:\n${describe(pending)}\nTo approve a key for good, list it on an accepted ADR's **Approves:** line in ${DECISIONS_FILE}.`,
    warnings,
    cleared: prompts(input) ? clearable : false,
  };
}

// PostToolUse: remember the state a cleared edit left the file in, if it's exactly what was cleared.
// Anything else (a formatter, line endings fixed by Claude Code, a write in between) is left for Stop.
export function recordEdit(root, rel, session) {
  const expected = session.cleared(rel);
  if (typeof expected !== "string") return;
  const full = join(root, rel);
  if (hashFile(full) === expected) session.recordAllowed(rel, { hash: expected, content: isManifest(rel) ? read(full) : null });
}

const isLink = (root) => (path) => { try { return lstatSync(join(root, path)).isSymbolicLink(); } catch { return false; } };

// Stop: what the session changed, by any route, that still needs approval and isn't queued yet.
// `madeAnyway` lists changes that were denied while unattended and then made another way.
export function checkSession(root, input, session, start) {
  const none = (warnings) => ({ pending: [], madeAnyway: [], warnings });
  if (!start) {
    if (!existsSync(join(root, CONFIG_FILE))) return none([]);
    return none([`agent-discipline: there's no record of where this session started (it began before ${CONFIG_FILE} existed, or the record is gone), so stop-and-ask triggers weren't checked. They apply from the next session.`]);
  }
  const { loaded, approvals, warnings } = rules(root, start, session);
  if (loaded.state === "none") return none(warnings);
  if (loaded.state === "broken") return none([...warnings, `agent-discipline: ${loaded.reason}. Stop-and-ask triggers weren't checked.`]);
  if (start.gitFailed) return none([...warnings, `agent-discipline: git couldn't be read when the session started (${start.gitFailed}), so stop-and-ask triggers weren't checked.`]);
  const found = gitChanges(root, start.head);
  const hidden = gitHiddenFiles(root);
  const ignored = gitIgnored(root);
  const setup = gitSetup(root);
  const failed = [found, hidden, ignored, setup].find((r) => r.state !== "ok");
  if (failed) return none([...warnings, `agent-discipline: git couldn't be read (${failed.reason}), so stop-and-ask triggers weren't checked.`]);
  const { config } = loaded;

  // Only the hooks write to the queue. Anything else there could fake an item being queued.
  const byHooks = session.queuedByHooks();
  const fromStart = new Map((start.queue ?? []).map((q) => [q.path, q]));
  const queueTampering = found.changes
    .filter(({ path }) => isQueuePath(path))
    .filter(({ path }) => { const h = hashFile(join(root, path)); return !byHooks.some((q) => q.path === path && q.hash === h) && fromStart.get(path)?.hash !== h; })
    .map(({ path, status }) => ({ key: `protected:${path}`, trigger: "protected", what: `the review queue is written by the hooks only, and ${path} was ${status}`, files: [path] }));

  // New ways of hiding a change from git: its own setup, flags on tracked files, and ignore rules.
  const setupChanged = Object.entries(setup.hashes).filter(([name, h]) => (start.setup ?? {})[name] !== h).map(([name]) => name);
  const setupNow = setupChanged.map((name) => ({ key: `git-setup:${name}`, trigger: "protected", what: `git's ${name} changed, which can hide changes from this check`, files: [] }));
  const startHidden = new Set(start.hidden ?? []);
  const hiddenNow = hidden.files.filter((f) => !startHidden.has(f) && config.covers(f))
    .map((f) => ({ key: `hidden:${f}`, trigger: "protected", what: `git was told to stop looking at ${f} (assume-unchanged or skip-worktree)`, files: [f] }));
  // A newly ignored entry only matters if the rule that ignores it changed in this session. Rules that
  // were already there, such as for build output, are fine.
  const startIgnored = new Set(start.ignored ?? []);
  const fresh = ignored.entries.filter((e) => !startIgnored.has(e));
  const sources = gitIgnoreSources(root, fresh);
  if (sources.state !== "ok") return none([...warnings, `agent-discipline: git couldn't be read (${sources.reason}), so stop-and-ask triggers weren't checked.`]);
  const prefix = gitPrefix(root) ?? "";
  const changedPaths = new Set(found.changes.map((c) => c.path));
  const ruleChanged = (source) => {
    if (!source) return false;
    if (source.startsWith("/") || source.startsWith(".git/")) return setupChanged.length > 0; // already reported as git-setup
    if (source.startsWith(prefix)) return changedPaths.has(source.slice(prefix.length));
    return gitPathChanged(root, start.head, source); // a .gitignore above the project folder
  };
  const ignoredNow = fresh.filter((e) => ruleChanged(sources.sources.get(e) ?? ""))
    .map((e) => ({ key: `ignored:${e}`, trigger: "protected", what: `${e} became ignored by a rule changed in this session (${sources.sources.get(e)}), which hides it from this check`, files: [e] }));

  const allowed = session.allowed();
  const changes = found.changes.filter(({ path, status }) => {
    const hash = status === "deleted" ? null : hashFile(join(root, path));
    if (Object.hasOwn(start.dirty, path) && start.dirty[path] === hash) return false; // untouched since the start
    return !(hash && allowed.some((a) => a.rel === path && a.hash === hash)); // still as a cleared edit left it
  });
  const before = (path) => allowed.filter((a) => a.rel === path && a.content !== null).at(-1)?.content ?? startState(root, start, path).text;
  const violations = [
    ...queueTampering, ...setupNow, ...hiddenNow, ...ignoredNow,
    ...changeViolations(config, changes, {
      before,
      after: (path) => read(join(root, path)),
      topLevelBefore: new Set([...start.topLevel, ...allowed.map((a) => a.rel.split("/")[0])]),
      isLink: isLink(root),
    }),
  ];

  // An item counts as queued only if it was in the queue at the start or the hooks wrote it.
  const queue = readQueue(root);
  const honoured = new Map();
  for (const [key, { path, entry }] of queue) {
    const h = hashFile(join(root, path));
    if (fromStart.get(path)?.hash === h || byHooks.some((q) => q.path === path && q.hash === h)) honoured.set(key, entry);
  }
  const pending = [], madeAnyway = [];
  for (const v of needsApproval(violations, approvals)) {
    const entry = honoured.get(v.key);
    if (entry?.state === "denied") madeAnyway.push(v);
    // Queued for this exact change. If the files changed since, it's a new change to report.
    else if (!entry || entry.fingerprint !== fingerprint(root, v.files)) pending.push(v);
  }
  return { pending, madeAnyway, warnings };
}

// Stop's answer for what checkSession found. Each change sends Claude back once to ask the user or
// revert it. If it's still there at a later stop, or nobody can answer, it's queued for review.
export function settle(root, { pending, madeAnyway }, input, session, { canBlock }) {
  const warnings = [];
  if (madeAnyway.length) {
    const q = queueAll(root, madeAnyway, session, input, "made");
    warnings.push(...q.warnings, `agent-discipline: these changes were refused while nobody was watching, and were made another way. They're marked in .devkit/queue/:\n${describe(madeAnyway)}`);
  }
  if (!pending.length) return { block: null, warnings };
  const fresh = unattended(input) || !canBlock ? [] : pending.filter((v) => session.firstTime(`devkit-block:${v.key}`));
  const later = pending.filter((v) => !fresh.includes(v));
  const q = queueAll(root, later, session, input, "made");
  warnings.push(...q.warnings);
  if (q.queued.length) warnings.push(`agent-discipline: queued ${q.queued.length} change(s) for your review in .devkit/queue/:\n${describe(later)}`);
  if (!fresh.length) return { block: null, warnings };
  return {
    block:
      `These changes need the user's approval (agent-discipline stop-and-ask):\n${describe(fresh)}\n` +
      `Ask the user. If they approve, list the key on an accepted ADR's **Approves:** line in ${DECISIONS_FILE} (editing it asks them). ` +
      `Otherwise revert the change. If it came from a pull, a branch switch or a formatter rather than from you, tell the user instead of reverting it. ` +
      `Anything still unapproved at the next stop is queued in .devkit/queue/ for review.`,
    warnings,
  };
}
