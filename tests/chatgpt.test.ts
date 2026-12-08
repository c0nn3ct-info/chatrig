// ChatGPT as the third web chat: the reply stream decoder, history and list readers, limits, models, service
// detection by model and chat id, the composer's paste pieces, and the agent's routing of ChatGPT tools.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { builtinToolSpecs, describeToolCall, executeBuiltinTool, serviceTools } from "../src/agent/tools.js";
import { chatgptChatId, customInstructionsPatch, deepResearchState, parseApps, parseChatGptHistory, parseChatList, parseCustomInstructions, parseProjectFiles, parseProjectList, parseTasks, scheduleIcs, scheduleOf, scheduleProblem, scheduleText, timingModeFor, turnFromEnd, userText } from "../src/chatgpt/api.js";
import { branchChatId, chatgptChatUrl, isChatGptChat, parseBranchChatId, pasteChunks } from "../src/chatgpt/backend.js";
import { chatgptLimitReached, parseChatGptUsage } from "../src/chatgpt/limits.js";
import { chatgptModelId, expectedSlugs, parseChatGptModels, powerFor, CHATGPT_MODELS } from "../src/chatgpt/models.js";
import { ChatGptReplyStream, cleanReplyText, streamableText } from "../src/chatgpt/stream.js";
import {
  currentProvider,
  defaultModelFor,
  harnessRoot,
  inService,
  isHeadlessMode,
  isProvisionalChatId,
  serviceName,
  serviceOfChat,
  serviceOfModel,
} from "../src/config.js";
import { instructionFileNames } from "../src/agent/instructions.js";
import { scopedBackend } from "../src/backends.js";
import { AccountPool, chatRef, parseChatRef } from "../src/qwen/accounts.js";
import { toT3Quota } from "../src/qwen/limits.js";
import { MockQwenBackend, type QwenChatHistory, type QwenStreamCallbacks, type QwenStreamTurnParams, type QwenTurnResult } from "../src/qwen/protocol.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-chatgpt-"));
  process.env.CHATRIG_HOME = home;
});
afterEach(() => {
  delete process.env.CHATRIG_HOME;
  delete process.env.CHATRIG_HEADLESS;
  fs.rmSync(home, { recursive: true, force: true });
});

// ---------- reply stream ----------

const sse = (...events: Array<[string | undefined, unknown]>) =>
  events.map(([name, data]) => `${name ? `event: ${name}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");

const CHAT = "6b172678-adbc-83e9-a94f-032d10ad7f8a";

function message(id: string, role: string, content: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id, author: { role, name: null, metadata: {} }, content, status: "in_progress", recipient: "all", channel: null, metadata: {}, ...extra };
}

it("decodes the v1 delta stream: new messages, patches, the append shorthand and the end", () => {
  const body = sse(
    ["delta_encoding", '"v1"'],
    [undefined, { type: "input_message", input_message: { id: "u1", author: { role: "user" } }, conversation_id: CHAT }],
    ["delta", { p: "", o: "add", v: { message: message("s1", "system", { content_type: "text", parts: [""] }, { metadata: { is_visually_hidden_from_conversation: true } }), conversation_id: CHAT }, c: 0 }],
    ["delta", { v: { message: message("a1", "assistant", { content_type: "text", parts: ["Iron"] }, { channel: "final", metadata: { resolved_model_slug: "gpt-6-2-thinking" } }), conversation_id: CHAT }, c: 1 }],
    ["delta", { o: "patch", v: [{ p: "/message/content/parts/0", o: "append", v: " dreams" }, { p: "/message/metadata/model_dil_v2/constants", o: "append", v: { 0: "x" } }] }],
    ["delta", { v: [{ p: "/message/content/parts/0", o: "append", v: " in red" }] }],
    ["delta", { v: "." }],
    ["delta", { v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }, { p: "/message/end_turn", o: "replace", v: true }] }],
    [undefined, { type: "message_stream_complete", conversation_id: CHAT }],
    [undefined, "[DONE]"],
  );
  const stream = new ChatGptReplyStream();
  // Chunks cut anywhere, as the network delivers them.
  for (let i = 0; i < body.length; i += 23) stream.push(body.slice(i, i + 23));
  stream.end();
  const reply = stream.reply();
  expect(reply.conversationId).toBe(CHAT);
  expect(reply.inputMessageId).toBe("u1");
  expect(reply.responseId).toBe("a1");
  expect(reply.text).toBe("Iron dreams in red.");
  expect(reply.model).toBe("gpt-6-2-thinking");
  expect(reply.done).toBe(true);
});

