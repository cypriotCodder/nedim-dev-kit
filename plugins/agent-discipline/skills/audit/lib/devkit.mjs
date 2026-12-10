// The project's stop-and-ask rules: protected paths and triggers from .devkit/config.json, the
// approvals that accepted ADRs grant, and the review queue. The hooks use this now, and the CI gate
// will use it too, so it only depends on Node and the rest of lib/.
//
// A change that needs approval is a "violation" with a key, such as `dependency:zod` or
// `migration:db/0012_wards.sql`. An accepted ADR approves a key by listing it exactly:
//   **Approves:** dependency:zod, migration:db/0012_wards.sql
// Nothing is approved by being close to a key.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const CONFIG_FILE = ".devkit/config.json";
export const DECISIONS_FILE = "docs/DECISIONS.md";
export const QUEUE_DIR = ".devkit/queue";
export const GUARDS_OFF = ".claude/guards-off";

// The files that define the rules. An agent that could change them freely could approve its own work,
// delete a trigger or switch the guards off.
export const ALWAYS_PROTECTED = [DECISIONS_FILE, ".devkit/**", GUARDS_OFF];
export const KINDS = ["dependency", "new-file", "change", "top-level-folder"];
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
// A registry version is a semver range or a dist-tag. Anything with a protocol, a slash or a leading
// dot (an alias, a URL, a git or gist spec, a path, a user/repo shorthand) fetches code from elsewhere.
const offRegistry = (spec) => typeof spec !== "string" || /[:/\\]/.test(spec) || spec.startsWith(".") || spec.startsWith("~/") || spec !== spec.trim();
// git's empty tree, to compare against in a repo with no commits yet.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export const isQueuePath = (rel) => rel === QUEUE_DIR || rel.startsWith(`${QUEUE_DIR}/`);

export const hashText = (text) => createHash("sha256").update(text).digest("hex");
export function hashFile(path) {
  try { return hashText(readFileSync(path)); } catch { return null; }
}

// `**` spans folders, `*` and `?` stay inside one. A pattern without wildcards also covers the folder
// it names, so `src/auth` means everything under it.
export function pathMatcher(glob) {
  glob = glob.replace(/\/+$/, "");
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if ((i === 0 || glob[i - 1] === "/") && glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
      else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const exact = new RegExp(`^${re}$`);
  const folder = /[*?]/.test(glob) ? null : `${glob}/`;
  return (rel) => exact.test(rel) || (folder !== null && rel.startsWith(folder));
}

// Paths come from git, which never writes `./`, `//` or `..`, so a pattern with them could never
// match. That would be a dead trigger nobody notices, so it's refused.
function globProblem(glob, where) {
  if (typeof glob !== "string" || !glob.trim()) return `${where} must be a non-empty string`;
  const segments = glob.replace(/\/+$/, "").split("/");
  if (glob.startsWith("/") || glob.includes("\\") || segments.some((s) => s === "" || s === "." || s === "..")) {
    return `${where} must be a project-relative path like src/auth or db/migrations/**, without ./, // or ..: ${glob}`;
  }
  return null;
}

// { state: "none" } without a config, { state: "broken", reason } when it can't be used, and
// { state: "ok", config } otherwise. A broken config is never treated as having no triggers.
export function loadConfig(root) {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) return { state: "none" };
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (e) { return { state: "broken", reason: `${CONFIG_FILE} can't be read (${e.code || e.message})` }; }
  return parseConfig(text);
}

