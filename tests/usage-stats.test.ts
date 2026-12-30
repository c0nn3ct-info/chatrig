import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { AgentSession } from "../src/agent/session.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams } from "../src/qwen/protocol.js";
import { creditTitle, formatUsageReport, parseBilling, UsageLedger } from "../src/qwen/usage-ledger.js";

const NOW = new Date("2026-12-04T15:00:00").getTime();
const DAY = 86_400_000;

it("does not rotate over the kept ledger when another process rotated it first", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "qwen-usage-")), "usage.ndjson");
  const big = 21 * 1024 * 1024;
  const full = () => (fs.writeFileSync(file, ""), fs.truncateSync(file, big));
  full();
  const stat = fs.statSync;
  const spy = vi.spyOn(fs, "statSync").mockImplementationOnce(((...args: Parameters<typeof fs.statSync>) => {
    const seen = stat(...args);
    // Another process rotates between our look at the size and our rename.
    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, "");
    return seen;
  }) as typeof fs.statSync);
  new UsageLedger(file).record("qwen4-max", "t2t", undefined, NOW);
  spy.mockRestore();
  expect(fs.statSync(`${file}.1`).size).toBe(big);
  expect(new UsageLedger(file).read().length).toBe(1);

  // A lock left by a process that died does not stop rotation for good.
  full();
  fs.writeFileSync(`${file}.lock`, "");
  fs.utimesSync(`${file}.lock`, new Date(0), new Date(0));
  new UsageLedger(file).record("qwen4-max", "t2t", undefined, NOW);
  new UsageLedger(file).record("qwen4-max", "t2t", undefined, NOW);
  expect(fs.statSync(file).size).toBeLessThan(big);
  expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

it("logs requests and summarizes them with the plan cost per request", () => {
  const ledger = new UsageLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "qwen-usage-")), "usage.ndjson"));
  ledger.record("qwen3.7-plus", "t2t", { input_tokens: 1000, output_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } }, NOW - 1000);
  ledger.record("qwen3.7-plus", "t2t", { input_tokens: 2000, output_tokens: 70 }, NOW - DAY);
  ledger.record("qwen4-max", "search", { input_tokens: 500, output_tokens: 300 }, NOW - 2 * DAY);
  ledger.record("qwen4-max", "t2t", undefined, NOW - 40 * DAY);

  const billing = parseBilling([
    { name: "plan", data: { memberName: "Plus", productId: "qwen.plus.auto.monthly", expireTime: NOW + 20 * DAY } },
    { name: "prices", data: { plans: [{ productList: [{ productId: "qwen.plus.auto.monthly", showPrice: 179000, currency: "RUB", productUnit: "MONTH" }] }] } },
    { name: "credits", data: { totalCredits: 2040, subscriptionCredits: 2000, bonusCredits: 40, usageList: [{ date: NOW, title: "credits.init.title.daily", amount: 40, state: "+" }] } },
  ]);
  expect(billing.plan).toMatchObject({ name: "Plus", price: 179000, currency: "RUB", unit: "MONTH" });

  const report = formatUsageReport({ records: ledger.read(), days: 7, billing, session: { requests: 1, input: 1000, output: 50, cached: 800, reasoning: 0 }, now: NOW });
  expect(report).toContain("Plan: Plus, 1790.00 RUB per month");
  expect(report).toContain("This session: 1 request, 1.0k input (800 cached), 50 output tokens");
  expect(report).toContain("Last 7 days: 3 requests, 3.5k input (800 cached), 420 output tokens");
  expect(report).toContain("- qwen3.7-plus: 2 requests");
  expect(report).toMatch(/Billing period since \d{4}-11-\d\d: 3 requests from this machine, about 596\.67 RUB per request/);
  expect(report).toContain("Credits: 2040 (subscription 2000, bonus 40)");
  expect(report).toContain("+40 daily credits granted");
  expect(creditTitle("credits.dec.title.podcast")).toBe("podcast spent");
});

it("counts a session's requests and tokens and shows them with /usage", async () => {
  const backend = new MockQwenBackend();
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = async (params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks) => {
    const res = await stream(params, callbacks);
    return { ...res, usage: { input_tokens: 1200, output_tokens: 30 } };
  };
  const session = new AgentSession({ cwd: process.cwd(), backend, model: "qwen3.7-plus" });
  await session.runTurn("one");
  await session.runTurn("two");
  expect(session.usageTotals).toMatchObject({ requests: 2, input: 2400, output: 60 });

  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "usage-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
    await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "usage-test", version: "1" } });
    const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
    await agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "hello" }] });
    await agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "/usage" }] });
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
  const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u as { content: { text: string } }).content.text).join("");
  expect(text).toContain("This session: 1 request, 1.2k input, 30 output tokens");
});
