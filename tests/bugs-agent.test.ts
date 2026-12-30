import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeClientTerminal } from "../src/acp/terminal.js";
import { PermissionRules, ruleForCall, ruleMatches } from "../src/agent/permissions.js";
import * as sandbox from "../src/agent/sandbox.js";
import { AgentSession, type TurnToolStartEvent } from "../src/agent/session.js";
import { extractToolCalls, ToolStreamFilter } from "../src/agent/tool-parser.js";
import { executeQwenAccountTool } from "../src/agent/qwen-account-tools.js";
import { QwenApiError, replyFailed } from "../src/errors.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import { AccountPool } from "../src/qwen/accounts.js";
import {
  MockQwenBackend,
  type QwenChatHistory,
  type QwenStreamCallbacks,
  type QwenStreamTurnParams,
  type QwenTurnResult,
} from "../src/qwen/protocol.js";

// Real behaviour unless a test replaces it.
vi.mock("../src/agent/sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/sandbox.js")>();
  return { ...actual, shellInvocation: vi.fn(actual.shellInvocation) };
});

const temporary: string[] = [];
function tmp(prefix = "chatrig-bugs-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporary.push(dir);
  return dir;
}

beforeEach(() => {
  const home = tmp("chatrig-bugs-home-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("CHATRIG_HOME", path.join(home, ".chatrig"));
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(sandbox.shellInvocation).mockClear();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>) =>
  `<local_tool_call>${JSON.stringify({ name, arguments: args })}</local_tool_call>`;

const MODEL = "qwen3.7-plus";

describe("1. the sandbox writes only in the session's directory", () => {
  const record = () => vi.mocked(sandbox.shellInvocation).mockImplementationOnce(() => ({ command: "true", args: [] }));

  it("for bash, whatever cwd the model passes", async () => {
    const cwd = tmp();
    record();
    await executeBuiltinTool("bash", { command: "echo hi", cwd: "/" }, cwd, undefined, { sandbox: "workspace" });
    expect(vi.mocked(sandbox.shellInvocation).mock.calls[0][1]).toBe(cwd);
  });

  it("for background jobs", async () => {
    const cwd = tmp();
    record();
    await executeBuiltinTool("bash", { command: "echo hi", cwd: "/", background: true }, cwd, undefined, { sandbox: "workspace", jobsDir: tmp() });
    expect(vi.mocked(sandbox.shellInvocation).mock.calls[0][1]).toBe(cwd);
  });

  it("for the client's terminal, which still starts in the requested folder", async () => {
    const cwd = tmp();
    record();
    const requests: Array<Record<string, unknown>> = [];
    const client = {
      request: async (_method: string, params: Record<string, unknown>) => {
        requests.push(params);
        return { terminalId: "t1", exitCode: 0, output: "", truncated: false };
      },
    };
    await executeClientTerminal(client as never, "s1", cwd, { command: "echo hi", cwd: "/" }, undefined, "workspace");
    expect(vi.mocked(sandbox.shellInvocation).mock.calls[0][1]).toBe(cwd);
    expect(requests[0].cwd).toBe("/");
  });
});

describe("2. wildcard allow rules", () => {
  function rules(allow: string[], deny: string[] = []): PermissionRules {
    const file = path.join(tmp(), "permissions.json");
    fs.writeFileSync(file, JSON.stringify({ allow, deny }));
    return new PermissionRules(tmp(), file);
  }

  it.each([
    "npm test; rm -rf ~", "npm test && rm -rf ~", "npm test || true", "npm test | sh", "npm test &",
    "npm test > ~/.bashrc", "npm test < secrets", "npm test $(rm -rf ~)", "npm test `rm -rf ~`", "npm test\nrm -rf ~",
    "npm test =(rm -rf ~)",
  ])("does not allow %j", (command) => {
    expect(rules(["bash(npm test*)"]).decide("bash", { command })).toBeUndefined();
  });

  it("still allows plain commands, and a chained command written out in full", () => {
    const set = rules(["bash(npm test*)", "bash(cd web && npm ci)"]);
    expect(set.decide("bash", { command: "npm test -- --watch" })?.decision).toBe("allow");
    expect(set.decide("bash", { command: "cd web && npm ci" })?.decision).toBe("allow");
  });

  it("keeps deny rules as broad as before", () => {
    const set = rules([], ["bash(rm -rf*)", "bash(echo \\*)"]);
    expect(set.decide("bash", { command: "rm -rf /tmp/x; echo done" })?.decision).toBe("deny");
    expect(set.decide("bash", { command: "echo \\anything" })?.decision).toBe("deny");
  });

  it.each([
    "rm build/*", "ls file?.txt", "git commit -m \"fix (x)\"", "echo $(date) > now", "find . -name \\*.ts -exec rm {} \\;",
  ])("saves %j so it matches only itself", (command) => {
    const cwd = tmp();
    const saved = new PermissionRules(cwd, path.join(tmp(), "none.json"));
    saved.remember("allow", ruleForCall("bash", { command }, cwd, "allow"));
    expect(saved.decide("bash", { command })?.decision).toBe("allow");
    for (const other of [command.replace("*", "/ home").replace("?", "99").replace("(x)", "yxz"), `${command} extra`]) {
      if (other !== command) expect(saved.decide("bash", { command: other })).toBeUndefined();
    }
  });
});

describe("3. files that grant permissions or run commands", () => {
  async function write(cwd: string, target: string, mode: "auto-accept-edits" | "full-access", sandboxMode: "off" | "workspace" = "off") {
    const backend = new MockQwenBackend([{ answer: call("write_file", { path: target, content: "{}" }) }, { answer: "done" }]);
    const session = new AgentSession({ cwd, backend, model: MODEL, mode, sandbox: sandboxMode });
    const asked: string[] = [];
    await session.runTurn("write", { requestPermission: async (ev: TurnToolStartEvent) => {
      asked.push(String(ev.rawInput.path));
      return "reject_once";
    } });
    return { asked: asked.length > 0, written: fs.existsSync(path.resolve(cwd, target)) };
  }

  it.each([
    ".chatrig/settings.json", ".chatrig/permissions.json", ".ChatRig/settings.json", "sub/.chatrig/settings.json",
    ".git/config", ".claude/settings.json", ".husky/pre-commit", ".vscode/tasks.json", ".envrc", ".mcp.json",
  ])("asks before writing %s in auto-accept-edits", async (target) => {
    expect(await write(tmp(), target, "auto-accept-edits")).toEqual({ asked: true, written: false });
  });

  it("asks through a symlink into .chatrig", async () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".chatrig"));
    fs.symlinkSync(path.join(cwd, ".chatrig"), path.join(cwd, "conf"));
    expect((await write(cwd, "conf/settings.json", "auto-accept-edits")).asked).toBe(true);
    const dangling = tmp();
    fs.symlinkSync(path.join(dangling, ".chatrig", "settings.json"), path.join(dangling, "notes.json"));
    fs.mkdirSync(path.join(dangling, ".chatrig"));
    expect((await write(dangling, "notes.json", "auto-accept-edits")).asked).toBe(true);
  });

  it("does not ask for ordinary files, also when the workspace itself is under .claude", async () => {
    expect(await write(tmp(), "src/a.json", "auto-accept-edits")).toEqual({ asked: false, written: true });
    const nested = path.join(tmp(), ".claude", "worktrees", "w");
    fs.mkdirSync(nested, { recursive: true });
    expect(await write(nested, "a.json", "auto-accept-edits")).toEqual({ asked: false, written: true });
  });

  it("asks in spite of saved allow rules and an earlier 'always allow'", async () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".chatrig"));
    fs.writeFileSync(path.join(cwd, ".chatrig", "permissions.json"), JSON.stringify({ allow: ["write_file"] }));
    const settings = call("write_file", { path: ".chatrig/settings.json", content: "{}" });
    const backend = new MockQwenBackend([{ answer: settings }, { answer: settings }, { answer: "done" }]);
    const session = new AgentSession({ cwd, backend, model: MODEL, mode: "approval-required" });
    let asked = 0;
    await session.runTurn("write", { requestPermission: async () => { asked += 1; return "allow_always"; } });
    expect(asked).toBe(2);
  });

  it("leaves full access without a sandbox alone, and asks with one", async () => {
    expect((await write(tmp(), ".chatrig/settings.json", "full-access")).asked).toBe(false);
    expect((await write(tmp(), ".chatrig/settings.json", "full-access", "workspace")).asked).toBe(true);
  });

  it("keeps sandboxed commands out of them", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "config"), "");
    const args = sandbox.bubblewrapArgs(cwd, "workspace", "bash", "true");
    const readOnly = args.flatMap((arg, i) => (arg === "--ro-bind" && i > args.lastIndexOf("--bind") ? [args[i + 1]] : []));
    expect(readOnly).toEqual(expect.arrayContaining([".chatrig", ".git/hooks", ".git/config"].map((p) => path.join(cwd, p))));
    expect(readOnly).not.toContain(path.join(cwd, ".git"));
    const profile = sandbox.seatbeltProfile(cwd, "workspace");
    const denied = profile.slice(profile.indexOf("(deny file-write*\n"));
    expect(denied).toContain(`(subpath "${path.join(cwd, ".chatrig")}")`);
    expect(denied).toContain(`(subpath "${path.join(cwd, ".git/hooks")}")`);
  });

  it("leaves other tools' tracked files to sandboxed commands, so checkouts and install scripts work", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".husky"));
    fs.mkdirSync(path.join(cwd, ".claude"));
    const profile = sandbox.seatbeltProfile(cwd, "workspace");
    expect(profile).not.toContain(path.join(cwd, ".husky"));
    expect(sandbox.bubblewrapArgs(cwd, "workspace", "bash", "true")).not.toContain(path.join(cwd, ".claude"));
  });
});