it("keeps thought summaries apart from the reply and collects generated images once", () => {
  const image = { content_type: "image_asset_pointer", asset_pointer: "sediment://file_00aa", width: 1024, height: 1024 };
  const body = sse(
    ["delta", { v: { message: message("t1", "assistant", { content_type: "thoughts", thoughts: [{ summary: "Searched 2 websites", content: "" }] }), conversation_id: CHAT }, c: 0 }],
    ["delta", { v: { message: message("x1", "tool", { content_type: "multimodal_text", parts: [image] }, { channel: "final" }), conversation_id: CHAT }, c: 1 }],
    ["delta", { v: { message: message("x2", "tool", { content_type: "multimodal_text", parts: [image] }, { channel: "commentary", metadata: { is_visually_hidden_from_conversation: true } }), conversation_id: CHAT }, c: 2 }],
    ["delta", { v: { message: message("c1", "assistant", { content_type: "text", parts: ["call"] }, { recipient: "web.run" }), conversation_id: CHAT }, c: 3 }],
    ["delta", { v: { message: message("a1", "assistant", { content_type: "text", parts: ["Here it is."] }, { channel: "final" }), conversation_id: CHAT }, c: 4 }],
    [undefined, "[DONE]"],
  );
  const stream = new ChatGptReplyStream();
  stream.push(body);
  const reply = stream.reply();
  expect(reply.thoughts).toEqual(["Searched 2 websites"]);
  expect(reply.images).toEqual(["sediment://file_00aa"]);
  // The tool call to web.run is not part of the reply.
  expect(reply.text).toBe("Here it is.");
});

it("reports a stream error and replaces citation markers with their links", () => {
  const stream = new ChatGptReplyStream();
  stream.push(sse([undefined, { type: "error", message: "Something went wrong." }]));
  expect(stream.reply().error).toBe("Something went wrong.");

  const marker = "\uE200cite\uE202turn0search0\uE201";
  const text = `Node 26 is current.${marker}`;
  expect(cleanReplyText(text, [{ matched_text: marker, alt: " ([nodejs.org](https://nodejs.org/en?utm_source=chatgpt.com))" }]))
    .toBe("Node 26 is current. ([nodejs.org](https://nodejs.org/en))");
  expect(cleanReplyText(`A${marker}B \uE200entity\uE202["company","OpenAI",{}]\uE201`)).toBe("AB OpenAI");
  // The model's <escape> wrapper is the page's markup, and a half-streamed one is held back.
  expect(cleanReplyText("<escape><local_tool_call>{}</local_tool_call></escape>")).toBe("<local_tool_call>{}</local_tool_call>");
  expect(cleanReplyText("<escape>done</esc")).toBe("done");
  expect(cleanReplyText('SQLite is public domain. <Cite refs={["turn1search0","turn1search1"]}/>\n<Button />')).toBe("SQLite is public domain.\n<Button />");
  // Status badges keep their text, outside code only.
  expect(cleanReplyText('**Red**\n<badge color="warning">Image not completed</badge>\n```html\n<badge color="x">kept</badge>\n```'))
    .toBe('**Red**\nImage not completed\n```html\n<badge color="x">kept</badge>\n```');
  // A weather card of the page reads as lines, a row's items on one line.
  const card = '<card gap={2}>\n  <caption>Oslo · 8:40 AM</caption>\n  <row align="center">\n    <icon name="sun" size="3xl"/>\n    <title size="2xl" tabularNums={true}>1°C</title>\n    <text color="secondary">34°F</text>\n  </row>\n  **Mostly clear**\n  <divider/>\n  <row justify="between">\n    <text>High: **2°C**</text>\n    <text>Low: **−4°C**</text>\n  </row>\n</card>\n\nSunny today.';
  expect(cleanReplyText(card)).toBe("Oslo · 8:40 AM\n1°C · 34°F\n**Mostly clear**\nHigh: **2°C** · Low: **−4°C**\n\nSunny today.");
  expect(cleanReplyText("<card>\n<grid columns={2}>\n<grid-item>\nToday's high\n**2°C**\n</grid-item>\n<grid-item>\nLow\n**−4°C**\n</grid-item>\n</grid>\n</card>"))
    .toBe("Today's high · **2°C**\nLow · **−4°C**");
  // A template loop expands with its data; a row of columns reads as a line per column.
  const hourly = '<card>\n<row justify="between">\n{#each [{t:"6 PM",v:16,i:"cloud-sun",p:39},{t:"7 PM",v:15,i:"cloud",p:56}] as h}\n<col><caption>{h.t}</caption><icon name={h.i} color={h.i==="cloud"?"#60A5FA":"#94A3B8"}/>\n**{h.v}°C**\n<text size="xs">{h.p}%</text></col>\n{/each}\n</row>\n</card>';
  expect(cleanReplyText(hourly)).toBe("6 PM · **16°C** · 39%\n7 PM · **15°C** · 56%");
  // Widgets the page fills from its own data go; a component with a text of its own keeps it; captions keep their text.
  expect(cleanReplyText('The rate is:\n\n<CurrencyConverterWidgetWithSource from_currency="EUR" to_currency="USD" amount={1}/>\n\n\n\n**€1 = $1.09** <Cite ref="turn5search1"/>\n\n<caption>Updated 07:25 UTC.</caption>'))
    .toBe("The rate is:\n\n**€1 = $1.09**\n\nUpdated 07:25 UTC.");
  expect(cleanReplyText('**<Entity name="Max Verstappen" kind="person"/>** won.')).toBe("**Max Verstappen** won.");
  expect(cleanReplyText('**\uE200entity\uE202[ "people", "Max Verstappen", "F1 driver" ]\uE201** won.')).toBe("**Max Verstappen** won.");
  // While it streams, an open card or badge (or the start of its tag) waits; code blocks never do.
  expect(streamableText("Weather:\n<card gap={2}>\n  <row>")).toBe("Weather:\n");
  expect(streamableText("Weather:\n<ca")).toBe("Weather:\n");
  expect(streamableText('Status <badge color="ok">Do')).toBe("Status ");
  expect(streamableText("```html\n<card>")).toBe("```html\n<card>");
  expect(streamableText("```\n<card>\n```\nDone")).toBe("```\n<card>\n```\nDone");
  expect(streamableText('Rate:\n<CurrencyConverterWidgetWithSource from_currency="EUR"')).toBe("Rate:\n");
  expect(streamableText("Updated: <capt")).toBe("Updated: ");
});

