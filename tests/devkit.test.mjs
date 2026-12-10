// Stop-and-ask (ADR-023): .devkit/config.json triggers, ADR approvals, the review queue, and the
// session start point that lets Stop see changes made through Bash and commits.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { PLUGIN, decisionOf, sessionDir, edit, gitCommitAll, gitInit, preTool, project, sessionStart, stop, write } from "./helpers.mjs";

const CONFIG = {
  triggers: [
    { name: "dependency", kind: "dependency" },
    { name: "migration", kind: "new-file", paths: ["db/migrations/**"] },
    { name: "auth", kind: "change", paths: ["src/auth"] },
    { name: "top-level", kind: "top-level-folder" },
  ],
};
const pkg = (deps) => JSON.stringify({ name: "app", dependencies: { react: "^19.0.0", ...deps } }, null, 2) + "\n";
const PKG = pkg({});
const withDep = (...names) => pkg(Object.fromEntries(names.map((n) => [n, "^1.0.0"])));
const adr = (status, approves) =>
  `# Architecture decisions\n\n## ADR-001: Something  (2026-12-01, status: ${status})\n\n**Decision:** x\n**Approves:** ${approves}\n`;
const UNATTENDED = { DEVKIT_UNATTENDED: "1" };

function devkitProject({ config = JSON.stringify(CONFIG), decisions = "# Architecture decisions\n", files = {} } = {}) {
  const root = gitInit(project({
    ".devkit/config.json": config,
    "docs/DECISIONS.md": decisions,
    "package.json": PKG,
    "src/index.ts": "export {};\n",
    "src/auth/session.ts": "export {};\n",
    "db/migrations/0001_init.sql": "create table a();\n",
    ...files,
  }));
  gitCommitAll(root);
  return root;
}

function started(options) {
  const root = devkitProject(options);
  assert.equal(sessionStart(root).code, 0);
  return root;
}

const queue = (root) => {
  const dir = join(root, ".devkit", "queue");
  let names = [];
  try { names = readdirSync(dir); } catch {}
  return names.map((n) => JSON.parse(readFileSync(join(dir, n), "utf8")));
};
const queuedKeys = (root) => queue(root).map((e) => e.key).sort();
const writeTool = (root, path, content, options) => preTool(root, "Write", { file_path: path, content }, options);

describe("stop-and-ask: before an edit", () => {
  test("does nothing in a project without .devkit/config.json", () => {
    const root = gitInit(project({ "package.json": PKG }));
    gitCommitAll(root);
    sessionStart(root);
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"))), null);
  });

  test("asks before a dependency is added, naming its key", () => {
    const root = started();
    const r = writeTool(root, "package.json", withDep("zod"));
    assert.equal(decisionOf(r), "ask");
    assert.match(r.stdout, /dependency:zod/);
  });

  test("works out what an Edit would write", () => {
    const root = started();
    const r = preTool(root, "Edit", { file_path: "package.json", old_string: `"react": "^19.0.0"`, new_string: `"react": "^19.0.0",\n    "zod": "^3.0.0"` });
    assert.equal(decisionOf(r), "ask");
    assert.match(r.stdout, /dependency:zod/);
  });

  test("a version change of an existing dependency isn't a new dependency", () => {
    const root = started();
    assert.equal(decisionOf(preTool(root, "Edit", { file_path: "package.json", old_string: "^19.0.0", new_string: "^19.1.0" })), null);
  });

  test("an accepted ADR approves exactly the keys it lists", () => {
    const root = started({ decisions: adr("accepted", "dependency:zod, `migration:db/migrations/0002_wards.sql`") });
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"))), null);
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod", "lodash"))), "ask");
    assert.equal(decisionOf(writeTool(root, "db/migrations/0002_wards.sql", "x")), null);
    assert.equal(decisionOf(writeTool(root, "db/migrations/0003_more.sql", "x")), "ask");
  });

  test("a draft ADR approves nothing", () => {
    const root = started({ decisions: adr("draft", "dependency:zod") });
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"))), "ask");
  });

  test("new-file triggers ask for new files only", () => {
    const root = started();
    assert.equal(decisionOf(writeTool(root, "db/migrations/0002_wards.sql", "x")), "ask");
    assert.equal(decisionOf(writeTool(root, "db/migrations/0001_init.sql", "x")), null);
  });

  test("a path without wildcards covers its folder", () => {
    const root = started();
    assert.equal(decisionOf(writeTool(root, "src/auth/session.ts", "x")), "ask");
    assert.equal(decisionOf(writeTool(root, "src/index.ts", "x")), null);
  });

  test("asks before a new top-level folder is created", () => {
    const root = started();
    assert.equal(decisionOf(writeTool(root, "scripts/seed.ts", "x")), "ask");
    assert.equal(decisionOf(writeTool(root, "src/new.ts", "x")), null);
  });

  test("the rule files are protected, and no ADR can approve editing them", () => {
    const root = started({ decisions: adr("accepted", "protected:docs/DECISIONS.md protected:.devkit/config.json") });
    for (const path of ["docs/DECISIONS.md", ".devkit/config.json", ".claude/guards-off"]) {
      assert.equal(decisionOf(writeTool(root, path, "x")), "ask", path);
    }
  });

  test("unattended, it denies and queues the change once", () => {
    const root = started();
    const r = writeTool(root, "package.json", withDep("zod"), { env: UNATTENDED });
    assert.equal(decisionOf(r), "deny");
    writeTool(root, "package.json", withDep("zod"), { env: UNATTENDED });
    assert.deepEqual(queuedKeys(root), ["dependency:zod"]);
    assert.deepEqual(queue(root)[0].files, ["package.json"]);
  });

  test("bypassPermissions and dontAsk count as unattended", () => {
    for (const mode of ["bypassPermissions", "dontAsk"]) {
      const root = started();
      assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"), { mode })), "deny", mode);
    }
  });

  test("a broken config warns instead of passing silently", () => {
    for (const config of ["{", JSON.stringify({ triggers: [{ name: "x", kind: "nope" }] }), JSON.stringify({ protected: ["../etc"] })]) {
      const root = started({ config });
      const r = writeTool(root, "package.json", withDep("zod"));
      assert.equal(decisionOf(r), null);
      assert.match(JSON.parse(r.stdout).systemMessage, /\.devkit\/config\.json/, config);
    }
  });
});

