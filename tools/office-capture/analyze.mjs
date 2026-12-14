#!/usr/bin/env node
// TEMPORARY: Office build step 1. Reads the captured hook payloads and answers the plan's
// open questions 1–5 and 7, with the evidence for each answer.
//
//   node tools/office-capture/analyze.mjs [--dir <captured>] [--prompt-file <probe-prompt.txt>] [--fixtures <dir>]
//
// --fixtures copies the payloads into <dir> with your home folder replaced by /Users/USER,
// ready to become the test fixtures for build step 2. Prints a Markdown report and saves it
// as REPORT.md in the captured folder.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const DIR = opt("--dir") || join(homedir(), ".claude", "office", "captured");
const PROMPT_FILE = opt("--prompt-file");
const FIXTURES = opt("--fixtures");

if (!existsSync(DIR)) {
  console.error(`No captured payloads at ${DIR}. Run the capture session first (docs/office/CAPTURE.md).`);
  process.exit(1);
}

const files = readdirSync(DIR).sort();
const events = files.filter((f) => f.endsWith(".json")).map((f) => {
  const data = JSON.parse(readFileSync(join(DIR, f), "utf8"));
  return { file: f, prefix: f.replace(/\.json$/, ""), input: data.input || {} };
});
const of = (event, tools) => events.filter((e) => e.input.hook_event_name === event && (!tools || tools.includes(e.input.tool_name)));

// Finds a key anywhere in an object and returns its value.
function find(obj, key, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 8) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const v of Object.values(obj)) { const r = find(v, key, depth + 1); if (r !== undefined) return r; }
  return undefined;
}
const shape = (v) => v === null ? "null" : Array.isArray(v) ? `array(${v.length})` : typeof v === "object" ? `{${Object.keys(v).join(", ")}}` : typeof v;
const lines = [];
const out = (s = "") => lines.push(s);
const verdict = (ok) => ok === true ? "**Yes**" : ok === false ? "**No**" : "**Not captured**";

out(`# Office capture report`);
out();
out(`${events.length} payloads in \`${DIR}\`, ${new Date().toISOString()}.`);
out();
out(`| Event | Tool | Count | Top-level fields |`);
out(`| --- | --- | --- | --- |`);
const groups = new Map();
for (const e of events) {
  const k = `${e.input.hook_event_name || "unparsed"}|${e.input.tool_name || ""}`;
  const g = groups.get(k) || { n: 0, keys: new Set() };
  g.n++; Object.keys(e.input).forEach((x) => g.keys.add(x)); groups.set(k, g);
}
for (const [k, g] of groups) { const [ev, tool] = k.split("|"); out(`| ${ev} | ${tool || "-"} | ${g.n} | ${[...g.keys].join(", ")} |`); }

// Q1: background launch result in PostToolUse
const postAgent = of("PostToolUse", ["Agent", "Task"]);
const isAsync = (e) => e.input.tool_input?.run_in_background === true || e.input.tool_response?.isAsync === true;
const bgPost = postAgent.filter(isAsync);
const fgPost = postAgent.filter((e) => !isAsync(e));
out(); out(`## 1. Background launch result reaches PostToolUse`);
if (!bgPost.length) out(verdict(undefined) + ": no background Agent PostToolUse was captured.");
else {
  const r = bgPost[0].input.tool_response;
  const ok = find(r, "agentId") !== undefined;
  out(`${verdict(ok)}. \`tool_response\` is ${shape(r)}. agentId: \`${find(r, "agentId") ?? "missing"}\`, resolvedModel: \`${find(r, "resolvedModel") ?? "missing"}\`, outputFile: ${find(r, "outputFile") ? "present" : "missing"}, totalTokens: \`${find(r, "totalTokens") ?? "missing"}\`.`);
  out(`${bgPost.filter((e) => !e.input.tool_input?.run_in_background).length} of ${bgPost.length} async launches had no \`run_in_background\` in \`tool_input\`; only \`tool_response.isAsync\` marks them.`);
  out(`Evidence: \`${bgPost[0].file}\``);
}

