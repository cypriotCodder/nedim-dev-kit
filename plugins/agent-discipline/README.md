# agent-discipline

Install this plugin once, and every project you open gets the same workflow: spec-first slices, a decision log, guardrail hooks, a non-generic design system and scored project audits. Installation is covered in the [repo README](../../README.md).

## Use

| When | Run |
|---|---|
| New or existing repo, once | `/agent-discipline:bootstrap` |
| Project has a UI, once | `/agent-discipline:design-system` |
| Every feature | `/agent-discipline:spec <idea>` → it builds slice by slice |
| End of every slice | `/agent-discipline:checkpoint` |
| After UI changes | `/agent-discipline:ui-review /route` |
| Made a tech choice | `/agent-discipline:decision <topic>` |
| Health-check an existing project | `/agent-discipline:audit` (or `quick`, `security`, `--since-last`) |
| Fix what the audit found | `/agent-discipline:fix-findings batch-0` |
| Check which guards really work | `/agent-discipline:doctor` |

Daily loop: **spec → slice → checkpoint → /clear → next slice.**
Monthly (or before a release): **audit → fix-findings batch-0 → audit --since-last.**

## Audits
`/agent-discipline:audit` never edits code. It works in four steps:
1. **Collects evidence with real tools** (`collect.mjs`): typecheck, ESLint, circular deps and boundaries, knip (dead code and unused deps), jscpd (duplication), npm audit and outdated packages, a built-in secret and risky-pattern scan, churn hotspots, and tests when asked. It also uses semgrep, gitleaks and osv-scanner if they're installed (`brew install semgrep gitleaks`).
2. **Maps the system**: entry points, trust boundaries and critical flows.
3. **Runs 5 specialist auditors in parallel**: security, reliability, performance, maintainability and reuse, and tooling (which includes your CLAUDE.md, agents and skills). Your project's own agents, such as a `security-review` agent, run alongside them.
4. **Verifies, scores and tracks.** A skeptical verifier tries to disprove every critical, high and medium finding. The model picks one anchor score per category from `rubric.md`, and `score.mjs` computes everything else: hard caps, weights, stable finding ids and the comparison with the last audit. Outputs go to `docs/audits/<date>.md`, `latest.json`, `history.csv` and `backlog.md`, and the next audit shows what was fixed, what's gone without a recorded fix, what's new, what was promoted from the appendix and what's still open.

Only a full audit replaces `latest.json` and `history.csv`. `quick`, single-category and `--since-last` runs write a dated report and leave the baseline alone. The audit doesn't commit until you say so.