// ---------- history, list, projects ----------

function node(id: string, parent: string | null, children: string[], msg?: Record<string, unknown>) {
  return { id, parent, children, message: msg ? { id, create_time: 1796679289, ...msg } : null };
}

it("reads a conversation's path into turns, hiding system and tool messages, and pages back by turn", () => {
  const conversation = {
    title: "Rust haiku",
    current_node: "a3",
    default_model_slug: "gpt-6-2",
    mapping: {
      root: node("root", null, ["u1"]),
      u1: node("u1", "root", ["a1"], { author: { role: "user" }, content: { content_type: "text", parts: ["&#x20;@Web search first question"] } }),
      a1: node("a1", "u1", ["u2"], { author: { role: "assistant" }, channel: "final", recipient: "all", content: { content_type: "text", parts: ["first answer"] }, metadata: { model_slug: "gpt-6-2" } }),
      u2: node("u2", "a1", ["s2"], { author: { role: "user" }, content: { content_type: "text", parts: ["second question"] } }),
      s2: node("s2", "u2", ["r2"], { author: { role: "system" }, content: { content_type: "text", parts: [""] }, metadata: { is_visually_hidden_from_conversation: true } }),
      r2: node("r2", "s2", ["a2"], { author: { role: "assistant" }, content: { content_type: "reasoning_recap", content: "Worked for 2s" } }),
      a2: node("a2", "r2", ["u3"], { author: { role: "assistant" }, channel: "final", recipient: "all", content: { content_type: "text", parts: ["second answer"] }, metadata: { model_slug: "gpt-6-2-thinking" } }),
      u3: node("u3", "a2", ["t3"], { author: { role: "user" }, content: { content_type: "text", parts: ["draw a cat"] } }),
      t3: node("t3", "u3", ["a3"], { author: { role: "tool", name: "image_gen" }, channel: "final", content: { content_type: "multimodal_text", parts: [{ content_type: "image_asset_pointer", asset_pointer: "sediment://file_cat" }] } }),
      a3: node("a3", "t3", [], { author: { role: "assistant" }, channel: "final", recipient: "all", content: { content_type: "text", parts: [""] }, metadata: { is_visually_hidden_from_conversation: true, model_slug: "gpt-6-2" } }),
    },
  };
  const history = parseChatGptHistory(CHAT, conversation, { turns: 2 });
  expect(history.title).toBe("Rust haiku");
  expect(history.currentId).toBe("a3");
  expect(history.hasMoreOlder).toBe(true);
  expect(history.messages.map((m) => [m.role, m.content])).toEqual([
    ["user", "second question"], ["assistant", "second answer"],
    ["user", "draw a cat"], ["assistant", ""],
  ]);
  expect(history.messages[3].images).toEqual(["sediment://file_cat"]);
  // The second turn continues from the first turn's last message.
  expect(history.messages[0].parentId).toBe("a1");
  expect(history.models).toContain("gpt-6.2");
  const older = parseChatGptHistory(CHAT, conversation, { turns: 2, olderCursor: history.olderCursor });
  // The composer's tool mention is not part of what the user wrote.
  expect(older.messages.map((m) => m.content)).toEqual(["first question", "first answer"]);
  expect(older.hasMoreOlder).toBe(false);
});

it("reads a deep research run's plan, status and report from the app's tool message", () => {
  const marker = "\uE200cite\uE202turn1search0\uE201";
  const widget = (state: Record<string, unknown>) => ({
    mapping: {
      t1: node("t1", "a1", [], {
        author: { role: "tool", name: "api_tool.call_tool" }, channel: "commentary", content: { content_type: "code", text: "{}" },
        metadata: { chatgpt_sdk: { attribution_id: "connector_openai_deep_research", resource_name: "Deep Research App_start", widget_state: JSON.stringify(state) } },
      }),
    },
  });
  expect(deepResearchState({ mapping: {} })).toEqual({ found: false, status: "", sources: [] });
  const planning = deepResearchState(widget({
    status: "running", waiting_for_user_response_on_plan_until: "2026-12-07T22:45:00Z",
    plan: { title: "SQLite vs DuckDB licensing", steps: [{ text: "Read the license texts." }, { text: "Compare obligations." }] },
  }));
  expect(planning).toMatchObject({ found: true, status: "running", plan: { title: "SQLite vs DuckDB licensing", steps: ["Read the license texts.", "Compare obligations."] } });
  expect(planning.report).toBeUndefined();
  const done = deepResearchState(widget({
    status: "completed", waiting_for_user_response_on_plan_until: null,
    report_message: {
      content: { content_type: "text", parts: [`SQLite is public domain.${marker}`] },
      metadata: { content_references: [{ matched_text: marker, alt: " ([SQLite](https://www.sqlite.org/copyright.html?utm_source=chatgpt.com))", items: [{ title: "SQLite Copyright", url: "https://www.sqlite.org/copyright.html?utm_source=chatgpt.com" }] }] },
    },
  }));
  expect(done.status).toBe("completed");
  expect(done.report).toBe("SQLite is public domain. ([SQLite](https://www.sqlite.org/copyright.html))");
  expect(done.sources).toEqual([{ title: "SQLite Copyright", url: "https://www.sqlite.org/copyright.html" }]);
});