// Q2: foreground result fields
out(); out(`## 2. Foreground result carries agentId, totalTokens, totalDurationMs`);
if (!fgPost.length && bgPost.length) out(`**Not applicable here**. All ${bgPost.length} Agent calls ran async, including the ones asked to run in the foreground, so results arrive only through SubagentStop.`);
else if (!fgPost.length) out(verdict(undefined) + ": no foreground Agent PostToolUse was captured.");
else {
  const r = fgPost[0].input.tool_response;
  const have = ["agentId", "totalTokens", "totalDurationMs"].map((k) => [k, find(r, k)]);
  out(`${verdict(have.every(([, v]) => v !== undefined))}. \`tool_response\` is ${shape(r)}. ${have.map(([k, v]) => `${k}: \`${v ?? "missing"}\``).join(", ")}.`);
  out(`Evidence: \`${fgPost[0].file}\``);
}

// Q3: per-message usage in transcripts
out(); out(`## 3. Agent transcript holds per-message usage`);
const transcripts = files.filter((f) => f.endsWith(".transcript.jsonl"));
if (!transcripts.length) out(verdict(undefined) + ": no transcript was copied on SubagentStop.");
else {
  const t = readFileSync(join(DIR, transcripts[0]), "utf8").trim().split("\n");
  let withUsage = 0, inTok = 0, outTok = 0, cache = 0;
  for (const l of t) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    const u = find(o, "usage");
    if (u && typeof u === "object") { withUsage++; inTok += +u.input_tokens || 0; outTok += +u.output_tokens || 0; cache += (+u.cache_read_input_tokens || 0) + (+u.cache_creation_input_tokens || 0); }
  }
  out(`${verdict(withUsage > 0)}. ${withUsage} of ${t.length} lines carry \`usage\`. Summed: ${inTok} input, ${outTok} output, ${cache} cache tokens.`);
  out(`Evidence: \`${transcripts[0]}\``);
}

// Q4: agent_type on Edit/Write inside a subagent
out(); out(`## 4. agent_type on an agent's own Edit and Write calls`);
const edits = of("PreToolUse", ["Edit", "Write", "MultiEdit"]);
if (!edits.length) out(verdict(undefined) + ": no Edit or Write PreToolUse was captured.");
else {
  const fromAgent = edits.filter((e) => e.input.agent_type !== undefined || e.input.agent_id !== undefined);
  out(`${verdict(fromAgent.length > 0)}. ${edits.length} edit calls captured; ${fromAgent.length} carry agent fields. agent_type values: ${[...new Set(fromAgent.map((e) => "`" + e.input.agent_type + "`"))].join(", ") || "none"}.`);
  out(`Plugin naming (\`office:<agent>\`): ${fromAgent.some((e) => String(e.input.agent_type).startsWith("office:")) ? "**Yes**" : "**No**"}.`);
  if (fromAgent[0]) out(`Evidence: \`${fromAgent[0].file}\``);
}

// Q5: prompt reaches PreToolUse unshortened
out(); out(`## 5. The Agent prompt reaches PreToolUse unshortened`);
const preAgent = of("PreToolUse", ["Agent", "Task"]);
const runPrompt = preAgent.find((e) => String(e.input.tool_input?.prompt || "").includes("OFFICE-RUN:"));
if (!runPrompt) out(verdict(undefined) + ": no Agent call with an OFFICE-RUN prompt was captured.");
else {
  const p = String(runPrompt.input.tool_input.prompt);
  const ends = p.trimEnd().endsWith("END-OF-PROBE-PROMPT");
  let same = "not compared (pass --prompt-file)";
  if (PROMPT_FILE && existsSync(PROMPT_FILE)) {
    const want = readFileSync(PROMPT_FILE, "utf8").trim();
    same = p.includes(want) ? "identical to probe-prompt.txt" : `differs from probe-prompt.txt (${p.length} vs ${want.length} characters)`;
  }
  out(`${verdict(ends && p.trimStart().startsWith("OFFICE-RUN:"))}. ${p.length} characters, starts with OFFICE-RUN: ${p.trimStart().startsWith("OFFICE-RUN:")}, ends with the end marker: ${ends}; ${same}.`);
  out(`Evidence: \`${runPrompt.file}\``);
}

