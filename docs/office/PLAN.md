# Office: design plan

Dec 12, 2026 · @nedim · revision 2

**Status: design. Nothing is built or installed yet.** Revision 1 was written as if the system existed; this revision says what will be built, in what order, and what is still unconfirmed.

## Summary

Office turns Claude Code into a small software company: specialist agents do the reviews and writing, a logging hook records their work without calling a model, and a Mac app shows each app's progress as a production line from spec to ship.

It has three parts:

1. **Agents.** Claude Code subagents, one per department. Five in the first phase, twelve in the end.
2. **Hook.** A Node script that Claude Code runs when an agent starts and finishes. It appends one line per event to a log under `~/.claude/office/`. It never calls a model and keeps no state.
3. **App.** A desktop artifact that reads the log and shows the factory floor, a ship checklist per branch, a findings tracker and the reports. It never starts agents.

One rule governs the design: **a station is green only when Office can show what was reviewed, at which commit, and that nothing relevant has changed since.** Everything else is shown as not ready.

## What changed in revision 2

| Area | Revision 1 | Revision 2 |
| --- | --- | --- |
| Ship rule | Five states; a review with no parsed findings could show as "Fixed" | Nine states, first match wins; unreadable, blocked, partial and outdated reviews are never green |
| Stale reviews | A pass stayed green with "N new commits" | A pass becomes **outdated** when relevant commits land after it |
| Fixed findings | A tick turned the station green | A tick is a claim; Security and Privacy need a passing re-check |
| Tests station | The QA agent's verdict | The test command's exit code, recorded by a script |
| Review scope | Not recorded | Each counted review records `base..head`; ad hoc reviews don't count toward a station |
| Background agents | Paired by "oldest open task" | Paired by agent id |
| Project identity | Name of the folder git reports | The main repository, so worktrees count as the same app |
| Write limits | Stated in instructions only | Enforced by a guard hook for Edit and Write |
| Delivery | `install.sh` editing `settings.json` | A second plugin in this marketplace; no installer |
| Roster | Twelve agents at once | Five first, the rest after the loop is proven |
| Required stations | A fixed set chosen in Settings | Derived per branch from the paths it changes |
| Serious findings | Went straight to you | Checked by a verifier first; you still decide |
| Gate | The app only showed state | A pre-push hook warns or blocks |
| Releases | Not recorded | Each release saves the station states and reports behind it |
| App actions | Read-only | Can run checks; still never starts agents |
| Progress | "Working" only | The last step of a running background agent |

## Architecture

The three parts never call each other. They share plain files on disk, which is what keeps the hook and the app free of token cost.

| Path | Written by | Read by | Contents |
| --- | --- | --- | --- |
| `plugins/office/agents/*.md` | Plugin | Claude Code | One file per agent |
| `plugins/office/roster.json` | Plugin | Hook, guard | Per agent: department, station, paths it may write |
| `plugins/office/hooks/hooks.json` | Plugin | Claude Code | Hook registration |
| `plugins/office/scripts/office-log.mjs` | Plugin | Claude Code (runs it) | The logging hook |
| `plugins/office/scripts/office-guard.mjs` | Plugin | Claude Code (runs it) | The write-path guard |
| `plugins/office/scripts/office.mjs` | Plugin | You, the review command, the app, git | CLI: `init`, `check`, `status`, `gate`, `release` and `prune` |
| `plugins/office/scripts/core.mjs` | Plugin | CLI, app | Pure functions: events to tasks, station states, ship rule |
| `<repo>/.office.json` | You | CLI, app | Per-app settings: base branch, check commands, path rules per station, strict stations, gate mode |
| `~/.claude/office/events/<yyyy-mm>.jsonl` | Hook, CLI | App, CLI | Append-only event log, one JSON object per line, one file per month |
| `~/.claude/office/reports/<id>.md` | Hook, CLI | App | Full text of each agent reply or check output |
| `~/.claude/office/roster.json` | Hook | App | Copy of the plugin's roster, refreshed when the plugin version changes |
| `~/.claude/office/paths` | Hook | Gate, app | Two lines: the Node the hook last ran with and the plugin folder. Rewritten whenever either changes |
| `~/.claude/office/releases/<project>/<name>.json` | CLI | App | One record per release |
| `~/.claude/office/findings.json` | App | App, CLI | Your decision on each finding |
| `~/.claude/office/ack.json` | App | App | Reports dismissed from "Needs you"; never changes a station |
| `~/.claude/office/settings.json` | App | App | Editor choice, alerts |
| `~/.claude/office/hook-errors.log` | Hook | App | Errors the hook caught instead of failing |

