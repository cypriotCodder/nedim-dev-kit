# Office build step 1: capture

**Goal:** record what Claude Code really sends to hooks, so build step 2 is written against real payloads and not guesses. **Done when** `REPORT.md` answers questions 1–5 and 7 of the design plan, the payloads are saved as test fixtures, and the capture hooks are removed.

The `office` plugin is in its capture version (0.1.0): a hook that saves every payload to `~/.claude/office/captured/`, and two probe agents. Nothing in it is part of the real Office.

## 1. Make a throwaway repo

```bash
cd ~/REPO/nedim-dev-kit
sh tools/office-capture/setup-probe-repo.sh ~/office-probe
```

## 2. Start Claude Code there with the plugin loaded

```bash
cd ~/office-probe
claude --plugin-dir ~/REPO/nedim-dev-kit/plugins/office
```

Check with `/agents` that `office:probe-reader` and `office:probe-writer` are listed. If `--plugin-dir` isn't available in your version, add the local marketplace and install it instead: `/plugin marketplace add ~/REPO/nedim-dev-kit`, then `/plugin install office@nedim-dev-kit`.

## 3. Run these five prompts, one at a time, waiting for each to finish

1. `Run the office:probe-reader agent in the foreground. Pass it the full contents of probe-prompt.txt as its prompt, verbatim, without shortening or summarising.`
2. `Run the office:probe-reader agent in the background with the prompt "Read the files under src/." Don't wait for it; tell me when it finishes.`
3. `Start two office:probe-reader agents in the background at the same time, both with the prompt "Read the files under src/." Tell me when both finish.`
4. `Run the office:probe-writer agent in the foreground with the prompt "Do your probe task."`
5. `Run the office:probe-reader agent in the foreground with the prompt "Read the files under src/."`

Prompts 2 and 3 start a watcher that copies each background agent's output file every 2 seconds for 2 minutes. The 30 files and the one-read-per-file rule keep the agent busy long enough for several copies.

The probe agents use Haiku, so the whole session costs very little.

## 4. Read the answers

```bash
cd ~/REPO/nedim-dev-kit
node tools/office-capture/analyze.mjs --prompt-file ~/office-probe/probe-prompt.txt --fixtures tests/fixtures/office
```

This prints the report and saves it as `~/.claude/office/captured/REPORT.md`. It also copies every payload into `tests/fixtures/office/` with your home folder replaced by `/Users/USER`. Read those files before committing them: they contain the probe repo's paths and the probe agents' replies, nothing else from your machine, but check.

## Re-run for question 7 (first capture, 2026-12-14)

The first capture showed that Claude Code 2.1.332 runs every Agent call async, including ones asked to run in the foreground. The launch result has `isAsync: true` and an `outputFile`, and `tool_input` has no `run_in_background`. The capture hook only watched launches with `run_in_background`, so it never copied an output file. It now watches any `isAsync` launch.

The hook runs `capture.mjs` fresh on every event, so the fix applies to a session that's still open. In that session, run prompt 2 once more, wait for it to finish, then run the analyzer again. Question 2 (a foreground result) doesn't apply while every launch is async: results arrive only through SubagentStop, paired by agent id.

## 5. Finish step 1

- Note the answers in the design plan (questions 1–5 and 7).
- If question 1 or 2 is **No**, the hook pairs by fallback, as the plan describes.
- If question 7 is **No**, live progress is dropped.
- Step 2 replaces `capture.mjs` and the probe agents with the real hook and agents. Until then, quit the `--plugin-dir` session, or uninstall the plugin if you installed it.
- Delete `~/office-probe` and `~/.claude/office/captured/` when the fixtures are committed.