it("lists chats with pins and projects, and projects from the sidebar", () => {
  const { chats } = parseChatList({
    items: [
      { id: CHAT, title: "Probe", update_time: "2026-12-07T21:46:20.735861Z", create_time: 1796679289.1, is_starred: true },
      { id: "6b1728d8-7b5c-83e9-ba15-ec5bdb36b4e0", title: "", update_time: 1796679300, gizmo_id: "g-p-6b17298e618881919c5e72cd803d9620" },
    ],
    total: 2,
  });
  expect(chats[0]).toMatchObject({ id: CHAT, title: "Probe", pinned: true, updatedAt: Math.round(Date.parse("2026-12-07T21:46:20.735861Z") / 1000), createdAt: 1796679289 });
  expect(chats[1]).toMatchObject({ title: "New chat", projectId: "g-p-6b17298e618881919c5e72cd803d9620", pinned: false });
  const { projects } = parseProjectList({
    items: [{ gizmo: { gizmo: { id: "g-p-abc", instructions: "Answer tersely.", display: { name: "Port", emoji: null } }, tools: [] }, conversations: { items: [] } }],
    cursor: null,
  });
  expect(projects).toEqual([expect.objectContaining({ id: "g-p-abc", name: "Port", instruction: "Answer tersely." })]);
});

it("reads chat ids and links, and tells ChatGPT's chats from Qwen Web's", () => {
  expect(chatgptChatId(`https://chatgpt.com/c/${CHAT}`)).toBe(CHAT);
  expect(chatgptChatId(`https://chatgpt.com/g/g-p-abc/c/${CHAT}`)).toBe(CHAT);
  expect(isChatGptChat(CHAT)).toBe(true);
  expect(isChatGptChat("067d204a-47e8-4e3d-9166-707ca52ae6d0")).toBe(false);
  expect(serviceOfChat(CHAT)).toBe("chatgpt");
  expect(serviceOfChat("067d204a-47e8-4e3d-9166-707ca52ae6d0")).toBe("qwen");
  expect(serviceOfChat("c_0123abcd")).toBe("gemini");
  expect(serviceOfChat("chatgpt-new-1234")).toBe("chatgpt");
  expect(chatgptChatUrl(CHAT)).toBe(`https://chatgpt.com/c/${CHAT}`);
  expect(chatgptChatUrl("chatgpt-new-1@g-p-abc")).toBe("https://chatgpt.com/g/g-p-abc/project");
  expect(chatgptChatUrl("chatgpt-new-1")).toBe("https://chatgpt.com/");
  expect(userText("&#x20;@Create image a red fox")).toBe("a red fox");
  // Provisional ids of new chats stay with their account in chat refs.
  expect(parseChatRef("chatgpt-new-1234")).toEqual({ account: "default", chatId: "chatgpt-new-1234", service: "chatgpt" });
  expect(parseChatRef("new:1234")).toMatchObject({ account: "default", chatId: "new:1234" });
  expect(parseChatRef(chatRef("work", "new:1234"))).toMatchObject({ account: "work", chatId: "new:1234" });
  expect(userText("[$deep-research](app://connector_openai_deep_research) Compare licenses")).toBe("Compare licenses");
});

it("finds a message's turn from the end, and keeps a branch's source chat and message in its provisional id", () => {
  const user = (id: string, parent: string, child: string) => node(id, parent, [child], { author: { role: "user" }, content: { content_type: "text", parts: [id] } });
  const reply = (id: string, parent: string, child?: string) =>
    node(id, parent, child ? [child] : [], { author: { role: "assistant" }, channel: "final", recipient: "all", content: { content_type: "text", parts: [id] } });
  const conversation = {
    current_node: "a3",
    mapping: {
      root: node("root", null, ["u1"]),
      u1: user("u1", "root", "a1"), a1: reply("a1", "u1", "u2"),
      u2: user("u2", "a1", "a2"), a2: reply("a2", "u2", "u3"),
      u3: user("u3", "a2", "a3"), a3: reply("a3", "u3"),
    },
  };
  expect(turnFromEnd(conversation, "a1")).toEqual({ fromEnd: 2, total: 3 });
  expect(turnFromEnd(conversation, "u3")).toEqual({ fromEnd: 0, total: 3 });
  expect(turnFromEnd(conversation, "gone")).toBeUndefined();

  const branch = branchChatId(`https://chatgpt.com/c/${CHAT}`, "a1");
  expect(parseBranchChatId(branch)).toEqual({ chatId: CHAT, messageId: "a1" });
  // The branch opens from its source chat; until its first turn it is not a chat of its own.
  expect(chatgptChatUrl(branch)).toBe(`https://chatgpt.com/c/${CHAT}`);
  expect(isChatGptChat(branch)).toBe(false);
  expect(isProvisionalChatId(branch)).toBe(true);
  expect(isProvisionalChatId(CHAT)).toBe(false);
  expect(serviceOfChat(branch)).toBe("chatgpt");
  expect(parseChatRef(branch)).toMatchObject({ account: "default", chatId: branch });
  expect(parseBranchChatId("chatgpt-new-1@g-p-abc")).toBeUndefined();
  expect(chatgptChatUrl("chatgpt-new-1@g-p-abc")).toBe("https://chatgpt.com/g/g-p-abc/project");
});