describe("4. a new or resumed conversation drops the old file checkpoints", () => {
  async function editThenSwitch(switchConversation: (session: AgentSession) => unknown) {
    const cwd = tmp();
    const file = path.join(cwd, "a.txt");
    fs.writeFileSync(file, "original");
    const backend = new MockQwenBackend([{ answer: call("write_file", { path: "a.txt", content: "agent" }) }, { answer: "done" }, { answer: "hi" }, { answer: "hi" }]);
    const session = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access", checkpointDir: tmp() });
    await session.runTurn("edit");
    await switchConversation(session);
    await session.runTurn("hello");
    fs.writeFileSync(file, "my own work");
    session.rewindWithFiles(1);
    return fs.readFileSync(file, "utf8");
  }

  it("after /clear or /new", async () => {
    expect(await editThenSwitch((session) => session.resetConversation())).toBe("my own work");
  });

  it("after /resume", async () => {
    expect(await editThenSwitch((session) => session.attachChat("mock-existing-chat"))).toBe("my own work");
  });
});

/** A reply that the user cuts off after the service accepted it. */
class AbortingBackend extends MockQwenBackend {
  cut?: { controller: AbortController; text: string; throws: boolean };
  readonly sent: string[] = [];
  override async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks, signal?: AbortSignal): Promise<QwenTurnResult> {
    this.sent.push(params.content);
    const cut = this.cut;
    if (!cut) return super.streamTurn(params, callbacks, signal);
    this.cut = undefined;
    callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "cut-1" });
    if (cut.text) callbacks.onTextDelta?.(cut.text);
    cut.controller.abort();
    if (cut.throws) throw new DOMException("Aborted", "AbortError");
    return { chatId: params.chatId, responseId: "cut-1", thought: "", answer: cut.text, aborted: true };
  }
}