`core.mjs` holds every rule in this document that decides a colour. It is tested in this repo, used directly by the CLI, and inlined into the app when the app is published, so the terminal and the window can't disagree.

## The agents

Each department is a Claude Code subagent: an isolated worker with its own instructions, model and tools that takes one task and returns one report. It starts with an empty context, sees only its own file and the prompt the main session writes, and never talks to another agent.

### Roster

| Phase | Department | Agent | Model | Tools | May write |
| --- | --- | --- | --- | --- | --- |
| 1 | Engineering | software-architect | Opus | Read, Grep, Glob | nothing |
| 1 | Quality | qa-engineer | Sonnet | Read, Grep, Glob, Edit, Write, Bash | test files |
| 1 | Security | security-reviewer | Opus | Read, Grep, Glob | nothing |
| 1 | Privacy & Legal | privacy-reviewer | Opus | Read, Grep, Glob | nothing |
| 1 | Documentation | tech-writer | Haiku | Read, Grep, Glob, Edit, Write | `docs/`, `*.md` |
| 2 | Product | product-manager | Sonnet | Read, Grep, Glob, Write | `docs/specs/` |
| 2 | Design | ui-designer | Sonnet | Read, Grep, Glob | nothing |
| 2 | Platform & DevOps | devops-engineer | Sonnet | Read, Grep, Glob, Edit, Write, Bash | CI, Docker, config |
| 3 | Data & Analytics | data-analyst | Sonnet | Read, Grep, Glob, Write | `docs/data/` |
| 3 | Marketing | marketing-writer | Sonnet | Read, Grep, Glob, Write | `docs/marketing/` |
| 3 | Sales | sales-proposal-writer | Sonnet | Read, Grep, Glob, Write | `docs/sales/` |
| 3 | Customer Support | support-lead | Haiku | Read, Grep, Glob, Write | `docs/support/` |

Phase 3 agents have no station on the line yet, so they wait until the line works.

### Write limits are enforced

`tools` limits which tools an agent has, not which paths it touches. `office-guard.mjs` runs before every Edit and Write:

- It reads `agent_type` from the hook input. A call that doesn't come from an Office agent exits at once and is allowed.
- For an Office agent it compares the project-relative path with the agent's `write` patterns in `roster.json` and blocks anything outside them.
- If it can't read the roster or the path for an Office agent, it blocks. A guard that failed to run is not a pass.

Bash is not path-limited. The two agents with Bash (QA, DevOps) are held to their area by instructions only, and unattended runs of them happen in a separate worktree (see the build order).

### How reviewers see the change

Read-only reviewers have no shell, so they can't run git. The review command (below) lists the changed files and puts the list in each reviewer's prompt.

### Report contract

Every agent starts its final reply with two machine-readable lines. Reviewers also write one line per finding:

```
VERDICT: CHANGES NEEDED
SUMMARY: Tenant check missing on GET /api/requests/:id

- [HIGH] src/routes/requests.ts:48 — Request loaded by id without checking municipalityId; add it to the where clause
- [LOW] src/middleware/error.ts:12 — Stack trace returned in production
```

- Verdicts: `PASS` and `CHANGES NEEDED` for reviews, `DONE` for produced work, `BLOCKED` when the agent could not proceed.
- Severities: `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`. Paths are relative to the repository root.
- `CHANGES NEEDED` must come with at least one finding line. A reply that breaks this is logged and shown as unreadable, never as a pass.
- Every review prompt lists the findings already known for the files in scope, with their ids. A reviewer that raises one of those issues again reuses its id, so a reworded finding is still the same finding.
- In a re-check, the prompt lists the open findings with their ids. The reviewer answers each one, either `- [RESOLVED] #7f3a9c2e1b` or the finding again with its id: `- [HIGH] #7f3a9c2e1b src/...`.
- The verifier answers each finding it was given with `- [CONFIRMED] #id`, `- [REJECTED] #id — reason` or `- [DOWNGRADED] #id MEDIUM — reason`.

## How work gets started

The app drafts requests; it does not send them. You start every agent run in Claude Code.

| Work | Started by | How |
| --- | --- | --- |
| A full review of a branch | You, in Claude Code | `/office:review` starts the reviewer of every required station in parallel |
| One agent | You, in Claude Code | Paste the request the app copied, or ask in your own words |
| Checks | You | The terminal, `/office:review`, or **Run checks** in the app |
| Overnight jobs | A schedule you set up | Build step 8 |
| Anything on the app's own initiative | Nothing | The app never starts agents |