it("reads scheduled tasks, with their iCalendar schedules in words", () => {
  expect(scheduleText("DTSTART;TZID=Europe/Moscow:20261212T100000\nRRULE:FREQ=WEEKLY;BYDAY=SA")).toBe("weekly on Sat at 10:00 (Europe/Moscow)");
  expect(scheduleText("RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0")).toBe("daily at 09:00");
  expect(scheduleText("DTSTART:20261208T070000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH")).toBe("every 2 weeks on Mon, Thu at 07:00");
  expect(scheduleText("DTSTART:20261208T070500\nRRULE:FREQ=HOURLY;INTERVAL=3")).toBe("every 3 hours");
  expect(scheduleText("DTSTART:20261208T080000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1")).toBe("monthly on day 1 at 08:00");
  expect(scheduleText("", "Once")).toBe("Once");

  const tasks = parseTasks({
    items: [
      {
        id: "auto_1", title: "Weekly reading", prompt: "Suggest a book", is_enabled: false,
        schedule: "DTSTART;TZID=Europe/Moscow:20261212T100000\nRRULE:FREQ=WEEKLY;BYDAY=SA",
        next_run_times: ["2026-12-12T10:00:00+03:00"], conversation_id: CHAT,
      },
      { title: "no id" },
    ],
  }, "paused");
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({
    id: "auto_1", title: "Weekly reading", prompt: "Suggest a book", active: false, state: "paused",
    schedule: "weekly on Sat at 10:00 (Europe/Moscow)", nextRun: "2026-12-12T10:00:00+03:00", chatId: CHAT,
  });
  expect(tasks[0].nextRunAt).toBe(Date.parse("2026-12-12T10:00:00+03:00"));
});

it("builds the iCalendar schedule the Scheduled page saves, and reads one back", () => {
  const now = new Date("2026-12-08T08:00:00Z"); // 11:00 in Moscow, a Tuesday
  const tz = "Europe/Moscow";
  expect(scheduleIcs({ repeat: "weekly", time: "10:00", days: ["sat"] }, tz, now))
    .toBe("BEGIN:VEVENT\nDTSTART;TZID=Europe/Moscow:20261208T100000\nRRULE:FREQ=WEEKLY;BYDAY=SA;BYHOUR=10;BYMINUTE=0\nEND:VEVENT");
  // Without days a weekly task runs on today's weekday, a monthly one on today's date.
  expect(scheduleIcs({ repeat: "weekly", time: "9:05" }, tz, now)).toContain("RRULE:FREQ=WEEKLY;BYDAY=TU;BYHOUR=9;BYMINUTE=5");
  expect(scheduleIcs({ repeat: "monthly", time: "08:00", every: 2 }, tz, now)).toContain("RRULE:FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=8;BYHOUR=8;BYMINUTE=0");
  expect(scheduleIcs({ repeat: "daily", time: "07:30" }, tz, now)).toContain("RRULE:FREQ=DAILY;BYHOUR=7;BYMINUTE=30");
  expect(scheduleIcs({ repeat: "hourly", time: "00:15", every: 3 }, tz, now)).toContain("RRULE:FREQ=HOURLY;INTERVAL=3;BYMINUTE=15");
  // A one-off task without a date runs today, or tomorrow once the time has passed.
  expect(scheduleIcs({ repeat: "once", time: "12:00" }, tz, now)).toBe("BEGIN:VEVENT\nDTSTART;TZID=Europe/Moscow:20261208T120000\nEND:VEVENT");
  expect(scheduleIcs({ repeat: "once", time: "10:00" }, tz, now)).toContain("DTSTART;TZID=Europe/Moscow:20261209T100000");
  expect(timingModeFor("once")).toBe(0);
  expect(timingModeFor("weekly")).toBe(1);

  expect(scheduleOf("BEGIN:VEVENT\nDTSTART;TZID=Europe/Moscow:20261212T100000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU;BYHOUR=10;BYMINUTE=0\nEND:VEVENT"))
    .toEqual({ repeat: "weekly", time: "10:00", days: ["sat", "sun"], date: "2026-12-12", every: 2 });
  expect(scheduleOf("BEGIN:VEVENT\nDTSTART;TZID=Europe/Moscow:20261220T071500\nEND:VEVENT")).toEqual({ repeat: "once", date: "2026-12-20", time: "07:15" });
  expect(scheduleText("BEGIN:VEVENT\nDTSTART;TZID=Europe/Moscow:20261220T071500\nEND:VEVENT")).toBe("once on 2026-12-20 at 07:15 (Europe/Moscow)");

  expect(scheduleProblem({ repeat: "daily", time: "25:00" }, tz)).toMatch(/HH:MM/);
  expect(scheduleProblem({ repeat: "weekly", time: "10:00", days: ["sunday"] }, tz)).toMatch(/days/);
  expect(scheduleProblem({ repeat: "daily", time: "10:00" }, "Mars/Olympus")).toMatch(/time zone/);
  expect(scheduleProblem({ repeat: "monthly", time: "10:00", day: 31 }, tz)).toBeUndefined();
});

