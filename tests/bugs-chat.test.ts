// Regressions in the ChatGPT and Claude backends and their account tools, on fake pages, CDP sessions and timers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeChatGptAccountTool } from "../src/agent/chatgpt-account-tools.js";
import { artifactFileName, executeClaudeAccountTool } from "../src/agent/claude-account-tools.js";
import { parseChatGptHistory, turnFromEnd } from "../src/chatgpt/api.js";
import { parseChatGptUsage } from "../src/chatgpt/limits.js";
import { CHATGPT_MODELS } from "../src/chatgpt/models.js";
import { ChatGptBackend } from "../src/chatgpt/backend.js";
import { ChatGptReplyStream, cleanReplyText } from "../src/chatgpt/stream.js";
import { latestClaudeOutputs } from "../src/claude/api.js";
import { parseClaudeUsage } from "../src/claude/limits.js";
import { claudeModel, parseClaudeModels } from "../src/claude/models.js";
import { ClaudeBackend } from "../src/claude/backend.js";
import { appendCitationSources, ClaudeReplyStream, claudeOutputPaths, extractInlineArtifacts } from "../src/claude/stream.js";
import { getHarnessPaths } from "../src/config.js";
import { AuthRequiredError, VerificationRequiredError } from "../src/errors.js";
import { readLimitsCache, toT3Quota } from "../src/qwen/limits.js";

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

// ---------- a new branch replays the source chat before its own turn ----------

const streamed = (name: string, value: unknown) => `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
const added = (c: number, id: string, role: string, part: string) => streamed("delta", {
  p: "", o: "add", c,
  v: { conversation_id: CHAT, message: { id, author: { role }, content: { content_type: "text", parts: [part] }, status: "finished_successfully", recipient: "all", ...(role === "assistant" ? { channel: "final" } : {}), metadata: {} } },
});
const named = (id: string) => streamed("delta", { type: "input_message", input_message: { id, author: { role: "user" } } });
const copies = added(0, "u-old", "user", "say ALPHA") + added(1, "a-old", "assistant", "ALPHA") + added(2, "u-tool", "user", "tool result") + added(3, "a-old2", "assistant", "DONE");

it("keeps the replayed messages of a new branch out of its reply", () => {
  const stream = new ChatGptReplyStream(true);
  stream.push(copies);
  expect(stream.reply().text).toBe("");
  stream.push(added(4, "u-new", "user", "say CHARLIE") + named("u-new") + added(5, "a-new", "assistant", "CHARLIE") + "data: [DONE]\n\n");
  expect(stream.reply()).toMatchObject({ text: "CHARLIE", settledText: "CHARLIE", responseId: "a-new" });
});

it("finds a branch's own reply when its stream never names the input message", () => {
  const stream = new ChatGptReplyStream(true);
  stream.push(copies + added(4, "u-new", "user", "say CHARLIE") + added(5, "a-new", "assistant", "CHARLIE") + "data: [DONE]\n\n");
  stream.end();
  expect(stream.reply().text).toBe("CHARLIE");
});

it("keeps the whole reply of an ordinary turn, with or without its input message", () => {
  for (const start of [added(0, "u1", "user", "hi"), named("u1")]) {
    const stream = new ChatGptReplyStream();
    stream.push(start + added(1, "a1", "assistant", "one") + added(2, "a2", "assistant", "two"));
    expect(stream.reply().text).toBe("one\n\ntwo");
  }
});

it("reads a turn on a not yet saved branch as a replaying stream", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  stubbedTurn(backend);
  let turn: Any;
  backend.send = vi.fn(async (_lane: unknown, sent: Any) => { turn = sent; sent.requestId = "1"; });
  const done = backend.streamTurn({ chatId: `chatgpt-new-x~${CHAT}~a1`, parentId: null, model: "gpt-6.2", content: "hi" }, {}).catch(() => {});
  await vi.advanceTimersByTimeAsync(1_000);
  turn.stream.push(copies);
  expect(turn.stream.reply().text).toBe("");
  await vi.advanceTimersByTimeAsync(200_000);
  await done;
});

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

// ---------- second round ----------

/** A page whose finder scripts run against a fake document; the pointer clicks what a finder returns. */
function scriptedPage(document: unknown, url = `https://chatgpt.com/c/${CHAT}`, key: (k: string) => void = () => {}) {
  const location = { href: url };
  const page = {
    location,
    url: () => location.href,
    evaluate: async (script: unknown) => vm.runInNewContext(typeof script === "string" ? script : `(${String(script)})()`, { document, location }),
    keyboard: { press: async (k: string) => key(k), type: async () => {} },
    isClosed: () => false,
  };
  const hit = async (finder: string, what: string) => {
    const found = await page.evaluate(finder) as { click?: () => void } | null;
    if (!found) throw new Error(`${what} is not on the page.`);
    return found;
  };
  const pointer = {
    click: vi.fn(async (finder: string, what: string) => { (await hit(finder, what)).click?.(); }),
    moveTo: vi.fn(async (finder: string, what: string) => { await hit(finder, what); }),
  };
  return { page, pointer, lane: { page, pointer } };
}

/** An element of a fake document. */
function element(props: { text?: string; attrs?: Record<string, string>; click?: () => void; closest?: (s: string) => unknown; all?: (s: string) => unknown[] } = {}) {
  const attrs = props.attrs ?? {};
  return {
    innerText: props.text ?? "", textContent: props.text ?? "", offsetWidth: 100, isConnected: true,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 20 }),
    getAttribute: (name: string) => attrs[name] ?? null,
    hasAttribute: (name: string) => name in attrs,
    closest: props.closest ?? (() => null),
    querySelector: (s: string) => props.all?.(s)[0] ?? null,
    querySelectorAll: (s: string) => props.all?.(s) ?? [],
    scrollIntoView: () => {},
    focus: () => {},
    click: props.click,
    attrs,
  };
}

const advance = async <T>(done: Promise<T>, ms = 30_000) => {
  const settled = done.then((value) => ({ value }), (error: Error) => ({ error: error.message }));
  await vi.advanceTimersByTimeAsync(ms);
  return Promise.race([settled, Promise.resolve({ error: "still waiting" })]) as Promise<{ value?: T; error?: string }>;
};

// ---------- 18. markup inside a tool call or inline code is the model's own text ----------

it("leaves a tool call's content and inline code as ChatGPT wrote them", () => {
  const call = `<local_tool_call>\n${JSON.stringify({ name: "write_file", arguments: { path: "App.tsx", content: '<Project Sdk="x">\n\n\n\n<Button variant="primary" />\n<card><title>T</title></card> see https://x.dev/?utm_source=chatgpt.com' } })}\n</local_tool_call>`;
  expect(cleanReplyText(call)).toBe(call);
  expect(cleanReplyText('Use `<Button variant="primary" />` here.')).toBe('Use `<Button variant="primary" />` here.');
  expect(cleanReplyText('<escape><Input type="email" /></escape>')).toBe('<Input type="email" />');
  expect(cleanReplyText('````md\n```\n<Input type="email" />\n```\n````')).toBe('````md\n```\n<Input type="email" />\n```\n````');
  expect(cleanReplyText("<card>\n<text>Run `npm test`</text>\n</card>")).toBe("Run `npm test`");
});

