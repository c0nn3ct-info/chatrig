// Regressions in the ChatGPT and Claude backends and their account tools, on fake pages, CDP sessions and timers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeChatGptAccountTool } from "../src/agent/chatgpt-account-tools.js";
import { executeClaudeAccountTool } from "../src/agent/claude-account-tools.js";
import { parseChatGptHistory } from "../src/chatgpt/api.js";
import { ChatGptBackend } from "../src/chatgpt/backend.js";
import { ChatGptReplyStream, cleanReplyText } from "../src/chatgpt/stream.js";
import { latestClaudeOutputs } from "../src/claude/api.js";
import { ClaudeBackend } from "../src/claude/backend.js";
import { ClaudeReplyStream } from "../src/claude/stream.js";
import { getHarnessPaths } from "../src/config.js";
import { AuthRequiredError, VerificationRequiredError } from "../src/errors.js";

// The backends' private parts, which these tests drive and stub.
type Any = any;

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-bugs-chat-"));
  vi.stubEnv("CHATRIG_HOME", home);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const CHAT = "6b172678-adbc-83e9-a94f-032d10ad7f8a";
const chatgpt = () => new ChatGptBackend({ account: "default", headless: true }) as Any;
const claude = () => new ClaudeBackend({ account: "default", headless: true }) as Any;

const sse = (...events: unknown[]) => events.map((data) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");
const add = (c: number, id: string, role: string, content: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  o: "add", p: "", c,
  v: { conversation_id: CHAT, message: { id, author: { role }, content, status: "in_progress", recipient: "all", channel: null, metadata: {}, ...extra } },
});
const text = (part: string) => ({ content_type: "text", parts: [part] });
const thoughts = { content_type: "thoughts", thoughts: [{ summary: "Thinking", content: "" }] };

const chatgptTurn = () => ({
  startedAt: Date.now(), lastDataAt: Date.now(), requestId: "1", status: 200, stream: new ChatGptReplyStream(),
  decoder: new TextDecoder(), finished: false, onUpdate: () => {},
});

const claudeTurn = () => ({
  startedAt: Date.now(), lastDataAt: Date.now(), requestId: "1", conversationUuid: CHAT, status: 200,
  stream: new ClaudeReplyStream(), decoder: new TextDecoder(), finished: false, onUpdate: () => {},
});

/** A page whose scripts run against a fake document. */
function domPage(dom: { title: string; composer?: boolean; signedIn?: boolean }, url: string) {
  const element = { getBoundingClientRect: () => ({ width: 300, height: 40 }), getAttribute: () => null, innerText: "" };
  const document = {
    title: dom.title,
    body: { innerText: "" },
    querySelector: (selector: string) => (dom.signedIn && /profile|user-menu|User menu/i.test(selector) ? element : null),
    querySelectorAll: (selector: string) => (dom.composer && /contenteditable/.test(selector) ? [element] : []),
  };
  return {
    url: () => url,
    evaluate: async (script: unknown) => vm.runInNewContext(typeof script === "string" ? script : `(${String(script)})()`, { document }),
  };
}

// ---------- 1. a chat's title or text is not Cloudflare's check ----------

it("does not take a ChatGPT chat about Cloudflare's check for the check itself", async () => {
  vi.useFakeTimers();
  const pass = (dom: Parameters<typeof domPage>[0]) => {
    const done = chatgpt().passChallenge(domPage(dom, `https://chatgpt.com/c/${CHAT}`)).then(() => "passed", () => "blocked");
    return vi.advanceTimersByTimeAsync(60_000).then(() => done);
  };
  const title = "Fix the Just a Moment redirect loop";
  expect(await pass({ title, composer: true })).toBe("passed");
  expect(await pass({ title, signedIn: true })).toBe("passed");
  expect(await pass({ title: "Just a moment..." })).toBe("blocked");
});