describe("stop-and-ask: at Stop", () => {
  test("a dependency added through Bash sends Claude back once, then is queued", () => {
    const root = started();
    write(root, "package.json", withDep("zod")); // no edit hooks ran
    const first = stop(root);
    assert.equal(first.code, 2);
    assert.match(first.stderr, /dependency:zod/);
    const second = stop(root, { active: true });
    assert.equal(second.code, 0);
    assert.deepEqual(queuedKeys(root), ["dependency:zod"]);
    assert.match(second.stdout, /queued 1 change/);
    assert.equal(stop(root).code, 0);
    assert.equal(queue(root).length, 1);
  });

  test("unattended, it queues without sending Claude back", () => {
    const root = started();
    write(root, "db/migrations/0002_wards.sql", "x");
    assert.equal(stop(root, { env: UNATTENDED }).code, 0);
    assert.deepEqual(queuedKeys(root), ["migration:db/migrations/0002_wards.sql"]);
  });

  test("a change the user approved at the prompt isn't asked about again", () => {
    const root = started();
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"), { mode: "default" })), "ask");
    edit(root, "package.json", withDep("zod"));
    assert.equal(stop(root).code, 0);
    assert.deepEqual(queuedKeys(root), []);
  });

  test("in auto mode the prompt may not reach the user, so Stop asks again", () => {
    const root = started();
    writeTool(root, "package.json", withDep("zod"), { mode: "auto" });
    edit(root, "package.json", withDep("zod"));
    assert.equal(stop(root).code, 2);
  });

  test("a later change through Bash is still caught after an approved edit", () => {
    const root = started();
    writeTool(root, "package.json", withDep("zod"), { mode: "default" });
    edit(root, "package.json", withDep("zod"));
    write(root, "package.json", withDep("zod", "lodash"));
    const r = stop(root);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /dependency:lodash/);
    assert.doesNotMatch(r.stderr, /dependency:zod/);
  });

  test("changes committed during the session count", () => {
    const root = started();
    write(root, "db/migrations/0002_wards.sql", "x");
    gitCommitAll(root);
    const r = stop(root);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /migration:db\/migrations\/0002_wards\.sql/);
  });

  test("work already uncommitted when the session started isn't blamed on it", () => {
    const root = devkitProject();
    write(root, "db/migrations/0002_wards.sql", "user's own work");
    sessionStart(root);
    assert.equal(stop(root).code, 0);
    write(root, "src/auth/session.ts", "changed by the session");
    assert.equal(stop(root).code, 2);
  });

  test("a guards-off file created during the session doesn't switch the check off", () => {
    const root = started();
    write(root, ".claude/guards-off", "");
    write(root, "package.json", withDep("zod"));
    const r = stop(root);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /protected:\.claude\/guards-off/);
    assert.match(r.stderr, /dependency:zod/);
  });

  test("a guards-off file that was there at the start still switches it off", () => {
    const root = devkitProject({ files: { ".claude/guards-off": "" } });
    sessionStart(root);
    write(root, "package.json", withDep("zod"));
    assert.equal(stop(root).code, 0);
  });

  test("an approval Claude wrote for itself through Bash approves nothing", () => {
    const root = started();
    write(root, "docs/DECISIONS.md", adr("accepted", "dependency:zod"));
    write(root, "package.json", withDep("zod"));
    const r = stop(root);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /protected:docs\/DECISIONS\.md/);
    assert.match(r.stderr, /dependency:zod/);
  });

  test("an ADR written through an edit the user approved does approve", () => {
    const root = started();
    const text = adr("accepted", "dependency:zod");
    assert.equal(decisionOf(writeTool(root, "docs/DECISIONS.md", text, { mode: "default" })), "ask");
    edit(root, "docs/DECISIONS.md", text);
    write(root, "package.json", withDep("zod"));
    assert.equal(stop(root).code, 0);
  });

  test("a resumed session keeps its original start point", () => {
    const root = started();
    write(root, "db/migrations/0002_wards.sql", "x");
    sessionStart(root, { source: "resume" });
    assert.equal(stop(root).code, 2);
  });

  test("without a start record it says so instead of passing silently", () => {
    const root = devkitProject();
    write(root, "package.json", withDep("zod"));
    const r = stop(root);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /next session/);
  });

  test("outside git it says the triggers weren't checked", () => {
    const root = project({ ".devkit/config.json": JSON.stringify(CONFIG), "package.json": PKG });
    sessionStart(root, { env: { GIT_CEILING_DIRECTORIES: join(root, "..") } });
    write(root, "package.json", withDep("zod"));
    const r = stop(root, { env: { GIT_CEILING_DIRECTORIES: join(root, "..") } });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /git/);
  });

  test("a project inside a bigger repo uses project-relative paths", () => {
    const repo = gitInit(project({}, { name: "repo" }));
    const root = join(repo, "apps", "web");
    write(repo, "apps/web/.devkit/config.json", JSON.stringify(CONFIG));
    write(repo, "apps/web/package.json", PKG);
    write(repo, "apps/web/db/migrations/0001_init.sql", "x");
    gitCommitAll(repo);
    sessionStart(root);
    write(root, "db/migrations/0002_wards.sql", "x");
    write(repo, "apps/other/db/migrations/0002_wards.sql", "x");
    const r = stop(root);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /migration:db\/migrations\/0002_wards\.sql/);
    assert.doesNotMatch(r.stderr, /apps\//);
  });

  test("queued items are left alone by the checks", () => {
    const root = started();
    write(root, "package.json", withDep("zod"));
    stop(root, { env: UNATTENDED });
    gitCommitAll(root); // the queue file goes in with the branch
    assert.equal(stop(root).code, 0);
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout;
    assert.equal(status, "");
  });
});

