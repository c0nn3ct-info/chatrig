import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach } from "vitest";

// No test may start a real Chrome or reach the developer's own files by accident: a harmless home and browser stand
// in for whatever the environment of the run names. A test that needs its own sets it (vi.stubEnv or process.env).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-test-"));
const chrome = fs.existsSync("/bin/false") ? "/bin/false" : "/usr/bin/false";

// HOME and XDG_CONFIG_HOME hold the user's hooks, permission rules, skills, T3 Code's state and shell profiles.
const standIns = {
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  CHATRIG_HOME: home,
  CHATRIG_CHROME_PATH: chrome,
};
// The rest name further files of the user's, a running Chrome to attach to, or (GIT_*, set in git's own hooks) the
// repository the tests are run from.
const dropped = [
  "CHATRIG_CDP_URL", "CHATRIG_T3_STATE_DB", "CHATRIG_MCP_CONFIG", "BASH_ENV", "ENV", "ZDOTDIR",
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_GLOBAL",
];

function guard(): void {
  for (const [name, value] of Object.entries(standIns)) process.env[name] ||= value;
}

for (const name of [...Object.keys(standIns), ...dropped]) delete process.env[name];
guard();
// Some tests delete these when they are done.
beforeEach(guard);
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
