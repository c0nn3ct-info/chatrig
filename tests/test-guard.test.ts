import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findChromeExecutable } from "../src/browser/broker.js";
import { t3StatePath } from "../src/agent/chat-cleanup.js";
import { getHarnessPaths, userConfigDir } from "../src/config.js";

// tests/setup.ts: whatever a test does not set itself must not reach a real Chrome or the real ~/.chatrig.
describe("test guard", () => {
  const harmless = () => {
    expect(path.dirname(getHarnessPaths().home)).toBe(os.tmpdir());
    expect(path.basename(getHarnessPaths().home)).toMatch(/^chatrig-test-/);
    expect(["/bin/false", "/usr/bin/false"]).toContain(findChromeExecutable());
    expect(process.env.CHATRIG_CDP_URL).toBeUndefined();
    // Nothing of the developer's own: hooks and permission rules, skills, T3 Code's state, shell start-up files.
    const home = getHarnessPaths().home;
    expect(os.homedir()).toBe(home);
    expect(userConfigDir()).toBe(path.join(home, ".config", "chatrig"));
    expect(t3StatePath().startsWith(home + path.sep)).toBe(true);
    for (const name of ["CHATRIG_MCP_CONFIG", "BASH_ENV", "ENV", "ZDOTDIR", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_GLOBAL"]) {
      expect(process.env[name], name).toBeUndefined();
    }
  };

  it("defaults to a temporary home and a Chrome that cannot start", () => {
    harmless();
    delete process.env.CHATRIG_HOME;
    delete process.env.CHATRIG_CHROME_PATH;
    delete process.env.HOME;
    delete process.env.XDG_CONFIG_HOME;
  });

  it("puts the defaults back after a test removed them", harmless);
});