export function parseConfig(text) {
  let raw;
  try { raw = JSON.parse(text); }
  catch (e) { return { state: "broken", reason: `${CONFIG_FILE} isn't valid JSON (${e.message})` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { state: "broken", reason: `${CONFIG_FILE} must hold a JSON object` };

  const problems = [];
  const extra = raw.protected ?? [];
  if (!Array.isArray(extra)) problems.push("protected must be a list of paths");
  else extra.forEach((g, i) => { const p = globProblem(g, `protected[${i}]`); if (p) problems.push(p); });

  const triggers = [];
  const names = new Set();
  const list = raw.triggers ?? [];
  if (!Array.isArray(list)) problems.push("triggers must be a list");
  else list.forEach((t, i) => {
    const where = `triggers[${i}]`;
    if (!t || typeof t !== "object") return problems.push(`${where} must be an object`);
    if (typeof t.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(t.name)) return problems.push(`${where}.name must be lowercase letters, digits and dashes`);
    if (t.name === "protected") return problems.push(`${where}.name "protected" is reserved`);
    if (names.has(t.name)) return problems.push(`${where}.name "${t.name}" is used twice`);
    names.add(t.name);
    if (!KINDS.includes(t.kind)) return problems.push(`${where}.kind must be one of ${KINDS.join(", ")}`);
    let globs = t.paths ?? (t.kind === "dependency" ? ["**/package.json"] : undefined);
    if (t.kind === "top-level-folder") globs = [];
    else if (!Array.isArray(globs) || !globs.length) return problems.push(`${where}.paths must list at least one path`);
    for (const [j, g] of globs.entries()) {
      const p = globProblem(g, `${where}.paths[${j}]`);
      if (p) return problems.push(p);
      if (t.kind === "dependency" && !/(^|\/)package\.json$/.test(g)) return problems.push(`${where}.paths[${j}] must name package.json files: dependency triggers only read package.json`);
    }
    const matchers = globs.map(pathMatcher);
    triggers.push({ name: t.name, kind: t.kind, paths: globs, matches: (rel) => matchers.some((m) => m(rel)) });
  });

  if (problems.length) return { state: "broken", reason: `${CONFIG_FILE}: ${problems.join("; ")}` };
  const protectedGlobs = [...ALWAYS_PROTECTED, ...extra];
  const protectedMatchers = protectedGlobs.map(pathMatcher);
  const isProtected = (rel) => !isQueuePath(rel) && protectedMatchers.some((m) => m(rel));
  return {
    state: "ok",
    config: {
      protectedGlobs,
      triggers,
      isProtected,
      // Whether a rule could apply to this path or something under it, for entries git only lists
      // as a folder (an ignored folder).
      covers: (rel) => isProtected(rel) || isQueuePath(rel) || triggers.some((t) => t.kind !== "top-level-folder" && t.matches(rel)),
    },
  };
}

// Every key that an accepted ADR approves. Drafts, proposals and superseded ADRs approve nothing,
// and neither does anything inside a code fence, headings included. A key can't contain spaces or
// commas, so it fails closed: such a key can't be approved.
export function readApprovals(text) {
  const approved = new Set();
  let fenced = false, accepted = false;
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (/^## /.test(line)) {
      const head = /^## ADR-\d+.*\bstatus:\s*([a-z-]+)/i.exec(line);
      accepted = Boolean(head) && head[1].toLowerCase() === "accepted";
      continue;
    }
    const m = accepted && /^[ \t]*(?:\*\*Approves:\*\*|Approves:)[ \t]*(.*)$/i.exec(line);
    if (!m) continue;
    for (const word of m[1].split(/[,\s]+/)) {
      const key = word.replace(/^`+|`+$/g, "");
      if (key) approved.add(key);
    }
  }
  return approved;
}

// name → version for everything a package.json installs, overrides included, or null if it isn't a
// readable package.json.
function dependencySpecs(text) {
  let pkg;
  try { pkg = JSON.parse(text); } catch { return null; }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return null;
  const specs = { deps: new Map(), overrides: new Map() };
  for (const field of DEPENDENCY_FIELDS) {
    if (pkg[field] && typeof pkg[field] === "object") for (const [name, v] of Object.entries(pkg[field])) specs.deps.set(name, v);
  }
  // Overrides swap code for a package wherever it appears, so each entry counts by its own name.
  for (const table of [pkg.overrides, pkg.resolutions, pkg.pnpm?.overrides]) {
    if (table && typeof table === "object") for (const [name, v] of Object.entries(table)) specs.overrides.set(name, v);
  }
  return specs;
}

// Three kinds of change, with separate keys, so approving a package doesn't approve redirecting it:
//   <trigger>:<name>                   a package that wasn't declared before
//   <trigger>-source:<name>@<spec>     a version that fetches from outside the registry
//   <trigger>-override:<name>@<spec>   an added or changed override
function dependencyViolations(trigger, rel, before, after) {
  const now = dependencySpecs(after);
  if (!now) return [{ key: `${trigger.name}:${rel}`, trigger: trigger.name, what: `${rel} can't be read as package.json, so its dependencies are unknown`, files: [rel] }];
  // A file that didn't exist adds everything it declares. One that couldn't be read is treated the same,
  // since nothing shows which of its dependencies are new.
  const was = (before == null ? null : dependencySpecs(before)) ?? { deps: new Map(), overrides: new Map() };
  const out = [];
  const v = (key, what) => out.push({ key, trigger: trigger.name, what: `${what} in ${rel}`, files: [rel] });
  const show = (spec) => (typeof spec === "string" ? spec : JSON.stringify(spec));
  for (const [name, spec] of now.deps) {
    if (!was.deps.has(name)) v(`${trigger.name}:${name}`, `adds dependency ${name}`);
    // A new package from outside the registry needs both approvals.
    if (offRegistry(spec) && (!was.deps.has(name) || show(was.deps.get(name)) !== show(spec))) {
      v(`${trigger.name}-source:${name}@${show(spec)}`, `takes ${name} from ${show(spec)}`);
    }
  }
  for (const [name, spec] of now.overrides) {
    if (!was.overrides.has(name) || show(was.overrides.get(name)) !== show(spec)) v(`${trigger.name}-override:${name}@${show(spec)}`, `overrides ${name} with ${show(spec)}`);
  }
  return out;
}

// What one edit that hasn't happened yet would change that needs approval.
// `after` is the file's content after the edit, or null when that can't be worked out.
// `exists` and `topLevelExists` say what existed before this session, not what's on disk now.
export function editViolations(config, rel, { exists, before, after, topLevelExists }) {
  const out = [];
  if (config.isProtected(rel) || isQueuePath(rel)) out.push({ key: `protected:${rel}`, trigger: "protected", what: `${rel} is protected`, files: [rel] });
  for (const t of config.triggers) {
    if (t.kind === "top-level-folder") {
      const top = rel.split("/")[0];
      if (rel.includes("/") && !topLevelExists(top)) out.push({ key: `${t.name}:${top}`, trigger: t.name, what: `creates the top-level folder ${top}/`, files: [rel] });
    } else if (!t.matches(rel)) continue;
    else if (t.kind === "change") out.push({ key: `${t.name}:${rel}`, trigger: t.name, what: `changes ${rel}`, files: [rel] });
    else if (t.kind === "new-file" && !exists) out.push({ key: `${t.name}:${rel}`, trigger: t.name, what: `creates ${rel}`, files: [rel] });
    else if (t.kind === "dependency" && after != null) out.push(...dependencyViolations(t, rel, before, after));
  }
  return out;
}

// What a set of changes did that needs approval. Each change is { path, status }, with status
// added, modified or deleted. `before(path)` and `after(path)` give a file's content (null if absent),
// `topLevelBefore` holds the top-level names that existed before, and `isLink(path)` says whether a
// path is a symbolic link (a link at the top level is a new folder too).
export function changeViolations(config, changes, { before, after, topLevelBefore, isLink = () => false }) {
  const byKey = new Map();
  const add = (v) => {
    const seen = byKey.get(v.key);
    if (seen) seen.files = [...new Set([...seen.files, ...v.files])];
    else byKey.set(v.key, { ...v });
  };
  for (const { path, status } of changes) {
    if (isQueuePath(path)) continue; // judged separately: only the hooks write there
    if (config.isProtected(path)) add({ key: `protected:${path}`, trigger: "protected", what: `${path} is protected and was ${status}`, files: [path] });
    for (const t of config.triggers) {
      if (t.kind === "top-level-folder") {
        const top = path.split("/")[0];
        const newFolder = path.includes("/") || isLink(path);
        if (status === "added" && newFolder && !topLevelBefore.has(top)) add({ key: `${t.name}:${top}`, trigger: t.name, what: `creates the top-level folder ${top}/`, files: [path] });
      } else if (!t.matches(path)) continue;
      else if (t.kind === "change") add({ key: `${t.name}:${path}`, trigger: t.name, what: `${status} ${path}`, files: [path] });
      else if (t.kind === "new-file" && status === "added") add({ key: `${t.name}:${path}`, trigger: t.name, what: `creates ${path}`, files: [path] });
      else if (t.kind === "dependency" && status !== "deleted") dependencyViolations(t, path, before(path), after(path)).forEach(add);
    }
  }
  return [...byKey.values()];
}

// ---------- git ----------
// Replace refs could make the start commit look like something else, and an fsmonitor could answer
// "nothing changed". Filters and ignore rules can hide changes too, so gitSetup() snapshots them.
const git = (root, args, { encoding = "utf8", input } = {}) =>
  spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root, encoding, input, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
  });