it("keeps words apart when a page component between them goes, and never writes undefined for a nameless entity", () => {
  expect(cleanReplyText('A <Cite ref="turn0search1"/> B')).toBe("A B");
  const marker = "\uE200entity\uE202[\"company\",\"OpenAI\",{}]\uE201";
  expect(cleanReplyText(`By ${marker}.`, [{ type: "entity", matched_text: marker }])).toBe("By OpenAI.");
  expect(cleanReplyText("https://a.dev/p?utm_source=chatgpt.com&page=2")).toBe("https://a.dev/p?page=2");
});

// ---------- 19. streamed text that changes is not dropped ----------

it("streams everything after a link whose tracking tag arrives in pieces", async () => {
  vi.useFakeTimers();
  const run = async (pieces: string[]) => {
    const backend = chatgpt();
    const turn = chatgptTurn();
    let shown = "";
    const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT }, { onTextDelta: (d: string) => (shown += d) }, undefined, () => {}, 120_000);
    turn.stream.push(sse(add(0, "a1", "assistant", text(pieces[0]), { channel: "final" })));
    await vi.advanceTimersByTimeAsync(600);
    for (const piece of pieces.slice(1)) {
      turn.stream.push(sse({ p: "/message/content/parts/0", o: "append", v: piece, c: 0 }));
      await vi.advanceTimersByTimeAsync(600);
    }
    turn.stream.push(sse({ type: "message_stream_complete" }));
    await vi.advanceTimersByTimeAsync(600);
    return { shown, answer: (await done).answer };
  };
  const utm = await run(["See https://x.dev/a?utm_sou", "rce=chatgpt.com for more."]);
  expect(utm).toEqual({ answer: "See https://x.dev/a for more.", shown: "See https://x.dev/a for more." });
  const cite = await run(["Public domain. <Cite refs={[\"turn1", "search0\"]}/>. The end."]);
  expect(cite.shown).toBe(cite.answer);
});

it("reads a CRLF event stream cut between the two characters", () => {
  const stream = new ChatGptReplyStream();
  const body = sse(add(0, "a1", "assistant", text("Hi"), { channel: "final" }), "[DONE]").replace(/\n/g, "\r\n");
  for (const char of body) stream.push(char);
  expect(stream.reply()).toMatchObject({ text: "Hi", done: true });
});

// ---------- 20. a stream that ends without its last event is not a reply ----------

it("does not take a stream that ended early for the whole reply", async () => {
  const run = async (backend: Any, turn: Any, events: string) => {
    turn.stream.push(events);
    await backend.onFinished({ turn, cdp: { send: async () => undefined } }, "1");
    return turn.failure;
  };
  expect(await run(chatgpt(), chatgptTurn(), sse(add(0, "a1", "assistant", text("Half"), { channel: "final" })))).toMatch(/ended before/);
  expect(await run(chatgpt(), chatgptTurn(), sse(add(0, "a1", "assistant", text("All"), { channel: "final" }), "[DONE]"))).toBeUndefined();
  expect(await run(claude(), claudeTurn(), claudeReplyEvents())).toMatch(/ended before/);
  expect(await run(claude(), claudeTurn(), claudeReplyEvents({ type: "message_stop" }))).toBeUndefined();
});

// ---------- 21. branching on a Russian UI, and after a turn without a reply ----------

it("branches from a reply on a UI that is not in English", async () => {
  vi.useFakeTimers();
  let clicked = "";
  let menu = false;
  const location = () => fake.page.location;
  const more = (id: string) => element({ attrs: { "aria-label": "Другие действия", "aria-haspopup": "menu" }, click: () => { clicked = id; menu = true; } });
  const turn = (role: string, buttons: unknown[]) => element({
    attrs: { "data-turn": role },
    all: (s) => (s.includes("aria-haspopup") ? buttons : []),
  });
  const turns = [turn("user", []), turn("assistant", [more("regenerate"), more("a1")]), turn("user", []), turn("assistant", [more("a2")])];
  const item = element({ text: "Ветвление в новом чате", click: () => { location().href = "https://chatgpt.com/c/branch"; } });
  const document = {
    querySelectorAll: (s: string) => {
      if (s.includes("More actions")) return [];
      if (s.includes("conversation-turn")) return turns;
      if (s.includes('[role="menuitem"]')) return menu ? [element({ text: "Копировать" }), item] : [];
      return s.includes("contenteditable") ? [element()] : [];
    },
  };
  const fake = scriptedPage(document);
  const backend = chatgpt();
  backend.dismissDialogs = async () => {};
  const node = (id: string, parent: string | null, role: string) => ({ id, parent, message: { id, author: { role }, content: text(id), recipient: "all", metadata: {} } });
  backend.api = async () => ({ current_node: "a2", mapping: { u1: node("u1", null, "user"), a1: node("a1", "u1", "assistant"), u2: node("u2", "a1", "user"), a2: node("a2", "u2", "assistant") } });
  expect(await advance(backend.branchInPage(fake.lane, CHAT, "a1"))).toEqual({ value: undefined });
  expect(clicked).toBe("a1");
});

it("counts only turns with a reply when it looks for the reply to branch from", async () => {
  const node = (id: string, parent: string | null, role: string, metadata: Record<string, unknown> = {}) =>
    ({ id, parent, message: { id, author: { role }, content: text(id), recipient: "all", metadata } });
  const mapping = {
    u1: node("u1", null, "user"), a1: node("a1", "u1", "assistant"),
    u2: node("u2", "a1", "user"), a2: node("a2", "u2", "assistant"),
    u3: node("u3", "a2", "user"),
  };
  expect(turnFromEnd({ current_node: "u3", mapping }, "a1")).toEqual({ fromEnd: 1, total: 2 });
  expect(turnFromEnd({ current_node: "u3", mapping }, "u3")).toEqual({ fromEnd: 0, total: 2 });
  // A hidden user message after the reply is not a later turn: the chat goes on as it is.
  const backend = chatgpt();
  backend.api = async () => ({ current_node: "h", mapping: { ...mapping, h: node("h", "a2", "user", { is_visually_hidden_from_conversation: true }) } });
  expect(await backend.branchFor(CHAT, "a2")).toBeUndefined();
});

// ---------- 22. asking again in a temporary chat ----------

it("asks again in the temporary chat on screen instead of opening it by its address", async () => {
  vi.useFakeTimers();
  for (const [make, url, chatId] of [
    [chatgpt, "https://chatgpt.com/?temporary-chat=true", CHAT],
    [claude, "https://claude.ai/new?incognito=true", `cl_${CHAT}`],
  ] as const) {
    const backend = make();
    const goto = vi.fn(async () => {});
    const page = { url: () => url, goto, evaluate: async () => true, keyboard: { press: async () => {} } };
    backend.passChallenge = backend.checkNotGated = backend.dismissDialogs = async () => {};
    expect(await advance(backend.openChat({ page, showing: chatId }, chatId, { temporary: true }))).toEqual({ value: undefined });
    expect(goto).not.toHaveBeenCalled();
  }
});