it("reads project files, linked apps and custom instructions, and changes only the instructions given", () => {
  expect(parseProjectFiles({ files: [{ id: "6b17", file_id: "file_1", name: "notes.md", type: "text/markdown", size: 45, created_at: "2026-12-08T08:13:22+00:00" }] }))
    .toEqual([{ id: "file_1", name: "notes.md", type: "text/markdown", size: 45, createdAt: Date.parse("2026-12-08T08:13:22+00:00") }]);
  const apps = parseApps({ links: [
    { id: "implicit_link::connector_openai_pdf", connector_id: "connector_openai_pdf", name: "PDF", labels: { implicit_link: "true" }, auth_status: "ACTIVE" },
    { id: "link_1", connector_id: "connector_gmail", connector_name: "Gmail", connector_description: "Mail", auth_status: "EXPIRED", labels: {} },
  ] });
  expect(apps).toEqual([
    { id: "connector_openai_pdf", name: "PDF", description: "", builtIn: true, status: "ACTIVE" },
    { id: "connector_gmail", name: "Gmail", description: "Mail", builtIn: false, status: "EXPIRED" },
  ]);
  const ci = parseCustomInstructions({ enabled: true, name_user_message: "Ivan", role_user_message: "dev", about_user_message: "", other_user_message: "likes Rust", traits_model_message: "be brief", about_model_message: "" });
  expect(ci).toEqual({ enabled: true, name: "Ivan", occupation: "dev", aboutUser: "likes Rust", traits: "be brief", aboutModel: "" });
  expect(customInstructionsPatch({ name: "", traits: "plain" })).toEqual({ name_user_message: "", traits_model_message: "plain" });
});

it("treats reading ChatGPT's account as a read and changing it as an action", () => {
  const kind = (name: string, args: Record<string, unknown>) => describeToolCall(name, args, home).kind;
  expect(kind("chatgpt_account", { action: "apps" })).toBe("read");
  expect(kind("chatgpt_projects", { action: "get" })).toBe("read");
  expect(kind("chatgpt_projects", { action: "add_files" })).toBe("execute");
  expect(kind("chatgpt_scheduled", { action: "list" })).toBe("read");
  expect(kind("chatgpt_scheduled", { action: "create" })).toBe("execute");
  expect(kind("chatgpt_personalization", { action: "forget" })).toBe("execute");
  expect([...serviceTools("chatgpt")]).toContain("chatgpt_personalization");
});

// ---------- limits and models ----------

it("reads the 5-hour and weekly windows and credits, and says when one is used up", () => {
  const now = 1_796_680_000_000;
  const limits = parseChatGptUsage({
    plan_type: "plus",
    rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 17834, reset_at: 1796697095 },
      secondary_window: { used_percent: 21, limit_window_seconds: 604800, reset_at: 1797158258 },
    },
    credits: { has_credits: false, balance: "0" },
  }, now);
  expect(limits.plan).toEqual({ name: "ChatGPT Plus", type: "plus" });
  expect(limits.pools.map((p) => [p.code, p.balance, p.total, p.resetAt])).toEqual([
    ["chatgpt_5h", 100, 100, 1796697095000],
    ["chatgpt_weekly", 79, 100, 1797158258000],
  ]);
  expect(chatgptLimitReached(limits, now)).toBeUndefined();
  const out = parseChatGptUsage({ rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, reset_after_seconds: 600 }, secondary_window: { used_percent: 40 } } }, now);
  expect(chatgptLimitReached(out, now)).toMatch(/5-hour usage is used up/);
  // T3 Code shows the windows as shares, without counts.
  const t3 = toT3Quota(limits, { service: { id: "chatgpt-web", name: "ChatGPT" }, now });
  expect(t3.accounts[0].windows.map((w) => [w.label, w.kind, w.usedPercent])).toEqual([["5-hour window", "session", 0], ["This week", "weekly", 21]]);
});