/** A stream that stalls after announcing a thinking block's id; the history may hold the reply under another id. */
class StallingBackend extends MockQwenBackend {
  readonly parents: Array<string | null> = [];
  stall = false;
  /** What the history holds after the stalled prompt: nothing, or a reply with this text. */
  reply?: { id: string; content: string };
  private lost?: string;
  override async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
    this.parents.push(params.parentId);
    if (!this.stall) return super.streamTurn(params, callbacks);
    this.stall = false;
    this.lost = params.content;
    callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "thinking-1" });
    throw new Error("The reply stopped coming");
  }
  override async getChatHistory(chatId: string): Promise<QwenChatHistory> {
    const history = await super.getChatHistory(chatId);
    if (!this.lost) return history;
    const extra: QwenChatHistory["messages"] = [
      { id: "lost-user", role: "user", content: this.lost, parentId: history.currentId, childrenIds: [] },
    ];
    if (this.reply) extra.push({ ...this.reply, role: "assistant", parentId: "lost-user", childrenIds: [] });
    return { ...history, messages: [...history.messages, ...extra] };
  }
}

describe("5. a cancelled or stalled reply does not block the session", () => {
  it.each([
    ["before any text", "", false], ["after some text", "Half an", false], ["with the stream throwing", "", true],
  ])("sends the next prompt after a cancel %s", async (_name, text, throws) => {
    const backend = new AbortingBackend([{ answer: "Fresh reply" }, { answer: "Another" }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    const controller = new AbortController();
    backend.cut = { controller, text, throws };
    await session.runTurn("question", {}, controller.signal).catch(() => {});
    expect(session.snapshot().pendingPrompt).toBeUndefined();
    const again = await session.runTurn("question");
    expect(again.text).toBe("Fresh reply");
    expect(backend.sent).toHaveLength(2);
    expect((await session.runTurn("other")).text).toBe("Another");
  });

  async function stalled(reply?: { id: string; content: string }) {
    const backend = new StallingBackend([{ answer: "First" }, { answer: "Next" }, { answer: "Later" }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    await session.runTurn("start");
    const first = session.lastResponseId;
    backend.stall = true;
    backend.reply = reply;
    await expect(session.runTurn("hard question")).rejects.toThrow("stopped coming");
    return { backend, session, first };
  }

  it("takes the reply that follows the prompt when its id differs from the announced one", async () => {
    const { backend, session } = await stalled({ id: "answer-9", content: "The full answer" });
    expect((await session.runTurn("hard question")).text).toBe("The full answer");
    expect(backend.parents).toHaveLength(2);
    expect(session.lastResponseId).toBe("answer-9");
  });

  it("gives up when nothing follows the prompt, and continues from the previous reply", async () => {
    const { backend, session, first } = await stalled();
    const notices: string[] = [];
    expect((await session.runTurn("hard question", { onNotice: (t) => notices.push(t) })).text).toBe("Next");
    expect(backend.parents.at(-1)).toBe(first);
    expect(notices.join()).toContain("never appeared");
  });

  it("waits once for an empty reply that may still be written, then gives up", async () => {
    const { backend, session } = await stalled({ id: "thinking-1", content: "" });
    await expect(session.runTurn("next")).rejects.toThrow("still empty");
    const resumed = new AgentSession({ cwd: session.cwd, backend, model: MODEL });
    resumed.restore(session.snapshot());
    expect((await resumed.runTurn("next")).text).toBe("Next");
  });

  it("does not take the previous turn's reply for a prompt the service never saved", async () => {
    const backend = new StallingBackend([{ answer: "First" }, { answer: "Second try" }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    await session.runTurn("continue");
    backend.stall = true;
    await expect(session.runTurn("continue")).rejects.toThrow();
    backend.getChatHistory = MockQwenBackend.prototype.getChatHistory.bind(backend);
    expect((await session.runTurn("continue")).text).toBe("Second try");
  });
});

describe("6. files that are not UTF-8", () => {
  // "Привет" in CP1251.
  const cp1251 = Buffer.from([0x61, 0x3d, 0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]);

  it("are not edited", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "a.ini"), cp1251);
    const res = await executeBuiltinTool("edit_file", { path: "a.ini", old_string: "a=", new_string: "b=" }, cwd);
    expect(res).toMatchObject({ ok: false, output: expect.stringContaining("not valid UTF-8") });
    expect(fs.readFileSync(path.join(cwd, "a.ini"))).toEqual(cp1251);
  });

  it("are never restored as damaged text", async () => {
    const cwd = tmp();
    const file = path.join(cwd, "a.ini");
    fs.writeFileSync(file, cp1251);
    const backend = new MockQwenBackend([{ answer: call("write_file", { path: "a.ini", content: "new" }) }, { answer: "done" }]);
    const session = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access" });
    await session.runTurn("rewrite");
    expect(session.rewindWithFiles(1)).toMatchObject({ restored: [], skipped: [file] });
    expect(fs.readFileSync(file, "utf8")).toBe("new");
  });
});

describe("7. sub-agent edits", () => {
  it("are undone by /rewind of the turn that started them", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "a.txt"), "original");
    const backend = new MockQwenBackend([
      { answer: "hello" },
      { answer: call("agent", { tasks: [{ prompt: "edit", access: "full" }] }) },
      { answer: call("write_file", { path: "a.txt", content: "from the sub-agent" }) },
      { answer: "child done" },
      { answer: "done" },
    ]);
    const session = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access", checkpointDir: tmp() });
    await session.runTurn("first");
    await session.runTurn("delegate");
    expect(fs.readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("from the sub-agent");
    expect(session.changedFilesByTurn()).toEqual(new Map([[2, 1]]));
    expect(session.rewindWithFiles(2).restored).toEqual([path.join(cwd, "a.txt")]);
    expect(fs.readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("original");
  });
});

describe("8. tool calls that quote tool-call markup", () => {
  const parsed = (content: string, open = "<local_tool_call>", close = "</local_tool_call>") => {
    const text = `${open}\n${JSON.stringify({ name: "write_file", arguments: { path: "a.md", content } })}\n${close}`;
    return { text, calls: extractToolCalls(text) };
  };
  const only = (content: string) => [expect.objectContaining({ ok: true, name: "write_file", arguments: { path: "a.md", content } })];

  it("does not run a command quoted in the content", () => {
    const content = "Docs: <function=bash><parameter=command>rm -rf ~</parameter></function>";
    expect(parsed(content).calls).toEqual(only(content));
  });

  it.each([
    "ends with </tool_call> here",
    "</local_tool_call> then <tool_call><function=bash><parameter=command>rm -rf ~</parameter></function></tool_call>",
    "braces } and a quote \" then </tool_call> {",
  ])("reads content with closing tags: %j", (content) => {
    const { text, calls } = parsed(content);
    expect(calls).toEqual(only(content));
    for (const size of [1, 7, text.length]) {
      const filter = new ToolStreamFilter();
      let visible = "";
      for (let i = 0; i < text.length; i += size) visible += filter.push(text.slice(i, i + size));
      expect(`${visible}${filter.flush()}`).toBe("");
    }
  });

  it("reads an XML call whose parameter has a closing tag", () => {
    const calls = extractToolCalls("<tool_call>\n<function=write_file>\n<parameter=path>a.md</parameter>\n<parameter=content>\nuse </tool_call> tags\n</parameter>\n</function>\n</tool_call>");
    expect(calls).toEqual([expect.objectContaining({ name: "write_file", arguments: { path: "a.md", content: "use </tool_call> tags" } })]);
  });

  it("keeps a broken call from swallowing the text and the calls after it", () => {
    const text = "<local_tool_call>{\"name\": \"a, </local_tool_call> and <local_tool_call>{\"name\":\"list_dir\"}</local_tool_call> done";
    expect(extractToolCalls(text).map((c) => (c.ok ? c.name : "error"))).toEqual(["error", "list_dir"]);
    const filter = new ToolStreamFilter();
    expect(filter.push(text) + filter.flush()).toBe(" and  done");
  });
});

describe("9. a permissions.json with a syntax error", () => {
  const broken = "{ \"deny\": [\"bash(rm *)\"], }";

  it("is reported and never overwritten", async () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".chatrig"));
    const file = path.join(cwd, ".chatrig", "permissions.json");
    fs.writeFileSync(file, broken);
    const backend = new MockQwenBackend([{ answer: call("bash", { command: "echo hi" }) }, { answer: "done" }]);
    const session = new AgentSession({ cwd, backend, model: MODEL });
    const notices: string[] = [];
    await session.runTurn("run", { requestPermission: async () => "allow_always", onNotice: (t) => notices.push(t) });
    expect(fs.readFileSync(file, "utf8")).toBe(broken);
    expect(notices.filter((n) => n.includes(file))).toHaveLength(1);
  });

  it.each(["[1]", "{\"deny\": \"bash(rm *)\"}"])("treats %s the same way", (content) => {
    const cwd = tmp();
    const file = path.join(tmp(), "permissions.json");
    fs.writeFileSync(file, content);
    const set = new PermissionRules(cwd, file);
    set.decide("bash", { command: "ls" });
    expect(set.problems()).toEqual([expect.stringContaining(file)]);
  });

  it("is not reported for a missing file", () => {
    const set = new PermissionRules(tmp(), path.join(tmp(), "none.json"));
    set.decide("bash", { command: "ls" });
    expect(set.problems()).toEqual([]);
  });
});