it("loads a new chat once more when the message box does not come up", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  let loads = 0;
  const goto = vi.fn(async () => { loads += 1; });
  const page = { url: () => "https://chatgpt.com/?temporary-chat=true", goto, evaluate: async () => loads >= 2, keyboard: { press: async () => {} } };
  backend.passChallenge = backend.checkNotGated = backend.dismissDialogs = async () => {};
  expect(await advance(backend.openChat({ page }, "chatgpt-new-x", { temporary: true }), 60_000)).toEqual({ value: undefined });
  expect(goto).toHaveBeenCalledTimes(2);
});

// ---------- 23. no more tabs than the limit ----------

it("opens at most three ChatGPT tabs for parallel turns", async () => {
  const backend = chatgpt();
  backend.openLane = vi.fn(async () => {
    await Promise.resolve();
    const lane = fakeLane();
    backend.lanes.push(lane);
    return lane;
  });
  for (let i = 0; i < 5; i++) void backend.acquireLane();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(backend.openLane).toHaveBeenCalledTimes(3);
});

// ---------- 24. a change cut off by a navigation is not sent twice ----------

it("does not repeat a ChatGPT change when the page navigated during it", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.session = { token: "t", expiresAt: Date.now() + 600_000 };
  const evaluate = vi.fn(async () => {
    if (evaluate.mock.calls.length === 1) throw new Error("page.evaluate: Execution context was destroyed");
    return { status: 200, text: "{}" };
  });
  backend.ensurePage = async () => ({ url: () => "https://chatgpt.com/", evaluate, waitForLoadState: async () => {} });
  expect((await advance(backend.api("POST", "/backend-api/projects", { name: "P" }))).error).toMatch(/may have/);
  expect(evaluate).toHaveBeenCalledTimes(1);
  evaluate.mockClear();
  expect(await advance(backend.api("GET", "/backend-api/memories"))).toEqual({ value: {} });
  expect(evaluate).toHaveBeenCalledTimes(2);
});

// ---------- 25. a send button that is busy is waited for ----------

it("waits for a page that disabled its send button while it sends", async () => {
  vi.useFakeTimers();
  for (const make of [chatgpt, claude]) {
    const backend = make();
    backend.dismissDialogs = async () => {};
    const turn = chatgptTurn() as Any;
    delete turn.requestId;
    let clicks = 0;
    let gone = false;
    const click = vi.fn(async () => {
      if (gone) throw new Error("the send button is not on the page.");
      clicks++;
      gone = true;
      setTimeout(() => (turn.requestId = "1"), 20_000);
    });
    const press = vi.fn(async () => {});
    const page = { evaluate: async (script: string) => (script.includes("!c ||") ? Boolean(turn.requestId) : !gone), keyboard: { press } };
    expect(await advance(backend.send({ page, pointer: { click } }, turn))).toEqual({ value: undefined });
    expect([clicks, press.mock.calls.length]).toEqual([1, 0]);
  }
});

// ---------- 26. following an image, a research run and a Work turn ----------

it("returns a ChatGPT refusal to draw at once instead of waiting for an image", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  stubbedTurn(backend);
  backend.collectReply = async (_lane: unknown, turn: { stream: ChatGptReplyStream }) => {
    turn.stream.push(sse(add(0, "a1", "assistant", text("I can't draw that."), { channel: "final" }), "[DONE]"));
    return { chatId: CHAT, responseId: "a1", thought: "", answer: "I can't draw that." };
  };
  backend.api = async () => ({});
  const done = await advance<Any>(backend.streamTurn({ chatId: CHAT, parentId: null, model: "gpt-6.2", content: "draw", chatType: "t2i" }, {}), 1_000);
  expect(done.value?.answer).toBe("I can't draw that.");
});

it("stops following a research run or an image when the sign-in is gone", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.api = async () => { throw new AuthRequiredError("Sign in to ChatGPT."); };
  const first = { chatId: CHAT, responseId: "a1", thought: "", answer: "" };
  expect(await advance(backend.followResearch(first, "u1", {}), 30_000)).toEqual({ error: "Sign in to ChatGPT." });
  expect(await advance(backend.followImages(first), 10_000)).toEqual({ error: "Sign in to ChatGPT." });
});

it("goes on following Work when a status read fails, and shows its reply once", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  let status = 0;
  let reads = 0;
  backend.api = async (_method: string, apiPath: string) => {
    if (apiPath.endsWith("/stream_status")) {
      if (++status === 1) throw new Error("HTTP 500");
      return { status: status === 2 ? "IS_STREAMING" : "COMPLETE" };
    }
    reads++;
    const node = (id: string, role: string, part: string, parent: string | null) => ({ id, parent, message: { id, author: { role }, content: text(part), recipient: "all", metadata: {} } });
    return { current_node: "a1", mapping: { u1: node("u1", "user", "go", null), a1: node("a1", "assistant", status < 3 ? "Starting." : "All done.", "u1") } };
  };
  let shown = "";
  const done = await advance<Any>(backend.pollWork({ chatId: CHAT, responseId: "a1", thought: "", answer: "Starting." }, { onTextDelta: (d: string) => (shown += d) }), 60_000);
  expect(done.value?.answer).toBe("All done.");
  expect(shown).toBe("\n\nAll done.");
  expect(reads).toBe(1);
  shown = "";
  backend.api = async (_m: string, apiPath: string) => apiPath.endsWith("/stream_status") ? { status: "COMPLETE" } : {
    current_node: "a1", mapping: {
      u1: { id: "u1", parent: null, message: { id: "u1", author: { role: "user" }, content: text("go") } },
      a1: { id: "a1", parent: "u1", message: { id: "a1", author: { role: "assistant" }, content: text("All  done."), recipient: "all" } },
    },
  };
  await advance(backend.pollWork({ chatId: CHAT, responseId: "a1", thought: "", answer: "All done." }, { onTextDelta: (d: string) => (shown += d) }));
  expect(shown).toBe("");
});

// ---------- 27. projects, their files, and public links ----------

it("lists a later page of a project's chats without the earlier ones having been read", async () => {
  const backend = chatgpt();
  const chat = (n: number) => ({ id: `${n}`, title: `c${n}` });
  backend.api = async (_method: string, apiPath: string) => apiPath.includes("cursor=two") ? { items: [chat(2)] } : { items: [chat(1)], cursor: "two" };
  expect((await backend.projectsApi.chats("g-p-abc", 2)).map((c: { id: string }) => c.id)).toEqual(["2"]);
});

it("does not guess which of two project files to remove", async () => {
  const backend = chatgpt();
  const file = (id: string, name: string) => ({ id, name, type: "", size: 1 });
  backend.projectFiles = async () => [file("file_1", "Notes.md"), file("file_2", "notes.md"), file("file_3", "a.txt"), file("file_4", "a.txt")];
  backend.api = vi.fn(async () => undefined);
  await expect(backend.removeProjectFiles("g-p-abc", ["a.txt"])).rejects.toThrow(/file_3[\s\S]*file_4/);
  expect(backend.api).not.toHaveBeenCalled();
  expect((await backend.removeProjectFiles("g-p-abc", ["notes.md", "file_2"])).map((f: { id: string }) => f.id)).toEqual(["file_2"]);
  expect(backend.api).toHaveBeenCalledTimes(1);
});

