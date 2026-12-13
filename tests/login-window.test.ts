import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stopWindowedBrowser } from "../src/browser/broker.js";
import { getHarnessPaths, inService, showsWindow } from "../src/config.js";

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  vi.unstubAllEnvs();
});

/** A stand-in for Chrome: a process whose command line names the profile directory. */
async function fakeChrome(profileDir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${profileDir}`], { stdio: "ignore" });
  children.push(child);
  await new Promise((resolve) => child.once("spawn", resolve));
  return child;
}

function saveState(pid: number, headless: boolean): void {
  const { browserStatePath } = getHarnessPaths();
  fs.mkdirSync(path.dirname(browserStatePath), { recursive: true });
  fs.writeFileSync(browserStatePath, JSON.stringify({ cdpUrl: "http://127.0.0.1:9", port: 9, pid, headless, createdAt: new Date().toISOString() }));
}

const exited = (child: ChildProcess) => new Promise<boolean>((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => resolve(false), 3000);
  child.once("exit", () => {
    clearTimeout(timer);
    resolve(true);
  });
});

it("stops the sign-in window's Chrome and leaves a headless one running", async () => {
  vi.stubEnv("CHATRIG_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-login-")));
  await inService("claude", async () => {
    const profileDir = getHarnessPaths().chromeProfileDir;

    const headless = await fakeChrome(profileDir);
    saveState(headless.pid!, true);
    expect(await stopWindowedBrowser()).toBe(false);
    expect(headless.exitCode).toBeNull();

    const windowed = await fakeChrome(profileDir);
    saveState(windowed.pid!, false);
    expect(await stopWindowedBrowser()).toBe(true);
    expect(await exited(windowed)).toBe(true);
  });
});

it("never stops a process that is not chatrig's Chrome for that profile", async () => {
  vi.stubEnv("CHATRIG_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-login-")));
  await inService("claude", async () => {
    const other = await fakeChrome(getHarnessPaths().chromeProfileDir + "-different");
    saveState(other.pid!, false);
    expect(await stopWindowedBrowser()).toBe(false);
    expect(other.exitCode).toBeNull();
  });
});

it("reads the per-service setting that keeps a window on screen", () => {
  vi.stubEnv("CLAUDE_SHOW_WINDOW", "1");
  expect(showsWindow("claude")).toBe(true);
  expect(showsWindow("chatgpt")).toBe(false);
  expect(showsWindow("qwen")).toBe(false);
  expect(inService("claude", () => showsWindow())).toBe(true);
});
