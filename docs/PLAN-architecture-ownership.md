# Dev-kit plan: architecture ownership tools

## The future state

Every project, old or new, describes its architecture in files the agent-discipline plugin already reads: `docs/DECISIONS.md` for decisions, the dependency-cruiser config for boundaries, and CLAUDE.md for the map. A small `.devkit/config.json` adds only what those files can't say: what is off-limits without you. The plugin enforces it in hooks, and the CI gate enforces it again on every pull request. Agents implement freely inside those lines. When they reach a decision point, they stop and ask, or queue it so you can review it. You review decisions, not every line of code, and you can explain why each project is shaped the way it is.

## Already built

Several parts of the original plan exist under other names. They get extended, not rebuilt.

| Plan item | Existing piece | What's left |
|---|---|---|
| `/devkit-init` | `bootstrap` skill | Create `.devkit/config.json` |
| Shared logic | `scripts/checks.mjs`, `scripts/session.mjs`, `skills/audit/lib/` | Config reading, trigger matching, diff reading |
| Quality hook | `post-edit.mjs` (ESLint), `stop-check.mjs` (typecheck, boundary check) | Nothing |
| Session baseline | ADR-005: Stop reports only problems that are new this session | A committed baseline that lasts across sessions |
| ADR skill | `decision` skill | An options-and-tradeoffs step and the `Approves` field |
| Reviewer subagent | `code-reviewer` agent | A check for trigger changes |
| CI gate | `collect.mjs` and `skills/audit/lib/`, copied into projects | A trigger check |
| Codebase map | `bootstrap` Explore step, audit maintainability auditor | Drafting ADRs from what's found |

## Design rules

1. **One home per fact.** ADRs stay in `docs/DECISIONS.md` and boundaries stay in the dependency-cruiser config. `.devkit/config.json` never copies them. It holds only protected paths, triggers and the baseline location.
2. **Judge the diff, not the tool call.** An agent can change `package.json` with `npm install` or create a migration with drizzle-kit, and neither goes through Edit or Write. The edit hook catches what it can early. The Stop hook and the CI gate judge what actually changed.
3. **Approvals are specific and explicit.** An ADR approves named changes, not a whole trigger. `Approves: dependency:zod` approves adding zod, not every future dependency, and `Approves: migration:db/migrations/0012_add_wards.sql` approves one migration. The hook only reads exact entries and never guesses whether an ADR is close enough.
4. **The agent can't approve itself.** `docs/DECISIONS.md`, `.devkit/` and `.claude/guards-off` are protected by default. Changing them asks you, or is queued when no one is watching. Otherwise an agent could write its own ADR, delete a trigger or switch the guards off with one command.
5. **Unattended runs queue instead of asking.** A hook can't tell reliably that it's running headless, so the overnight runner sets `DEVKIT_UNATTENDED=1`. The `bypassPermissions` and `dontAsk` modes count as unattended too, because the docs don't promise that an `ask` reaches anyone there. With it set, a trigger denies the change, queues it and tells the agent to continue elsewhere. Without it, the trigger asks you.
6. **Broken is not clean.** If the config can't be read, git can't be read or a check can't run, the hook says so. It never treats that as "no triggers".

## Phase 0 – Foundation

**ADR: blocking hooks.** Until now every hook only warns (ADR-004). This ADR allows triggers to block, limits blocking to configured triggers and protected paths, and records the design rules above.

**Project config.** `.devkit/config.json` lists:

- protected paths, as project-relative globs (the defaults from rule 4 are always included)
- triggers, each with a name, the paths it covers and the change kinds it reacts to: an added dependency, a new migration file, a new top-level folder
- where the committed baseline lives (default `.devkit/baseline.json`)

The stack is detected each run, and layers come from the dependency-cruiser config, so this file never has to be kept in sync with them.

**Bootstrap gains the config step.** `bootstrap` creates `.devkit/config.json` with default triggers for the detected stack (dependency manifests and lockfiles, migrations folder, auth code). It also adds a short CLAUDE.md section that explains triggers, the queue and the `Approves` field. `doctor` reports whether the config is read, which triggers are active, and whether `guards-off` is set.

**Shared logic.** Config reading, trigger matching and diff reading go in `skills/audit/lib/`, so the hooks and the CI gate share one implementation. `lib/` can't import from the rest of the plugin, so the code that lives there has to work on its own.

## Phase 1 – Guardrails

**Session start point.** A new SessionStart hook records `HEAD` and the paths that are already modified. Stop compares against that point, so it sees commits the agent made during the session and ignores your own uncommitted work. Today Stop exits early when the session made no edits. The trigger check must run even then, because a session that only ran `npm install` made no edits.

**Stop-and-ask hook.** This runs in three places:

- *Before an edit:* if the target path matches a protected path or a trigger, and no ADR approves the change, it returns `ask`. With `DEVKIT_UNATTENDED=1` it returns `deny`, writes a queue entry and tells the agent to continue elsewhere.
- *At Stop:* it compares the changes since the session start point with the triggers, which catches anything done through Bash. An unapproved change blocks Stop with a request to revert it or queue it. Unattended, it queues the change and lets Stop finish. Blocks count toward the existing `MAX_BLOCKS` limit, so the agent can't loop forever.
- *In CI:* the gate fails a pull request that contains a trigger change with neither an approving ADR nor a queue entry you resolved. This is the check that holds when hooks don't run, such as in a session without the plugin or after `guards-off`.

**Review queue.** Each queued item is one file in `.devkit/queue/`, committed with the branch. One file per item means parallel branches never conflict, and the items show up in the pull request where you review them. An item records the trigger, the files and the time. The agent's reason is added with the decision log (PR 3), because a hook can't see it. You resolve it by writing the approving ADR, or by rejecting it and asking for a revert.

**Decision log.** At Stop, the hook writes decision-type changes to `.devkit/decisions/`, one file per session, so branches don't conflict. It logs changes that are worth knowing about but don't need approval: a new internal module, a new folder below the top level, a changed public interface. Each kind is matched by a concrete rule, and anything vaguer is left out. A hook can't see the agent's reasoning, so if a new entry has no reason, Stop blocks once and asks the agent to add one. Your nightly engineering report adds a "decisions made today" section from these files.

**Quality hook.** Already built. Nothing to do.

## Phase 2 – Existing projects

**Committed baseline.** A `baseline` command snapshots every current type, lint and boundary violation into `.devkit/baseline.json`. Checks then fail only on problems that aren't in it, in hooks and in CI. Each entry is the file, the rule and the message, with no line numbers. Today's session keys strip line numbers only from TypeScript errors, and other output is compared line by line. That's fine for a single session but breaks across commits, so the baseline needs its own normalisation for each tool. ESLint should run with `--format json` for this.

**Ratchet rule.** When the agent touches a file, the file's violation count can't go up. A file that drops below its baseline count gets its baseline lowered in the same commit. The codebase improves only where work is already happening.

**Map to ADRs.** This extends bootstrap's Explore step. It maps modules, data flow, dominant patterns and inconsistencies, then drafts ADRs for decisions already in the code, marked `status: draft`. Draft ADRs approve nothing. You correct them, and they become accepted ADRs in `docs/DECISIONS.md`. It reuses the audit's maintainability findings rather than running a second analysis.

## Phase 3 – Decision support

**Options step in the `decision` skill.** When a decision is needed, the agent researches two or three options with their tradeoffs. You choose one, and the agent writes the ADR with an `Approves` field for the specific change. `DECISIONS.md` is protected, so writing the ADR goes through your approval too.

**Reviewer subagent.** `code-reviewer` already reviews diffs with a fresh context against DECISIONS.md and the boundaries. Its only addition is flagging changes that should have hit a trigger, which shows where the config is missing a trigger.

**Schema reviewer.** A new read-only agent explains every database migration in plain words before you merge it: what changes, what could break, and whether it can be reversed. A hook can't start an agent, so the migrations trigger's message tells Claude to run it, and `checkpoint` runs it when the diff contains a migration.

## Phase 4 – Learning loop

**`/explain-back`.** After a feature lands, the agent quizzes you on how it works and why it's built that way, using the spec and the ADRs it touched. Any gap in your answers shows you where you've lost ownership.

**Hand-written slice.** The `spec` skill marks one vertical slice per project, from route to database, as yours to write. The agent reviews it but doesn't write it.

## Rollout

1. **PR 1:** the blocking-hooks ADR, the config, the session start point, and the stop-and-ask hook with the queue. Pilot it on Civic OS with the migrations trigger (`packages/domain/drizzle/`) and the dependency trigger.
2. **PR 2:** the CI trigger check, so the rule holds even when hooks don't run.
3. **PR 3:** the decision log, once a week of queue use shows which signals are noise.
4. **PR 4:** the committed baseline and ratchet, shaped by Civic OS's existing violations.
5. Bring Zemin and Masadan in. Anything that turns out to be project-specific moves out of the plugin and into their config files.
6. Phases 3 and 4 once the guardrails are stable in daily use.

Each PR follows the repo rules: black-box tests with fake tools, a `version` bump in `plugin.json` with a matching `KIT_VERSION`, and an ADR for any behavior change.

## Signs it's working

- You can explain every entry in the decision log.
- CI has never merged a trigger change without an approving ADR.
- The count of new violations stays at zero, and the committed baseline shrinks over time.
- Your morning reviews have fewer surprise dependencies and patterns.
- The explain-back sessions get easier over time.