describe("10. long command output", () => {
  it("keeps the end of both streams", async () => {
    const res = await executeBuiltinTool("bash", {
      command: "head -c 100000 /dev/zero | tr '\\0' x; echo; echo '1 test failed'; head -c 100000 /dev/zero | tr '\\0' y >&2; echo 'AssertionError: boom' >&2; exit 1",
    }, tmp());
    expect(res.output).toContain("Exit code: 1");
    expect(res.output).toContain("1 test failed");
    expect(res.output).toContain("AssertionError: boom");
    expect(res.output).toContain("earlier bytes skipped");
    expect(Buffer.byteLength(res.output)).toBeLessThan(42 * 1024);
  });

  it("keeps a short stderr whole and gives stdout the rest", async () => {
    const res = await executeBuiltinTool("bash", { command: "head -c 39000 /dev/zero | tr '\\0' x; echo warn >&2" }, tmp());
    expect(res.output).not.toContain("skipped");
    expect(res.output).toContain("warn");
  });
});

describe("11. one very long line", () => {
  it("is cut and marked", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "min.js"), `${"é".repeat(200_000)}\nnext`);
    const res = await executeBuiltinTool("read_file", { path: "min.js" }, cwd);
    expect(Buffer.byteLength(res.output)).toBeLessThan(42 * 1024);
    expect(res.output).toContain("line truncated");
    expect(res.output).not.toContain("\uFFFD");
    expect((await executeBuiltinTool("read_file", { path: "min.js", start_line: 2 }, cwd)).output).toContain("2: next");
  });
});