it("does not take a Claude chat about Cloudflare's check for the check itself", async () => {
  const gate = (dom: Parameters<typeof domPage>[0]) => claude().checkNotGated(domPage(dom, `https://claude.ai/chat/${CHAT}`));
  const title = "Why does the page say verify you are human";
  await expect(gate({ title, composer: true })).resolves.toBeUndefined();
  await expect(gate({ title, signedIn: true })).resolves.toBeUndefined();
  await expect(gate({ title: "Just a moment..." })).rejects.toBeInstanceOf(VerificationRequiredError);
});

// ---------- 2. the announced response id is the one history has ----------

it("announces the reply's id rather than a thinking block's once there is one", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  const turn = chatgptTurn();
  turn.stream.push(sse(add(0, "t1", "assistant", thoughts)));
  const abort = new AbortController();
  const announced: string[] = [];
  const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT }, {
    onResponseCreated: (info: { responseId: string }) => announced.push(info.responseId),
  }, abort.signal, () => {}, 120_000);
  await vi.advanceTimersByTimeAsync(600);
  turn.stream.push(sse(add(1, "a1", "assistant", text("Part"), { channel: "final" })));
  await vi.advanceTimersByTimeAsync(600);
  // A later thinking block, still open when the turn is stopped.
  turn.stream.push(sse(add(2, "t2", "assistant", thoughts)));
  await vi.advanceTimersByTimeAsync(600);
  abort.abort();
  await vi.advanceTimersByTimeAsync(600);
  await expect(done).resolves.toMatchObject({ aborted: true, responseId: "a1" });
  expect(announced.at(-1)).toBe("a1");
});

it("names a stopped turn's reply in history by its last message that is not a thinking block", () => {
  const node = (id: string, parent: string | null, role: string, content: Record<string, unknown>) =>
    ({ id, parent, message: { id, author: { role }, content, recipient: "all", metadata: {} } });
  const history = parseChatGptHistory(CHAT, {
    current_node: "t2",
    mapping: {
      u1: node("u1", null, "user", text("hi")),
      t1: node("t1", "u1", "assistant", thoughts),
      a1: node("a1", "t1", "assistant", text("Part")),
      t2: node("t2", "a1", "assistant", thoughts),
    },
  });
  expect(history.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
  expect(history.currentId).toBe("a1");
});

// ---------- 3. an error after some text is an error ----------

it("throws ChatGPT's error after part of a reply, keeping what was streamed", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.limitError = async () => undefined;
  const run = async (error: string) => {
    const turn = chatgptTurn();
    turn.stream.push(sse(add(0, "a1", "assistant", text("Half an answer"), { channel: "final" }), { type: "error", message: error }, "[DONE]"));
    let shown = "";
    const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT }, { onTextDelta: (d: string) => (shown += d) }, undefined, () => {}, 120_000)
      .then(() => "returned", (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(600);
    return { outcome: await done, shown };
  };
  expect(await run("Something went wrong.")).toEqual({ outcome: expect.stringMatching(/^ChatGPT: Something went wrong\./), shown: "Half an answer" });
  expect((await run("You've hit the usage cap.")).outcome).toMatch(/^Qwen Web usage limit reached: ChatGPT/);
});