it("says which files and memories were already deleted when a removal fails part way", async () => {
  const backend = chatgpt();
  const file = (id: string, name: string) => ({ id, name, type: "", size: 1 });
  backend.projectFiles = async () => [file("file_1", "one.md"), file("file_2", "two.md"), file("file_3", "three.md")];
  backend.memories = async () => [{ id: "m1", content: "likes tea" }, { id: "m2", content: "likes coffee" }, { id: "m3", content: "has a cat" }];
  backend.api = async (_method: string, apiPath: string) => {
    if (/file_2|m2/.test(apiPath)) throw new AuthRequiredError("Sign in again.");
  };
  const files = await backend.removeProjectFiles("g-p-abc", ["one.md", "two.md", "three.md"]).catch((e: Error) => e);
  expect(files).toBeInstanceOf(AuthRequiredError);
  expect(files.message).toBe("Sign in again. Already removed: one.md. Not confirmed removed: two.md, three.md.");
  const memories = await backend.forgetMemories(["m1", "m2", "m3"]).catch((e: Error) => e);
  expect(memories.message).toBe("Sign in again. Already removed: likes tea. Not confirmed removed: likes coffee, has a cat.");
  // Nothing gone yet, so nothing to add.
  expect((await backend.forgetMemories(["m2"]).catch((e: Error) => e)).message).toBe("Sign in again.");
  // A cancelled removal stays a cancellation.
  const ac = new AbortController();
  backend.api = async (_method: string, _path: string, _body: unknown, signal: AbortSignal) => { signal.throwIfAborted(); ac.abort(); };
  await expect(backend.forgetMemories(["m1", "m3"], ac.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("keeps the project's tab until its files are there", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  let uploaded = false;
  const events: string[] = [];
  const input = { waitFor: async () => {}, setInputFiles: async () => { setTimeout(() => (uploaded = true), 20_000); } };
  const page = { goto: async () => {}, url: () => "https://chatgpt.com/g/g-p-abc/project", evaluate: async () => true, locator: () => ({ first: () => input }) };
  backend.acquireLane = async () => ({ page, pointer: { click: async () => {} } });
  backend.releaseLane = () => events.push(uploaded ? "released after" : "released before");
  backend.passChallenge = backend.dismissDialogs = async () => {};
  const files = async () => ({ files: uploaded ? [{ file_id: "file_1", name: "a.txt" }] : [] });
  backend.api = files;
  backend.apiFrom = files;
  const done = await advance<Any>(backend.addProjectFiles("g-p-abc", [{ name: "a.txt", mime: "text/plain", data: Buffer.from("a") }]), 60_000);
  expect(done.value?.[0].id).toBe("file_1");
  expect(events).toEqual(["released after"]);
});

it("finds a public link past the first page of them", async () => {
  const backend = chatgpt();
  const removed: string[] = [];
  backend.api = async (method: string, apiPath: string) => {
    if (method === "DELETE") return void removed.push(apiPath);
    return apiPath.includes("offset=1") ? { items: [{ id: "share_2", conversation_id: CHAT }], total: 2 } : { items: [{ id: "share_1", conversation_id: "other" }], total: 2 };
  };
  expect(await backend.unshareChat(CHAT)).toBe(true);
  expect(removed).toEqual(["/backend-api/share/share_2"]);
});

it("moves no chat when one of the chats named is not a ChatGPT chat", async () => {
  const backend = chatgpt();
  backend.moveChat = vi.fn(async () => {});
  const out = await executeChatGptAccountTool("chatgpt_projects", { action: "move_chats", project_id: "g-p-abc", chat_ids: [CHAT, "my other chat"] }, home, undefined, { backend });
  expect(out.ok).toBe(false);
  expect(backend.moveChat).not.toHaveBeenCalled();
});

// ---------- 28. scheduled tasks ----------

it("refuses a change that would drop part of a task's schedule", async () => {
  const rules = ["FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0", "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=5", "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T000000Z", "FREQ=MONTHLY;BYMONTHDAY=1,15"];
  for (const rule of rules) {
    const backend = taskBackend({ id: "t", title: "Taxes", ics: `BEGIN:VEVENT\nDTSTART;TZID=UTC:20270401T090000\nRRULE:${rule}\nEND:VEVENT` });
    await expect(backend.updateTask("t", { timezone: "Europe/Berlin" }), rule).rejects.toThrow(/repeat/);
    expect(backend.api).not.toHaveBeenCalled();
    await backend.updateTask("t", { schedule: { repeat: "daily", time: "10:00" } });
    expect(backend.api).toHaveBeenCalledTimes(1);
  }
});

it("does not save a one-off task that could never run", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
  const backend = taskBackend({ id: "t", title: "Once", ics: "BEGIN:VEVENT\nDTSTART;TZID=UTC:20261201T090000\nEND:VEVENT" });
  const create = (date: string) => backend.createTask({ title: "a", prompt: "b", schedule: { repeat: "once", time: "09:00", date }, timezone: "UTC" });
  await expect(create("2026-12-01")).rejects.toThrow(/passed/);
  await expect(create("2027-02-31")).rejects.toThrow(/date/);
  expect(backend.api).not.toHaveBeenCalled();
  // A new time for a task that has run: the next time it comes.
  await backend.updateTask("t", { schedule: { time: "18:00" } });
  expect(backend.api.mock.calls[0][2].schedule).toContain(":20261230T180000");
});

// ---------- 29. memories and instructions ----------

it("writes the 'about you' text into the field the account keeps it in", async () => {
  const backend = chatgpt();
  const sent: unknown[] = [];
  backend.api = async (method: string, _path: string, body: unknown) => {
    if (method === "PATCH") sent.push(body);
    return { other_user_message: "old", about_user_message: "" };
  };
  await backend.setCustomInstructions({ aboutUser: "new" });
  expect(sent).toEqual([{ other_user_message: "new" }]);
});

// ---------- 30. downloads ----------

it("asks for a reply's file with that reply first, under the file's real name", async () => {
  const backend = chatgpt();
  const link = "sandbox:/mnt/data/My%20Report.docx";
  const asked: string[] = [];
  backend.api = async (_method: string, apiPath: string) => {
    if (!apiPath.includes("interpreter")) return { mapping: { a: { message: { id: "old", content: { parts: [link] } } }, b: { message: { id: "new", content: { parts: [link] } } } } };
    asked.push(apiPath);
    return { download_url: "/x" };
  };
  backend.fetchBytes = async () => Buffer.from("d");
  const file = await backend.downloadReplyFile(CHAT, "new", link);
  expect(file.name).toBe("My Report.docx");
  expect(asked).toEqual([expect.stringContaining("message_id=new&sandbox_path=%2Fmnt%2Fdata%2FMy%20Report.docx")]);
});

it("keeps images saved earlier and says which could not be downloaded", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
  const backend = chatgpt();
  backend.chatMedia = async () => ({ text: "", images: ["a", "b"] });
  let version = 0;
  backend.downloadImage = async (url: string) => { if (url === "b") throw new Error("gone"); return Buffer.from([...png, version]); };
  const run = () => executeChatGptAccountTool("chatgpt_chats", { action: "images", chat_id: CHAT }, home, undefined, { backend });
  const first = (await run()).output;
  version = 1;
  const second = (await run()).output;
  await run();
  expect(fs.readdirSync(path.join(home, "chatgpt-images"))).toHaveLength(2);
  expect(second).not.toBe(first);
  expect(first).toMatch(/1 (image )?could not be downloaded/i);
});

it("does not say it deleted a chat that no id names", async () => {
  for (const [backend, run, tool] of [[chatgpt(), executeChatGptAccountTool, "chatgpt_chats"], [claude(), executeClaudeAccountTool, "claude_chats"]] as const) {
    (backend as Any).api = (backend as Any).orgApi = vi.fn(async () => undefined);
    const out = await run(tool, { action: "delete", chat_id: "my old chat" }, home, undefined, { backend });
    expect(out.ok).toBe(false);
  }
});

// ---------- 31. limits, history and sizes ----------

it("labels a window by its length and does not empty a second one", () => {
  const weekly = parseChatGptUsage({ rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 604_800 } } });
  expect(weekly.pools[0].label).toBe("Weekly usage");
  const reached = parseChatGptUsage({ rate_limit: { limit_reached: true, primary_window: { used_percent: 10 }, secondary_window: { used_percent: 100 } } });
  expect(reached.pools.map((p) => p.balance)).toEqual([90, 0]);
});