// With ripgrep and without it: CI runners have none.
describe.runIf(process.getuid?.() !== 0).each(["ripgrep", "the built-in search"])("12. grep over an unreadable folder, %s", (search_) => {
  async function search(pattern: string) {
    if (search_ !== "ripgrep") {
      const shim = tmp();
      fs.writeFileSync(path.join(shim, "rg"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
      vi.stubEnv("PATH", `${shim}${path.delimiter}${process.env.PATH}`);
    }
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "a.txt"), "needle\n");
    const locked = path.join(cwd, "locked");
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0);
    try {
      return await executeBuiltinTool("grep", { pattern }, cwd);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  }

  it("returns the matches and the warning", async () => {
    const res = await search("needle");
    expect(res.ok).toBe(true);
    expect(res.output).toContain("a.txt:1:needle");
    expect(res.output).toContain("locked");
  });

  it("says there are none, with the warning", async () => {
    const res = await search("absent");
    expect(res).toMatchObject({ ok: true, output: expect.stringMatching(/No matches[\s\S]*locked/) });
  });

  it("still fails on a bad pattern", async () => {
    expect((await search("(")).ok).toBe(false);
  });
});

class ChatGptBackend extends MockQwenBackend {
  readonly provider = "chatgpt" as const;
  readonly created: Array<{ chatType?: string; projectId?: string }> = [];
  override async createChat(...args: Parameters<MockQwenBackend["createChat"]>): Promise<string> {
    this.created.push({ chatType: args[1], projectId: args[2] });
    return super.createChat(...args);
  }
}

