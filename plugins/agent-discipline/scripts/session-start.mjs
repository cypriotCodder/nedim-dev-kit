// SessionStart hook: records where the session started, so Stop can tell what this session changed
// (by any route, commits included) from work that was already there. Only in projects with a
// .devkit/config.json. A resumed or compacted session keeps its first record.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { captureStart } from "./devkit.mjs";
import { openSession } from "./session.mjs";
import { CONFIG_FILE } from "../skills/audit/lib/devkit.mjs";
import { warnUser } from "../skills/audit/lib/project.mjs";

const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

if (!existsSync(join(root, CONFIG_FILE))) process.exit(0);
const session = openSession(root, input.session_id);
if (session.start()) process.exit(0);
try {
  session.saveStart(captureStart(root));
} catch (e) {
  warnUser(`agent-discipline: couldn't record where this session started (${e.code || e.message}), so stop-and-ask triggers won't be checked at Stop.`);
}
process.exit(0);
