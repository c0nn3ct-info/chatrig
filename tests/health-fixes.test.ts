import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { outlivingEnv } from "../src/browser/daemon.js";
import { stillRect, onRect } from "../src/browser/human-input.js";
import { modelControl } from "../src/chatgpt/backend.js";
import { parseChatGptModels } from "../src/chatgpt/models.js";
import { parseChatGptUsage } from "../src/chatgpt/limits.js";
import { scopedBackend } from "../src/backends.js";
import { AuthRequiredError } from "../src/errors.js";
import { signedInAccountsOf } from "../src/qwen/accounts.js";
import { readLimitsCache, saveLimitsCache, toT3Quota } from "../src/qwen/limits.js";
import { DirectQwenClient, USAGE_LIMIT_REQUESTS, writeSessionSnapshot } from "../src/qwen/direct-client.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-health-"));
  vi.stubEnv("CHATRIG_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it("drops T3 Code's kill mark for processes that outlive the agent", () => {
  expect(outlivingEnv({ PATH: "/bin", T3CODE_AGENT_SCOPE_UNIT: "t3code-acp-1.launch" })).toEqual({ PATH: "/bin" });
});

it("waits for an element to hold still before naming its place", async () => {
  const ys = [339, 376, 376];
  const r = await stillRect(async () => ({ x: 970, y: ys.length > 1 ? ys.shift()! : ys[0]!, w: 80, h: 36 }), 1_000, 1);
  expect(r?.y).toBe(376);
  expect(onRect(r, { x: 998, y: 352 })).toBe(false);
});

const fakePage = (states: string[]) => ({ evaluate: async () => (states.length > 1 ? states.shift()! : states[0]!) }) as never;

it("does not take a picker shown while the account loads for the composer's model control", async () => {
  expect(await modelControl(fakePage(["picker", "picker", "think"]), 2_000, 500)).toBe("think");
  expect(await modelControl(fakePage(["picker"]), 2_000, 50)).toBe("picker");
  expect(await modelControl(fakePage([""]), 50, 50)).toBeUndefined();
});

it("does not list the automatic router as a ChatGPT version", () => {
  const models = parseChatGptModels({ versions: [
    { slugs: ["gpt-6", "gpt-6-t-mini"], display_text_for_intelligence: "6" },
    { slugs: ["auto"], display_text: "", display_text_full: "Legacy" },
  ] });
  expect(models.map((m) => [m.id, m.name])).toEqual([["gpt-6", "GPT-6"]]);
});

it("names the Free plan's 30-day window", () => {
  const limits = parseChatGptUsage({ plan_type: "free", rate_limit: { primary_window: { used_percent: 4, limit_window_seconds: 2_592_000, reset_at: 1 } } });
  const [window] = toT3Quota(limits, { service: { id: "chatgpt-web", name: "ChatGPT" } }).accounts[0]!.windows;
  expect([window!.label, window!.kind]).toEqual(["30-day usage", "monthly"]);
});

it("stops counting an account as signed in once its sign-in is refused, until limits are read again", async () => {
  vi.stubEnv("CHATRIG_PROVIDER", "claude");
  saveLimitsCache({ pools: [], errors: [] });
  const backend = scopedBackend("claude", { account: "default", send: async () => { throw new AuthRequiredError("x"); } });
  await expect(backend.send()).rejects.toThrow("x");
  expect(readLimitsCache()?.signedOutAt).toBeDefined();
  expect(signedInAccountsOf("claude")).toEqual([]);
  saveLimitsCache({ pools: [], errors: [] });
  expect(signedInAccountsOf("claude")).toEqual(["default"]);
});

it("renews a revoked access token that has not expired", async () => {
  const jwt = (n: number) => `a.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 9_000, n })).toString("base64url")}.b`;
  writeSessionSnapshot({ version: 1, savedAt: Date.now(), token: jwt(1), tokenExpiresAt: Date.now() + 9_000_000, cookies: [{ name: "refresh_token", value: "r", domain: ".qwen.ai" }] });
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (String(url).includes("/auths/refresh")) return Response.json({ success: true, data: { access_token: jwt(2) } });
    const ok = (init.headers as Record<string, string>).authorization === `Bearer ${jwt(2)}`;
    return Response.json(ok ? { success: true, data: {} } : { success: false, httpCode: 401 });
  }) as typeof fetch;
  const results = await DirectQwenClient.load(fetchImpl)!.accountServiceRequests(USAGE_LIMIT_REQUESTS);
  expect(results.every((r) => !r.error)).toBe(true);
});

it("reads the error Gemini shows in place of a reply", async () => {
  const { pageRefusal } = await import("../src/gemini/backend.js");
  expect(pageRefusal("Gemini said\n\nGemini isn't available in your region yet. (1060)\nRetry")).toBe("Gemini isn't available in your region yet. (1060)");
  expect(pageRefusal("Gemini said\n\nOK")).toBeUndefined();
  expect(pageRefusal("Gemini said\n\nThe film came out that year (1999)")).toBeUndefined();
});

it("calls a signed-out Claude tab behind a browser check signed out", async () => {
  const { ClaudeBackend } = await import("../src/claude/backend.js");
  const gate = (url: string) => (new ClaudeBackend() as unknown as { checkNotGated(page: unknown): Promise<void> })
    .checkNotGated({ url: () => url, evaluate: async () => true });
  await expect(gate("https://claude.ai/login?from=logout")).rejects.toThrow(/Sign in to Claude/);
  await expect(gate("https://claude.ai/new")).rejects.toThrow(/security verification/);
});

it("saves the token issued last, not the one that lives longest", async () => {
  const { BrowserQwenBackend } = await import("../src/qwen/browser-backend.js");
  const { readSessionSnapshot } = await import("../src/qwen/direct-client.js");
  const jwt = (iat: number, exp: number) => `a.${Buffer.from(JSON.stringify({ iat, exp })).toString("base64url")}.b`;
  const now = Math.floor(Date.now() / 1000);
  const old = jwt(now - 600_000, now + 2_000_000);
  const fresh = jwt(now, now + 900);
  writeSessionSnapshot({ version: 1, savedAt: 1, token: old, tokenExpiresAt: (now + 2_000_000) * 1000, cookies: [] });
  const context = { cookies: async () => [{ name: "refresh_token", value: "r", domain: ".qwen.ai", path: "/", expires: -1 }] };
  const page = { evaluate: async () => ({ userAgent: "ua", token: fresh }) };
  await (new BrowserQwenBackend() as unknown as { saveSession(c: unknown, p: unknown): Promise<void> }).saveSession(context, page);
  expect(readSessionSnapshot()?.token).toBe(fresh);
});

it("records an expired Google sign-in when an account that had one gets the guest page", async () => {
  vi.stubEnv("CHATRIG_PROVIDER", "gemini");
  const { GeminiBackend } = await import("../src/gemini/backend.js");
  const guest = { evaluate: async () => true };
  const check = (backend: unknown) => (backend as { signInExpired(page: unknown): Promise<boolean> }).signInExpired(guest);
  // Never signed in: working without an account is a choice, not an expiry.
  expect(await check(new GeminiBackend({ account: "default" }))).toBe(false);
  expect(signedInAccountsOf("gemini")).toEqual([]);
  saveLimitsCache({ pools: [], errors: [] });
  expect(await check(new GeminiBackend({ account: "default" }))).toBe(true);
  expect(signedInAccountsOf("gemini")).toEqual([]);
});
