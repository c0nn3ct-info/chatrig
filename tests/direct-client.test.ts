import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserIdleMinutes, lastBrowserActivity, touchBrowserActivity } from "../src/browser/activity.js";
import {
  DirectQwenClient,
  qwenCookies,
  readSessionSnapshot,
  USAGE_LIMIT_REQUESTS,
  writeSessionSnapshot,
  type SessionSnapshot,
} from "../src/qwen/direct-client.js";
import { buildUsageLimits } from "../src/qwen/limits.js";

const jwt = (expSec: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url")}.s`;

function snapshot(patch: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    version: 1,
    savedAt: Date.now(),
    userAgent: "UA",
    cookies: [
      { name: "refresh_token", value: "r1", domain: ".qwen.ai" },
      { name: "aui", value: "a", domain: ".qwen.ai" },
    ],
    ...patch,
  };
}

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

describe("direct Qwen client", () => {
  beforeEach(() => {
    vi.stubEnv("CHATRIG_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "qwen-direct-")));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("needs a saved session with a refresh token", () => {
    expect(DirectQwenClient.load()).toBeUndefined();
    writeSessionSnapshot(snapshot({ cookies: [{ name: "aui", value: "a", domain: ".qwen.ai" }] }));
    expect(DirectQwenClient.load()).toBeUndefined();
    writeSessionSnapshot(snapshot());
    expect(DirectQwenClient.load()).toBeDefined();
  });

  it("keeps only Qwen cookies", () => {
    expect(qwenCookies([
      { name: "a", value: "1", domain: ".qwen.ai" },
      { name: "b", value: "2", domain: "sg-member.qwen.com" },
      { name: "c", value: "3", domain: ".google.com" },
    ]).map((c) => c.name)).toEqual(["a", "b"]);
  });

  it("renews the token with the refresh cookie and reads limits without the browser", async () => {
    writeSessionSnapshot(snapshot());
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, headers: init?.headers as Record<string, string> });
      if (u.includes("/auths/refresh")) return json({ success: true, data: { access_token: jwt(exp) } });
      if (u.includes("credits/query")) return json({ success: true, data: { entitlements: [{ entitlementCode: "model_shared_usage", balance: 400, total: 500 }] } });
      if (u.includes("agent/usage")) return json({ success: true, data: { status: "ok", remainingPercent: 50 } });
      return json({ success: true, data: { memberType: "plus", memberName: "Plus" } });
    }) as unknown as typeof fetch;
    const client = DirectQwenClient.load(fetchImpl)!;
    const limits = buildUsageLimits(await client.accountServiceRequests(USAGE_LIMIT_REQUESTS));
    expect(limits.plan?.name).toBe("Plus");
    expect(limits.pools[0]).toMatchObject({ balance: 400, total: 500 });
    const refresh = calls.find((c) => c.url.includes("/auths/refresh"))!;
    expect(refresh.headers.cookie).toContain("refresh_token=r1");
    expect(refresh.headers["x-request-origin"]).toBe("https://chat.qwen.ai");
    expect(calls.find((c) => c.url.includes("credits/query"))!.headers.authorization).toBe(`Bearer ${jwt(exp)}`);
    expect(readSessionSnapshot()?.tokenExpiresAt).toBe(exp * 1000);

    // A still-valid token is reused.
    await DirectQwenClient.load(fetchImpl)!.token();
    expect(calls.filter((c) => c.url.includes("/auths/refresh"))).toHaveLength(1);
  });

  it("reports a session the account services refuse", async () => {
    writeSessionSnapshot(snapshot({ token: jwt(Math.floor(Date.now() / 1000) + 3600), tokenExpiresAt: Date.now() + 3_600_000 }));
    const fetchImpl = (async () => json({ success: false, httpCode: 401, errorMsg: "NOT_LOGIN" })) as unknown as typeof fetch;
    await expect(DirectQwenClient.load(fetchImpl)!.accountServiceRequests(USAGE_LIMIT_REQUESTS)).rejects.toThrow(/refused/);
  });

  it("stops trying the chat API without the browser after it refuses", async () => {
    writeSessionSnapshot(snapshot({ token: "t", tokenExpiresAt: Date.now() + 3_600_000 }));
    const fetchImpl = vi.fn(async () => json({ success: false, data: { code: "Unauthorized" } })) as unknown as typeof fetch;
    expect(await DirectQwenClient.load(fetchImpl)!.chatApiGet("/api/v2/chats/?page=1")).toBeUndefined();
    expect(readSessionSnapshot()?.chatApiBlockedUntil).toBeGreaterThan(Date.now());
    expect(await DirectQwenClient.load(fetchImpl)!.chatApiGet("/api/v2/chats/?page=1")).toBeUndefined();
    // The request and the one renewal tried before giving up; nothing for the second request.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("returns chat API data when Qwen accepts the request", async () => {
    writeSessionSnapshot(snapshot({ token: "t", tokenExpiresAt: Date.now() + 3_600_000 }));
    const fetchImpl = (async () => json({ success: true, data: [{ id: "c1" }] })) as unknown as typeof fetch;
    const res = await DirectQwenClient.load(fetchImpl)!.chatApiGet("/api/v2/chats/?page=1");
    expect(res?.json).toEqual({ success: true, data: [{ id: "c1" }] });
  });

  it("keeps a rotated refresh token for Chrome", async () => {
    writeSessionSnapshot(snapshot());
    const fetchImpl = (async () => json(
      { success: true, data: { access_token: jwt(Math.floor(Date.now() / 1000) + 3600) } },
      { headers: { "set-cookie": "refresh_token=r2; Path=/; HttpOnly" } },
    )) as unknown as typeof fetch;
    await DirectQwenClient.load(fetchImpl)!.token();
    const snap = readSessionSnapshot()!;
    expect(snap.cookies.find((c) => c.name === "refresh_token")?.value).toBe("r2");
    expect(snap.cookiesChangedAt).toBeGreaterThan(0);
  });
});

describe("browser activity", () => {
  beforeEach(() => {
    vi.stubEnv("CHATRIG_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "qwen-activity-")));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("records activity and reads the idle setting", () => {
    expect(lastBrowserActivity()).toBe(0);
    touchBrowserActivity(Date.now() + 60_000);
    expect(lastBrowserActivity()).toBeGreaterThan(0);
    expect(browserIdleMinutes()).toBe(10);
    vi.stubEnv("CHATRIG_BROWSER_IDLE_MINUTES", "0");
    expect(browserIdleMinutes()).toBe(0);
  });
});