## Review runs

A review counts toward a station only when Office knows its scope. The `/office:review` command gives it one. It makes the main session do this, in order:

1. Stop if the working tree has uncommitted changes, and offer an ad hoc run instead.
2. Work out the scope: `base` is the merge base of the branch and the app's base branch (from `.office.json`, default `main`), `head` is the current commit.
3. Run the checks: `office.mjs check tests`, and `check build` when one is set.
4. Ask `office.mjs status` which stations this branch requires (see the ship rule) and which files changed in `base..head`.
5. Start the reviewer of each required station in parallel. Each prompt begins with one line, `OFFICE-RUN: <run id> SCOPE: <base>..<head>`, followed by the file list and the known findings for those files: the open ones and the ones you decided as won't-fix or false positive, each with its id.
6. When a reviewer on a strict station returns `HIGH` or `CRITICAL` findings, start the verifier with those findings and their ids.

The hook reads that line from the prompt. It keeps the scope only if both ids are full commit ids and `head` equals the commit the hook reads from git itself; otherwise the run is logged as ad hoc.

- **Counted run:** has a valid scope. It can turn a station green.
- **Ad hoc run:** anything else, such as "ask security about this file". It is logged and its findings are tracked. A pass shows as "partial"; a failure counts in full.
- **Re-check:** `/office:review --recheck` uses the last reviewed commit as `base` and passes the open findings. It costs less than a full review and is how a station returns to green after fixes.

### The verifier

A second reviewer whose only job is to try to disprove serious findings before they reach you. It is read-only.

- A confirmed finding is marked "Confirmed" and sorts first.
- A rejected finding is marked "Disputed", with the verifier's reason, and sorts last. **It stays open until you decide it.** The verifier saves your attention; it never closes a finding or turns a station green on its own.
- A downgraded finding shows both severities.
- By default it runs for strict stations only, so it costs one extra run per failing Security or Privacy review.

## Checks

A check is a command whose exit code decides a station. No model is involved in the result.

- `.office.json` names them under `checks` (the full file is shown under the ship rule).
- `office.mjs check tests` appends a `start` event, runs the command in the current checkout, then appends an `end` event with the exit code, duration, commit, `dirty` flag and the last 200 lines of output as the report.
- A check can be started from the terminal, by `/office:review`, or by the **Run checks** button in the app.
- **Setting it up:** `office.mjs init` writes a starter `.office.json`. It proposes `npm test` when `package.json` has a test script, and writes only what you confirm. Office never guesses a command and runs it.
- **No command set:** the Tests station reads "No test command set", shows the line to add, and the branch is not ready. This is deliberate: an app with no tests must not look ready by default.
- **Opting out is explicit:** `"checks": {"tests": false}` takes Tests out of the required set, and the app page then says "Tests switched off".
- The Tests station reads the latest `tests` check. The QA agent still reviews test quality, and its findings are listed under the station, but its verdict does not decide the colour.

## The logging hook

`office-log.mjs` is a dependency-free Node script. It appends events and nothing else: it never reads its own log, so two hooks running at once can't interfere, and all pairing happens later in `core.mjs`. It always exits 0 and prints nothing.

### Events it handles

| Claude Code event | Matcher | What the hook appends |
| --- | --- | --- |
| `PreToolUse` | `Agent\|Task` | `start`: tool use id, agent, task description, run and scope if present |
| `PostToolUse` | `Agent\|Task` | Background agent: `launch`, linking the tool use id to the agent id, model and output file. Foreground agent: `end` with verdict, summary, findings, tokens and duration; saves the report |
| `SubagentStop` | (all) | `end` keyed by agent id, from the last assistant message in `agent_transcript_path` that holds a `VERDICT:` line (`last_assistant_message` only as a fallback); tokens summed from that transcript; saves the report. Ignored when `agent_type` is empty |

Pairing in `core.mjs`:

- A `launch` gives the agent id for a tool use id, and the `SubagentStop` `end` carries the same agent id. In Claude Code 2.1.332 every run is paired this way (see Capture results).
- A `start` and a foreground `end` share the tool use id, for versions that still return a foreground result.
- When both kinds of `end` arrive for one task, the first is kept and missing fields are filled from the second.
- An `end` that matches no `start` is not shown as a task. It is counted as "unmatched" in hook health.

### Git context

On every event the hook runs git with a 1.5-second timeout and records:

| Field | Source | Why |
| --- | --- | --- |
| `repo` | Parent of `git rev-parse --git-common-dir` | The main repository. A worktree session reports the same `repo` as the main checkout |
| `project` | Folder name of `repo` | Display label only; `repo` is the key |
| `worktree` | `rev-parse --show-toplevel`, when it differs from `repo` | To open files where the work happened |
| `branch` | `rev-parse --abbrev-ref HEAD` | `detached@<short sha>` when detached |
| `sha` | `rev-parse HEAD` | The commit at the time of the event |
| `dirty` | `status --porcelain` is not empty | The agent may have seen uncommitted work |

Outside a git repository these fields are left out.

### Parsing the report

- **Verdict:** the first `VERDICT:` line, tolerant of Markdown bold and of `FAIL` (read as `CHANGES NEEDED`). No such line means no verdict.
- **Summary:** the `SUMMARY:` line, else the first non-empty line; cut to 240 characters.
- **Findings:** every line matching `- [SEVERITY] [#id] path[:line] — text`. Dashes, colons, numbered bullets and backticks around the path are accepted. At most 60 per report.
- **Finding id:** the id the agent gave, else the first 10 hex characters of a hash of agent, file and the text with digits removed and whitespace collapsed. The line number is left out so the id survives edits above the finding.
- **Answers by id:** `RESOLVED`, `CONFIRMED`, `REJECTED` and `DOWNGRADED` lines are stored as `answers`, each with the finding id and the reason.

### Event schema

```json
{"v":2,"ts":"2026-12-12T19:02:49Z","session":"s1","phase":"end",
 "id":"toolu_01...","agentId":"a1b2c3","agent":"office:privacy-reviewer","dept":"privacy","model":"claude-opus-5-5",
 "repo":"/Users/nedim/REPO/zemin","project":"zemin",
 "worktree":"/Users/nedim/REPO/zemin/.claude/worktrees/renewal-1a2b",
 "branch":"feature/renewal","sha":"ad2034f3...","dirty":false,
 "run":"r-20261212-1902","scope":{"base":"9c1e77b0...","head":"ad2034f3..."},
 "task":"Member signup and health form",
 "verdict":"CHANGES NEEDED","summary":"Health notes stored without consent",
 "findings":[{"id":"7f3a9c2e1b","sev":"CRITICAL","file":"src/members/health.ts","line":22,"text":"..."}],
 "tokens":37000,"ms":260000,"report":"toolu_01....md"}
```

Each event is written with one append call. Reports are capped at 200 KB. Any exception goes to `hook-errors.log` with a timestamp and stack trace.

## Push gate

Without a gate, Office is a picture you can ignore. `office.mjs gate` is a git pre-push hook that applies the ship rule at the moment code leaves your Mac.

- **Install:** `office.mjs gate --install` in a repository writes `.git/hooks/pre-push`. If a pre-push hook or a custom hooks path already exists, it changes nothing and prints the one line to add.
- **What it checks:** each branch in the push, with the same `core.mjs` rule the app uses.
- **Finding Node:** git clients and some terminals don't load your shell's PATH, and a Node installed through nvm changes its path with every upgrade. The installed hook tries the Node recorded in `~/.claude/office/paths` first, then `node` on the PATH. If neither runs, it reports that it can't run and names both places it looked.
- **Modes,** set by `gate` in `.office.json`:
  - `warn` (default): prints the stations that aren't ready and lets the push through.
  - `block`: refuses the push and prints the same list. `git push --no-verify` remains your override.
  - `off`.
- **If it can't run** (no Node, unreadable log, broken `.office.json`), it says so in both modes, and `block` refuses the push. A gate that failed to run is not a pass.

## Release record

`office.mjs release <name>` saves what stood behind a release, so "what was checked when we shipped 1.4?" has an answer months later.

- **Contents:** time, repository, branch, commit, each station's state, the deciding task and report for each, and every finding left open or decided as won't-fix or false positive, with your notes.
- **Not ready:** the record is still written, marked "shipped with exceptions", and lists the stations that weren't ready. An honest record is worth more than a blocked command.
- **Kept:** reports named in a release record are never pruned.
- **Used for:** an audit trail you can export as Markdown for a customer, and the input the tech writer and marketing writer read to draft release notes.
- **Trigger:** by hand until "Ship" is defined (open decision 2); after that, the event that means ship writes the record.

## Pruning

Deleting old reports is the only destructive thing Office does, so it happens only when you run it.

- `office.mjs prune --older-than 180d` lists the reports it would remove and their total size, and removes nothing.
- Adding `--yes` removes them.
- It never touches the event log, your finding decisions, release records or any report a release record names.
- The app deletes nothing. Its Settings page shows the size of the reports folder and the prune command to copy.

