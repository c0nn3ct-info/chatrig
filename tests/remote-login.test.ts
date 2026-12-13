import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loginDisplay, viewerSocket, withRemoteDisplay } from "../src/browser/login-display.js";
import { forwarding, loginPlan, selectedServices } from "../src/cli/login.js";
import { isHeadlessMode, needsRemoteDisplay } from "../src/config.js";

let home: string;
const defaults = { timeout: "300" };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-login-"));
  vi.stubEnv("CHATRIG_HOME", home);
  vi.stubEnv("CHATRIG_HEADLESS", undefined);
  vi.stubEnv("CHATRIG_PROVIDER", "qwen");
  vi.stubEnv("DISPLAY", undefined);
  vi.stubEnv("WAYLAND_DISPLAY", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("accepts names or numbers in order, once each, and preserves all four on Enter", () => {
  expect(selectedServices("4, qwen 4,3")).toEqual(["claude", "qwen", "chatgpt"]);
  expect(selectedServices("")).toEqual(["qwen", "gemini", "chatgpt", "claude"]);
  expect(() => selectedServices("5")).toThrow(/numbers/);
  expect(() => loginPlan("qwen", { ...defaults, all: true })).toThrow(/--all/);
});

it("selects private login and headless Qwen turns only on Linux without a desktop", () => {
  expect(needsRemoteDisplay()).toBe(process.platform === "linux");
  expect(loginPlan("qwen", defaults).remote).toBe(process.platform === "linux");
  expect(isHeadlessMode()).toBe(process.platform === "linux");
  expect(loginPlan("qwen", { ...defaults, local: true }).remote).toBe(false);
  expect(loginPlan("qwen", { ...defaults, cdp: "http://external" }).remote).toBe(false);
  vi.stubEnv("CHATRIG_HEADLESS", "0");
  expect(isHeadlessMode()).toBe(false);
  vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
  expect(loginPlan("gemini", defaults).remote).toBe(false);
  vi.stubEnv("WAYLAND_DISPLAY", undefined);
  vi.stubEnv("DISPLAY", "localhost:10.0");
  expect(loginPlan("chatgpt", defaults).remote).toBe(false);
  expect(loginPlan("claude", { ...defaults, remote: true }).remote).toBe(true);
  expect(loginPlan(undefined, defaults).services).toEqual(["qwen", "gemini", "chatgpt", "claude"]);
});

it("keeps Gemini file login separate and rejects conflicts before opening files or Chrome", () => {
  const files = { ...defaults, emailFile: "email", passwordFile: "password" };
  expect(loginPlan(undefined, files)).toMatchObject({ services: ["gemini"], files: true, remote: false });
  expect(() => loginPlan("claude", files)).toThrow(/Gemini/);
  expect(() => loginPlan("gemini", { ...defaults, codeFile: "code" })).toThrow(/Gemini/);
  expect(() => loginPlan("gemini", { ...files, ssh: "host" })).toThrow(/own Chrome/);
  expect(() => loginPlan("qwen", { ...defaults, cdp: "http://external", remote: true })).toThrow(/own Chrome/);
  expect(() => loginPlan("qwen", { ...defaults, local: true, ssh: "host" })).toThrow(/--local/);
  for (const timeout of ["0", "-1", "abc", "0.5", "Infinity"]) expect(() => loginPlan("qwen", { timeout })).toThrow(/timeout/);
});

it("forwards only a generated private socket to loopback, with no shell options in the destination", () => {
  for (const ssh of ["server", "alice@server.local", "rack-1"]) {
    expect(loginPlan("gemini", { ...defaults, ssh }).remote).toBe(true);
  }
  for (const ssh of ["-v", "host & echo", "user@host -L 8080", "foo\nbar", ""]) {
    expect(() => loginPlan("qwen", { ...defaults, ssh })).toThrow(/--ssh/);
  }
  const id = "af".repeat(16);
  expect(forwarding(6123, viewerSocket(id))).toBe(`127.0.0.1:6123:/tmp/chatrig-login-${id}/viewer`);
  expect(() => viewerSocket("../bad")).toThrow();
});

it.runIf(process.platform === "linux")("gives actionable setup instructions for a missing X server", async () => {
  vi.stubEnv("PATH", home);
  await expect(withRemoteDisplay(randomBytes(16).toString("hex"), async () => {})).rejects.toThrow("sudo apt install xvfb x11vnc");
});

// Fake executables, a temporary Unix socket, and no network, Chrome or real display.
it.runIf(process.platform === "linux").each(["success", "timeout", "failure"])("removes the display and its private files on %s", async (outcome) => {
  vi.stubEnv("WAYLAND_DISPLAY", "existing");
  vi.stubEnv("PATH", home);
  fs.writeFileSync(path.join(home, "Xvfb"), `#!${process.execPath}\nconsole.log(72); setInterval(() => {}, 10000)\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, "x11vnc"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const id = randomBytes(16).toString("hex");
  const dir = path.dirname(viewerSocket(id));
  const permissions = (file: string) => fs.statSync(file).mode & 0o777;
  const before = process.listenerCount("SIGTERM");
  const task = withRemoteDisplay(id, async (display) => {
    expect(permissions(dir)).toBe(0o700);
    expect(permissions(display.socket)).toBe(0o600);
    expect(permissions(path.join(dir, "password"))).toBe(0o600);
    expect(permissions(path.join(dir, "Xauthority"))).toBe(0o600);
    expect(display.password).toHaveLength(8);
    await display.run(async () => {
      const scope = loginDisplay.getStore()!;
      expect(scope.env.DISPLAY).toBe(":72");
      expect(scope.env.WAYLAND_DISPLAY).toBeUndefined();
      expect(process.env.DISPLAY).toBeUndefined();
      scope.chrome = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
      if (outcome === "timeout") await new Promise(() => {});
      if (outcome === "failure") throw new Error("test failure");
    }, outcome === "timeout" ? 80 : 3000);
  });
  if (outcome === "success") await task;
  else await expect(task).rejects.toThrow(outcome === "timeout" ? /timeout/i : /test failure/);
  expect(fs.existsSync(dir)).toBe(false);
  expect(process.listenerCount("SIGTERM")).toBe(before);
  expect(loginDisplay.getStore()).toBeUndefined();
});