it("does not take the user's picture from a hidden message for a generated one", () => {
  const node = (id: string, parent: string | null, role: string, content: Record<string, unknown>, metadata = {}) => ({ id, parent, message: { id, author: { role }, content, recipient: "all", metadata } });
  const image = { content_type: "multimodal_text", parts: [{ content_type: "image_asset_pointer", asset_pointer: "sediment://mine" }] };
  const history = parseChatGptHistory(CHAT, { current_node: "a", mapping: {
    u: node("u", null, "user", text("edit")), h: node("h", "u", "user", image, { is_visually_hidden_from_conversation: true }), a: node("a", "h", "assistant", text("ok")),
  } });
  expect(history.messages[1].images).toBeUndefined();
});

it("keeps the size of a chat in use when old sizes are dropped", () => {
  for (const [make, file] of [[chatgpt, "chatgpt-chat-sizes.json"], [claude, "claude-chat-sizes.json"]] as const) {
    const dir = getHarnessPaths("default").accountHome;
    fs.mkdirSync(dir, { recursive: true });
    const sizes = Object.fromEntries([["busy", 4000], ...Array.from({ length: 500 }, (_, i) => [`c${i}`, 4])]);
    fs.writeFileSync(path.join(dir, file), JSON.stringify(sizes));
    const backend = make();
    backend.estimateUsage("busy", "a", "b");
    expect(backend.estimateUsage("busy", "a", "b").total_tokens).toBeGreaterThan(1000);
  }
});

it("does not call a limit reached while an image is still being drawn", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.limitError = vi.fn(async () => new Error("used up"));
  const turn = chatgptTurn();
  turn.stream.push(sse(add(0, "t1", "tool", text(""), { metadata: { image_gen_async: true } }), "[DONE]"));
  const done = backend.collectReply({ page: { evaluate: async () => false } }, turn, { chatId: CHAT }, {}, undefined, () => {}, 120_000);
  expect((await advance(done, 600)).error).toBeUndefined();
});

// ---------- 32. labels of a UI that is not in English ----------

it("switches to Work on a Russian UI", async () => {
  vi.useFakeTimers();
  const toggle = element({ text: "Работа", attrs: { "aria-pressed": "false" }, click: () => (toggle.attrs["aria-pressed"] = "true") });
  const document = { querySelectorAll: (s: string) => s.includes("aria-pressed") ? [toggle] : s.includes("contenteditable") ? [element({ attrs: { "aria-label": toggle.attrs["aria-pressed"] === "true" ? "Задача для Работы" : "" } })] : [] };
  const backend = chatgpt();
  backend.dismissDialogs = async () => {};
  expect(await advance(backend.ensureMode(scriptedPage(document).lane, "work"))).toEqual({ value: undefined });
});

it("moves the power slider when its position is read out in Russian", async () => {
  vi.useFakeTimers();
  let power = 1;
  let open = false;
  const button = () => element({ text: "Средний", attrs: { "data-composer-navigation-target": "reasoning", "data-selected-reasoning-effort": ["instant", "medium", "high"][power] }, click: () => (open = true) });
  const slider = element({ attrs: { "data-reasoning-slider": "true", role: "menuitem" } });
  const document = {
    querySelectorAll: (s: string) => {
      if (s === "button") return [button()];
      if (s.includes('[role="menu"]')) return open ? [element({ all: () => [slider] })] : [];
      if (s === '[role="menuitem"]') return open ? [slider] : [];
      if (s.includes('[role="status"]')) return [element({ text: `Мощность, ${power + 1} из 3` })];
      return [];
    },
  };
  const fake = scriptedPage(document, undefined, (key) => {
    if (key === "ArrowRight") power++;
    if (key === "Escape") open = false;
  });
  // The list of versions is the service's in use.
  vi.stubEnv("CHATRIG_PROVIDER", "chatgpt");
  const backend = chatgpt();
  // The version the picker shows already, so that only the power has to change.
  const { version } = await backend.pickerState(fake.page);
  await advance(backend.selectModel(fake.lane, CHATGPT_MODELS.find((m) => m.id === version)!, "High"));
  expect(power).toBe(2);
});

it("turns on Claude's web search on a UI that is not in English", async () => {
  vi.useFakeTimers();
  const search = element({ text: "Веб-поиск", attrs: { "data-testid": "add-menu-web-search", "aria-checked": "false" }, click: () => (search.attrs["aria-checked"] = "true") });
  const document = { querySelectorAll: (s: string) => s.includes("chat-input-attach") ? [element()] : s.includes("add-menu-web-search") ? [search] : [] };
  expect(await advance(claude().configureWebTool(scriptedPage(document).lane, "search"))).toEqual({ value: undefined });
  expect(search.attrs["aria-checked"]).toBe("true");
});

it("sets Claude's effort and finds its older models on a UI that is not in English", async () => {
  vi.useFakeTimers();
  let open = "";
  let model = "Sonnet 5.5";
  let effort = "Medium";
  const trigger = (name: string, label: string) => element({ text: label, attrs: { "aria-haspopup": "menu" }, click: () => (open = name) });
  const row = () => element({ attrs: { role: "menuitemradio" }, click: () => { model = "Opus 5"; open = ""; } });
  const radio = () => element({ click: () => { effort = "High"; open = ""; } });
  const document = {
    querySelectorAll: (s: string) => {
      if (s.includes("model-selector")) return [element({ attrs: { "aria-label": `Model: ${model} ${effort}` }, click: () => (open = "menu") })];
      if (s.includes("data-model-id")) return open === "older" && s.includes("claude-opus-5\"") ? [row()] : [];
      if (s.includes("data-effort-id")) return open === "effort" && s.includes('"high"') ? [radio()] : [];
      if (s.includes("aria-haspopup")) return open ? [trigger("older", "Другие модели"), trigger("effort", "Усилие")] : [];
      if (s === '[role="menu"]') return open ? [element()] : [];
      return [];
    },
  };
  const fake = scriptedPage(document, "https://claude.ai/new", (key) => { if (key === "Escape") open = ""; });
  const backend = claude();
  await advance(backend.selectModel(fake.lane, claudeModel("claude-opus-5"), "high"));
  expect([model, effort]).toEqual(["Opus 5", "High"]);
});