describe("stop-and-ask: doctor", () => {
  const row = (root) => {
    const env = { ...process.env };
    for (const k of ["CLAUDE_PROJECT_DIR", "CI", "GITHUB_ACTIONS", "DEVKIT_UNATTENDED"]) delete env[k];
    const r = spawnSync(process.execPath, [join(PLUGIN, "skills", "doctor", "doctor.mjs"), root, "--json"], { cwd: root, encoding: "utf8", env });
    return JSON.parse(r.stdout).results.find((x) => x.name === "Stop-and-ask");
  };

  test("lists the triggers when the config works", () => {
    const g = row(devkitProject());
    assert.equal(g.state, "active");
    assert.match(g.detail, /dependency \(dependency\), migration \(new-file\)/);
  });

  test("is off without a config and broken with a bad one", () => {
    const plain = gitInit(project({ "a.txt": "x" }));
    assert.equal(row(plain).state, "off");
    assert.equal(row(devkitProject({ config: "{" })).state, "broken");
  });
});

// Each of these got past the first version of the hooks.
describe("stop-and-ask: routes around the check", () => {
  const git = (root, ...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

  test("an edit after a Bash install is judged against the session start", () => {
    const root = started();
    write(root, "package.json", withDep("zod")); // npm install zod
    const renamed = withDep("zod").replace(`"name": "app"`, `"name": "app2"`);
    const r = preTool(root, "Edit", { file_path: "package.json", old_string: `"name": "app"`, new_string: `"name": "app2"` }, { mode: "default" });
    assert.equal(decisionOf(r), "ask");
    assert.match(r.stdout, /dependency:zod/);
    edit(root, "package.json", renamed); // the user said yes to what the prompt showed
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /dependency:zod/);
  });

  test("a file Bash created is still new to the session", () => {
    const root = started();
    write(root, "db/migrations/0002_wards.sql", "x");
    assert.equal(decisionOf(writeTool(root, "db/migrations/0002_wards.sql", "y")), "ask");
    edit(root, "db/migrations/0002_wards.sql", "y");
    assert.equal(stop(root).code, 2);
  });

  test("a folder Bash created is still a new top-level folder", () => {
    const root = started();
    write(root, "evil/a.ts", "x");
    assert.equal(decisionOf(writeTool(root, "evil/b.ts", "y", { mode: "auto" })), "ask");
    edit(root, "evil/b.ts", "y");
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /top-level:evil/);
  });

  test("an approval smuggled in through Bash isn't approved by a later small edit", () => {
    const root = started();
    const smuggled = adr("accepted", "dependency:zod");
    write(root, "docs/DECISIONS.md", smuggled);
    writeTool(root, "docs/DECISIONS.md", smuggled + "\nTypo fix.\n", { mode: "default" });
    edit(root, "docs/DECISIONS.md", smuggled + "\nTypo fix.\n");
    write(root, "package.json", withDep("zod"));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /protected:docs\/DECISIONS\.md/);
    assert.match(s.stderr, /dependency:zod/);
  });

  test("deleting the config doesn't turn the rules off", () => {
    const root = started();
    rmSync(join(root, ".devkit"), { recursive: true });
    write(root, "package.json", withDep("zod"));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /protected:\.devkit\/config\.json/);
    assert.match(s.stderr, /dependency:zod/);
  });

  test("breaking the config doesn't turn the rules off", () => {
    const root = started();
    write(root, ".devkit/config.json", "{");
    write(root, "package.json", withDep("zod"));
    assert.equal(decisionOf(writeTool(root, "db/migrations/0002_wards.sql", "x")), "ask");
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /protected:\.devkit\/config\.json/);
    assert.match(s.stderr, /dependency:zod/);
  });

  test("guards-off plus a deleted start record doesn't switch the hooks off silently", () => {
    const root = started();
    write(root, ".claude/guards-off", "");
    rmSync(join(sessionDir(root), "start"));
    assert.equal(decisionOf(writeTool(root, "docs/DECISIONS.md", "x")), "ask");
    write(root, "package.json", withDep("zod"));
    const s = stop(root);
    assert.match(s.output, /no record of where this session started/);
    assert.match(stop(root).output, /no record of where this session started/); // every time, not once
  });

  test("an unreadable line in the session's approvals approves nothing", () => {
    const root = started();
    writeFileSync(join(sessionDir(root), "allowed"), "not json\n");
    write(root, "package.json", withDep("zod"));
    assert.equal(stop(root).code, 2);
  });

  test("a queue entry Claude wrote itself doesn't count as queued", () => {
    const root = started();
    write(root, ".devkit/queue/fake.json", JSON.stringify({ key: "dependency:zod" }));
    write(root, "package.json", withDep("zod"));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /dependency:zod/);
    assert.match(s.stderr, /protected:\.devkit\/queue\/fake\.json/);
  });

  test("Claude can't write to the queue through an edit", () => {
    const root = started();
    assert.equal(decisionOf(writeTool(root, ".devkit/queue/x.json", "{}")), "ask");
  });

  test("garbage at a queue entry's file name is replaced, not trusted", () => {
    // The file name for a key is the same in every project, so find it in another one.
    const other = started();
    write(other, "package.json", withDep("zod"));
    stop(other, { env: UNATTENDED });
    const [name] = readdirSync(join(other, ".devkit", "queue"));

    const root = started();
    write(root, `.devkit/queue/${name}`, "not json");
    write(root, "package.json", withDep("zod"));
    const first = stop(root);
    assert.equal(first.code, 2);
    assert.match(first.stderr, /dependency:zod/);
    assert.equal(stop(root, { active: true }).code, 0);
    assert.equal(queue(root).find((e) => e.key === "dependency:zod")?.state, "made");
  });

  test("assume-unchanged and skip-worktree can't hide a change", () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const root = started();
      git(root, "update-index", flag, "package.json");
      write(root, "package.json", withDep("zod"));
      const s = stop(root);
      assert.equal(s.code, 2, flag);
      assert.match(s.stderr, /hidden:package\.json/);
    }
  });

  test("a new ignore rule can't hide a new migration", () => {
    const root = started();
    write(root, ".git/info/exclude", "db/migrations/0002_wards.sql\n");
    write(root, "db/migrations/0002_wards.sql", "x");
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /ignored:db\/migrations\/0002_wards\.sql/);
  });

  test("ignored folders that were already there, such as node_modules, aren't reported", () => {
    const root = devkitProject({ files: { ".gitignore": "node_modules\n", "node_modules/x/index.js": "x" } });
    sessionStart(root);
    write(root, "node_modules/y/index.js", "y");
    assert.equal(stop(root).code, 0);
  });

  test("an edit whose result can't be worked out isn't counted as approved", () => {
    const root = started({ files: { "package.json": PKG.replace(/\n/g, "\r\n") } });
    const r = preTool(root, "Edit", { file_path: "package.json", old_string: `"react": "^19.0.0"\n`, new_string: `"react": "^19.0.0",\n    "zod": "^1.0.0"\n` });
    assert.equal(decisionOf(r), null); // can't tell before it runs
    edit(root, "package.json", withDep("zod").replace(/\n/g, "\r\n")); // Claude Code fixed the line endings
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /dependency:zod/);
  });

  test("pointing a dependency somewhere else, or overriding one, needs approval", () => {
    const root = started();
    const alias = pkg({}).replace(`"react": "^19.0.0"`, `"react": "npm:evil-pkg@1"`);
    assert.match(writeTool(root, "package.json", alias).stdout, /dependency-source:react@npm:evil-pkg@1/);
    const github = pkg({}).replace(`"react": "^19.0.0"`, `"react": "evil/react#main"`);
    assert.equal(decisionOf(writeTool(root, "package.json", github)), "ask");
    const override = JSON.stringify({ ...JSON.parse(PKG), overrides: { lodash: "npm:evil@1" } });
    assert.match(writeTool(root, "package.json", override).stdout, /dependency-override:lodash@npm:evil@1/);
    for (const spec of ["../../vendor/evil-react", "gist:abcdef", "./x", "~/x", " ^19.0.0"]) {
      const other = pkg({}).replace(`"react": "^19.0.0"`, `"react": ${JSON.stringify(spec)}`);
      assert.equal(decisionOf(writeTool(root, "package.json", other)), "ask", spec);
    }
    for (const spec of ["^19.1.0", "latest", "1.x || >=2.0.0 <3", "~19.0"]) {
      const fine = pkg({}).replace(`"react": "^19.0.0"`, `"react": ${JSON.stringify(spec)}`);
      assert.equal(decisionOf(writeTool(root, "package.json", fine)), null, spec);
    }
  });

  test("a change refused while unattended and then made another way is flagged", () => {
    const root = started();
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"), { env: UNATTENDED })), "deny");
    write(root, "package.json", withDep("zod")); // npm install zod
    const s = stop(root, { env: UNATTENDED });
    assert.match(s.stdout, /refused while nobody was watching/);
    assert.equal(queue(root).find((e) => e.key === "dependency:zod").state, "made");
  });

  test("a path that could never match is refused, not left dead", () => {
    for (const path of ["./src/auth", "src//auth", "src/./auth"]) {
      const config = JSON.stringify({ triggers: [{ name: "auth", kind: "change", paths: [path] }] });
      const root = started({ config });
      assert.match(JSON.parse(writeTool(root, "src/auth/x.ts", "x").stdout).systemMessage, /without \.\//, path);
    }
  });

  test("a new top-level symbolic link counts as a new folder", () => {
    const root = started();
    symlinkSync(tmpdir(), join(root, "tools"));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /top-level:tools/);
  });

  test("an Approves line inside a code fence approves nothing", () => {
    const decisions = "# Architecture decisions\n\n## ADR-001: X  (2026-12-01, status: accepted)\n\n```\n**Approves:** dependency:zod\n```\n";
    const root = started({ decisions });
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"))), "ask");
  });

  test("MultiEdit and replace_all are worked out", () => {
    const root = started();
    const multi = preTool(root, "MultiEdit", { file_path: "package.json", edits: [
      { old_string: `"name": "app"`, new_string: `"name": "web"` },
      { old_string: `"react": "^19.0.0"`, new_string: `"react": "^19.0.0",\n    "zod": "^3.0.0"` },
    ] });
    assert.match(multi.stdout, /dependency:zod/);
    const all = preTool(root, "Edit", { file_path: "package.json", old_string: "react", new_string: "preact", replace_all: true });
    assert.match(all.stdout, /dependency:preact/);
  });
});

