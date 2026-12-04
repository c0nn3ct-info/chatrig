import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const acquireBrowser = vi.fn(async () => {
  throw new Error("Chrome must not be started");
});
vi.mock("../src/browser/broker.js", () => ({ acquireBrowser: (...args: unknown[]) => acquireBrowser(...(args as [])) }));

const { BrowserQwenBackend } = await import("../src/qwen/browser-backend.js");
const { writeSessionSnapshot } = await import("../src/qwen/direct-client.js");
const { readLimitsCache } = await import("../src/qwen/limits.js");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("hybrid backend", () => {
  beforeEach(() => {
    vi.stubEnv("QWEN_HARNESS_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "qwen-hybrid-")));
    writeSessionSnapshot({
      version: 1, savedAt: Date.now(), cookies: [{ name: "refresh_token", value: "r", domain: ".qwen.ai" }],
      token: "t", tokenExpiresAt: Date.now() + 3_600_000,
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reads limits and chats from the saved session without Chrome", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("credits/query")) return json({ success: true, data: { entitlements: [{ entitlementCode: "model_shared_usage", balance: 1, total: 2 }] } });
      if (url.includes("/api/v2/chats/")) return json({ success: true, data: [{ id: "c1", title: "Hello", updated_at: 1 }] });
      return json({ success: true, data: {} });
    }));
    const backend = new BrowserQwenBackend();
    const limits = await backend.getUsageLimits();
    expect(limits.pools[0]).toMatchObject({ balance: 1, total: 2 });
    expect(readLimitsCache()?.limits.pools).toHaveLength(1);
    const chats = await backend.listChats();
    expect(chats.map((c) => c.id)).toEqual(["c1"]);
    expect(acquireBrowser).not.toHaveBeenCalled();
  });

  it("falls back to the browser when Qwen refuses the saved session", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ success: false, data: { code: "Unauthorized" } })));
    await expect(new BrowserQwenBackend().listChats()).rejects.toThrow(/Chrome must not be started/);
    expect(acquireBrowser).toHaveBeenCalled();
  });
});
