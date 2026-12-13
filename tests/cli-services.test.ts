import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { login } from "../src/cli/login.js";
import { status } from "../src/cli/status.js";
import { compare } from "../src/cli/terminal.js";
import { currentProvider } from "../src/config.js";
import { BrowserQwenBackend } from "../src/qwen/browser-backend.js";
import { GeminiBackend } from "../src/gemini/backend.js";
import { ClaudeBackend } from "../src/claude/backend.js";
import { ChatGptBackend } from "../src/chatgpt/backend.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";

let home: string;
const exitCode = process.exitCode;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-services-"));
  vi.stubEnv("CHATRIG_HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("CHATRIG_MOCK_BACKEND", "0");
  vi.stubEnv("CHATRIG_CDP_URL", undefined);
  vi.stubEnv("CHATRIG_ACCOUNT", "work");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("signs in within each service scope without printing URLs, even when optional caches fail", async () => {
  const seen: string[] = [];
  const opened = async () => {
    seen.push(currentProvider());
    return { cdpUrl: "wss://example.invalid/private-endpoint", url: "https://example.invalid/private-page" };
  };
  const qwen = BrowserQwenBackend.prototype;
  vi.spyOn(qwen, "openLoginWindow").mockImplementation(opened);
  vi.spyOn(qwen, "checkAuthStatus").mockResolvedValue({ authenticated: true });
  vi.spyOn(qwen, "listModels").mockRejectedValue(new Error("cache unavailable"));
  for (const backend of [GeminiBackend.prototype, ChatGptBackend.prototype, ClaudeBackend.prototype]) {
    vi.spyOn(backend, "openLoginWindow").mockImplementation(opened);
    vi.spyOn(backend, "waitForSignIn").mockResolvedValue(true);
  }
  vi.spyOn(GeminiBackend.prototype, "getUsageLimits").mockRejectedValue(new Error("cache unavailable"));
  await login(undefined, { timeout: "60", cdp: "wss://example.invalid/private-endpoint", all: true });
  expect(seen).toEqual(["qwen", "gemini", "chatgpt", "claude"]);
  const output = JSON.stringify([vi.mocked(console.log).mock.calls, vi.mocked(console.error).mock.calls]);
  expect(output).toContain("account work");
  expect(output).not.toContain("private-");
});

it("distinguishes a guest from a signed-in Gemini account in strict JSON checks", async () => {
  vi.spyOn(GeminiBackend.prototype, "checkAuthStatus").mockResolvedValue({ authenticated: true, reason: "Not signed in: guest access" });
  vi.spyOn(GeminiBackend.prototype, "checkUi").mockResolvedValue([{ name: "composer", ok: true }]);
  await status("gemini", { check: true, json: true });
  expect(process.exitCode).toBe(1);
  expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0]).services[0]).toMatchObject({ service: "gemini", auth: "guest" });
});

it("keeps successful comparisons when another model fails and queues models on one service", async () => {
  const order: string[] = [];
  const models = ["qwen4-max", "qwen3.7-plus", "claude-sonnet-5-5"];
  await compare(models, "Example", true, (model) => {
    const session = new AgentSession({ backend: new MockQwenBackend(), model, cwd: home, mode: "plan" });
    vi.spyOn(session, "runTurn").mockImplementation(async () => {
      order.push(model);
      await Promise.resolve();
      if (model === models[0]) throw new Error("unavailable");
      return { stopReason: "end_turn", steps: 1, text: "ok", thought: "" };
    });
    return session;
  });
  expect(order).toEqual([models[0], models[2], models[1]]);
  expect(process.exitCode).toBe(1);
  expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toMatchObject([
    { model: models[0], error: "unavailable" }, { model: models[1], text: "ok" }, { model: models[2], text: "ok" },
  ]);
});