it("maps the picker's versions and power to model ids and request slugs", () => {
  const models = parseChatGptModels({
    models: [{ slug: "gpt-6-2", max_tokens: 52815 }, { slug: "gpt-6-2-thinking", max_tokens: 262144 }],
    versions: [
      { id: "latest", display_text_for_intelligence: "GPT-6.2", slugs: ["gpt-6-2", "gpt-6-2-instant", "gpt-6-2-thinking"], enabled: true },
      { id: "5.6", display_text_full: "Legacy • 5.6", display_text_for_intelligence: "GPT-5.6", slugs: ["gpt-5-6-instant", "gpt-5-6-thinking", "gpt-5-6-t-mini"], enabled: true },
    ],
  });
  expect(models.map((m) => [m.id, m.slug, m.contextWindow])).toEqual([["gpt-6.2", "gpt-6-2", 262144], ["gpt-5.6", "gpt-5-6", 262144]]);
  expect(models[1].description).toMatch(/legacy/);
  expect(parseChatGptModels({})).toBe(CHATGPT_MODELS);
  expect(chatgptModelId("gpt-6-2-thinking")).toBe("gpt-6.2");
  expect(chatgptModelId("gpt-6-instant")).toBe("gpt-6");
  expect(chatgptModelId("GPT-5.6")).toBe("gpt-5.6");
  expect(chatgptModelId("gpt-6-3-thinking")).toBe("gpt-6.3");
  expect(powerFor("disabled")).toBe("Instant");
  expect(powerFor("auto")).toBe("Medium");
  expect(powerFor("enabled")).toBe("High");
  expect(expectedSlugs(CHATGPT_MODELS[0], "Instant")).toEqual(["gpt-6-2", "gpt-6-2-instant"]);
  expect(expectedSlugs(CHATGPT_MODELS[0], "High")).toEqual(["gpt-6-2-thinking"]);
});

it("picks ChatGPT by model id and keeps its files, Chrome mode and instructions apart", () => {
  expect(serviceOfModel("gpt-6.2")).toBe("chatgpt");
  expect(serviceOfModel("gemini-auto")).toBe("gemini");
  expect(serviceOfModel("qwen3.7-plus")).toBe("qwen");
  expect(serviceName("chatgpt")).toBe("ChatGPT");
  expect(defaultModelFor("chatgpt")).toBe("gpt-6.2");
  inService("chatgpt", () => {
    expect(currentProvider()).toBe("chatgpt");
    expect(harnessRoot()).toBe(path.join(home, "providers", "chatgpt"));
    // Headless unless asked otherwise: no window on screen.
    expect(isHeadlessMode()).toBe(true);
    expect(instructionFileNames()).toEqual(["AGENTS.md"]);
  });
  process.env.CHATRIG_HEADLESS = "0";
  expect(inService("chatgpt", () => isHeadlessMode())).toBe(false);
});

it("runs a backend's nested API objects (projectsApi) in its own service too", async () => {
  const seen: string[] = [];
  const raw = {
    method: () => seen.push(currentProvider()),
    projectsApi: { list: async () => seen.push(currentProvider()) },
    excludedTools: new Set(["x"]),
  };
  const scoped = scopedBackend("chatgpt", raw);
  scoped.method();
  await scoped.projectsApi.list();
  expect(seen).toEqual(["chatgpt", "chatgpt"]);
  // Sets and other objects pass through untouched.
  expect(scoped.excludedTools.has("x")).toBe(true);
});

// ---------- composer input ----------

it("splits a prompt into pastes under the composer's attachment size, losing nothing", () => {
  const line = "const value = compute(alpha, beta); // a line of code\n";
  const text = `Intro\n${line.repeat(400)}tail without newline 🙂`;
  const pieces = pasteChunks(text, 7000);
  expect(pieces.length).toBeGreaterThan(2);
  expect(pieces.every((p) => p.length <= 7000)).toBe(true);
  expect(pieces.join("")).toBe(text);
  // Cut at line ends where it can.
  expect(pieces.slice(0, -1).every((p) => p.endsWith("\n"))).toBe(true);
  // A long line with no newline is cut by size, never inside a surrogate pair.
  const emoji = "🙂".repeat(5000);
  const cut = pasteChunks(emoji, 7001);
  expect(cut.join("")).toBe(emoji);
  expect(cut.every((p) => !/[\ud800-\udbff]$/.test(p))).toBe(true);
});

// ---------- the agent ----------

class ServiceBackend extends MockQwenBackend {
  readonly sent: QwenStreamTurnParams[] = [];
  constructor(readonly provider: "qwen" | "gemini" | "chatgpt", private readonly route: (content: string) => string) {
    super();
  }
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    this.sent.push(params);
    (this as unknown as { scripted: Array<{ answer: string }> }).scripted.push({ answer: this.route(params.content) });
    return super.streamTurn(params, callbacks, signal);
  }
}

const call = (name: string, args: Record<string, unknown>) => `<local_tool_call>${JSON.stringify({ name, arguments: args })}</local_tool_call>`;

it("offers ChatGPT's tools as ChatGPT's own and routes ask_chatgpt there in a temporary chat", async () => {
  expect([...serviceTools("chatgpt")]).toEqual(expect.arrayContaining(["chatgpt_web", "ask_chatgpt", "chatgpt_chats", "chatgpt_projects", "chatgpt_account", "chatgpt_scheduled"]));
  expect(builtinToolSpecs().map((t) => t.name)).toEqual(expect.arrayContaining(["chatgpt_web", "ask_chatgpt"]));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-chatgpt-cwd-"));
  const qwen = new ServiceBackend("qwen", (content) =>
    content.includes("<local_tool_response>\n{") ? "Second opinion noted." : call("ask_chatgpt", { prompt: "Is this regex safe?" }));
  const chatgpt = new ServiceBackend("chatgpt", () => "Yes, it is linear.");
  const pool = new AccountPool(qwen, { create: (_a, service) => (service === "chatgpt" ? chatgpt : qwen), accounts: () => ["default"] });
  const session = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: pool, mode: "full-access" });
  const res = await session.runTurn("Check the regex", {});
  expect(res.text).toContain("Second opinion noted.");
  expect(chatgpt.sent).toHaveLength(1);
  expect(chatgpt.sent[0]).toMatchObject({ model: "gpt-6.2", temporary: true, parentId: null });
  expect(qwen.sent.at(-1)!.content).toContain("Yes, it is linear.");
});