const firstLine = (r) => ((r.stderr && String(r.stderr)) || r.error?.message || `exit code ${r.status}`).trim().split("\n")[0];

export function gitHead(root) {
  const r = git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (r.status === 0) return { state: "ok", head: r.stdout.trim() };
  const inside = git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0) return { state: "failed", reason: firstLine(inside) };
  return { state: "ok", head: null }; // a repo with no commits yet
}

// Every file that differs from `ref` (null: nothing committed), with project-relative paths, and
// untracked files that aren't ignored. Committed and uncommitted changes both count.
export function gitChanges(root, ref) {
  const diff = git(root, ["diff", "--relative", "--name-status", "--no-renames", "-z", ref || EMPTY_TREE, "--", "."]);
  const others = git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
  if (diff.status !== 0 || others.status !== 0) return { state: "failed", reason: firstLine(diff.status !== 0 ? diff : others) };
  const STATUS = { A: "added", M: "modified", D: "deleted", T: "modified" };
  const changes = new Map();
  const parts = diff.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] && parts[i + 1]) changes.set(parts[i + 1], STATUS[parts[i][0]] || "modified");
  }
  for (const path of others.stdout.split("\0")) if (path) changes.set(path, "added");
  return { state: "ok", changes: [...changes].map(([path, status]) => ({ path, status })) };
}