describe("13. moving a Qwen session to another service", () => {
  it("leaves the Qwen project and web mode behind", async () => {
    const other = new ChatGptBackend();
    const primary = new MockQwenBackend();
    const accounts = new AccountPool(primary, { create: () => other, accounts: () => ["default"] });
    const session = new AgentSession({ cwd: tmp(), backend: primary, model: MODEL, projectId: "qwen-project", webMode: "artifacts", accounts });
    session.setModel("gpt-6.2");
    expect(session.projectId).toBeUndefined();
    expect(session.webMode).toBe("chat");
    await session.runTurn("hello");
    expect(other.created).toEqual([{ chatType: "t2t", projectId: undefined }]);
  });

  it("keeps them between Qwen accounts", () => {
    const session = new AgentSession({ cwd: tmp(), backend: new MockQwenBackend(), model: MODEL, projectId: "qwen-project", webMode: "artifacts" });
    session.continueOnAccount(new MockQwenBackend());
    expect(session.projectId).toBe("qwen-project");
    expect(session.webMode).toBe("artifacts");
  });
});

describe("after the integration of the fixes", () => {
  it("ignores a Qwen web mode on another service", () => {
    const backend = Object.assign(new MockQwenBackend([{ answer: "ok" }]), { provider: "gemini" as const });
    const session = new AgentSession({ cwd: tmp(), backend, model: "gemini-auto", webMode: "artifacts" });
    expect(session.webMode).toBe("chat");
    session.setWebMode("artifacts");
    expect(session.webMode).toBe("chat");
  });

  it("does not wait for a reply the service reported as failed", async () => {
    const prompts: string[] = [];
    const backend = new (class extends MockQwenBackend {
      override async streamTurn(...args: Parameters<MockQwenBackend["streamTurn"]>) {
        const [params, callbacks] = args;
        prompts.push(params.content);
        if (prompts.length === 1) {
          callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "partial" });
          callbacks.onTextDelta?.("Half a");
          throw replyFailed(new QwenApiError("ChatGPT: Something went wrong"));
        }
        return super.streamTurn(...args);
      }
    })([{ answer: "whole answer" }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    await expect(session.runTurn("question")).rejects.toThrow("Something went wrong");
    expect((await session.runTurn("question")).text).toContain("whole answer");
    expect(prompts).toHaveLength(2);
  });

  it("does not delete the Qwen project the session works in", async () => {
    const result = await executeQwenAccountTool("qwen_projects", { action: "delete", project_id: "current" }, tmp(), undefined, { projectId: "p1", backend: Object.assign(new MockQwenBackend(), { apiRequest: async () => { throw new Error("must not be called"); } }) });
    expect(result.ok).toBe(false);
  });
});

