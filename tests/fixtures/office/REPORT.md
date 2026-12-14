# Office capture report

29 payloads in `/Users/USER/.claude/office/captured`, 2026-12-14T13:49:22.089Z.

| Event | Tool | Count | Top-level fields |
| --- | --- | --- | --- |
| PreToolUse | Agent | 7 | session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, effort, hook_event_name, tool_name, tool_input, tool_use_id |
| PostToolUse | Agent | 7 | session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, effort, hook_event_name, tool_name, tool_input, tool_response, tool_use_id, duration_ms |
| SubagentStop | - | 12 | session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, agent_id, agent_type, effort, hook_event_name, stop_hook_active, agent_transcript_path, background_tasks, session_crons, last_assistant_message |
| PreToolUse | Write | 1 | session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, agent_id, agent_type, effort, hook_event_name, tool_name, tool_input, tool_use_id |
| PreToolUse | Edit | 2 | session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, agent_id, agent_type, effort, hook_event_name, tool_name, tool_input, tool_use_id |

## 1. Background launch result reaches PostToolUse
**Yes**. `tool_response` is {isAsync, status, agentId, description, resolvedModel, prompt, outputFile, canReadOutputFile, canContinueAgent}. agentId: `ae54cdde075a2ba7e`, resolvedModel: `claude-haiku-5-5`, outputFile: present, totalTokens: `missing`.
7 of 7 async launches had no `run_in_background` in `tool_input`; only `tool_response.isAsync` marks them.
Evidence: `2026-12-14T13-17-05-821Z-22248-PostToolUse-Agent.json`

## 2. Foreground result carries agentId, totalTokens, totalDurationMs
**Not applicable here**. All 7 Agent calls ran async, including the ones asked to run in the foreground, so results arrive only through SubagentStop.

## 3. Agent transcript holds per-message usage
**Yes**. 33 of 236 lines carry `usage`. Summed: 66 input, 4081 output, 450761 cache tokens.
Evidence: `2026-12-14T13-17-51-998Z-22566-SubagentStop.transcript.jsonl`

## 4. agent_type on an agent's own Edit and Write calls
**Yes**. 3 edit calls captured; 2 carry agent fields. agent_type values: `office:probe-writer`.
Plugin naming (`office:<agent>`): **Yes**.
Evidence: `2026-12-14T13-21-38-497Z-24074-PreToolUse-Write.json`

## 5. The Agent prompt reaches PreToolUse unshortened
**Yes**. 5025 characters, starts with OFFICE-RUN: true, ends with the end marker: true; identical to probe-prompt.txt.
Evidence: `2026-12-14T13-17-05-586Z-22234-PreToolUse-Agent.json`

## 7. A background agent's output file can be read while it runs
**Yes**. 23 growing copies of one output file. The last copy has 234 lines, 233 of them JSON, with 63 `tool_use` entries.
Evidence: `2026-12-14T13-46-52-720Z-43764-PostToolUse-Agent.output.*`

## Pairing by agent id
7 of 7 launches have a SubagentStop with the same agent id. 5 SubagentStop events belong to agents with no launch (agent_type: `empty`); the hook must ignore those.
Result text: `last_assistant_message` on 0 of 7 paired stops; a `VERDICT:` line found in the transcript's assistant messages for 7 of 7.

## SubagentStop fields (pairing)
- `agent_id`: present in 12 of 12
- `agent_type`: present in 12 of 12
- `agent_transcript_path`: present in 12 of 12
- `last_assistant_message`: present in 4 of 12
