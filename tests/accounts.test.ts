import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { accountHome, getHarnessPaths, listAccounts, validateAccountName, inService } from "../src/config.js";
import { AccountPool, chatRef, knownExhausted, parseChatRef } from "../src/qwen/accounts.js";
import { deleteChats } from "../src/agent/chat-cleanup.js";
import { AgentSession } from "../src/agent/session.js";
import { saveLimitsCache, type QwenUsageLimits } from "../src/qwen/limits.js";
import { createQuotaServer } from "../src/qwen/quota-server.js";
import { QWEN_LIMIT_REACHED_PREFIX, QwenApiError } from "../src/errors.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams, type QwenTurnResult } from "../src/qwen/protocol.js";

let home: string;
const saved = { ...process.env };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-accounts-"));
  process.env.CHATRIG_HOME = home;
  delete process.env.CHATRIG_ACCOUNT;
  delete process.env.CHATRIG_ACCOUNT_FAILOVER;
});

afterEach(() => {
  for (const key of ["CHATRIG_HOME", "CHATRIG_ACCOUNT", "CHATRIG_ACCOUNT_FAILOVER"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/** A mock account: its own chats, optionally out of limits. */
class AccountBackend extends MockQwenBackend {
  readonly sent: QwenStreamTurnParams[] = [];
  constructor(readonly account: string, private readonly exhausted = false) {
    super();
  }
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    this.sent.push(params);
    if (this.exhausted) throw new QwenApiError(`${QWEN_LIMIT_REACHED_PREFIX} Qwen4-Max daily limit resets at 09:00.`);
    return super.streamTurn(params, callbacks, signal);
  }
}

function chatIds(backend: MockQwenBackend): string[] {
  return [...(backend as unknown as { chats: Map<string, unknown> }).chats.keys()];
}

function limitsWith(usedPercent: number): QwenUsageLimits {
  return {
    pools: [{ code: "shared", label: "Model usage", balance: 100, total: 500, perModel: [{ model: "qwen4-max", scope: "day", usedPercent, refreshAt: Date.now() + 3_600_000 }] }],
  } as QwenUsageLimits;
}

it("keeps the default account in the harness home and named accounts under accounts/", () => {
  expect(accountHome()).toBe(home);
  expect(getHarnessPaths().chromeProfileDir).toBe(path.join(home, "chrome-profile"));
  process.env.CHATRIG_ACCOUNT = "work";
  const paths = getHarnessPaths();
  expect(paths.accountHome).toBe(path.join(home, "accounts", "work"));
  expect(paths.chromeProfileDir).toBe(path.join(home, "accounts", "work", "chrome-profile"));
  // Logs, jobs and statistics stay shared.
  expect(paths.home).toBe(home);
  fs.mkdirSync(path.join(home, "accounts", "work"), { recursive: true });
  fs.mkdirSync(path.join(home, "accounts", "alt"), { recursive: true });
  expect(listAccounts()).toEqual(["default", "alt", "work"]);
  expect(() => validateAccountName("../x")).toThrow(/Invalid account name/);
  expect(validateAccountName("Work")).toBe("work");
});

it("addresses chats of other accounts by account and deletes each through its own backend", async () => {
  expect(chatRef("default", "c1")).toBe("c1");
  expect(chatRef("work", "c1")).toBe("work:c1");
  expect(parseChatRef("work:c1")).toEqual({ account: "work", chatId: "c1", service: "qwen" });
  expect(parseChatRef("work:c_3c651aef1e0978b3")).toMatchObject({ account: "work", service: "gemini" });
  const main = new AccountBackend("default");
  const work = new AccountBackend("work");
  const a = await main.createChat("qwen3.7-plus");
  const b = await work.createChat("qwen3.7-plus");
  const res = await deleteChats((account) => (account === "work" ? work : main), [a, `work:${b}`]);
  expect(res.deleted).toEqual([a, `work:${b}`]);
  expect(chatIds(work)).not.toContain(b);
  // A single backend cannot reach another account's chats: they are skipped, not lost.
  const c = await work.createChat("qwen3.7-plus");
  expect((await deleteChats(main, [`work:${c}`])).skipped).toEqual([`work:${c}`]);
});

it("picks the next signed-in account, skipping one whose cached limits are used up", () => {
  const pool = new AccountPool(new AccountBackend("default"), {
    create: (account) => new AccountBackend(account),
    accounts: (service) => (service === "qwen" ? ["default", "alt", "work"] : []),
  });
  const qwen = (account: string) => ({ service: "qwen" as const, account });
  expect(pool.next(qwen("default"), "qwen4-max", new Set(["qwen:default"]))).toEqual(qwen("alt"));
  saveLimitsCache(limitsWith(100), Date.now(), "alt");
  expect(knownExhausted("alt", "qwen4-max")).toBe(true);
  expect(pool.next(qwen("default"), "qwen4-max", new Set(["qwen:default"]))).toEqual(qwen("work"));
  expect(pool.next(qwen("work"), "qwen4-max", new Set(["qwen:work"]))).toEqual(qwen("default"));
  process.env.CHATRIG_ACCOUNT_FAILOVER = "0";
  expect(pool.next(qwen("default"), "qwen4-max", new Set(["qwen:default"]))).toBeUndefined();
});

it("moves to another web chat once every account of this one is used up", () => {
  const pool = new AccountPool(new AccountBackend("default"), {
    create: (account) => new AccountBackend(account),
    accounts: () => ["default"],
  });
  // The services in turn: Gemini Web after Qwen Web, then ChatGPT and Claude.
  expect(pool.next({ service: "qwen", account: "default" }, "qwen3.7-plus", new Set(["qwen:default"]))).toEqual({ service: "gemini", account: "default" });
  expect(pool.next({ service: "gemini", account: "default" }, "gemini-auto", new Set(["qwen:default", "gemini:default"]))).toEqual({ service: "chatgpt", account: "default" });
  expect(pool.next({ service: "chatgpt", account: "default" }, "gpt-6.2", new Set(["qwen:default", "gemini:default", "chatgpt:default"]))).toEqual({ service: "claude", account: "default" });
  expect(pool.next({ service: "claude", account: "default" }, "claude-sonnet-5-5", new Set(["qwen:default", "gemini:default", "chatgpt:default", "claude:default"]))).toBeUndefined();
});

it("continues on another account in a new chat when the account runs out of limits", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-accounts-cwd-"));
  const main = new AccountBackend("default", true);
  const work = new AccountBackend("work");
  const pool = new AccountPool(main, { create: (account) => (account === "work" ? work : new AccountBackend(account)), accounts: () => ["default", "work"] });
  const session = new AgentSession({ cwd, backend: main, model: "qwen4-max", accounts: pool, mode: "full-access" });
  const notices: string[] = [];
  const res = await session.runTurn("Explain the build", { onNotice: (n) => notices.push(n) });
  expect(res.stopReason).toBe("end_turn");
  expect(session.account).toBe("work");
  expect(work.sent).toHaveLength(1);
  expect(work.sent[0].content).toContain("Explain the build");
  expect(notices.join("\n")).toMatch(/Account "default" has used up its Qwen Web limit.*account "work"/s);
  // The chat it opened belongs to the session, addressed by account.
  expect(session.ownedChatIds.some((ref) => ref.startsWith("work:"))).toBe(true);
  // Reloaded later, the session stays on the account it moved to.
  const snapshot = session.snapshot();
  expect(snapshot.account).toBe("work");
  const reloaded = new AgentSession({ cwd, backend: main, model: "qwen4-max", accounts: pool });
  reloaded.restore(snapshot);
  expect(reloaded.account).toBe("work");
});

it("moves a Gemini session to another account with a model that account's plan offers", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-accounts-cwd-"));
  const gemini = (backend: AccountBackend) => Object.assign(backend, { provider: "gemini" as const });
  const main = gemini(new AccountBackend("default", true));
  const free = gemini(new AccountBackend("free"));
  // Gemini's limits live in Gemini's own home.
  inService("gemini", () => saveLimitsCache({ plan: { name: "Free", type: "TIER0" }, pools: [], errors: [] } as unknown as QwenUsageLimits, Date.now(), "free"));
  const pool = new AccountPool(main, { create: () => free, accounts: () => ["default", "free"] });
  const session = new AgentSession({ cwd, backend: main, model: "gemini-4-hydrogen", accounts: pool, mode: "full-access" });
  const notices: string[] = [];
  const res = await session.runTurn("Explain the build", { onNotice: (n) => notices.push(n) });
  expect(res.stopReason).toBe("end_turn");
  expect(session.account).toBe("free");
  expect(free.sent[0].model).toBe("gemini-auto");
  expect(notices.join("\n")).toMatch(/used up its Gemini Web limit.*continuing with gemini-auto/s);
});

it("reports the limit when no other account can take over", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-accounts-cwd-"));
  const main = new AccountBackend("default", true);
  const pool = new AccountPool(main, { create: (account) => new AccountBackend(account, true), accounts: () => ["default", "work"] });
  const session = new AgentSession({ cwd, backend: main, model: "qwen4-max", accounts: pool });
  await expect(session.runTurn("Hello", {})).rejects.toThrow(QWEN_LIMIT_REACHED_PREFIX);
});

it("serves each account's limits to T3 Code by ?account=", async () => {
  saveLimitsCache(limitsWith(10), Date.now(), "default");
  saveLimitsCache(limitsWith(90), Date.now(), "work");
  const server = createQuotaServer({ fetchLimits: async () => undefined });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const get = async (q: string) => (await fetch(`http://127.0.0.1:${port}/t3/quota${q}`)).json() as Promise<{ accounts: Array<{ windows: Array<{ usedPercent: number }> }> }>;
    const def = await get("?instance=qwen_web");
    const work = await get("?account=work&instance=qwen_web_work");
    expect(JSON.stringify(def)).not.toEqual(JSON.stringify(work));
    expect((await fetch(`http://127.0.0.1:${port}/t3/quota?account=../x`)).status).toBe(400);
  } finally {
    server.close();
  }
});