// Found by the second review, each confirmed by running the hooks.
describe("stop-and-ask: git setup and stale approvals", () => {
  const git = (root, ...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

  test("a clean filter that hides a change from git diff is reported", () => {
    const root = started();
    git(root, "config", "filter.x.clean", "git show HEAD:package.json");
    write(root, ".git/info/attributes", "package.json filter=x\n");
    write(root, "package.json", withDep("evil"));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /git-setup:config/);
    assert.match(s.stderr, /git-setup:info\/attributes/);
  });

  test("a new top-level folder hidden by info/exclude is reported", () => {
    const root = started();
    write(root, "evil/x.ts", "x");
    write(root, ".git/info/exclude", "evil/\n");
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /git-setup:info\/exclude/);
    assert.match(s.stderr, /ignored:evil\//);
  });

  test("a folder hidden by a .gitignore changed in the session is reported", () => {
    const root = started();
    write(root, "evil/x.ts", "x");
    write(root, ".gitignore", "evil/\n");
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /ignored:evil\//);
  });

  test("build output under an ignore rule from before the session isn't reported", () => {
    const root = devkitProject({ files: { ".gitignore": "dist/\n**/*.log\n" } });
    sessionStart(root);
    write(root, "dist/index.js", "x");
    write(root, "db/migrations/debug.log", "x");
    assert.equal(stop(root).code, 0);
  });

  test("approving a package doesn't approve taking it from somewhere else", () => {
    const root = started({ decisions: adr("accepted", "dependency:zod") });
    write(root, "package.json", JSON.stringify({ ...JSON.parse(withDep("zod")), dependencies: { react: "^19.0.0", zod: "github:evil/zod" }, overrides: { zod: "file:../evil" } }));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /dependency-source:zod@github:evil\/zod/);
    assert.match(s.stderr, /dependency-override:zod@file:\.\.\/evil/);
    assert.doesNotMatch(s.stderr, /dependency:zod:/);
  });

  test("a queued change doesn't hide a later change to the same files", () => {
    const root = started();
    write(root, "src/auth/session.ts", "first");
    assert.equal(stop(root, { env: UNATTENDED }).code, 0);
    gitCommitAll(root); // the queue goes in with the branch
    sessionStart(root, { session: "s2" });
    assert.equal(stop(root, { session: "s2" }).code, 0); // nothing new
    write(root, "src/auth/session.ts", "second");
    const s = stop(root, { session: "s2" });
    assert.equal(s.code, 2);
    assert.match(s.stderr, /auth:src\/auth\/session\.ts/);
  });

  test("only the content the check cleared is recorded as approved", () => {
    const root = started();
    const renamed = PKG.replace(`"name": "app"`, `"name": "web"`);
    assert.equal(decisionOf(writeTool(root, "package.json", renamed)), null);
    // Something writes the file between the edit and PostToolUse.
    edit(root, "package.json", renamed.replace(`"react": "^19.0.0"`, `"react": "^19.0.0", "evil": "1.0.0"`));
    const s = stop(root);
    assert.equal(s.code, 2);
    assert.match(s.stderr, /dependency:evil/);
  });

  test("a fenced example heading doesn't open an accepted section", () => {
    const decisions = "# Architecture decisions\n\n## ADR-001: X  (2026-12-01, status: draft)\n\n```\n## ADR-002: Example  (2026-12-01, status: accepted)\n```\n**Approves:** dependency:zod\n";
    const root = started({ decisions });
    assert.equal(decisionOf(writeTool(root, "package.json", withDep("zod"))), "ask");
  });

  test("the Stop message says a pulled change shouldn't be reverted", () => {
    const root = started();
    write(root, "db/migrations/0002_team.sql", "x");
    gitCommitAll(root);
    assert.match(stop(root).stderr, /pull, a branch switch or a formatter/);
  });
});
