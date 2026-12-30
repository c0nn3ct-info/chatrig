import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { GeminiReplyStream, decodeReplyPayload, isCannedReply, originalImageUrl } from "../src/gemini/frames.js";
import { geminiChatUrl, GEMINI_MODELS } from "../src/gemini/backend.js";
import { currentProvider, defaultModelFor, getDefaultModelId, harnessRoot, inService, isHeadlessMode, serviceOfChat, serviceOfModel } from "../src/config.js";
import { instructionFileNames } from "../src/agent/instructions.js";
import {
  MockQwenBackend,
  type QwenStreamCallbacks,
  type QwenStreamTurnParams,
  type QwenTurnResult,
} from "../src/qwen/protocol.js";

// ---------- a tiny protobuf writer for synthetic reply frames ----------

type Field = [number, number | string | Field[]];

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

function encode(fields: Field[]): Buffer {
  const parts: number[] = [];
  for (const [num, value] of fields) {
    if (typeof value === "number") {
      parts.push(...varint(num << 3), ...varint(value));
    } else {
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : encode(value);
      parts.push(...varint((num << 3) | 2), ...varint(bytes.length), ...bytes);
    }
  }
  return Buffer.from(parts);
}

/** A reply frame shaped like Gemini Web's: 2 → 7 → 1 → 4 → 4 = the response. */
function replyFrame(seq: number, response: Field[], final = false): string {
  const msg = encode([[2, [[1, seq], [7, [[1, [[1, final ? 1 : 0], [4, [[4, response]]]]]]]]]]);
  return msg.toString("base64");
}

function chunk(messages: Array<[number, unknown[]]>): string {
  const body = JSON.stringify(messages);
  return `${body.length}\n${body}`;
}

const ids: Field = [2, [[1, "c_abc123"], [2, "r_def456"]]];

it("decodes ids, text, thought title, model and the completion flag of a reply frame", () => {
  const frame = decodeReplyPayload(5, replyFrame(5, [
    ids,
    [5, [[1, "rc_1"], [2, [[1, "Hello **world**"]]]]],
    [7, [[6, [[1, "Thinking about greetings"]]]]],
    [15, 1],
    [40, "56fdd199312815e2"],
    [43, "4 Hydrogen"],
  ], true));
  expect(frame).toEqual({
    seq: 5,
    conversationId: "c_abc123",
    responseId: "r_def456",
    candidateId: "rc_1",
    text: "Hello **world**",
    thoughtTitle: "Thinking about greetings",
    model: "4 Hydrogen",
    modelId: "56fdd199312815e2",
    done: true,
  });
  // The chat title comes in a later frame of its own.
  expect(decodeReplyPayload(6, replyFrame(6, [ids, [11, [[1, "Greetings"]]]]))).toMatchObject({ title: "Greetings" });
  // Other channel messages are not reply frames.
  expect(decodeReplyPayload(1, encode([[3, "x"]]).toString("base64"))).toBeUndefined();
});

it("reassembles frames split across network chunks and notices the end of the channel", () => {
  const stream = new GeminiReplyStream();
  const data = [
    chunk([[1, ["noop"]]]),
    chunk([[3, [replyFrame(3, [ids])]]]),
    chunk([[4, [replyFrame(4, [ids, [5, [[1, "rc_1"], [2, [[1, "Hi"]]]]]])]]]),
    chunk([[5, [replyFrame(5, [ids, [5, [[1, "rc_1"], [2, [[1, "Hi there"]]]]], [15, 1]], true)]]]),
    chunk([[6, ["IgA="]]]),
  ].join("");
  const frames = [];
  // Feed it in uneven pieces, as the network delivers it.
  for (let i = 0; i < data.length; i += 37) frames.push(...stream.push(data.slice(i, i + 37)));
  expect(frames.map((f) => f.text)).toEqual([undefined, "Hi", "Hi there"]);
  expect(frames.at(-1)?.done).toBe(true);
  expect(stream.ended).toBe(true);
});

