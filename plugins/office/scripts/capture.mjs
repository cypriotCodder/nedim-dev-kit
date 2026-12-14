#!/usr/bin/env node
// TEMPORARY: Office build step 1 (capture). Delete this plugin's hooks once step 1 is done.
//
// Saves the raw input of every hook event it is registered for, so the real logging hook
// (build step 2) can be written and tested against payloads Claude Code actually sends.
// It also copies an agent's transcript on SubagentStop, and, when a background agent is
// launched, starts a detached watcher that copies the agent's output file while it runs.
//
// Never blocks Claude Code: always exits 0, prints nothing.
//
//   capture.mjs                       hook mode, reads the hook input on stdin
//   capture.mjs --watch <file> <out>  watcher mode, copies <file> to <out>.<n> every interval
//
// Env (for tests): OFFICE_CAPTURE_DIR, OFFICE_CAPTURE_INTERVAL_MS, OFFICE_CAPTURE_DURATION_MS

import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = process.env.OFFICE_CAPTURE_DIR || join(homedir(), ".claude", "office", "captured");
const INTERVAL = Number(process.env.OFFICE_CAPTURE_INTERVAL_MS) || 2000;
const DURATION = Number(process.env.OFFICE_CAPTURE_DURATION_MS) || 120000;
const MAX_COPY = 5 * 1024 * 1024;

if (process.argv[2] === "--watch") watch(process.argv[3], process.argv[4]);
else hook();

function hook() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (raw += d));
  process.stdin.on("end", () => {
    try {
      save(raw);
    } catch (e) {
      try {
        mkdirSync(DIR, { recursive: true });
        appendFileSync(join(DIR, "capture-errors.log"), `${new Date().toISOString()} ${e?.stack || e}\n`);
      } catch {}
    }
    process.exit(0);
  });
}

function save(raw) {
  mkdirSync(DIR, { recursive: true });
  let input = null;
  try { input = JSON.parse(raw); } catch {}
  const event = clean(input?.hook_event_name || "unparsed");
  const tool = input?.tool_name ? "-" + clean(input.tool_name) : "";
  const prefix = join(DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${event}${tool}`);
  writeFileSync(prefix + ".json", JSON.stringify({ receivedAt: new Date().toISOString(), input, raw: input ? undefined : raw }, null, 2));
  if (!input) return;

  // Question 3: does the transcript carry per-message usage?
  if (event === "SubagentStop" && typeof input.agent_transcript_path === "string") copyCapped(input.agent_transcript_path, prefix + ".transcript.jsonl");

  // Question 7: can a background agent's output file be read while it runs?
  // Claude Code 2.1.332 runs every Agent call async: the launch result has isAsync: true and an
  // outputFile, and tool_input has no run_in_background. The file may not exist yet at launch,
  // so the watcher waits for it.
  const r = input.tool_response;
  const isAsync = input.tool_input?.run_in_background === true || (r && typeof r === "object" && r.isAsync === true);
  if (event === "PostToolUse" && /^(Agent|Task)$/.test(input.tool_name || "") && isAsync) {
    const files = typeof r?.outputFile === "string" ? [r.outputFile] : [...filePaths(r)];
    for (const file of files) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--watch", file, prefix + ".output"], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
    }
  }
}

// Copies <file> every INTERVAL ms until DURATION ms have passed, keeping only copies that changed.
function watch(file, out) {
  if (!file || !out) process.exit(0);
  const start = Date.now();
  let n = 0;
  let lastSize = -1;
  const tick = () => {
    try {
      const size = statSync(file).size;
      if (size !== lastSize) {
        lastSize = size;
        n += 1;
        copyCapped(file, `${out}.${String(n).padStart(3, "0")}`);
      }
    } catch {}
    if (Date.now() - start < DURATION) setTimeout(tick, INTERVAL);
  };
  tick();
}

function copyCapped(from, to) {
  try {
    if (statSync(from).size <= MAX_COPY) copyFileSync(from, to);
    else writeFileSync(to, readFileSync(from).subarray(-MAX_COPY));
  } catch {}
}

function filePaths(value, out = new Set(), depth = 0) {
  if (depth > 8 || value == null) return out;
  if (typeof value === "string") {
    for (const m of value.matchAll(/(\/[^\s"'`<>|]+)/g)) {
      const p = m[1].replace(/[),.;:]+$/, "");
      try { if (existsSync(p) && statSync(p).isFile()) out.add(p); } catch {}
    }
  } else if (Array.isArray(value)) value.forEach((v) => filePaths(v, out, depth + 1));
  else if (typeof value === "object") Object.values(value).forEach((v) => filePaths(v, out, depth + 1));
  return out;
}

function clean(s) {
  return String(s).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "x";
}
