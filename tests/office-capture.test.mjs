// Office build step 1: the temporary capture hook. Removed with the hook in step 2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO } from "./helpers.mjs";

const CAPTURE = join(REPO, "plugins", "office", "scripts", "capture.mjs");
const ANALYZE = join(REPO, "tools", "office-capture", "analyze.mjs");

function capture(dir, input, env = {}) {
  const r = spawnSync(process.execPath, [CAPTURE], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, OFFICE_CAPTURE_DIR: dir, ...env },
  });
  return { code: r.status, output: r.stdout + r.stderr };
}
const tmp = () => mkdtempSync(join(tmpdir(), "office-cap-"));
const saved = (dir) => readdirSync(dir).filter((f) => f.endsWith(".json"));

test("saves the hook input and stays silent", () => {
  const dir = tmp();
  const r = capture(dir, { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "office:probe-reader", prompt: "x" } });
  assert.equal(r.code, 0);
  assert.equal(r.output, "");
  const files = saved(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /PreToolUse-Agent\.json$/);
  assert.equal(JSON.parse(readFileSync(join(dir, files[0]), "utf8")).input.tool_input.subagent_type, "office:probe-reader");
});

test("input that isn't JSON is kept raw and still exits 0", () => {
  const dir = tmp();
  const r = capture(dir, "not json");
  assert.equal(r.code, 0);
  const files = saved(dir);
  assert.match(files[0], /unparsed\.json$/);
  assert.equal(JSON.parse(readFileSync(join(dir, files[0]), "utf8")).raw, "not json");
});

test("an unwritable capture folder doesn't fail the hook", () => {
  const blocker = join(tmp(), "file");
  writeFileSync(blocker, "");
  const r = capture(join(blocker, "sub"), { hook_event_name: "SubagentStop" });
  assert.equal(r.code, 0);
  assert.equal(r.output, "");
});

test("SubagentStop copies the agent transcript", () => {
  const dir = tmp();
  const transcript = join(tmp(), "agent.jsonl");
  writeFileSync(transcript, '{"type":"assistant","message":{"usage":{"input_tokens":5,"output_tokens":2}}}\n');
  capture(dir, { hook_event_name: "SubagentStop", agent_id: "a1", agent_transcript_path: transcript });
  const copy = readdirSync(dir).find((f) => f.endsWith(".transcript.jsonl"));
  assert.ok(copy, "transcript copied");
  assert.match(readFileSync(join(dir, copy), "utf8"), /output_tokens/);
});

test("an async launch (isAsync, no run_in_background) watches the output file, even before it exists", async () => {
  const dir = tmp();
  const output = join(tmp(), "agent.output");
  capture(
    dir,
    {
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_input: { subagent_type: "office:probe-reader", prompt: "x" },
      tool_response: { isAsync: true, status: "async_launched", agentId: "a2", outputFile: output },
    },
    { OFFICE_CAPTURE_INTERVAL_MS: "50", OFFICE_CAPTURE_DURATION_MS: "800" },
  );
  await sleep(120);
  writeFileSync(output, '{"type":"tool_use","name":"Read"}\n');
  await sleep(200);
  appendFileSync(output, '{"type":"tool_use","name":"Read"}\n');
  await sleep(600);
  const copies = readdirSync(dir).filter((f) => /\.output\.\d{3}$/.test(f));
  assert.ok(copies.length >= 2, `expected at least 2 copies, got ${copies.length}`);
});

test("the analyzer answers the open questions from captured payloads", () => {
  const dir = tmp();
  const prompt = "OFFICE-RUN: r-probe SCOPE: a..b\nfiller\nEND-OF-PROBE-PROMPT\n";
  const promptFile = join(tmp(), "probe-prompt.txt");
  writeFileSync(promptFile, prompt);
  capture(dir, { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "office:probe-reader", prompt } });
  capture(dir, { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: {}, tool_response: { agentId: "a3", totalTokens: 10, totalDurationMs: 5 } });
  capture(dir, { hook_event_name: "PreToolUse", tool_name: "Write", agent_type: "office:probe-writer", agent_id: "a4", tool_input: {} });
  const r = spawnSync(process.execPath, [ANALYZE, "--dir", dir, "--prompt-file", promptFile], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## 2\.[^\n]*\n\*\*Yes\*\*/);
  assert.match(r.stdout, /## 4\.[^\n]*\n\*\*Yes\*\*/);
  assert.match(r.stdout, /Plugin naming[^\n]*\*\*Yes\*\*/);
  assert.match(r.stdout, /identical to probe-prompt\.txt/);
  assert.match(r.stdout, /## 1\.[^\n]*\n\*\*Not captured\*\*/);
});

test("the analyzer treats isAsync launches as background and pairs them by agent id", () => {
  const dir = tmp();
  const transcript = join(tmp(), "t.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "VERDICT: PASS\nSUMMARY: ok" }] } }) + "\n");
  capture(dir, { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: { prompt: "x" }, tool_response: { isAsync: true, agentId: "a9", outputFile: "/nope" } });
  capture(dir, { hook_event_name: "SubagentStop", agent_id: "a9", agent_type: "office:probe-reader", agent_transcript_path: transcript });
  capture(dir, { hook_event_name: "SubagentStop", agent_id: "zz", agent_type: "" });
  const r = spawnSync(process.execPath, [ANALYZE, "--dir", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## 1\.[^\n]*\n\*\*Yes\*\*/);
  assert.match(r.stdout, /Not applicable here/);
  assert.match(r.stdout, /1 of 1 launches have a SubagentStop with the same agent id\. 1 SubagentStop events belong to agents with no launch/);
  assert.match(r.stdout, /`VERDICT:` line found in the transcript's assistant messages for 1 of 1/);
});