const claudeReplyEvents = (...last: unknown[]) => sse(
  { type: "message_start", message: { uuid: "m1", model: "claude-sonnet-5-5" } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half an answer" } },
  ...last,
);

async function collectClaude(body: string) {
  const backend = claude();
  backend.limitError = async () => undefined;
  const turn = claudeTurn();
  turn.stream.push(body);
  let shown = "";
  const done = backend.collectReply({ page: { url: () => `https://claude.ai/chat/${CHAT}`, evaluate: async () => false } }, turn, { model: "claude-sonnet-5-5", chatId: CHAT },
    { onTextDelta: (d: string) => (shown += d) }, undefined, () => {}, 120_000)
    .then((r: { answer: string }) => ({ answer: r.answer }), (err: Error) => ({ error: err.message }));
  await vi.advanceTimersByTimeAsync(600);
  return { ...(await done), shown };
}

it("throws Claude's error after part of a reply, keeping what was streamed", async () => {
  vi.useFakeTimers();
  expect(await collectClaude(claudeReplyEvents({ type: "error", error: { type: "api_error", message: "Internal server error" } })))
    .toEqual({ error: expect.stringMatching(/^Claude: Internal server error/), shown: "Half an answer" });
  expect(await collectClaude(claudeReplyEvents({ type: "error", error: { type: "rate_limit_error", message: "Too fast" } })))
    .toMatchObject({ error: expect.stringMatching(/^Qwen Web usage limit reached: Claude/) });
  // A complete reply that used up the window is still a reply.
  expect(await collectClaude(claudeReplyEvents(
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_limit", message_limit: { type: "exceeded_limit" } },
    { type: "message_stop" },
  ))).toEqual({ answer: "Half an answer", shown: "Half an answer" });
});

// ---------- 4. a half-streamed citation ----------

const MARK = "\uE200cite\uE202turn0search0\uE201";
const link = { matched_text: MARK, alt: "([nodejs.org](https://nodejs.org))" };

it("drops a citation marker that is still arriving", () => {
  expect(cleanReplyText("Node 26 is current. \uE200cite\uE202turn0se")).toBe("Node 26 is current. ");
});

it("holds the text back at a citation until its link arrives, so the link is shown", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  const turn = chatgptTurn();
  let shown = "";
  const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT }, { onTextDelta: (d: string) => (shown += d) }, undefined, () => {}, 120_000);
  const step = async (...events: unknown[]) => {
    turn.stream.push(sse(...events));
    await vi.advanceTimersByTimeAsync(600);
  };
  const append = (v: string) => ({ p: "/message/content/parts/0", o: "append", v, c: 0 });
  await step(add(0, "a1", "assistant", text("Node 26 is current. "), { channel: "final" }));
  await step(append("\uE200cite\uE202turn0se"));
  expect(shown).toBe("Node 26 is current. ");
  await step(append("arch0\uE201 And more."));
  expect(shown).toBe("Node 26 is current. ");
  await step({ p: "/message/metadata/content_references", o: "add", v: [link], c: 0 });
  expect(shown).toBe("Node 26 is current. ([nodejs.org](https://nodejs.org)) And more.");
  await step({ type: "message_stream_complete" });
  await expect(done).resolves.toMatchObject({ answer: shown });
});

it("shows the rest of a reply whose citation never gets a link", () => {
  const stream = new ChatGptReplyStream();
  stream.push(sse(add(0, "a1", "assistant", text(`Before ${MARK} after.`), { channel: "final" })));
  expect((stream.reply() as Any).settledText).toBe("Before ");
  stream.push(sse({ p: "/message/status", o: "replace", v: "finished_successfully", c: 0 }));
  expect((stream.reply() as Any).settledText).toBe("Before  after.");
});

// ---------- 5. no second send once the request has been made ----------

function stubbedTurn(backend: Any) {
  const page = { evaluate: vi.fn(async () => false as unknown), url: () => `https://chatgpt.com/c/${CHAT}`, isClosed: () => false };
  const lane = { page, busy: true };
  backend.acquireLane = async () => lane;
  for (const step of ["openChat", "ensureMode", "clearComposer", "pastePrompt", "composerText", "checkNotGated", "enableTool"]) backend[step] = async () => {};
  backend.selectModel = async () => "picker";
  backend.attachFiles = vi.fn(async () => {});
  backend.send = vi.fn(async (_lane: unknown, turn: { requestId?: string }) => { turn.requestId = "1"; });
  backend.limitError = async () => undefined;
  return { page, lane };
}