CI gate: `node scripts/audit/collect.mjs . --gate` fails on type errors, high/critical vulnerable deps (from the package manager's audit or osv-scanner), leaked keys, secrets in git history, a tracked `.env` or `.env.local` (or another `.env.*` file holding a secret), failing tests, or any of those checks failing to finish. It also fails when there are dependencies nothing could audit (no lockfile, or a `bun.lock` or `Cargo.lock` without osv-scanner), and when gitleaks isn't installed in CI. A pass lists what it didn't assess, such as the dependency audit under `--offline`. The workflow template is in `skills/audit/templates/audit-ci.yml`, and it checks gitleaks against a pinned checksum. To give every tool less time than its default, set `AGENT_DISCIPLINE_TOOL_TIMEOUT_MS` to a number of milliseconds above 0. Any other value is ignored, with a warning. `CI=false` and `CI=0` don't count as CI.

To accept a secret finding, such as a fake key in a fixture, commit an `.audit-exceptions.json`. Each entry needs a reason and an expiry date at most a year ahead, and an entry the gate can't read fails it. `path` is relative to the project, and must name a folder or file. A folder such as `tests/fixtures` covers the files under it. `**/*.ts` or `**/.env*` matches every file of a kind wherever it is, so it's refused. Entries that match nothing are printed.

```json
{ "exceptions": [
  { "rule": "provider-key", "path": "tests/fixtures/**", "reason": "Example key from the AWS docs", "expires": "2027-06-30" }
] }
```

`rule` is `provider-key`, `hardcoded-secret` or `env-file`. To accept an audit finding as a known risk, add the same kind of entry to a `risks` list in that file, with `rule` taken from `skills/audit/rules.json`. It stays in the report and stops counting toward scores until it expires. A critical can't be accepted.

Project tests only run with `--tests`, `--gate` or in CI, because a local run can touch a real dev database.

## What runs automatically (hooks)
- **After every file edit:** ESLint on that file, and the design guard on new UI code if `DESIGN.md` exists. Problems are sent back to Claude to fix.
- **Before the first edit of a session:** a typecheck and boundary check, to record which problems already exist. This can make that first edit slow on a large project.
- **Before Claude says "done":** a typecheck if this session edited `.ts` files or a `tsconfig`, and a boundary check if it edited code and the project has a `.dependency-cruiser` config. New problems send Claude back, up to three times. After that you get a warning listing what's still broken.
- Problems that were there before the session don't block Claude. You get a one-line note instead.
- If a tool crashes, times out or isn't installed, you get a warning. Claude isn't sent to fix it, and it doesn't count as a pass.
- Edits made through Bash, such as `sed` or a code generator, aren't tracked by the typecheck and boundary check. If a turn only made edits that way, those checks don't run. The stop-and-ask check below does see them.
- The hooks do nothing in projects without Node, ESLint, tsconfig, a dependency-cruiser config or DESIGN.md.
- The hooks and scripts need a POSIX shell. They're tested on macOS and Linux, not on Windows.
- To turn them off for one project, run `mkdir -p .claude && touch .claude/guards-off`.

### Stop-and-ask (projects with `.devkit/config.json`)
- `.devkit/config.json` lists triggers: changes that need your approval, such as a new dependency, a new migration, a change to auth code or a new top-level folder. `/agent-discipline:bootstrap` creates it. `docs/DECISIONS.md`, `.devkit/` and `.claude/guards-off` are always protected.
- **Before an edit** that hits a trigger, you're asked. To approve a change for good, list its key on an accepted ADR's `**Approves:**` line, such as `**Approves:** dependency:zod`. An ADR can't approve edits to the protected files.
- **When a session starts,** the plugin records the commit and the files that were already changed. **Before "done",** it compares against that, so changes made through Bash and commits made during the session are caught too, and your own uncommitted work isn't. Each unapproved change sends Claude back once to ask you or revert it. If it's still there at the next stop, it's queued.
- **Nobody watching:** set `DEVKIT_UNATTENDED=1` for overnight runs. The `bypassPermissions` and `dontAsk` modes count as unattended too. Changes that need approval are then denied and written to `.devkit/queue/`, one file each, to review in the morning or in the pull request.
- In `auto` mode a classifier may answer the prompt, so Stop asks about the change again.
- `.claude/guards-off` only turns the hooks off if it existed when the session started.
- A dependency trigger has three keys, so approving a package doesn't approve redirecting it: `dependency:zod` (added), `dependency-source:zod@github:org/zod` (a version that isn't a semver range or tag) and `dependency-override:zod@1.2.3` (an override). Lockfiles aren't read, and the bootstrap template protects `.npmrc`, `.yarnrc.yml` and `.pnpmfile.cjs`.
- Deleting or breaking the config, or changing DECISIONS.md through Bash, changes nothing for the session: the rules and approvals from the session start still apply, and the change is reported. So are changes to git's own setup that can hide files (filters, fsmonitor, `info/exclude`, `info/attributes`), new `assume-unchanged`/`skip-worktree` flags, new ignore rules that hide something, and any change to `.devkit/queue/` the hooks didn't make.
- A pull, merge or branch switch during a session shows up as the session's changes. Claude is told to tell you rather than revert them.
- These are local hooks, and Claude runs commands as your user, so they catch mistakes and the routes around them found so far, not a determined agent. When they can't check, they say so. The CI check is what enforces the rules. ADR-023 lists the known gaps.
- `/agent-discipline:doctor` shows the triggers in use, and whether the config or git is broken.

### Design guard exceptions
- To silence it on one line, add a comment containing `design-guard-ignore`. The audit counts these.
- To allow a rule across the project, add a comment to `DESIGN.md`: `<!-- design-guard: allow gradient, inter -->`.
- The rules are `hex`, `color-function`, `arbitrary-value`, `palette`, `gradient`, `soft-card`, `inter`, `emoji`, `animation` and `transition-all`.

## What's inside
```
plugins/agent-discipline/
  skills/bootstrap/       CLAUDE.md, DECISIONS.md, spec and dependency-cruiser templates
  skills/spec/            spec-first, sliced feature building
  skills/checkpoint/      checks, independent review, doc sync, commit
  skills/decision/        ADR log
  skills/design-system/   direction → DESIGN.md → tokens → primitives; banned-defaults list; motion tokens
  skills/ui-review/       Playwright screenshot loop (screenshot.mjs)
  skills/audit/           collect.mjs, score.mjs, rules.json, rubric.md, report template, CI template
  skills/fix-findings/    test-first fixes, batch by batch
  skills/doctor/          runs each guard and reports active, off, broken or outdated
  agents/code-reviewer    reviews diffs against your rules without seeing the chat
  agents/*-auditor        security, reliability, performance, maintainability, tooling
  agents/audit-verifier   tries to disprove findings before they reach the report
  agents/design-critic    reviews screenshots against DESIGN.md without seeing the code
  hooks/ + scripts/       session start point; pre-edit stop-and-ask and baseline; post-edit lint and design guard; stop-time typecheck, boundary check and stop-and-ask
```

## Make it yours
Edit the templates as you learn. When an agent makes the same mistake twice, add a line to the relevant template or to `banned.md`, bump the version, and push. Every project picks it up.