// The parts of git's own setup that can hide a change from `git diff` or `git ls-files`: filter and
// fsmonitor settings, and the attribute and exclude files outside the tree. Compared with the session
// start, any difference is reported.
export function gitSetup(root, env = process.env) {
  const config = git(root, ["config", "--get-regexp", "^(filter\\.|core\\.(fsmonitor|attributesfile|excludesfile|ignorecase)$)"]);
  if (config.status !== 0 && config.status !== 1) return { state: "failed", reason: firstLine(config) }; // 1: nothing set
  const path = (p) => { const r = git(root, ["rev-parse", "--git-path", p]); return r.status === 0 ? resolve(root, r.stdout.trim()) : null; };
  const value = (name) => { const r = git(root, ["config", "--path", "--get", name]); return r.status === 0 ? r.stdout.trim() : null; };
  const xdg = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, ".config") : null);
  const files = {
    "info/exclude": path("info/exclude"),
    "info/attributes": path("info/attributes"),
    "global excludes": value("core.excludesFile") ?? (xdg && join(xdg, "git", "ignore")),
    "global attributes": value("core.attributesFile") ?? (xdg && join(xdg, "git", "attributes")),
  };
  const hashes = { config: hashText(config.stdout || "") };
  for (const [name, file] of Object.entries(files)) hashes[name] = file ? hashFile(file) : null;
  return { state: "ok", hashes };
}

// For each ignored entry, the file holding the rule that ignores it, relative to the repo root
// (".git/info/exclude", "apps/web/.gitignore") or absolute (a global excludes file).
export function gitIgnoreSources(root, entries) {
  if (!entries.length) return { state: "ok", sources: new Map() };
  const r = git(root, ["check-ignore", "-v", "-z", "--no-index", "--stdin"], { input: entries.join("\0") + "\0" });
  if (r.status !== 0 && r.status !== 1) return { state: "failed", reason: firstLine(r) };
  const parts = r.stdout.split("\0");
  const sources = new Map();
  for (let i = 0; i + 3 < parts.length; i += 4) if (parts[i]) sources.set(parts[i + 3], parts[i]);
  return { state: "ok", sources };
}