it("does not read a model it cannot name from Claude's picker as the default one", async () => {
  const state = (label: string) => claude().pickerState({ evaluate: async () => JSON.stringify([label, ""]) });
  expect(await state("Model: Haiku 5.5 Extended thinking")).toMatchObject({ model: "claude-haiku-5-5" });
  expect((await state("Model: Mythos 1 High")).model).toBeUndefined();
  expect(await state("Model: Opus 5.5 Max")).toEqual({ model: "claude-opus-5-5", effort: "max" });
});

it("removes a leftover attachment labelled in Russian", async () => {
  vi.useFakeTimers();
  let left = true;
  const remove = element({ attrs: { "aria-label": "Удалить файл" }, closest: () => ({}), click: () => (left = false) });
  const document = { querySelectorAll: (s: string) => s === "button" && left ? [remove] : [] };
  await advance(claude().clearComposer(scriptedPage(document).lane));
  expect(left).toBe(false);
});

it("switches Research off again before an ordinary Claude turn", async () => {
  vi.useFakeTimers();
  const toggle = element({ text: "Research", attrs: { "aria-pressed": "true" }, click: () => (toggle.attrs["aria-pressed"] = "false") });
  const document = { querySelectorAll: (s: string) => (s === "button" ? [toggle] : []) };
  const backend = claude();
  const fake = scriptedPage(document, `https://claude.ai/chat/${CHAT}`);
  stubbedTurn(backend);
  backend.acquireLane = async () => ({ ...fake.lane, busy: true });
  backend.collectReply = async () => ({ chatId: `cl_${CHAT}`, responseId: "a", thought: "", answer: "ok" });
  await advance(backend.streamTurn({ chatId: `cl_${CHAT}`, parentId: null, model: "claude-sonnet-5-5", content: "hi" }, {}));
  expect(toggle.attrs["aria-pressed"]).toBe("false");
});

// ---------- 33. a reply that says it cannot use a tool it was offered ----------

const offer = (request: string) => `# System\nRequest tools listed in <local_tools> with <local_tool_call> blocks.\n<local_tool_call>\n{"name": "tool_name", "arguments": {}}\n</local_tool_call>\n\n<local_tools>\n{"name":"read_file"}\n{"name":"bash"}\n</local_tools>\n\n${request}`;

it("asks once more when a reply says it cannot use an offered tool", async () => {
  vi.useFakeTimers();
  for (const [make, model, chatId] of [[chatgpt, "gpt-6.2", CHAT], [claude, "claude-sonnet-5-5", `cl_${CHAT}`]] as const) {
    const run = async (request: string, first: string) => {
      const backend = make();
      stubbedTurn(backend);
      const sent: string[] = [];
      backend.pastePrompt = async (_lane: unknown, content: string) => void sent.push(content);
      let replies = 0;
      let shown = "";
      backend.collectReply = async (_l: unknown, _t: unknown, _p: unknown, callbacks: { onTextDelta?: (d: string) => void }) => {
        const answer = replies++ === 0 ? first : "Still here.";
        callbacks.onTextDelta?.(answer);
        return { chatId, responseId: "a", thought: "", answer };
      };
      await advance(backend.streamTurn({ chatId, parentId: null, model, content: offer(request) }, { onTextDelta: (d: string) => (shown += d) }));
      return { sent, shown };
    };
    for (const refusal of [
      "I can’t access the `read_file` tool in this environment.",
      "The `read_file` tool isn't available in this chat, so I could not look.",
      "I don't have access to the read_file function here.",
      "Я не могу получить доступ к инструменту `read_file` в этой среде.",
    ]) {
      const out = await run("What does a.txt say?", refusal);
      expect(out.sent, refusal).toHaveLength(2);
      expect(out.sent[1]).toContain("`read_file`");
      expect(out.shown).toBe(`${refusal}\n\nStill here.`);
    }
    for (const [request, answer] of [
      ["What does a.txt say?", "It says hello."],
      ["What does a.txt say?", "I can't use `read_file` on directories, so name a file."],
      ["What does a.txt say?", "I can't access the `write_file` tool in this environment."],
      ["Why would a model say it can't access the read_file tool?", "I can't access the read_file tool: that is what it says when it looks for a built-in."],
      ["What does a.txt say?", `I can't access the \`read_file\` tool in this environment.\n${"Long explanation. ".repeat(60)}`],
      ["What does a.txt say?", "I can't run bash on your behalf in this example; here is the command."],
    ]) {
      expect((await run(request, answer)).sent, answer).toHaveLength(1);
    }
  }
});

// ---------- 34. Claude's files and artifacts ----------

it("reads a Claude file name with spaces written in bare prose", () => {
  const dir = "/mnt/user-data/outputs/";
  const names = (prose: string) => claudeOutputPaths(prose).map((p) => p.slice(dir.length));
  expect(names(`I saved ${dir}Sales Q3 (final).xlsx for you.`)).toEqual(["Sales Q3 (final).xlsx"]);
  expect(names(`Сохранил ${dir}Отчёт за квартал.pdf.`)).toEqual(["Отчёт за квартал.pdf"]);
  expect(names(`See ${dir}data.csv and notes.md`)).toEqual(["data.csv"]);
  expect(names(`I wrote ${dir}Makefile and README.md`)).toEqual(["Makefile"]);
  expect(names(`Wrote ${dir}report and ${dir}data.csv`)).toEqual(["report", "data.csv"]);
  expect(names(`Run ${dir}tool, then open index.html`)).toEqual(["tool"]);
});

const artifactCall = (input: Record<string, unknown>) => ({ type: "tool_use", name: "artifacts", input });
const conversationOf = (...turns: unknown[][]) => ({
  chat_messages: turns.flatMap((content, i) => [{ uuid: `u${i}`, sender: "human", text: "go" }, { uuid: `a${i}`, sender: "assistant", content }]),
});

it("saves an artifact as its last version, once", () => {
  const out = latestClaudeOutputs(conversationOf(
    [artifactCall({ command: "create", id: "page", type: "text/html", title: "Page", content: "<p>one</p>" })],
    [
      artifactCall({ command: "update", id: "page", old_str: "one", new_str: "two $& more" }),
      artifactCall({ command: "create", id: "note", content: "a" }),
      artifactCall({ command: "rewrite", id: "note", content: "b" }),
    ],
  ));
  expect(out.artifacts.map((a) => [a.id, a.content, a.title])).toEqual([["page", "<p>two $& more</p>", "Page"], ["note", "b", undefined]]);
  const inline = extractInlineArtifacts(`<antArtifact identifier="x" title="Bob's page">1</antArtifact><antArtifact identifier="x" title="Bob's page">2</antArtifact>`);
  expect(inline).toEqual([expect.objectContaining({ content: "2", title: "Bob's page" })]);
  expect(artifactFileName({ id: "plan-v2.0", content: "", type: "text/markdown" }, 0)).toBe("plan-v2.0.md");
});

