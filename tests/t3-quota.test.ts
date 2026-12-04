import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLimitsCache, saveLimitsCache, toT3Quota, type QwenUsageLimits } from "../src/qwen/limits.js";
import { startQuotaServer } from "../src/qwen/quota-server.js";

const limits: QwenUsageLimits = {
  plan: { name: "Plus", type: "plus" },
  pools: [
    {
      code: "model_shared_usage", label: "Model usage (shared pool)", balance: 380, total: 500, resetAt: Date.UTC(2026, 11, 5),
      perModel: [{ model: "qwen3.7-plus", scope: "DAILY", usedPercent: 24 }],
    },
    { code: "task_assistant", label: "Agent mode / Deep Research credits", balance: 0, total: 0, perModel: [] },
  ],
  agent: { status: "ok", remainingPercent: 70, exhausted: [] },
  errors: [],
};

describe("T3 quota source", () => {
  beforeEach(() => {
    vi.stubEnv("QWEN_HARNESS_HOME", fs.mkdtempSync(path.join(os.tmpdir(), "qwen-quota-")));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("maps Qwen limits to T3 windows", () => {
    const quota = toT3Quota(limits, "qwen_web", Date.UTC(2026, 11, 4));
    expect(quota.version).toBe(1);
    const [account] = quota.accounts;
    expect(account).toMatchObject({ id: "qwen-web", label: "Qwen Web · Plus", providerInstanceId: "qwen_web" });
    expect(account.windows).toEqual([
      { id: "pool:model_shared_usage", kind: "other", label: "Model usage (shared pool) (380/500 left)", usedPercent: 24, resetsAt: "2026-12-05T00:00:00.000Z" },
      { id: "model:model_shared_usage:qwen3.7-plus", kind: "other", label: "qwen3.7-plus daily limit", usedPercent: 24 },
      { id: "agent", kind: "other", label: "Agent mode / Deep Research", usedPercent: 30 },
    ]);
  });

  it("serves cached limits and refreshes stale ones", async () => {
    let calls = 0;
    const { server, url } = await startQuotaServer({
      port: 0,
      fetchLimits: async () => {
        calls += 1;
        saveLimitsCache(limits);
        return limits;
      },
    });
    try {
      const first = await (await fetch(`${url}?instance=qwen_web`)).json() as { accounts: Array<{ providerInstanceId?: string }> };
      expect(first.accounts[0].providerInstanceId).toBe("qwen_web");
      expect(calls).toBe(1);
      await fetch(url);
      expect(calls).toBe(1); // fresh cache, no new Qwen request
      expect(readLimitsCache()?.limits.plan?.name).toBe("Plus");
    } finally {
      server.close();
    }
  });

  it("answers 503 when nothing was read yet", async () => {
    const { server, url } = await startQuotaServer({ port: 0, fetchLimits: async () => undefined });
    try {
      expect((await fetch(url)).status).toBe(503);
    } finally {
      server.close();
    }
  });
});