it("reads selected Gemini replies from GraphQL snapshots on the WebChannel downstream", () => {
  const stream = new GeminiReplyStream();
  const snapshot = (text: string, finalResponse: boolean) => ({
    subscriptionId: "1",
    event: { payloadJson: JSON.stringify({ data: { generate: {
      conversationId: "c_abc123",
      requestId: "r_def456",
      conversation: { title: finalResponse ? "Greetings" : null },
      turn: { response: {
        finalResponse,
        modelAttributionName: "4 Hydrogen",
        selectedResponseId: "rc_selected",
        modelResponses: [
          { responseId: "rc_other", textResponse: { text: "Other candidate" } },
          {
            responseId: "rc_selected",
            textResponse: { text },
            thoughts: { thoughtSteps: [{ thoughtHeader: "Greeting the reader" }] },
          },
        ],
        selectedParsedResponse: finalResponse ? { constrainedChildren: [{
          preview: "https://lh3.googleusercontent.com/gg/preview",
          original: "https://lh3.googleusercontent.com/gg-dl/original",
        }] } : null,
      } },
    } } }) },
  });
  const data = chunk([
    [1, ["noop"]],
    [2, [{ sessionResponse: { initialResponse: {} } }]],
    [3, [{ event: { payloadJson: '{"data":' } }]],
    [4, [{ event: { payloadJson: '{"data":{"otherQuery":{}}}' } }]],
    [5, [snapshot("Привет", false)]],
    [6, [snapshot("Привет, мир!", true)]],
    [7, [{ subscriptionId: "1", complete: {} }]],
  ]);
  const frames = [];
  for (let i = 0; i < data.length; i += 29) frames.push(...stream.push(data.slice(i, i + 29)));
  expect(frames.map((frame) => frame.text)).toEqual(["Привет", "Привет, мир!"]);
  expect(frames[0]?.done).toBeUndefined();
  expect(frames[1]).toMatchObject({
    seq: 6,
    conversationId: "c_abc123",
    responseId: "r_def456",
    candidateId: "rc_selected",
    thoughtTitle: "Greeting the reader",
    model: "4 Hydrogen",
    title: "Greetings",
    done: true,
    images: ["https://lh3.googleusercontent.com/gg-dl/original"],
  });
});

it("recognises Gemini's stock refusals but not ordinary short answers", () => {
  expect(isCannedReply("I'm having a hard time fulfilling your request. Can I help you with something else instead?")).toBe(true);
  expect(isCannedReply("Я просто языковая модель. К сожалению, с такими вопросами я помочь не могу.")).toBe(true);
  expect(isCannedReply("Paris")).toBe(false);
  expect(isCannedReply(`${"Sorry, something went wrong".padEnd(400, ".")}`)).toBe(false);
});

it("maps conversation ids to chat links and keeps the model list stable", () => {
  expect(geminiChatUrl("c_5acdbc1710b36f47")).toBe("https://gemini.google.com/app/5acdbc1710b36f47");
  expect(geminiChatUrl("new:1")).toBe("https://gemini.google.com/app");
  expect(GEMINI_MODELS.map((m) => m.id)).toEqual(["gemini-auto", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]);
});

// ---------- provider selection ----------

const saved = { ...process.env };
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-test-"));
  process.env.CHATRIG_HOME = home;
});

