import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const launcher = fileURLToPath(new URL("../bin/chatrig", import.meta.url));

describe.skipIf(process.platform === "win32")("bin/chatrig", () => {
  let root: string;
  let tools: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-launcher-"));
    tools = path.join(root, "tools");
    fs.mkdirSync(path.join(root, "bin"), { recursive: true });
    fs.mkdirSync(path.join(root, "dist"));
    fs.mkdirSync(tools);
    fs.copyFileSync(launcher, path.join(root, "bin", "chatrig"));
    // The launcher runs dist/cli.js; this one reports the PATH it was given.
    fs.writeFileSync(path.join(root, "dist", "cli.js"), "process.stdout.write(process.env.PATH);\n");
    fs.symlinkSync(process.execPath, path.join(tools, "node"));
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const pathFor = (given: string) =>
    execFileSync("/bin/sh", [path.join(root, "bin", "chatrig")], {
      env: { PATH: given, HOME: "/home/someone" },
      encoding: "utf8",
    }).split(":");

  it("adds missing tool folders ahead of the system ones and behind the user's own", () => {
    expect(pathFor(`${tools}:/usr/bin:/bin`)).toEqual([
      tools,
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/home/someone/.bun/bin",
      "/home/someone/.local/bin",
      "/usr/bin",
      "/bin",
    ]);
  });

  it("leaves a folder that is already listed where it is", () => {
    const listed = [tools, "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/home/someone/.bun/bin", "/home/someone/.local/bin"];
    expect(pathFor(listed.join(":"))).toEqual(listed);
  });
});