## Delivery

Office ships as a second plugin, `office`, in this marketplace, next to `agent-discipline`.

- The plugin's `hooks.json` registers the hooks, so nothing edits `~/.claude/settings.json` and revision 1's installer is not needed.
- Agents are named `office:<agent>`. The roster lives in `roster.json`, because plugin agents can't carry their own hooks and the app shouldn't have to find the plugin folder.
- Hooks start through the same `run-node.sh` wrapper `agent-discipline` uses.
- The repo's rules apply: Node built-ins only, black-box tests, a version bump with every change.

## The Office app

The app is one self-contained HTML artifact that becomes a native Mac window through the artifact `desktop` capability. Everything it shows is computed from local files and `git`, with no network calls and no model calls.

### Runtime and permissions

- **Install:** the artifact declares the `desktop` capability; "Install as app" gives it its own window and Dock icon. In a browser it runs a preview with sample data.
- **Permissions:** `full-access` (file system, child processes) and `notifications`. The first file read waits for a click on **Allow access**.
- **Window:** hidden inset title bar, sidebar vibrancy on macOS, Dock badge with the number of reports that need you.

### Security rules

The window can run processes, and the text it shows comes from agents that quote repository files and, later, customer messages. So:

- Reports and findings are untrusted text. Markdown is rendered through an allow-list: no raw HTML, no scripts, no remote images, links only as editor links built by the app.
- An editor link is opened only when the resolved real path is inside the task's repository and the line is a whole number.
- Every process is started with an argument array, never a shell string. Git runs with `-C <repo>` and `--no-optional-locks`, so the app never takes a lock your own git command is waiting for.
- One exception: a check command is your own command line from `.office.json`, so it runs through a shell. The **Run checks** button shows the exact command before every run, marks it when it differs from the last run, and runs only on a click. The command is read from the checkout being run, so a branch from someone else can't change it unseen.
- Commit ids are checked against `^[0-9a-f]{7,40}$`; branch names are taken from git's own list.
- Notifications show the agent and verdict, not the summary.
- The app never deletes a file. Old reports are removed only by `office.mjs prune`.

### Data loading

| Source | How | How often |
| --- | --- | --- |
| Event log | Every month once at start, then only the bytes added to the current month; an incomplete last line waits for the next read | every 2.5 s |
| `roster.json` | Read when its modified time changes | every 30 s |
| git per repository | Branch tips, `merge-base --is-ancestor`, `diff --name-only` for `base..tip` and for `<reviewed head>..tip`, `worktree list` | on new tasks and every 30 s |
| Output file of a working background agent | Last 16 KB, only for tasks on screen | every 2.5 s |
| `releases/` | Read when the folder changes | every 30 s |
| `.office.json` per repository | Read when its modified time changes | every 30 s |
| `findings.json`, `ack.json`, `settings.json` | Read at start, written on change through a temporary file and rename | on change |

Git is always asked about `refs/heads/<branch>`, never `HEAD`, so the answer doesn't depend on which branch happens to be checked out.

The whole log is read, not a recent window, because a review stays valid until relevant commits land, however old it is. A branch reviewed two months ago with nothing changed since is still green. The CLI and the gate read the log the same way. The log is the only source of truth; there is no snapshot file that could disagree with it.

### Task model

Events are folded into tasks as described under pairing. A task still working after 2 hours becomes stale, shown as "No reply". A task's department comes from `roster.json`, or else from keywords in the agent's name, so agents from other plugins such as `agent-discipline:security-auditor` still land in Security.

### Stations

Each line has nine stations.

| Station | Decided by |
| --- | --- |
| Spec | Latest product task on any branch. Informational; can't be required until specs are tied to a branch |
| Architecture, Security, Privacy, Design, Docs | Latest review by that department on this branch |
| Tests | Latest `tests` check on this branch |
| Build | Latest `build` check if one is set; otherwise the branch has commits ahead of base |
| Ship | The ship rule |

**Which task decides.** The latest counted run for the station. A later ad hoc run replaces it only when its verdict is `CHANGES NEEDED` or `BLOCKED`: bad news always counts, good news needs a scope.

**State of a review station.** Rules are tried in order; the first match wins.