it("reports only this turn's files after a turn, and recent ones when they are asked for", async () => {
  const backend = claude();
  backend.orgApi = async () => conversationOf([artifactCall({ command: "create", id: "old", content: "x" })], [{ type: "text", text: "Nothing new." }]);
  expect((await backend.chatOutputs(`cl_${CHAT}`)).artifacts).toEqual([]);
  const out = await executeClaudeAccountTool("claude_chats", { action: "files", chat_id: CHAT }, home, undefined, { backend });
  expect(out.output).toMatch(/old\.txt/);
});

it("keeps the sentences around a Claude tool call apart", () => {
  const stream = new ClaudeReplyStream();
  const block = (index: number, content_block: Record<string, unknown>) => ({ type: "content_block_start", index, content_block });
  stream.push(sse(block(0, { type: "text", text: "Let me look." }), block(1, { type: "tool_use", name: "web_search", input: { query: "q" } }), block(2, { type: "text", text: "Found it" }), block(3, { type: "text", text: ", twice." })));
  expect(stream.reply().text).toBe("Let me look.\n\nFound it, twice.");
  const out = latestClaudeOutputs(conversationOf([{ type: "text", text: "Let me look." }, { type: "tool_use", name: "web_search", input: {} }, { type: "text", text: "Found it." }]));
  expect(out.text).toBe("Let me look.\n\nFound it.");
});

it("keeps a cited source whose address starts like a linked one, and a link's other parameters", () => {
  expect(appendCitationSources("[a](https://a.dev/x-long)", [{ url: "https://a.dev/x" }])).toContain("- [https://a.dev/x](https://a.dev/x)");
  const stream = new ClaudeReplyStream();
  stream.push(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "t", citations: [{ url: "https://a.dev/?utm_source=claude.ai&id=1" }] } }));
  expect(stream.reply().citations[0].url).toBe("https://a.dev/?id=1");
});

// ---------- 35. Claude's limits ----------

it("records Claude's limit when it fails the turn, and keeps a reply that only made a file", async () => {
  vi.useFakeTimers();
  const run = async (events: unknown[]) => {
    const backend = claude();
    backend.getUsageLimits = async () => { throw new Error("offline"); };
    const turn = claudeTurn();
    turn.stream.push(sse({ type: "message_start", message: { uuid: "m1" } }, ...events));
    return advance<Any>(backend.collectReply({ page: { url: () => `https://claude.ai/chat/${CHAT}`, evaluate: async () => false } }, turn, { model: "claude-sonnet-5-5", chatId: CHAT }, {}, undefined, () => {}, 120_000), 600);
  };
  const limit = { type: "message_limit", message_limit: { type: "exceeded_limit", windows: { "5h": { status: "exceeded_limit", utilization: 1, resets_at: 4_000_000_000 } } } };
  const made = await run([{ type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "create_file", input: { path: "/mnt/user-data/outputs/a.txt" } } }, limit, { type: "message_stop" }]);
  expect(made.error).toBeUndefined();
  fs.mkdirSync(getHarnessPaths("default").accountHome, { recursive: true });
  expect((await run([limit])).error).toMatch(/usage limit reached/);
  expect(readLimitsCache("default")?.limits.pools[0]).toMatchObject({ code: "claude_5h", balance: 0 });
});

it("lists Claude's extra usage credits once", () => {
  const credits = { code: "claude_credits", label: "Extra usage credits", balance: 5, total: 10, perModel: [] };
  const limits = parseClaudeUsage({ extra_usage: { is_enabled: true, monthly_limit: 10, used_credits: 7 } }, { cached: { pools: [credits], errors: [] } });
  expect(limits.pools.map((p) => [p.code, p.balance])).toEqual([["claude_credits", 3]]);
});

// ---------- 36. Claude's pages, projects and links ----------

it("reads Claude's account from a tab that is not typing, again after a navigation", async () => {
  vi.useFakeTimers();
  const backend = claude();
  const tab = (name: string) => ({ name, url: () => "https://claude.ai/new", isClosed: () => false });
  const [typing, idle] = [tab("typing"), tab("idle")];
  backend.lanes.push({ page: typing, busy: true }, { page: idle, busy: false });
  expect(await backend.ensurePage()).toBe(idle);
  let calls = 0;
  const evaluate = async () => {
    if (++calls === 1) throw new Error("Execution context was destroyed");
    return { status: 200, text: "[1]" };
  };
  backend.ensurePage = async () => ({ url: () => "https://claude.ai/new", evaluate, waitForLoadState: async () => {} });
  backend.checkNotGated = async () => {};
  expect(await advance(backend.rawApi("GET", "/api/organizations"))).toEqual({ value: [1] });
  calls = 0;
  expect((await advance(backend.rawApi("POST", "/api/x", {}))).error).toMatch(/may have/);
  expect(calls).toBe(1);
});

it("does not report an empty Claude project or no link when the request failed", async () => {
  const backend = claude();
  backend.orgApi = async () => { throw new AuthRequiredError("Sign in to Claude."); };
  await expect(backend.projectsApi.chats(CHAT, 2)).rejects.toThrow("Sign in");
  await expect(backend.unshareChat(CHAT)).rejects.toThrow("Sign in");
});

it("takes Claude's models from the organization in use", () => {
  const org = (uuid: string, model: string) => ({ organization: { uuid, claude_ai_bootstrap_models_config: [{ model }] } });
  const bootstrap = { account: { memberships: [org("a", "claude-haiku-5-5"), org("b", "claude-opus-5-5")] } };
  expect(parseClaudeModels(bootstrap, "b").map((m) => m.id)).toEqual(["claude-opus-5-5"]);
});

it("removes the project document named, never another one", async () => {
  const backend = claude();
  const doc = (id: string, fileName: string) => ({ id, fileName, content: "" });
  backend.listProjectDocs = async () => [doc("1", "Notes.md"), doc("2", "notes.md"), doc("3", "a.txt"), doc("4", "a.txt")];
  backend.removeProjectDoc = vi.fn(async () => {});
  const remove = (name: string) => executeClaudeAccountTool("claude_projects", { action: "remove_doc", project_id: CHAT, doc: name }, home, undefined, { backend });
  expect((await remove("a.txt")).ok).toBe(false);
  expect(backend.removeProjectDoc).not.toHaveBeenCalled();
  await remove("notes.md");
  expect(backend.removeProjectDoc.mock.calls[0][1]).toBe("2");
});

it("adds no document when one of the files is missing or is not text", async () => {
  const backend = claude();
  backend.addProjectDoc = vi.fn(async (_p: string, fileName: string) => ({ id: "d", fileName, content: "" }));
  fs.writeFileSync(path.join(home, "a.md"), "a");
  fs.writeFileSync(path.join(home, "b.pdf"), Buffer.from([0x25, 0x50, 0x00, 0xff, 0xfe]));
  const add = (paths: string[]) => executeClaudeAccountTool("claude_projects", { action: "add_doc", project_id: CHAT, paths }, home, undefined, { backend });
  expect((await add(["a.md", "missing.md"])).ok).toBe(false);
  expect((await add(["a.md", "b.pdf"])).ok).toBe(false);
  expect(backend.addProjectDoc).not.toHaveBeenCalled();
});