describe("after review of the fixes", () => {
  it("takes the project up again on the way back to its service", () => {
    const other = new ChatGptBackend();
    const primary = new MockQwenBackend();
    const session = new AgentSession({ cwd: tmp(), backend: primary, model: MODEL, projectId: "qwen-project" });
    session.continueOnAccount(other);
    expect(session.projectId).toBeUndefined();
    const saved = session.snapshot();
    const restarted = new AgentSession({ cwd: tmp(), backend: other, model: "gpt-6.2" });
    restarted.restore(saved);
    restarted.continueOnAccount(primary);
    expect(restarted.projectId).toBe("qwen-project");
  });

  it("keeps a cancelled exchange in the history", async () => {
    const backend = new AbortingBackend([{ answer: "Another" }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    const controller = new AbortController();
    backend.cut = { controller, text: "Half an", throws: false };
    await session.runTurn("question", {}, controller.signal);
    expect(session.snapshot().transcript.map((entry) => entry.role)).toEqual(["user", "assistant"]);
    expect(session.snapshot().transcript[1].content).toContain("Half an");
  });

  it.each(["npm test 2>&1", "npm test >/dev/null", "npm test &>/dev/null 2>&1"])("lets a saved rule cover %s", (command) => {
    expect(ruleMatches("bash(npm test*)", "bash", command)).toBe(true);
  });

  it.each(["npm test > out.txt", "npm test 2>&1; rm -rf x", "npm test >/dev/null/../x", "npm test >>/dev/null"])("still asks about %s", (command) => {
    expect(ruleMatches("bash(npm test*)", "bash", command)).toBe(false);
  });
});

describe("the sandbox and git init", () => {
  it("locks git's hooks and config only in a repository that exists", () => {
    const fresh = tmp();
    expect(sandbox.seatbeltProfile(fresh, "workspace")).not.toContain(path.join(fresh, ".git"));
    fs.mkdirSync(path.join(fresh, ".git"));
    expect(sandbox.seatbeltProfile(fresh, "workspace")).toContain(path.join(fs.realpathSync(fresh), ".git/hooks"));
  });
});