it("moves the conversation to ChatGPT with a gpt model, thinking at Medium", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-chatgpt-cwd-"));
  const qwen = new ServiceBackend("qwen", () => "Qwen here");
  const chatgpt = new ServiceBackend("chatgpt", () => "ChatGPT here");
  const pool = new AccountPool(qwen, { create: (_a, service) => (service === "chatgpt" ? chatgpt : qwen), accounts: () => ["default"] });
  const session = new AgentSession({ cwd, backend: qwen, model: "qwen3.7-plus", accounts: pool, mode: "full-access" });
  await session.runTurn("Remember the word amber", {});
  session.setModel("gpt-6.2");
  expect(session.service).toBe("chatgpt");
  expect(session.thinking).toBe("auto");
  const res = await session.runTurn("Which word?", {});
  expect(res.text).toContain("ChatGPT here");
  expect(chatgpt.sent[0].content).toContain("Remember the word amber");
});

it("runs Work in a chat of its own, apart from the conversation's chat", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-chatgpt-cwd-"));
  const chatgpt = new ServiceBackend("chatgpt", () => "Plan ready.");
  const created: string[] = [];
  const out = await executeBuiltinTool("chatgpt_web", { tool: "work", prompt: "Plan the release" }, cwd, undefined, {
    backend: chatgpt, model: "gpt-6.2", chatId: CHAT, parentId: "a1", onChatCreated: (id) => created.push(id),
  });
  expect(out.ok).toBe(true);
  expect(out.output).toContain("Plan ready.");
  expect(chatgpt.sent).toHaveLength(1);
  expect(chatgpt.sent[0]).toMatchObject({ webTool: "work", parentId: null });
  expect(chatgpt.sent[0].chatId).not.toBe(CHAT);
  expect(created).toEqual([chatgpt.sent[0].chatId]);
});

/** A backend whose turns may land in another chat (a branch), as ChatGPT's turns from an earlier reply do. */
class BranchingBackend extends ServiceBackend {
  constructor(private readonly target: (params: QwenStreamTurnParams) => string) {
    super("chatgpt", () => "ok");
  }
  async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    const chatId = this.target(params);
    const res = await super.streamTurn(params, { ...callbacks, onResponseCreated: (info) => callbacks.onResponseCreated?.({ ...info, chatId }) }, signal);
    return { ...res, chatId };
  }
  async cloneChat(chatId: string): Promise<{ id: string; title: string }> {
    return { id: `chatgpt-new-1~${chatId}~a2`, title: "copy" };
  }
  async getChatHistory(chatId: string): Promise<QwenChatHistory> {
    return { chatId, title: "copy", chatType: "t2t", models: ["gpt-6.2"], currentId: "a2", currentResponseIds: ["a2"], messages: [], hasMoreOlder: false };
  }
}

it("owns the branch a rewound turn lands in, and a fork's branch once it is a chat", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-chatgpt-cwd-"));
  let first: string | undefined;
  const backend = new BranchingBackend((params) => {
    first ??= params.chatId;
    if (params.chatId.startsWith("chatgpt-new-1~")) return "fork-branch";
    return params.chatId === first && params.parentId && params.content.includes("again") ? "rewind-branch" : params.chatId;
  });
  const session = new AgentSession({ cwd, backend, model: "gpt-6.2", mode: "full-access" });
  await session.runTurn("one", {});
  await session.runTurn("two", {});
  session.rewind(2);
  await session.runTurn("one again", {});
  expect(session.chatId).toBe("rewind-branch");
  expect(session.ownedChatIds).toEqual([chatRef("default", first!), chatRef("default", "rewind-branch")]);

  const fork = new AgentSession({ cwd, backend, model: "gpt-6.2", mode: "full-access" });
  await fork.forkFrom(first!);
  await fork.runTurn("continue", {});
  // The provisional id gives way to the chat ChatGPT made of the branch.
  expect(fork.chatId).toBe("fork-branch");
  expect(fork.ownedChatIds).toEqual([chatRef("default", "fork-branch")]);
});

it("says ChatGPT is not available when its tool is called without a signed-in account", async () => {
  const qwen = new ServiceBackend("qwen", () => "");
  const out = await executeBuiltinTool("chatgpt_web", { tool: "search", prompt: "x" }, home, undefined, {
    backend: qwen, model: "qwen3.7-plus", backendFor: () => undefined,
  });
  expect(out.ok).toBe(false);
  expect(out.output).toMatch(/ChatGPT is not available: sign in with `chatrig login chatgpt`/);
});