for (const [name, make, model, chatId] of [
  ["ChatGPT", chatgpt, "gpt-6.2", CHAT],
  ["Claude", claude, "claude-sonnet-5-5", `cl_${CHAT}`],
] as const) {
  it(`does not send a ${name} message again when no reply starts`, async () => {
    vi.useFakeTimers();
    const backend = make();
    stubbedTurn(backend);
    const file = await backend.uploadFile({ name: "a.txt", mime: "text/plain", data: Buffer.from("a") });
    const done = backend.streamTurn({ chatId, parentId: null, model, content: "hi", files: [file] }, {})
      .then(() => "returned", (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await done).toMatch(/did not start a reply within 45s/);
    expect(backend.send).toHaveBeenCalledTimes(1);
    expect(backend.attachFiles).toHaveBeenCalledTimes(1);
  });
}

// ---------- 6. a slow request after the composer emptied ----------

it("only waits once the message has left the composer", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.dismissDialogs = async () => {};
  const turn = chatgptTurn() as Any;
  delete turn.requestId;
  let emptied = false;
  const click = vi.fn(async () => {
    if (emptied) throw new Error("the send button is not on the page.");
    emptied = true;
    setTimeout(() => (turn.requestId = "1"), 30_000);
  });
  const page = { evaluate: async (script: string) => (script.includes("!c ||") ? emptied : true), keyboard: { press: async () => {} } };
  const done = backend.send({ page, pointer: { click } }, turn).then(() => "sent", (err: Error) => err.message);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await done).toBe("sent");
  expect(click).toHaveBeenCalledTimes(1);
});

// ---------- 7. cancel during a Work follow-up ----------

it("presses stop when a Work turn is cancelled while it is followed", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  const { page } = stubbedTurn(backend);
  backend.collectReply = async () => ({ chatId: CHAT, responseId: "a1", thought: "", answer: "Working." });
  backend.api = async () => ({ status: "running" });
  const abort = new AbortController();
  const done = backend.streamTurn({ chatId: CHAT, parentId: null, model: "gpt-6.2", content: "hi", webTool: "work" }, {}, abort.signal)
    .then(() => "returned", () => "cancelled");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(page.evaluate).not.toHaveBeenCalled();
  abort.abort();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await done).toBe("cancelled");
  expect(page.evaluate.mock.calls.map((c) => String((c as unknown[])[0])).join()).toContain("stop-button");
});

// ---------- 8 and 14. scheduled tasks ----------

function taskBackend(...tasks: Array<{ id: string; title: string; ics?: string }>) {
  const backend = chatgpt();
  backend.scheduledTasks = async () => tasks.map((t) => ({ prompt: "p", schedule: "", active: true, state: "scheduled", ics: "", timezone: "UTC", ...t }));
  backend.taskRecord = async () => ({ timing_mode: "flexible_schedule" });
  backend.api = vi.fn(async (_method: string, _path: string, body: Record<string, unknown>) => ({ id: "t", title: "Taxes", schedule: body.schedule }));
  return backend;
}

it("refuses a change that would turn a yearly or nth-weekday task into another frequency", async () => {
  for (const rule of ["FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=1", "FREQ=MONTHLY;BYDAY=1MO"]) {
    const backend = taskBackend({ id: "t", title: "Taxes", ics: `BEGIN:VEVENT\nDTSTART;TZID=UTC:20270401T090000\nRRULE:${rule}\nEND:VEVENT` });
    await expect(backend.updateTask("t", { schedule: { time: "10:00" } })).rejects.toThrow(/repeat/);
    expect(backend.api).not.toHaveBeenCalled();
    await backend.updateTask("t", { title: "Renamed" });
    await backend.updateTask("t", { schedule: { repeat: "daily", time: "10:00" } });
    expect(backend.api).toHaveBeenCalledTimes(2);
  }
});

it("asks for an id when two scheduled tasks share the title", async () => {
  const backend = taskBackend({ id: "auto_1", title: "Digest" }, { id: "auto_2", title: "Digest" });
  await expect(backend.deleteTask("digest")).rejects.toThrow(/auto_1[\s\S]*auto_2/);
  expect(backend.api).not.toHaveBeenCalled();
  await expect(backend.deleteTask("auto_2")).resolves.toMatchObject({ id: "auto_2" });
});