| # | State | Condition | Shown as | Ready? |
| --- | --- | --- | --- | --- |
| 1 | missing | No task, or only a stale one | Grey, "Not run" | No |
| 2 | running | Latest task still working | Blue spinner | No |
| 3 | unreadable | No verdict, or `CHANGES NEEDED` with no parsed findings | Amber, "Unreadable" | No |
| 4 | blocked | `BLOCKED` | Red, "Blocked" | No. Only a new run clears it |
| 5 | failing | `CHANGES NEEDED` with at least one open finding | Orange badge with the open count | No |
| 6 | claimed | `CHANGES NEEDED`, every finding decided, no passing re-check yet | Amber tick, "Fixed, not re-checked" | Only for stations not marked strict |
| 7 | partial | `PASS` or `DONE` from an ad hoc run | Amber, "Passed, scope unknown" | No |
| 8 | outdated | `PASS` or `DONE`, but relevant commits landed after the reviewed head, or that head is no longer part of the branch | Amber, "Outdated · N commits" | No |
| 9 | pass | `PASS` or `DONE` from a counted run, still current | Green tick | Yes |

- **Open finding:** one you haven't decided. A verifier's rejection marks it "Disputed" but does not decide it.
- **Relevant commits:** commits after the reviewed head that change a file matching the station's path rules (see the ship rule). A commit that touches only other files leaves the station green.
- **Rewritten history:** after a rebase or amend the reviewed head is no longer an ancestor of the branch, so the station is outdated.
- **A check station** (Tests, Build) has six states: not set (no command in `.office.json`, shown as "No test command set"), missing (a command is set but hasn't run), running, failing (exit code not 0), outdated (relevant commits after the checked commit, or the tree was dirty), pass.

### The ship rule

A branch is **ready to ship** when every station it requires is `pass`, or `claimed` where the station is not strict.

**Which stations a branch requires** depends on what it changes. Each station has path rules in `.office.json`:

```json
{
  "base": "main",
  "checks": {"tests": "npm test", "build": "npm run build"},
  "stations": {
    "tests":    ["src/**", "tests/**", "package.json"],
    "security": ["src/auth/**", "src/routes/**", "src/middleware/**"],
    "privacy":  ["src/members/**", "prisma/schema.prisma"],
    "docs":     ["src/**", "docs/**", "*.md"]
  },
  "strict": ["security", "privacy"],
  "gate": "warn"
}
```

- A station is required when `base..tip` changes at least one file matching its rules. A docs-only branch requires only Docs; a change to `src/auth/` requires Tests, Security and Docs.
- The same rules decide what outdates a station. A fix under `src/members/` outdates Privacy, Tests and Docs, and leaves Security green.
- **Without rules, the safe default applies.** Tests, Security and Privacy are required by any change outside `docs/` and `*.md`; Docs by any change. An app with no `.office.json` gets all four, and stays not ready until a test command is set or Tests is switched off (see Checks).
- **Stations in play:** Tests, Security, Privacy and Docs always, plus Architecture and Design once you give them rules.
- **A file no rule covers counts for every station in play.** A new folder is never silently unreviewed; you add a rule to narrow it.
- Strict by default: Security, Privacy. A strict station needs a passing re-check after fixes.

The box marker labelled with the branch sits on the first required station that isn't ready, and on Ship when all are. Clicking a station opens its latest report. If the station isn't ready, the click offers the request that would fix it: `/office:review`, or `/office:review --recheck` when findings are claimed fixed.

### Findings tracker

- Each finding has the id described under parsing. Your decision is stored under that id in `findings.json`: `fixed`, `wontfix` or `false-positive`, with the time and an optional note.
- A `wontfix` or `false-positive` decision carries over when a later report raises the same id on the same file, so settled findings don't come back. It is listed under **Show decided** as "Carried over" with the date of the decision.
- An id that comes back on a different file is treated as a new, open finding. A reviewer that reuses an id by mistake can't settle a new issue with an old decision.
- A `fixed` decision does not carry over. If a re-check raises the finding again, it is open again and marked "reopened".
- The app page lists open findings from the deciding task of each station: confirmed first, then by severity, disputed last with the verifier's reason. **Show decided** reveals the rest.

### Running checks

The app never starts agents, but a check costs no tokens, so the app can run one.

- **Run checks** on the app page runs `office.mjs check` for each check in `.office.json`, using the Node and plugin folder recorded in `~/.claude/office/paths`.
- The command runs with that Node's folder added to the PATH. A window doesn't load your shell's PATH, so without this `npm` would not be found.
- It runs in the checkout where the selected branch is checked out, main or worktree. If the branch isn't checked out anywhere, the button is disabled and says so.
- The station shows the spinner while the check runs, then the result, the same as a check started from the terminal.

### Live progress

A working background agent shows its last step instead of only "Working": the tool and its target, such as "Read src/routes/requests.ts", the number of steps so far and the elapsed time.

- The source is the output file recorded in the `launch` event. The app reads its tail; it never writes to it.
- Only tool names and paths are shown, not the agent's text, so nothing from a half-finished reply is displayed.
- Confirmed by the capture (question 7): the output file grows while the agent works, one JSON line per message, with its `tool_use` entries.

### Hook health

A panel in Settings, with a warning dot in the sidebar when something is wrong:

- time of the last event
- new lines in `hook-errors.log` since you last looked
- unmatched `end` events in the last 7 days
- tasks paired by fallback instead of by id

### Views

- **Factory:** four widgets (apps ready to ship, open findings with the high and critical count, agents working, today's tasks and cost), one production line per app, then the Needs you, Working now and Recent lists.
- **App page:** the line for the selected branch, the ship checklist with the stations this branch requires and why, open findings, **Run checks**, **Copy review request**, a branch switcher, the releases, the task history.
- **Department page:** each agent with its model, last result, scorecard and a **Copy request** button.
- **Inspector:** a sheet with status, project, branch, scope, time, tokens, the live step while working, the findings with their decisions and the verifier's answers, and the full report.

Sidebar, alerts, editor choice and visual design are as in revision 1. Status is always an icon plus a word, never colour alone.

## Cost and value

| Part | Token cost |
| --- | --- |
| Agent descriptions in every session | About 50–80 each |
| An agent run | Its own context and output, plus the report returned into the main session |
| A verifier run | One extra run for each strict review that returns `HIGH` or `CRITICAL` findings |
| Hook, guard, CLI, checks, gate, release record, app, git | None |

Two numbers per agent, shown on its department page:

- **Cost:** tokens priced by the model recorded for each run, so an Opus run and a Haiku run aren't counted alike.
- **Value:** findings raised, how the verifier answered them, and how you decided them: fixed, won't fix, false positive. An agent whose findings are mostly false positives isn't earning its model.

Path rules are the main cost control: a branch pays only for the reviewers its changes require, and a fix commit re-runs only the stations it touches.

## To confirm with captured payloads

Confirmed in the installed Claude Code (2.1.332): `SubagentStop` carries `agent_id`, `agent_type`, `agent_transcript_path` and an optional `last_assistant_message`; a background launch result carries `agentId` and `resolvedModel` and no token totals.

Still to confirm by capturing real hook input:

1. `PostToolUse` receives the background launch result in `tool_response` in the same shape as above.
2. A foreground `PostToolUse` result carries `agentId`, `totalTokens` and `totalDurationMs`.
3. The agent transcript holds per-message usage that can be summed for background runs.
4. `agent_type` is present on Edit and Write calls made inside a subagent, and reads `office:<agent>` for plugin agents.
5. The Agent prompt reaches `PreToolUse` unshortened, so the `OFFICE-RUN` line can be read.
6. The artifact `desktop` capability allows reading files, running git and opening editor links on this Mac.
7. A background agent's output file can be read while the agent is still working, and its tool calls can be picked out of it.

If 1 or 2 fail, pairing falls back to "oldest open task of the same agent type in the session", and every task paired that way is marked in the app. If 7 fails, live progress is dropped and nothing else changes.

### Capture results (2026-12-14)

Seven agent runs, 29 payloads, Claude Code 2.1.332; report and payloads in `tests/fixtures/office/`, with the home folder and username replaced by `USER`.

**Every Agent call runs in the background in this version**, including ones asked to run in the foreground. The Agent tool's input has no `run_in_background`; the launch result says `tool_response.isAsync: true`. The first capture keyed on the input flag, so its answers to 1, 2 and 7 were wrong. The capture hook and `analyze.mjs` now key on `isAsync`, and the answers below are read from the payloads.

1. **Yes.** `PostToolUse` gets `{isAsync, status, agentId, description, resolvedModel, prompt, outputFile, canReadOutputFile, canContinueAgent}`, with no token totals. Detect a background run by `tool_response.isAsync`.
2. **Doesn't apply.** No run returned a foreground result, because none ran in the foreground. Results arrive only through `SubagentStop`, and all 7 launches paired with their `SubagentStop` by agent id, so no fallback pairing was needed. The foreground path stays in the hook for other versions, but nothing depends on it.
3. **Yes.** 33 of 236 transcript lines carry `usage`, and they can be summed.
4. **Yes.** `agent_id` and `agent_type: office:probe-writer` are present on the agent's own Write and Edit.
5. **Yes.** The prompt arrived unshortened (5,025 characters, the same as `probe-prompt.txt` apart from its trailing newline).
7. **Yes.** The path is in `tool_response.outputFile`. A re-run with the fixed watcher copied the file 23 times while it grew; the last copy had 234 lines, 233 of them JSON, with 63 `tool_use` entries. Live progress stays.

Also seen:

- **12 `SubagentStop` events for 7 launches.** The other 5 have an empty `agent_type` and no launch; they belong to Claude Code's own agents. The hook ignores a `SubagentStop` with no matching launch.
- **`last_assistant_message` was missing on all 7 Office stops.** The `VERDICT:` line was in the agent's transcript every time, so the result is read from `agent_transcript_path`, never from `last_assistant_message`.
- **An Edit with no `agent_type`** came from the main session; the guard lets it through, as designed.
- **`SubagentStop` carries `background_tasks`**, the list of agents still running with their id, type and description. It can confirm which tasks are working without any other tracking.

## Build order

Each step has a test for done. Don't start the next until it passes.

1. **Capture.** A temporary hook that saves its input for the four events to `~/.claude/office/captured/`. Run one foreground agent, one background agent, two background agents at once, and one agent that edits a file; copy a background agent's output file while it is still working. *Done when* questions 1–5 and 7 above are answered, and the temporary hook is removed.
2. **Hook, core and CLI.** Build `plugins/office/` with the captured payloads as test fixtures. `core.mjs` includes the path rules from the start, because they decide both "required" and "outdated". `office.mjs status` prints the station table for the current branch. *Done when* the tests pass, two overlapping background runs pair correctly, a worktree session logs under the right app, an app with no `.office.json` shows Tests as "No test command set", and a review from three months back still decides its station.
3. **Five agents, checks and `/office:review`.** Take one real branch from "Not run" to ready using only the terminal. *Done when* the printed status matches what you'd say by hand after each step, including after a fix commit and a re-check, and a docs-only branch asks for Docs alone.
4. **Verifier.** Add step 6 of the review command. *Done when* a deliberately wrong `HIGH` finding comes back "Disputed" and still counts as open.
5. **Push gate and release record.** `office.mjs gate` in warn mode on one app, then `office.mjs release`. *Done when* a push of an unready branch prints the right stations, a broken `.office.json` is reported rather than passed, a push from a git client that doesn't load your shell's PATH still runs the gate, and a release record lists the same states `status` printed.
6. **The app.** Over the same `core.mjs`, with **Run checks** and live progress. Answer question 6 first with a ten-line test artifact. *Done when* the app and `office.mjs status` agree on every station for two apps.
7. **Second wave of agents.** Product, Design, DevOps, then the scorecard.
8. **Overnight queue.** Low-risk jobs (tests, docs, changelogs) on a schedule. Each job runs in its own worktree, never pushes, and leaves a branch for you to review in the morning.
9. **Customer loop.** Customer messages become issues and specs. Customer text is untrusted input: agents that read it may write only under `docs/`, and nothing they produce ships without your approval.

## Open decisions

1. **Plugin or installer.** This revision assumes a plugin. If Office should install without the plugin system, revision 1's installer returns with two changes: timestamped backups written only when the file will change, and a write through a temporary file.
2. **What "Ship" means.** A merge to the base branch, a release tag or a deploy. Until this is set, the release record is written by hand and the gate judges the branch being pushed, whatever its target.
3. **Reuse of `agent-discipline` agents.** Its security auditor, design critic and verifier overlap with Office's reviewers. Either Office's stations accept them and the verifier is `agent-discipline:audit-verifier`, or Office keeps its own copies and the two stay separate.

## Decided

- **The app never starts agents (Dec 12, 2026).** It copies the request and you send it in Claude Code. A **Run review** button was considered and turned down: it would spend tokens on a click and run without you watching. The app may still run checks, which cost no tokens.

## End goal

A one-person software company: you decide what to build and approve what ships, and the factory does the reviewing, testing, documenting and selling around each app.

- **Every app gets the same discipline.** Civic OS, Masadan, Zemin, Kentimde and whatever comes next pass through the same stations before a release.
- **Every app shows its state at a glance, and the state is true.** Green means reviewed at this commit, not reviewed once.
- **Selling is part of the line.** Specs feed marketing pages, sales one-pagers and help articles, in Turkish and English. This needs stations for the phase 3 departments, which this plan doesn't define yet.
- **Agent cost and value are visible.** Cost per agent, app and week, next to how many of its findings held up.