// Q7: output file readable while running
out(); out(`## 7. A background agent's output file can be read while it runs`);
const outputs = files.filter((f) => /\.output\.\d{3}$/.test(f));
if (!outputs.length) out(verdict(undefined) + ": no output copies. Either no file path was found in the launch result, or the agent finished before the first copy.");
else {
  const byAgent = new Map();
  for (const f of outputs) { const k = f.replace(/\.\d{3}$/, ""); byAgent.set(k, [...(byAgent.get(k) || []), f]); }
  const [k, copies] = [...byAgent.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const last = readFileSync(join(DIR, copies.at(-1)), "utf8");
  const jsonLines = last.trim().split("\n").filter((l) => { try { JSON.parse(l); return true; } catch { return false; } }).length;
  const toolUses = (last.match(/"type"\s*:\s*"tool_use"/g) || []).length;
  out(`${verdict(copies.length > 1)}. ${copies.length} growing copies of one output file. The last copy has ${last.split("\n").length} lines, ${jsonLines} of them JSON, with ${toolUses} \`tool_use\` entries.`);
  out(`Evidence: \`${basename(k)}.*\``);
}

// Pairing: launch agentId -> SubagentStop agent_id
out(); out(`## Pairing by agent id`);
{
  const launched = new Map(bgPost.map((e) => [find(e.input.tool_response, "agentId"), e]));
  const stopsAll = of("SubagentStop");
  const paired = stopsAll.filter((e) => launched.has(e.input.agent_id));
  const unlaunched = stopsAll.filter((e) => !launched.has(e.input.agent_id));
  out(`${paired.length} of ${launched.size} launches have a SubagentStop with the same agent id. ${unlaunched.length} SubagentStop events belong to agents with no launch (agent_type: ${[...new Set(unlaunched.map((e) => "\`" + (e.input.agent_type || "empty") + "\`"))].join(", ") || "none"}); the hook must ignore those.`);
  let verdicts = 0, lam = 0;
  for (const e of paired) {
    if (typeof e.input.last_assistant_message === "string") lam++;
    const t = files.find((f) => f === e.prefix + ".transcript.jsonl");
    if (!t) continue;
    const lines = readFileSync(join(DIR, t), "utf8").trim().split("\n").reverse();
    for (const l of lines) {
      let o; try { o = JSON.parse(l); } catch { continue; }
      if (o.type !== "assistant") continue;
      const text = JSON.stringify(o.message?.content || "");
      if (/VERDICT:/.test(text)) { verdicts++; break; }
    }
  }
  out(`Result text: \`last_assistant_message\` on ${lam} of ${paired.length} paired stops; a \`VERDICT:\` line found in the transcript's assistant messages for ${verdicts} of ${paired.length}.`);
}

// SubagentStop fields, for pairing
out(); out(`## SubagentStop fields (pairing)`);
const stops = of("SubagentStop");
if (!stops.length) out("Not captured.");
else for (const f of ["agent_id", "agent_type", "agent_transcript_path", "last_assistant_message"]) out(`- \`${f}\`: present in ${stops.filter((e) => e.input[f] !== undefined).length} of ${stops.length}`);

const report = lines.join("\n") + "\n";
writeFileSync(join(DIR, "REPORT.md"), report);
process.stdout.write(report);

if (FIXTURES) {
  mkdirSync(FIXTURES, { recursive: true });
  const home = homedir(), user = basename(home);
  for (const f of files) {
    if (f === "REPORT.md" || f === "capture-errors.log") continue;
    const text = readFileSync(join(DIR, f), "utf8").split(home).join("/Users/USER").split(`-Users-${user}-`).join("-Users-USER-");
    writeFileSync(join(FIXTURES, f), text);
  }
  writeFileSync(join(FIXTURES, "REPORT.md"), readFileSync(join(DIR, "REPORT.md"), "utf8").split(home).join("/Users/USER"));
  console.error(`\nCopied ${files.length} files to ${FIXTURES} with your home folder replaced by /Users/USER.`);
}