// Whether a file given relative to the repo root differs from `ref`, or is new and untracked.
export function gitPathChanged(root, ref, topRel) {
  const spec = `:(top,literal)${topRel}`;
  const diff = git(root, ["diff", "--quiet", ref || EMPTY_TREE, "--", spec]);
  if (diff.status === 1) return true;
  const others = git(root, ["ls-files", "--others", "--exclude-standard", "--", spec]);
  return diff.status !== 0 || others.status !== 0 || others.stdout.trim() !== "";
}

// The project's folder inside the repo ("apps/web/"), to turn repo-root paths into project paths.
export function gitPrefix(root) {
  const r = git(root, ["rev-parse", "--show-prefix"]);
  return r.status === 0 ? r.stdout.trim() : null;
}

// Files git has been told not to look at, so `git diff` stops reporting their changes: marked
// assume-unchanged or skip-worktree. Returned as a sorted list.
export function gitHiddenFiles(root) {
  const r = git(root, ["ls-files", "-v", "-z", "--", "."]);
  if (r.status !== 0) return { state: "failed", reason: firstLine(r) };
  const hidden = r.stdout.split("\0").filter((line) => /^([a-z]|S) /.test(line)).map((line) => line.slice(2));
  return { state: "ok", files: hidden.sort() };
}

// Ignored files and folders (a wholly ignored folder is one entry ending in /). A new ignore rule can
// hide a change, so these are compared with the session start too.
export function gitIgnored(root) {
  const r = git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", "."]);
  if (r.status !== 0) return { state: "failed", reason: firstLine(r) };
  return { state: "ok", entries: r.stdout.split("\0").filter(Boolean).sort() };
}

// A file's exact bytes at `ref`, or null if it wasn't there.
export function gitShowBytes(root, ref, rel) {
  if (!ref) return null;
  const r = git(root, ["show", `${ref}:./${rel}`], { encoding: "buffer" });
  return r.status === 0 ? r.stdout : null;
}
export const gitShow = (root, ref, rel) => gitShowBytes(root, ref, rel)?.toString("utf8") ?? null;

// ---------- review queue ----------
// One file per key, so parallel branches don't conflict and the pull request shows each item.
export const queueFile = (key) => `${QUEUE_DIR}/${key.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}-${hashText(key).slice(0, 8)}.json`;

// Readable queue entries by key, with their paths. An unreadable entry doesn't count as queued.
export function readQueue(root) {
  const dir = join(root, QUEUE_DIR);
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { return new Map(); }
  const entries = new Map();
  for (const name of names) {
    try {
      const entry = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof entry?.key === "string") entries.set(entry.key, { path: `${QUEUE_DIR}/${name}`, entry });
    } catch {}
  }
  return entries;
}

// Writes the queue entry for a key, replacing whatever is at its path. Returns its path and hash.
// `state` is "denied" when an edit was refused, and "made" when the change is in the files.
// What the files of a change hold now. A queue entry only stands for the change it was written for:
// if the files change again, the new change is reported.
export function fingerprint(root, files) {
  return hashText([...files].sort().map((f) => `${f}\0${hashFile(join(root, f)) ?? "-"}`).join("\n"));
}

export function enqueue(root, violation, { session, state, reason = null }) {
  mkdirSync(join(root, QUEUE_DIR), { recursive: true });
  const rel = queueFile(violation.key);
  const entry = {
    key: violation.key, trigger: violation.trigger, what: violation.what, files: violation.files,
    fingerprint: fingerprint(root, violation.files), state, reason, session, queuedAt: new Date().toISOString(),
  };
  const text = JSON.stringify(entry, null, 2) + "\n";
  writeFileSync(join(root, rel), text);
  return { path: rel, hash: hashText(text) };
}