// ---------- 9. a too long message is not a used-up limit ----------

it("keeps Claude's length limit apart from its usage limit", async () => {
  const backend = claude();
  backend.limitError = async () => undefined;
  const failure = async (message: string, status?: number, type?: string) => (await backend.failure(message, status, "claude-sonnet-5-5", undefined, type)).message as string;
  const reached = /^Qwen Web usage limit reached:/;
  expect(await failure("Your message will exceed the length limit for this chat. Try attaching fewer or smaller files.", 400, "invalid_request_error")).not.toMatch(reached);
  expect(await failure("prompt is too long: 210000 tokens exceeded the maximum", 400)).not.toMatch(reached);
  for (const message of ["Usage limit reached.", "Rate limit exceeded", "You've reached your message limit", "You are out of free messages until 5 PM"]) {
    expect(await failure(message, 200)).toMatch(reached);
  }
  expect(await failure("no", 429)).toMatch(reached);
  expect(await failure("no", 200, "rate_limit_error")).toMatch(reached);
});

// ---------- 10. the tab-claim lock ----------

for (const [name, make] of [["ChatGPT", chatgpt], ["Claude", claude]] as const) {
  it(`keeps the ${name} tab-claim lock while its holder's navigation takes 45 s`, async () => {
    vi.useFakeTimers();
    const backend = make();
    fs.mkdirSync(getHarnessPaths("default").accountHome, { recursive: true });
    let release!: () => void;
    const first = backend.withClaimLock(() => new Promise<void>((resolve) => (release = resolve)));
    let entered = false;
    const second = backend.withClaimLock(async () => { entered = true; });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(entered).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([first, second]);
    expect(entered).toBe(true);
  });
}

// ---------- 11. turns waiting for a tab ----------

const fakeLane = () => {
  const lane = { closed: false, busy: true, page: { isClosed: () => lane.closed } };
  return lane;
};
const settled = async (promise: Promise<unknown>) => {
  let out = "waiting" as unknown;
  void promise.then((v) => (out = v), (e: Error) => (out = `rejected: ${e.name}`));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return out;
};

for (const [name, make] of [["ChatGPT", chatgpt], ["Claude", claude]] as const) {
  it(`gives a waiting ${name} turn a new tab when a busy one closed, and lets it be cancelled`, async () => {
    const backend = make();
    const lanes = [fakeLane(), fakeLane(), fakeLane()];
    backend.lanes.push(...lanes);
    const fresh = fakeLane();
    backend.openLane = async () => { backend.lanes.push(fresh); return fresh; };
    const abort = new AbortController();
    const cancelled = backend.acquireLane(abort.signal);
    const waiting = backend.acquireLane();
    abort.abort();
    expect(await settled(cancelled)).toBe("rejected: AbortError");
    lanes[0].closed = true;
    backend.lanes.splice(0, 1);
    backend.releaseLane(lanes[0]);
    expect(await settled(waiting)).toBe(fresh);
  });
}

it("lets a waiting Claude turn open a tab after another's tab failed to open", async () => {
  const backend = claude();
  backend.lanes.push(fakeLane(), fakeLane());
  let fail!: (err: Error) => void;
  const fresh = fakeLane();
  backend.openLane = vi.fn()
    .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    .mockImplementationOnce(async () => fresh);
  const first = backend.acquireLane();
  const second = backend.acquireLane();
  fail(new Error("Chrome did not open a new tab."));
  await expect(first).rejects.toThrow("did not open");
  expect(await settled(second)).toBe(fresh);
});

// ---------- 12. a server error is not a sign-out ----------

