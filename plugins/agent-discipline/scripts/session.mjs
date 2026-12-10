// State shared by the hooks during one Claude Code session: what was edited, which problems already
// existed, and how many times Stop has sent Claude back. It lives in the temp folder, so it never
// shows up in the project, and each root and session pair gets its own folder.

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);

const readJson = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
};

export function openSession(root, sessionId = "no-session") {
  const dir = join(tmpdir(), `agent-discipline-${process.getuid()}`, hash(`${resolve(root)}\0${sessionId}`));
  const path = (name) => join(dir, name);
  const prepare = () => mkdirSync(dir, { recursive: true, mode: 0o700 });

  return {
    // Appended a line at a time, because hooks for parallel edits can run at the same moment.
    recordEdit(file) {
      prepare();
      appendFileSync(path("edits"), JSON.stringify(file) + "\n");
    },
    edits() {
      let text;
      try { text = readFileSync(path("edits"), "utf8"); } catch { return []; }
      return [...new Set(text.split("\n").filter(Boolean).map((line) => JSON.parse(line)))];
    },
    clearEdits() {
      rmSync(path("edits"), { force: true });
    },

    // undefined until captured. It's empty, not missing, if the check didn't finish during capture.
    baseline: (checkId) => readJson(path(`baseline-${hash(checkId)}`))?.keys,
    saveBaseline(checkId, keys) {
      prepare();
      writeFileSync(path(`baseline-${hash(checkId)}`), JSON.stringify({ keys }));
    },

    // Where the session started, for the stop-and-ask check. Written once: a resumed session keeps it.
    start: () => readJson(path("start")),
    saveStart(record) {
      prepare();
      try { writeFileSync(path("start"), JSON.stringify(record), { flag: "wx" }); }
      catch (e) { if (e.code !== "EEXIST") throw e; }
    },

    // Whether the latest edit of a file was cleared before it ran (nothing needed approval, an ADR
    // approved it, or the user was asked in a mode that really shows the prompt): the hash of the
    // content that was cleared, or false.
    setCleared(rel, cleared) {
      prepare();
      writeFileSync(path(`cleared-${hash(rel)}`), JSON.stringify(cleared));
    },
    cleared: (rel) => readJson(path(`cleared-${hash(rel)}`)) ?? false,

    // The state a cleared edit left a file in. Stop doesn't ask again about a file still in that state.
    recordAllowed(rel, state) {
      prepare();
      appendFileSync(path("allowed"), JSON.stringify({ rel, ...state }) + "\n");
    },
    allowed(rel) {
      let text;
      try { text = readFileSync(path("allowed"), "utf8"); } catch { return []; }
      // A line that can't be read approves nothing.
      const entries = text.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
      return entries.filter((a) => typeof a?.rel === "string" && typeof a.hash === "string" && (rel === undefined || a.rel === rel));
    },

    // Queue files the hooks wrote in this session, with the hash they wrote. Any other change to the
    // queue counts as a change to a protected file.
    recordQueued(entry) {
      prepare();
      appendFileSync(path("queued"), JSON.stringify(entry) + "\n");
    },
    queuedByHooks() {
      let text;
      try { text = readFileSync(path("queued"), "utf8"); } catch { return []; }
      return text.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    },

    blocks: () => readJson(path("blocks")) ?? 0,
    setBlocks(count) {
      prepare();
      writeFileSync(path("blocks"), JSON.stringify(count));
    },

    // True the first time a key is seen. If the state can't be written, it stays true: an extra
    // warning is better than a lost one.
    firstTime(key) {
      try {
        prepare();
        writeFileSync(path(`once-${hash(key)}`), "", { flag: "wx" });
        return true;
      } catch (e) {
        return e.code !== "EEXIST";
      }
    },
  };
}