afterEach(() => {
  for (const key of ["CHATRIG_HOME", "CHATRIG_PROVIDER", "CHATRIG_DEFAULT_MODEL"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

it("keeps each service's home and default model, and tells a service by its model or chat id", () => {
  delete process.env.CHATRIG_HOME;
  delete process.env.CHATRIG_DEFAULT_MODEL;
  delete process.env.CHATRIG_PROVIDER;
  expect(currentProvider()).toBe("qwen");
  expect(getDefaultModelId()).toBe("qwen3.7-plus");
  expect(inService("gemini", () => harnessRoot())).toBe(path.join(os.homedir(), ".chatrig", "providers", "gemini"));
  process.env.CHATRIG_HOME = home;
  expect(harnessRoot()).toBe(home);
  const geminiRoot = inService("gemini", () => harnessRoot());
  expect(geminiRoot).toBe(path.join(home, "providers", "gemini"));
  // Auto without a plan reading or on a free plan; Hydrogen with Google AI Pro or Ultra.
  expect(defaultModelFor("gemini")).toBe("gemini-auto");
  fs.mkdirSync(geminiRoot, { recursive: true });
  const cache = (type: string) => fs.writeFileSync(path.join(geminiRoot, "limits-cache.json"), JSON.stringify({ fetchedAt: 1, limits: { plan: { name: "x", type }, pools: [], errors: [] } }));
  cache("TIER0");
  expect(defaultModelFor("gemini")).toBe("gemini-auto");
  cache("TIER1");
  expect(defaultModelFor("gemini")).toBe("gemini-4-hydrogen");
  // A configured default counts for its own service only.
  process.env.CHATRIG_DEFAULT_MODEL = "gemini-4-neon";
  expect(defaultModelFor("gemini")).toBe("gemini-4-neon");
  expect(defaultModelFor("qwen")).toBe("qwen3.7-plus");
  delete process.env.CHATRIG_DEFAULT_MODEL;
  expect(serviceOfModel("gemini-4-hydrogen")).toBe("gemini");
  expect(serviceOfModel("qwen3.7-plus")).toBe("qwen");
  expect(serviceOfChat("c_3c651aef1e0978b3")).toBe("gemini");
  expect(serviceOfChat("8f3a5c1e-4c1e-9a2b-3aea-e21f6c47aa01")).toBe("qwen");
  expect(inService("gemini", () => instructionFileNames())).toEqual(["AGENTS.md", "GEMINI.md"]);
  // A helper daemon learns its service from CHATRIG_PROVIDER.
  process.env.CHATRIG_PROVIDER = "gemini";
  expect(currentProvider()).toBe("gemini");
  process.env.CHATRIG_PROVIDER = "other";
  expect(() => currentProvider()).toThrow(/Unknown service/);
  delete process.env.CHATRIG_PROVIDER;
});

// ---------- session behaviour with a Gemini-like backend ----------

/** Creates chats under a provisional id and names them with the first reply, as Gemini does. */
class ProvisionalChatBackend extends MockQwenBackend {
  readonly excludedTools = new Set(["generate_image", "ask_qwen"]);
  readonly prompts: string[] = [];
  chatUrl(chatId: string): string {
    return `https://example.test/app/${chatId}`;
  }
  async createChat(): Promise<string> {
    return "new:1";
  }
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
    this.prompts.push(params.content);
    const chatId = params.chatId.startsWith("new:") ? "c_real" : params.chatId;
    callbacks.onResponseCreated?.({ chatId, responseId: `r_${this.prompts.length}` });
    if (this.prompts.length === 1) {
      return { chatId, responseId: `r_${this.prompts.length}`, thought: "", answer: '<local_tool_call>\n{"name": "generate_image", "arguments": {"prompt": "a cat"}}\n</local_tool_call>' };
    }
    return { chatId, responseId: `r_${this.prompts.length}`, thought: "", answer: "done" };
  }
}

it("owns the chat under its real id and leaves out the tools the backend cannot serve", async () => {
  const backend = new ProvisionalChatBackend();
  const session = new AgentSession({ cwd: home, backend, model: "gemini-auto", mode: "full-access" });
  const res = await session.runTurn("please call the tool", {});
  expect(res.stopReason).toBe("end_turn");
  expect(session.ownedChatIds).toEqual(["c_real"]);
  // The tool list in the first message has no excluded tools...
  expect(backend.prompts[0]).not.toContain('"name":"generate_image"');
  expect(backend.prompts[0]).toContain('"name":"read_file"');
  // ...and a call to one is refused without running it.
  expect(backend.prompts[1]).toContain("is not available with this web chat service");
});

// ---------- batchexecute RPCs, limits and tools ----------

import { chatListRequest, chatUpdateRequest, notebookWebSourceRequest, parseBatchResponse, parseChatHistory, parseChatList, parseConnectors, parseNotebookSources, parseSchedules, parseSkills, notebookTextSourceRequest, scheduleStatusRequest, scheduleUpdateRequest } from "../src/gemini/rpc.js";
import { geminiLimitReached, parseGeminiUsage } from "../src/gemini/limits.js";
import { toT3Quota } from "../src/qwen/limits.js";
import { builtinToolSpecs, serviceTools } from "../src/agent/tools.js";

function batch(rpc: string, payload: unknown): string {
  const line = JSON.stringify([["wrb.fr", rpc, JSON.stringify(payload), null, null, null, "generic"], ["di", 120]]);
  return `)]}'\n\n${line.length}\n${line}\n25\n[["e",4,null,null,140]]\n`;
}

it("reads the chat list and a chat's turns from batchexecute responses", () => {
  const list = parseChatList(parseBatchResponse(batch("MaZiqc", [null, "cursor-2", [
    ["c_aaa", "First chat", true, null, null, [1796484742, 595797000], null, null, null, 1, null, null, null, null, null, null, null, null, null, null, null, "rc_1", null, null, 1],
    ["c_bbb", "Second chat", null, null, null, [1796467662, 0]],
  ]]), "MaZiqc"));
  expect(list.next).toBe("cursor-2");
  expect(list.chats).toEqual([
    { id: "c_aaa", title: "First chat", chatType: "t2t", updatedAt: 1796484742, pinned: true },
    { id: "c_bbb", title: "Second chat", chatType: "t2t", updatedAt: 1796467662, pinned: undefined },
  ]);
  expect(chatListRequest(30)).toEqual([30, null, [null, null, 1, null, null, null, null, null, null, 1]]);

  const turn = (r: string, prompt: string, answer: string, ts: number) => [
    ["c_aaa", r], null, [[prompt], 1, null, 1, "cf41b0e0dd7d53e5"],
    [[["rc_" + r, [answer]]], null, null, "rc_" + r, null, null, null, null, "US", true, null, null, null, null, "cf41", null, null, "cf41", null, null, null, "4 Hydrogen"],
    [ts, 0],
  ];
  // Newest turn first, as Gemini returns them.
  const history = parseChatHistory("c_aaa", [[turn("r_2", "second?", "two", 20), turn("r_1", "first?", "one", 10)], null, null, []], "First chat");
  expect(history.messages.map((m) => [m.role, m.content])).toEqual([["user", "first?"], ["assistant", "one"], ["user", "second?"], ["assistant", "two"]]);
  expect(history.currentId).toBe("r_2");
  expect(history.messages[2].parentId).toBe("r_1");
  expect(history.models).toEqual(["4 Hydrogen"]);
  expect(chatUpdateRequest("c_aaa", "New", true)).toEqual([null, [["title", "pinned"]], ["c_aaa", "New", 1]]);
  expect(() => parseBatchResponse(")]}'\n\n[[\"wrb.fr\",\"GzXR5e\",null,null,null,[3],\"generic\"]]", "GzXR5e")).toThrow(/GzXR5e failed/);
});

it("maps Gemini's usage windows to limits and T3 Code usage bars", () => {
  const usage = [{
    data: { viewer: { if_can_see_usage_limits: { rpcs: { getUsageInfo: {
      subscriptionTier: "TIER0",
      pools: [
        { poolType: "GXU_WEEKLY", percentageUsed: 0.5, remainingCredits: "6000", gxu: { windowRefreshesAt: "2026-12-12T08:47:27Z" } },
        { poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.25, remainingCredits: "450", gxu: { windowRefreshesAt: "2026-12-05T14:47:27Z" } },
      ],
    } } } } },
  }];
  const limits = parseGeminiUsage(usage);
  expect(limits.plan?.name).toBe("Free");
  expect(limits.pools.map((p) => [p.code, p.balance, p.total])).toEqual([["gemini_5h", 450, 600], ["gemini_weekly", 6000, 12000]]);
  expect(geminiLimitReached(limits)).toBeUndefined();
  const t3 = toT3Quota(limits, { service: { id: "gemini-web", name: "Gemini Web" }, now: Date.parse("2026-12-05T12:00:00Z") });
  expect(t3.accounts[0].id).toBe("gemini-web");
  expect(t3.accounts[0].label).toBe("Free plan");
  expect(t3.accounts[0].windows.map((w) => [w.kind, w.label, w.usedPercent])).toEqual([
    ["session", "5-hour window 450/600", 25],
    ["weekly", "This week 6000/12.0k", 50],
  ]);
  const spent = parseGeminiUsage([{ data: { viewer: { if_can_see_usage_limits: { rpcs: { getUsageInfo: {
    pools: [{ poolType: "GXU_FIVE_HOURLY", percentageUsed: 1, remainingCredits: "0", gxu: { windowRefreshesAt: "2099-01-01T00:00:00Z" } }],
  } } } } } }]);
  expect(geminiLimitReached(spent)).toMatch(/5-hour usage is used up/);
});

it("offers every service's tools in one list, each routed to its own service", () => {
  const specs = builtinToolSpecs();
  const names = specs.map((t) => t.name);
  expect(names).toEqual(expect.arrayContaining(["qwen_web", "ask_qwen", "gemini_web", "ask_gemini", "gemini_chats", "qwen_chats", "generate_image", "read_file"]));
  // One image tool, drawn by any service.
  expect(names.filter((n) => n === "generate_image")).toHaveLength(1);
  const image = specs.find((t) => t.name === "generate_image")!;
  expect((image.parameters as { properties: Record<string, { enum?: string[] }> }).properties.service.enum).toEqual(["qwen", "gemini", "chatgpt"]);
  expect(serviceTools("gemini").has("gemini_web")).toBe(true);
  expect(serviceTools("qwen").has("qwen_web")).toBe(true);
});

it("cleans Gemini's rendering artifacts from reply text", async () => {
  const { cleanReplyText } = await import("../src/gemini/frames.js");
  expect(cleanReplyText('{"url": "[https://example.com](https://example.com)"} [docs](https://x.y)')).toBe('{"url": "https://example.com"} [docs](https://x.y)');
  expect(cleanReplyText('Blue.[cite: 1]')).toBe("Blue.");
  expect(cleanReplyText('<TextBox text="Bonjour"/>')).toBe("Bonjour");
  expect(cleanReplyText('Weather:\nhttp://googleusercontent.com/card_content/0')).toBe("Weather:");
  expect(cleanReplyText('<Image alt="A leaf" src="image_agent_tag_1"/>')).toBe("[image: A leaf]");
});

it("parses skills and notebook sources, and builds the website source request", () => {
  const skills = parseSkills([[
    ["f669", "meeting-notes", "Use for meeting notes.", "Summarize.", true, "", [[["SKILL.md", "", "text/markdown"]]], "---\nname: meeting-notes\n---\nSummarize.\n", "https://example.invalid/d", [1796504187, 60168029], false, "", null, "2dce", 0, 1],
    ["bad"],
  ]]);
  expect(skills).toEqual([{ id: "f669", name: "meeting-notes", description: "Use for meeting notes.", instructions: "Summarize.", enabled: true, skillMd: "---\nname: meeting-notes\n---\nSummarize.\n", createdAt: 1796504187 }]);

  const notebook = [["notebooks/nb1", ["Notes", null, null, null, null, null, ["", null, null, [], []], null, null, null, [[
    [null, 3, "notes.md", null, null, "notebooks/nb1/sources/s1", null, [null, "https://example.invalid/f"], null, [1796504781, 0]],
    [null, 0, "https://example.com/", null, null, "notebooks/nb1/sources/s2", null, null, null, [1796504790, 0]],
  ]]]]];
  expect(parseNotebookSources(notebook)).toEqual([
    { ref: "notebooks/nb1/sources/s1", id: "s1", title: "notes.md", ready: true, addedAt: 1796504781 },
    { ref: "notebooks/nb1/sources/s2", id: "s2", title: "https://example.com/", ready: false, addedAt: 1796504790 },
  ]);
  expect(notebookWebSourceRequest("nb1", "https://example.com/")).toEqual(["notebooks/nb1", [null, "https://example.com/", null, ["https://example.com/"], null, null, null, null, "text/html"], [1, 3]]);
});

it("parses scheduled tasks and builds the pause request", () => {
  const row = ["a54b", "daily hello", true, [[9]], null, null, "America/Chicago", "Reply hello.", "", 1, null, "c_2872", null, null, null, null, null, null, null, null, null, null, null, "Daily around 9:00 AM", 1];
  const [schedule] = parseSchedules([[row], false, 1]);
  expect(schedule).toMatchObject({ id: "a54b", name: "daily hello", active: true, when: "Daily around 9:00 AM", timeZone: "America/Chicago", plan: "Reply hello.", chatId: "c_2872" });
  const [paused] = scheduleStatusRequest(schedule, false) as unknown[][];
  expect(paused[2]).toBeNull();
  expect(paused[9]).toBe(2);
  expect(paused[23]).toBe("Daily around 9:00 AM");
  expect(parseSchedules([null, false, 1])).toEqual([]);
});

it("runs Gemini Web headless unless asked for a window, and lists the models a plan offers", async () => {
  const { geminiModelInfos } = await import("../src/gemini/models.js");
  const savedHeadless = process.env.CHATRIG_HEADLESS;
  const savedDisplay = process.env.DISPLAY;
  try {
    process.env.DISPLAY = ":1";
    delete process.env.CHATRIG_HEADLESS;
    process.env.CHATRIG_PROVIDER = "gemini";
    expect(isHeadlessMode()).toBe(true);
    process.env.CHATRIG_HEADLESS = "0";
    expect(isHeadlessMode()).toBe(false);
    delete process.env.CHATRIG_HEADLESS;
    process.env.CHATRIG_PROVIDER = "qwen";
    expect(isHeadlessMode()).toBe(false);
  } finally {
    if (savedDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = savedDisplay;
    if (savedHeadless === undefined) delete process.env.CHATRIG_HEADLESS;
    else process.env.CHATRIG_HEADLESS = savedHeadless;
    delete process.env.CHATRIG_PROVIDER;
  }
  expect(geminiModelInfos("TIER0").map((m) => m.id)).toEqual(["gemini-auto"]);
  expect(geminiModelInfos("TIER1").map((m) => m.id)).toEqual(["gemini-auto", "gemini-4-hydrogen", "gemini-4-neon"]);
  expect(geminiModelInfos().map((m) => m.id)).toHaveLength(4);
});

it("builds schedule updates, text sources and reads connectors", () => {
  const daily = parseSchedules([[["s1", "hello", true, [[9]], null, null, "America/Chicago", "Say hi.", "", 1, null, "c_1"]]])[0];
  const [weekly] = scheduleUpdateRequest(daily, { days: ["mon", "fri", "sun"], hour: 10, name: "hi" }) as unknown[][];
  expect(weekly[1]).toBe("hi");
  expect(weekly[3]).toBeNull();
  expect(weekly[4]).toEqual([[1, 5, 7], [10]]);
  const [back] = scheduleUpdateRequest(parseSchedules([[weekly]])[0], { days: [] }) as unknown[][];
  expect(back[3]).toEqual([[10]]);
  expect(back[4]).toBeNull();
  expect(notebookTextSourceRequest("nb1", "Note", "text")).toEqual(["notebooks/nb1", [null, "Note", null, null, null, ["text", 1], null, null, "text/plain"], [1, 3]]);
  const row = (id: string, name: string, on: boolean) => { const r: unknown[] = [[id], name, "", "", `${name} app`]; r[20] = on; return r; };
  expect(parseConnectors([[row("notebooklm_mcp", "Gemini Notebook", true)], [row("airtable_mcp", "Airtable", false), row("notebooklm_mcp", "Gemini Notebook", true)]])).toEqual([
    { id: "notebooklm_mcp", name: "Gemini Notebook", description: "Gemini Notebook app", connected: true },
    { id: "airtable_mcp", name: "Airtable", description: "Airtable app", connected: false },
  ]);
});

it("asks for generated images at their original size", () => {
  const token = "AHiVA1nMZervpxpCSsCOb8lm1AxVWIFZ";
  expect(originalImageUrl(`https://lh3.googleusercontent.com/gg-dl/${token}`)).toBe(`https://lh3.googleusercontent.com/gg-dl/${token}=s0`);
  expect(originalImageUrl(`https://lh3.googleusercontent.com/gg/${token}=s512`)).toBe(`https://lh3.googleusercontent.com/gg/${token}=s0`);
  // Other links (videos, music) are left as they are.
  const media = "https://contribution.usercontent.google.com/download?c=abc&filename=a.mp4";
  expect(originalImageUrl(media)).toBe(media);
});