it("calls ChatGPT signed out only on 401, 403 or an answer without a token", async () => {
  const outcome = async (response: Response) => {
    vi.stubGlobal("fetch", async () => response);
    const page = { evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) };
    return chatgpt().accessToken(page).then((token: string) => token, (err: unknown) => (err instanceof AuthRequiredError ? "signed out" : "other error"));
  };
  expect(await outcome(new Response("busy", { status: 503 }))).toBe("other error");
  expect(await outcome(new Response("", { status: 401 }))).toBe("signed out");
  expect(await outcome(new Response("", { status: 403 }))).toBe("signed out");
  expect(await outcome(Response.json({}))).toBe("signed out");
  expect(await outcome(Response.json({ accessToken: "t" }))).toBe("t");
});

// ---------- 13. the session's project given as a link ----------

it("refuses to delete the session's ChatGPT or Claude project when the session holds its link", async () => {
  const cases = [
    { backend: chatgpt(), run: executeChatGptAccountTool, tool: "chatgpt_projects", id: "g-p-0123abcd", link: "https://chatgpt.com/g/g-p-0123abcd-my-project/project" },
    { backend: claude(), run: executeClaudeAccountTool, tool: "claude_projects", id: CHAT, link: `https://claude.ai/project/${CHAT}` },
  ];
  for (const { backend, run, tool, id, link: projectLink } of cases) {
    const remove = vi.fn(async () => {});
    backend.projectsApi.remove = remove;
    const out = await run(tool, { action: "delete", project_id: id }, home, undefined, { backend, projectId: projectLink });
    expect(out.output).toMatch(/Refusing/);
    expect(remove).not.toHaveBeenCalled();
  }
});

// ---------- 15. a second deep research ----------

it("waits for this turn's deep research report, not an earlier one's", async () => {
  vi.useFakeTimers();
  const widget = (id: string, parent: string, report: string) => ({
    id, parent,
    message: { id, author: { role: "tool" }, create_time: 1, metadata: { chatgpt_sdk: {
      attribution_id: "connector_openai_deep_research",
      widget_state: JSON.stringify({ status: "completed", report_message: { content: text(report) } }),
    } } },
  });
  const user = (id: string, parent: string | null) => ({ id, parent, message: { id, author: { role: "user" }, content: text("research"), create_time: 2 } });
  const mapping: Record<string, unknown> = { u1: user("u1", null), w1: widget("w1", "u1", "Old report"), u2: user("u2", "w1") };
  const backend = chatgpt();
  stubbedTurn(backend);
  backend.collectReply = async (_lane: unknown, turn: { stream: ChatGptReplyStream }) => {
    turn.stream.push(sse({ type: "input_message", input_message: { id: "u2" } }, add(0, "c2", "assistant", text("start"), { recipient: "api_tool.call_tool" })));
    return { chatId: CHAT, responseId: "c2", thought: "", answer: "" };
  };
  let reads = 0;
  backend.api = async () => {
    if (++reads === 2) mapping.w2 = widget("w2", "u2", "New report");
    return { current_node: reads >= 2 ? "w2" : "u2", mapping };
  };
  const done = backend.streamTurn({ chatId: CHAT, parentId: null, model: "gpt-6.2", content: "hi", webTool: "deep_research" }, {});
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await done).answer).toBe("New report");
});

// ---------- 16. generated-file paths ----------