it("takes a Claude chat out of its project only when told to", async () => {
  const backend = claude();
  backend.updateChat = vi.fn(async () => {});
  const move = (args: Record<string, unknown>) => executeClaudeAccountTool("claude_chats", { action: "move_project", chat_id: CHAT, ...args }, home, undefined, { backend });
  expect((await move({})).ok).toBe(false);
  expect(backend.updateChat).not.toHaveBeenCalled();
  expect((await move({ project_id: "" })).ok).toBe(true);
});

// ---------- 37. smaller ones ----------

it("names only the offered tools when it asks ChatGPT to use them instead of its own", async () => {
  const backend = chatgpt();
  stubbedTurn(backend);
  const sent: string[] = [];
  backend.pastePrompt = async (_lane: unknown, content: string) => void sent.push(content);
  backend.collectReply = async () => ({ chatId: CHAT, responseId: "a", thought: "", answer: "", ...(sent.length === 1 ? { ownTools: ["web.run"] } : {}) });
  await backend.streamTurn({ chatId: CHAT, parentId: null, model: "gpt-6.2", content: offer("Look it up.") }, {});
  expect(sent[1]).toContain("(read_file, bash)");
});

it("sends a task's numeric timing mode back as it is", async () => {
  const backend = taskBackend({ id: "t", title: "Watch", ics: "BEGIN:VEVENT\nDTSTART;TZID=UTC:20270401T090000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0\nEND:VEVENT" });
  backend.taskRecord = async () => ({ timing_mode: 2 });
  await backend.updateTask("t", { title: "Watch it" });
  expect(backend.api.mock.calls[0][2].timing_mode).toBe(2);
});

it("keeps the id of a Claude project whose instructions were not saved", async () => {
  const backend = claude();
  backend.orgApi = async (method: string) => {
    if (method === "PUT") throw new Error("HTTP 500");
    return { uuid: CHAT };
  };
  await expect(backend.projectsApi.create({ name: "P", instruction: "Be brief." })).rejects.toThrow(CHAT);
});

it("says that a Claude project's documents could not be read", async () => {
  const backend = claude();
  backend.projectsApi.get = async () => ({ id: CHAT, name: "P", instruction: "" });
  backend.projectsApi.chats = async () => [];
  backend.listProjectDocs = async () => { throw new Error("HTTP 500"); };
  const out = await executeClaudeAccountTool("claude_projects", { action: "get", project_id: CHAT }, home, undefined, { backend });
  expect(out.output).toContain("Could not be read: HTTP 500");
});

// ---------- the composer after a paste ----------

/** pastePrompt on a page that keeps `kept` of the prompt, with `elsewhere` buttons outside the composer's form. */
function pasteInto(opts: { kept: (text: string) => string; inForm?: string; elsewhere?: string }) {
  const button = (label: string) => ({ getBoundingClientRect: () => ({ width: 80, height: 30 }), getAttribute: (name: string) => (name === "aria-label" ? label : null) });
  let value = "";
  const form = { querySelectorAll: () => (opts.inForm ? [button(opts.inForm)] : []) };
  const composer = {
    getBoundingClientRect: () => ({ width: 300, height: 40 }),
    closest: (selector: string) => (selector === "form" ? form : null),
    get innerText() { return value; },
    get textContent() { return value; },
  };
  const document = {
    querySelectorAll: (selector: string) =>
      /contenteditable/.test(selector) ? [composer] : /aria-label/.test(selector) && opts.elsewhere ? [button(opts.elsewhere)] : [],
  };
  const page = {
    evaluate: async (script: string) => {
      const paste = /^\(\(text\) => [\s\S]*\}\)\(("[\s\S]*")\)$/.exec(script);
      if (!paste) return vm.runInNewContext(script, { document });
      value = opts.kept(value + (JSON.parse(paste[1]) as string));
      return true;
    },
  };
  return (text: string) => chatgpt().pastePrompt({ page, pointer: { click: async () => {} } }, text) as Promise<void>;
}

const longPrompt = `Instructions.\n\n${"word ".repeat(4_000)}\n\n# Current Input\n\nnow delete the old build folder`;

it("takes a 'Pasted text' button outside the composer for no attachment", async () => {
  await expect(pasteInto({ kept: (t) => t, elsewhere: "Pasted text" })("hello there")).resolves.toBeUndefined();
});

it("still notices a prompt that became an attachment", async () => {
  await expect(pasteInto({ kept: () => "", inForm: "Pasted text.txt" })("hello there")).rejects.toThrow("pasted-text attachment");
});

it("does not send a prompt whose end did not arrive", async () => {
  await expect(pasteInto({ kept: (t) => t.slice(0, 9_000) })(longPrompt)).rejects.toThrow("end of the prompt did not reach");
});

it("accepts a prompt the composer keeps without its line breaks", async () => {
  await expect(pasteInto({ kept: (t) => t.replace(/\n/g, "") })(longPrompt)).resolves.toBeUndefined();
});

// ---------- a click that did not register ----------

for (const [name, make] of [["ChatGPT", chatgpt], ["Claude", claude]] as const) {
  it(`says a ${name} message stayed in the prompt box when it never left it`, async () => {
    vi.useFakeTimers();
    const backend = make();
    backend.dismissDialogs = async () => {};
    let looks = 0;
    const page = {
      evaluate: async (script: string) => {
        if (script.includes("return !c ||")) return false;
        if (script.includes("return c ?")) return "hello";
        // The button turns disabled after the first click.
        return script.includes("send") && ++looks === 1;
      },
      keyboard: { press: async () => {} },
    };
    const done = backend.send({ page, pointer: { click: async () => {} } }, {}).then(() => "sent", (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await done).toContain("in the prompt box");
  });
}

it("does not take Work whose state cannot be read for finished", async () => {
  vi.useFakeTimers();
  const backend = chatgpt();
  backend.api = async (_method: string, apiPath: string) => {
    if (apiPath.endsWith("/stream_status")) throw new Error("HTTP 500");
    return { current_node: "a1", mapping: {
      u1: { id: "u1", parent: null, message: { id: "u1", author: { role: "user" }, content: text("go") } },
      a1: { id: "a1", parent: "u1", message: { id: "a1", author: { role: "assistant" }, content: text("Opening the site."), recipient: "all" } },
    } };
  };
  let shown = "";
  const done = await advance<Any>(backend.pollWork({ chatId: CHAT, responseId: "a1", thought: "", answer: "Opening the site." }, { onTextDelta: (d: string) => (shown += d) }), 300_000);
  expect(done.value?.answer).toContain("may still be running");
  expect(shown).toContain("may still be running");
});

it("labels the T3 bar of a ChatGPT window by its length", () => {
  const bar = (seconds: number) => {
    const usage = parseChatGptUsage({ rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: seconds } } });
    const [window] = toT3Quota(usage).accounts[0].windows;
    return [window.label, window.kind];
  };
  expect(bar(18_000)).toEqual(["5-hour window", "session"]);
  expect(bar(604_800)).toEqual(["Weekly usage", "weekly"]);
  expect(bar(30 * 86_400)).toEqual(["30-day usage", "monthly"]);
  expect(bar(3_600)).toEqual(["1-hour usage", "other"]);
});