it("reads Claude's output file paths whole, without what follows them", () => {
  const dir = "/mnt/user-data/outputs/";
  const prose = [
    `[Report](computer://${dir}My%20Report%20(final).docx)`,
    `Saved (see ${dir}data.csv).`,
    `Run \`${dir}run me.sh\` next.`,
  ].join("\n");
  const inputs = [
    { path: `${dir}Sales Q3.xlsx` },
    { command: `python make.py > "${dir}two words.txt"\necho ${dir}notes.md\necho done` },
  ];
  const expected = ["Sales Q3.xlsx", "two words.txt", "notes.md", "My Report (final).docx", "data.csv", "run me.sh"].map((n) => dir + n);

  const stream = new ClaudeReplyStream();
  stream.push(sse(
    ...inputs.map((input, index) => ({ type: "content_block_start", index, content_block: { type: "tool_use", name: "bash_tool", input } })),
    { type: "content_block_start", index: 2, content_block: { type: "text", text: `${prose}\nI saved ${dir}Sales Q3.xlsx for you.` } },
  ));
  expect([...stream.reply().wiggleFiles].sort()).toEqual([...expected].sort());

  const outputs = latestClaudeOutputs({ chat_messages: [
    { uuid: "u", sender: "human", text: "go" },
    { uuid: "a", sender: "assistant", content: [...inputs.map((input) => ({ type: "tool_use", name: "bash_tool", input })), { type: "text", text: prose }] },
  ] });
  expect([...outputs.wiggleFiles].sort()).toEqual([...expected].sort());
});

// ---------- 17. a character split between chunks ----------

it("keeps a ChatGPT character split between the buffered data and the next chunk", async () => {
  const backend = chatgpt();
  const bytes = Buffer.from(sse(add(0, "a1", "assistant", text("Привет"), { channel: "final" })));
  const cut = bytes.indexOf(Buffer.from("Привет")) + 1;
  const turn = chatgptTurn();
  const cdp = { send: async () => ({ bufferedData: bytes.subarray(0, cut).toString("base64") }) };
  const lane = { cdp, turn };
  const response = backend.onResponse(lane, { requestId: "1", response: { status: 200 } });
  backend.onData(lane, { requestId: "1", data: bytes.subarray(cut).toString("base64") });
  await response;
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(turn.stream.reply().text).toBe("Привет");
});

it("only waits once a Claude message has left the composer", async () => {
  vi.useFakeTimers();
  const backend = claude();
  backend.dismissDialogs = async () => {};
  const turn = claudeTurn() as Any;
  delete turn.requestId;
  let emptied = false;
  const click = vi.fn(async () => {
    emptied = true;
    setTimeout(() => (turn.requestId = "1"), 30_000);
  });
  const page = { evaluate: async (script: string) => (script.includes("!c ||") ? emptied : true), keyboard: { press: async () => {} } };
  const done = backend.send({ page, pointer: { click } }, turn).then(() => "sent", (err: Error) => err.message);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await done).toBe("sent");
  expect(click).toHaveBeenCalledTimes(1);
});

it("leaves a reply whose stream dropped to be recovered from the history", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.limitError = async () => undefined;
  const turn = chatgptTurn() as Any;
  turn.stream.push(sse(add(0, "a1", "assistant", text("Half an answer"), { channel: "final" })));
  turn.finished = true;
  turn.failure = "the reply stream failed (net::ERR_NETWORK_CHANGED)";
  const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT }, {}, undefined, () => {}, 120_000)
    .then(() => undefined, (err: Error) => err);
  await vi.advanceTimersByTimeAsync(600);
  const error = await done;
  expect(error?.message).toContain("the reply stream failed");
  expect((error as { replyFailed?: boolean }).replyFailed).toBeUndefined();
});

it("does not show a ChatGPT reply that will be asked for again", async () => {
  vi.useFakeTimers();
  const run = async (content: string) => {
    const backend = chatgpt();
    const turn = chatgptTurn();
    turn.stream.push(sse(
      add(0, "c1", "assistant", { content_type: "code", text: "ls" }, { recipient: "container.exec" }),
      add(1, "a1", "assistant", text("I could not create the file."), { channel: "final" }),
      "[DONE]",
    ));
    let shown = "";
    const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT, content }, { onTextDelta: (d: string) => (shown += d) }, undefined, () => {}, 120_000);
    await vi.advanceTimersByTimeAsync(600);
    return { answer: (await done).answer, shown };
  };
  expect(await run("Use <local_tool_call> blocks.")).toEqual({ answer: "I could not create the file.", shown: "" });
  expect(await run("What is in the folder?")).toEqual({ answer: "I could not create the file.", shown: "I could not create the file." });
});
