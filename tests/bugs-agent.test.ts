import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeClientTerminal } from "../src/acp/terminal.js";
import { PermissionRules, permissionSubject, ruleForCall, ruleMatches } from "../src/agent/permissions.js";
import { deleteChats } from "../src/agent/chat-cleanup.js";
import { buildReviewPrompt, expandCustomCommand, parseFrontmatter, readSkill } from "../src/agent/extensions.js";
import { computeEdit, FileCheckpointStore } from "../src/agent/file-changes.js";
import { isToolFollowUp, stripClientContext } from "../src/agent/history.js";
import { buildToolFollowUpMessage } from "../src/agent/prompt.js";
import { refusedToolNudge } from "../src/chatgpt/client-tools.js";
import { HookRunner } from "../src/agent/hooks.js";
import { loadInstructionFiles } from "../src/agent/instructions.js";
import { JobStore, type BackgroundJob } from "../src/agent/jobs.js";
import * as subagents from "../src/agent/subagents.js";
import { htmlToText } from "../src/agent/web-fetch.js";
import { userConfigDir } from "../src/config.js";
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
  // A background job may still be writing its exit file: the removal is tried again.
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

// The second round: one block per module.

/** A mock that records what was sent. */
function recording(answers: string[]) {
  const sent: QwenStreamTurnParams[] = [];
  const backend = new MockQwenBackend(answers.map((answer) => ({ answer })));
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    sent.push(params);
    return stream(params, callbacks, signal);
  };
  return { backend, sent };
}

function hooks(cwd: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(cwd, ".chatrig"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".chatrig", "settings.json"), JSON.stringify({ hooks: settings }));
}

const hook = (command: string, more: Record<string, unknown> = {}) => [{ hooks: [{ type: "command", command, ...more }] }];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe", encoding: "utf8" });

describe("edits and checkpoints", () => {
  it("edits a CRLF file with old_string written with plain newlines", () => {
    expect(computeEdit("a\r\nb\r\nc\r\n", "a\nb", "a\nx", false)).toMatchObject({ ok: true, updated: "a\r\nx\r\nc\r\n" });
  });

  it("does not fail the turn on a path that cannot be read", () => {
    expect(() => new FileCheckpointStore().capture(1, "/tmp/bad\0name")).not.toThrow();
  });
});

describe("permission rules", () => {
  it("applies a host rule to the host written with a trailing dot", () => {
    expect(permissionSubject("web_fetch", { url: "https://Example.com./x" }, tmp())).toBe("example.com");
  });

  it("keeps what else is in the project file when it saves a rule", () => {
    const cwd = tmp();
    const file = path.join(cwd, ".chatrig", "permissions.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ note: "team rules", allow: ["bash(ls)"] }));
    new PermissionRules(cwd).remember("allow", "bash(pwd)");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ note: "team rules", allow: ["bash(ls)", "bash(pwd)"] });
  });
});

describe("protected paths and the sandbox", () => {
  it("protects the config folder however its name is capitalized", () => {
    expect(sandbox.isProtectedPath(tmp(), path.join(userConfigDir().toUpperCase(), "x.json"))).toBe(true);
  });

  it("locks the .git file of a worktree", () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: /elsewhere\n");
    expect(sandbox.bubblewrapArgs(cwd, "workspace", "bash", "true")).toContain(path.join(cwd, ".git"));
    expect(sandbox.seatbeltProfile(cwd, "workspace")).toContain(`(subpath "${path.join(cwd, ".git")}")`);
  });

  it("does not let .git be moved aside, and creates the hooks folder so that it can be locked", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git"));
    const args = sandbox.bubblewrapArgs(cwd, "workspace", "bash", "true");
    const bind = args.findIndex((a, i) => a === "--bind" && args[i + 1] === path.join(cwd, ".git"));
    expect(bind).toBeGreaterThan(-1);
    expect(args).toContain(path.join(cwd, ".git", "hooks"));
    expect(sandbox.seatbeltProfile(cwd, "workspace")).toContain(`(deny file-write-unlink (literal "${path.join(cwd, ".git")}"))`);
  });
});

describe("deleting chats", () => {
  it.each(["getaddrinfo ENOTFOUND chat.qwen.ai", "Request a404f failed: timeout"])("keeps a chat to retry after '%s'", async (message) => {
    const backend = new MockQwenBackend();
    backend.apiRequest = async () => { throw new Error(message); };
    const result = await deleteChats(() => backend, ["mock-existing-chat"]);
    expect(result.deleted).toEqual([]);
    expect(result.failed).toHaveLength(1);
  });
});

describe("instruction files", () => {
  it.runIf(process.getuid?.() !== 0)("skips an unreadable one", () => {
    const cwd = tmp();
    const file = path.join(cwd, "AGENTS.md");
    fs.writeFileSync(file, "secret", { mode: 0 });
    expect(loadInstructionFiles(cwd)).toEqual([]);
  });

  it("does not follow a link out of the project to a file that is not text", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git"));
    const outside = path.join(tmp(), "id_rsa");
    fs.writeFileSync(outside, "PRIVATE KEY");
    fs.symlinkSync(outside, path.join(cwd, "AGENTS.md"));
    expect(loadInstructionFiles(cwd)).toEqual([]);
  });

  it("keeps the nearest file when all of them are too long", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".git"));
    let dir = root;
    for (const name of ["a", "b", "c", "d", "near"]) {
      dir = path.join(dir, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "AGENTS.md"), `${name}\n${"x".repeat(100_000)}`);
    }
    expect(loadInstructionFiles(dir).at(-1)?.path).toBe(path.join(dir, "AGENTS.md"));
  });
});

describe("commands, skills and review", () => {
  it("reads front matter after a byte order mark, and values over several lines", () => {
    expect(parseFrontmatter("\uFEFF---\nname: x\ndescription: |\n  Does the\n  thing\nother: \"quoted\"\n---\nbody").meta)
      .toEqual({ name: "x", description: "Does the thing", other: "quoted" });
    expect(parseFrontmatter("---\ndescription: it's \"here\"\n---\n").meta.description).toBe("it's \"here\"");
  });

  it("puts the arguments in as they were typed", () => {
    const command = { name: "c", description: "", body: "Cost $100. Say: $ARGUMENTS", path: "" } as never;
    expect(expandCustomCommand(command, "price $1 and $$")).toBe("Cost $100. Say: price $1 and $$");
  });

  it("says when a skill was cut", () => {
    const cwd = tmp();
    const dir = path.join(cwd, ".chatrig", "skills", "long");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: long\ndescription: d\n---\n${"x".repeat(50_000)}`);
    expect(readSkill(cwd, "long").output).toContain("[truncated");
  });

  it("reviews a repository with no commit yet, and takes no option for a branch", () => {
    const cwd = tmp();
    git(cwd, "init", "-q");
    fs.writeFileSync(path.join(cwd, "new.txt"), "hello\n");
    git(cwd, "add", "new.txt");
    expect(buildReviewPrompt(cwd, "")).toContain("+hello");
    expect(() => buildReviewPrompt(cwd, "--output=x")).toThrow("Pass a branch, tag or commit");
  });
});

describe("background jobs", () => {
  const job = (dir: string, pid: number): BackgroundJob => {
    const made = { id: "job_abc", pid, command: "x", cwd: dir, startedAt: "", logPath: path.join(dir, "job_abc.log"), exitPath: path.join(dir, "job_abc.exit"), readOffset: 0 };
    fs.writeFileSync(path.join(dir, "job_abc.json"), JSON.stringify(made));
    return made;
  };

  it("does not take an empty exit file for success", () => {
    const dir = tmp();
    const made = job(dir, 2 ** 30);
    fs.writeFileSync(made.exitPath, "");
    expect(new JobStore(dir).status(made)).toEqual({ state: "stopped" });
  });

  it.runIf(process.platform === "linux")("does not stop another program that got the job's process id", () => {
    const dir = tmp();
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const made = job(dir, other.pid!);
      expect(new JobStore(dir).status(made)).toEqual({ state: "stopped" });
      expect(new JobStore(dir).kill(made)).toBe(false);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("refuses a cwd that is a file", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "f"), "");
    const res = await executeBuiltinTool("bash", { command: "true", cwd: "f", background: true }, cwd, undefined, { jobsDir: tmp() });
    expect(res).toMatchObject({ ok: false, output: expect.stringContaining("not a directory") });
  });

  it("returns as many tail lines as asked for", () => {
    const dir = tmp();
    const made = job(dir, 2 ** 30);
    fs.writeFileSync(made.logPath, "a\nb\nc\n");
    expect(new JobStore(dir).output(made, 2)).toBe("b\nc");
  });
});

describe("commands that leave something running", () => {
  it("does not wait for a program bash left in the background", async () => {
    const started = Date.now();
    const res = await executeBuiltinTool("bash", { command: "sleep 6 & echo started" }, tmp());
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(res).toMatchObject({ ok: true, output: expect.stringMatching(/started[\s\S]*still running/) });
  }, 15_000);

  it("does not wait for a program a hook left in the background", async () => {
    const cwd = tmp();
    hooks(cwd, { UserPromptSubmit: hook("sleep 6 & echo extra") });
    const started = Date.now();
    const outcome = await new HookRunner(cwd, "s").run("UserPromptSubmit", {});
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(outcome.context).toContain("extra");
  }, 15_000);

  it("stops everything a hook started when its time is up", async () => {
    const cwd = tmp();
    hooks(cwd, { PreToolUse: hook("sleep 8; echo late", { timeout: 1 }) });
    const started = Date.now();
    await new HookRunner(cwd, "s").run("PreToolUse", {}, "bash");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);
});

describe("hooks", () => {
  it("passes over an empty entry", async () => {
    const cwd = tmp();
    hooks(cwd, { PreToolUse: [null, ...hook("true")] });
    await expect(new HookRunner(cwd, "s").run("PreToolUse", {}, "bash")).resolves.toMatchObject({ block: false });
  });

  it("asks the user when a hook answers ask, also in full access", async () => {
    const cwd = tmp();
    hooks(cwd, { PreToolUse: hook(`echo '{"decision":"ask"}'`) });
    const backend = new MockQwenBackend([{ answer: call("write_file", { path: "a.txt", content: "x" }) }, { answer: "done" }]);
    const session = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access" });
    const asked: string[] = [];
    await session.runTurn("go", { requestPermission: async (ev) => { asked.push(ev.name); return "reject_once"; } });
    expect(asked).toEqual(["write_file"]);
    expect(fs.existsSync(path.join(cwd, "a.txt"))).toBe(false);
  });

  it("runs no Stop hook on a web mode's reply", async () => {
    const cwd = tmp();
    hooks(cwd, { Stop: hook("echo more >&2; exit 2") });
    const { backend, sent } = recording(["a page", "again", "again", "again"]);
    const session = new AgentSession({ cwd, backend, model: MODEL, webMode: "artifacts" });
    await session.runTurn("make a page");
    expect(sent).toHaveLength(1);
  });
});

describe("special files", () => {
  it.runIf(process.platform !== "win32")("does not read or write a pipe, which would wait for ever", async () => {
    const cwd = tmp();
    execFileSync("mkfifo", [path.join(cwd, "pipe")]);
    for (const [name, args] of [["read_file", {}], ["write_file", { content: "x" }], ["edit_file", { old_string: "a", new_string: "b" }]] as const) {
      expect((await executeBuiltinTool(name, { path: "pipe", ...args }, cwd)).output).toMatch(/not a regular file|named pipe/);
    }
    expect(() => subagents.formatContextFiles(cwd, [{ path: "pipe" }])).toThrow("not a regular file");
  });
});

describe.each(["ripgrep", "the built-in search"])("search, %s", (search) => {
  function project(): string {
    if (search !== "ripgrep") {
      const shim = tmp();
      fs.writeFileSync(path.join(shim, "rg"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
      vi.stubEnv("PATH", `${shim}${path.delimiter}${process.env.PATH}`);
    }
    const cwd = tmp();
    for (const file of ["src/a.ts", "src/b.js", "src/c.md", "node_modules/x.ts", ".github/w.yml"]) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), "needle\n");
    }
    return cwd;
  }

  it("matches a name pattern in every folder, with braces", async () => {
    const res = await executeBuiltinTool("glob", { pattern: "*.{ts,js}" }, project());
    expect(res.output).toContain("src/a.ts");
    expect(res.output).toContain("src/b.js");
    expect(res.output).not.toContain("c.md");
    expect(res.output).not.toContain("node_modules");
  });

  it("leaves node_modules out whatever glob is passed, and looks into hidden folders", async () => {
    const res = await executeBuiltinTool("grep", { pattern: "needle", glob: "*" }, project());
    expect(res.output).toContain(".github/w.yml");
    expect(res.output).not.toContain("node_modules");
  });

  it("says a cancelled search was cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await executeBuiltinTool("grep", { pattern: "needle" }, project(), controller.signal)).output).toContain("cancelled");
  });
});

describe("web tools of a session", () => {
  it("goes back to the previous reply when a web tool's reply fails", async () => {
    const backend = new (class extends MockQwenBackend {
      override async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
        callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "failed-reply" });
        throw replyFailed(new Error("broke"));
      }
    })();
    const heads: Array<string | null> = [];
    await executeBuiltinTool("qwen_web", { mode: "search", prompt: "x" }, tmp(), undefined, {
      backend, model: MODEL, chatId: "mock-existing-chat", parentId: "before", onWebTurn: (id) => heads.push(id),
    }).catch(() => {});
    expect(heads.at(-1)).toBe("before");
  });

  it("starts no more sub-chats after a cancel", async () => {
    const backend = new MockQwenBackend();
    const created = vi.spyOn(backend, "createChat");
    const controller = new AbortController();
    controller.abort();
    await executeBuiltinTool("ask_qwen", { prompts: ["a", "b"] }, tmp(), controller.signal, { backend, model: MODEL });
    expect(created).not.toHaveBeenCalled();
  });

  it("keeps screenshots to this user", async () => {
    const backend = Object.assign(new MockQwenBackend(), {
      browserAction: async () => ({ screenshot: Buffer.from("png") }),
      uploadFile: undefined,
    });
    const res = await executeBuiltinTool("browser", { action: "screenshot" }, tmp(), undefined, { backend: backend as never });
    const file = /\S+shot-\S+\.png/.exec(res.output)![0];
    try {
      expect(fs.statSync(file).mode & 0o077).toBe(0);
      expect(fs.statSync(path.dirname(file)).mode & 0o077).toBe(0);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});

describe("web_fetch", () => {
  let server: http.Server;
  let base = "";
  beforeEach(async () => {
    server = http.createServer((req, res) => {
      const [type, body] = ({
        "/cp1251": ["text/plain; charset=windows-1251", Buffer.from([0xcf, 0xf0, 0xe8])],
        "/bin": ["application/octet-stream", Buffer.from([0, 1, 2, 0])],
        "/xml": ["application/xml", Buffer.from("<a><b>1</b></a>")],
        "/dir/page": ["text/html", Buffer.from(`<a href="next">Next</a><p>${"text ".repeat(100)}</p>`)],
        "/short": ["text/html", Buffer.from("<p>short page</p>")],
      } as Record<string, [string, Buffer]>)[req.url ?? ""] ?? ["", Buffer.alloc(0)];
      if (req.url === "/moved") res.writeHead(302, { location: "/dir/page" }).end();
      else res.writeHead(200, { "content-type": type }).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => void server.close());

  const fetched = (url: string, args: Record<string, unknown> = {}, backend?: MockQwenBackend) =>
    executeBuiltinTool("web_fetch", { url: base + url, ...args }, tmp(), undefined, backend && { backend });

  it("reads the page's own character set", async () => {
    expect((await fetched("/cp1251")).output).toContain("При");
  });

  it("refuses binary content", async () => {
    expect((await fetched("/bin")).ok).toBe(false);
  });

  it("keeps the tags of XML", async () => {
    expect((await fetched("/xml")).output).toContain("<b>1</b>");
  });

  it("resolves links against the address it was redirected to", async () => {
    expect((await fetched("/moved")).output).toContain(`Next (${base}/dir/next)`);
  });

  it("returns what plain HTTP brought when the browser fails", async () => {
    const backend = Object.assign(new MockQwenBackend(), { renderPage: async () => { throw new Error("no browser"); } });
    expect(await fetched("/short", {}, backend)).toMatchObject({ ok: true, output: expect.stringContaining("short page") });
    expect((await fetched("/short", { render: "browser" })).ok).toBe(false);
  });

  it("survives a bad character reference and keeps code blocks and lists apart from links", () => {
    expect(() => htmlToText("&#99999999;")).not.toThrow();
    expect(htmlToText("<pre>a\n  b</pre>").text).toContain("a\n  b");
    expect(htmlToText("<link rel=x><p>y</p>").text).toBe("y");
  });
});

describe("tool calls in a reply", () => {
  const block = call("bash", { command: "ls" });

  it("runs the call after a tag that was only mentioned", () => {
    const text = `Calls go in <local_tool_call> tags.\n${block}`;
    expect(extractToolCalls(text)).toMatchObject([{ ok: true, name: "bash" }]);
    const filter = new ToolStreamFilter();
    expect(filter.push("Calls go in <local_tool_call> tags.") + filter.flush()).toBe("Calls go in <local_tool_call> tags.");
  });

  it("runs a whole call that lacks its closing tag, and reports a cut-off one", () => {
    expect(extractToolCalls(block.replace("</local_tool_call>", ""))).toMatchObject([{ ok: true, name: "bash" }]);
    expect(extractToolCalls('<local_tool_call>{"name": "bash", "arguments": {"comm')).toMatchObject([{ ok: false, error: expect.stringContaining("cut off") }]);
  });

  it("keeps a parameter value that holds a closing tag", () => {
    const text = "<tool_call><function=write_file><parameter=path>a</parameter><parameter=content></function> here</parameter></function></tool_call>";
    expect(extractToolCalls(text)).toMatchObject([{ arguments: { path: "a", content: "</function> here" } }]);
  });

  it("keeps a string parameter that looks like a number", () => {
    const text = "<tool_call><function=f><parameter=s>123</parameter><parameter=n>5</parameter></function></tool_call>";
    const schema = { type: "object", properties: { s: { type: "string" }, n: { type: "number" } } };
    expect(extractToolCalls(text, "t", () => schema)).toMatchObject([{ arguments: { s: "123", n: 5 } }]);
  });
});

describe("qwen account tools", () => {
  const run = (name: string, args: Record<string, unknown>, backend: MockQwenBackend, cwd = tmp()) =>
    executeQwenAccountTool(name, args, cwd, undefined, { backend });

  it("creates no project when one of its files is missing", async () => {
    const backend = new MockQwenBackend();
    expect((await run("qwen_projects", { action: "create", name: "p", paths: ["missing.txt"] }, backend)).output).toContain("missing.txt");
    expect(backend.projects.size).toBe(0);
  });

  it("moves no chats when project_id is left out", async () => {
    const backend = new MockQwenBackend();
    const request = vi.spyOn(backend, "apiRequest");
    const res = await run("qwen_projects", { action: "move_chats", chat_ids: ["mock-existing-chat"] }, backend);
    expect(res.output).toContain("'project_id' is required");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the newest messages of a long chat", async () => {
    const backend = new MockQwenBackend();
    backend.getChatHistory = async () => ({
      chatId: "c", title: "t", chatType: "t2t", models: [], currentId: null, currentResponseIds: [], hasMoreOlder: false,
      messages: Array.from({ length: 12 }, (_, i) => ({ id: String(i), role: "user" as const, content: `message ${i} ${"x".repeat(5_000)}`, parentId: null, childrenIds: [] })),
    });
    expect((await run("qwen_chats", { action: "read", chat_id: "c" }, backend)).output).toContain("message 11");
  });
});

describe("sub-agents", () => {
  it("cuts long reports rather than leave the later ones out", () => {
    const out = subagents.fitReports([`A${"x".repeat(100)}\n[chat: u]`, "short", `C${"y".repeat(100)}`], 60);
    expect(out).toContain("[report truncated]\n[chat: u]");
    expect(out).toContain("short");
    expect(out).toContain("Cy");
  });

  it("says which files and messages were left out", () => {
    const cwd = tmp();
    for (const name of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(cwd, name), "x".repeat(70_000));
    expect(subagents.formatContextFiles(cwd, ["a", "b", "c", "d"].map((p) => ({ path: p })))).toContain("not included, read them with read_file: d");
    expect(subagents.formatTranscript([{ role: "user", content: "old" }, { role: "assistant", content: "new" }], 20)).toContain("[earlier messages omitted]");
  });

  it("does not inline a file that a rule forbids reading", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "secret.txt"), "TOKEN");
    fs.mkdirSync(path.join(cwd, ".chatrig"));
    fs.writeFileSync(path.join(cwd, ".chatrig", "permissions.json"), JSON.stringify({ deny: ["read_file(secret.txt)"] }));
    const { backend, sent } = recording([call("agent", { tasks: [{ prompt: "look", files: ["secret.txt"] }] }), "done"]);
    await new AgentSession({ cwd, backend, model: MODEL }).runTurn("go");
    expect(sent.map((turn) => turn.content).join()).not.toContain("TOKEN");
  });

  it("passes the chosen image model on to a sub-agent", async () => {
    const delegate = call("agent", { tasks: [{ prompt: "draw", access: "full", tools: ["generate_image"] }] });
    const { backend, sent } = recording([delegate, call("generate_image", { prompt: "a cat" }), "", "drawn", "done"]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL, mode: "full-access", imageModel: "my-image-model" });
    await session.runTurn("go");
    expect(sent.map((turn) => turn.imageModel).filter(Boolean)).toEqual(["my-image-model"]);
  });

  it("gives the calls of every sub-agent their own ids, and counts and reports what they did", async () => {
    const read = call("read_file", { path: "none" });
    const delegate = (prompt: string) => call("agent", { tasks: [prompt] });
    const { backend } = recording([delegate("one"), read, "r1", delegate("two"), read, "r2", "done"]);
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = (params, callbacks, signal) => {
      callbacks.onNotice?.("retrying");
      return stream(params, callbacks, signal);
    };
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    const ids: string[] = [];
    const notices: string[] = [];
    await session.runTurn("go", { onToolStart: (ev) => ids.push(ev.toolCallId), onNotice: (text) => notices.push(text) });
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(session.usageTotals.requests).toBe(7);
    expect(notices).toContain("[sub-agent 1] retrying");
  });
});

/** Gemini Web as a second service: chat ids of its own form, and scripted answers. */
class GeminiBackend extends MockQwenBackend {
  readonly provider = "gemini" as const;
  readonly sent: string[] = [];
  readonly projects_: Array<string | undefined> = [];
  override async createChat(_model: string, _type?: unknown, projectId?: string): Promise<string> {
    this.projects_.push(projectId);
    return "c_0123456789abcdef";
  }
  override async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
    this.sent.push(params.content);
    callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "g" });
    return { chatId: params.chatId, responseId: "g", thought: "", answer: "from Gemini" };
  }
}

function twoServices(answers: string[], options: { account?: string; projectId?: string; accounts?: Record<string, string[]> } = {}) {
  const { backend, sent } = recording(answers);
  Object.assign(backend, { account: options.account });
  const gemini = new GeminiBackend();
  const made: string[] = [];
  const accounts = new AccountPool(backend, {
    create: (account, service) => {
      made.push(`${service}:${account}`);
      return service === "gemini" ? gemini : backend;
    },
    accounts: (service) => (options.accounts ?? { qwen: ["default"], gemini: ["default"] })[service] ?? [],
  });
  const session = new AgentSession({ cwd: tmp(), backend, model: MODEL, projectId: options.projectId, accounts, mode: "full-access" });
  return { session, backend, gemini, sent, made };
}

const GEMINI = "gemini-4-hydrogen";

describe("another service", () => {
  it("is reached with a signed-in account when this account's name is not signed in there", () => {
    const { session, made } = twoServices([], { account: "work", accounts: { qwen: ["work"], gemini: ["default"] } });
    session.setModel(GEMINI);
    expect(made).toEqual(["gemini:default"]);
  });

  it("keeps its tool's chat under its own account", async () => {
    const { session } = twoServices([call("gemini_web", { tool: "search", prompt: "x" }), "done"], {
      account: "work", accounts: { qwen: ["work"], gemini: ["default"] },
    });
    await session.runTurn("go");
    expect(session.ownedChatIds).toContain("c_0123456789abcdef");
  });

  it("does not bring back a project that was left", () => {
    const { session } = twoServices([], { projectId: "p" });
    session.setModel(GEMINI);
    session.setModel(MODEL);
    expect(session.projectId).toBe("p");
    session.setProject("");
    session.setModel(GEMINI);
    session.setModel(MODEL);
    expect(session.projectId).toBeUndefined();
  });

  it("gets a sub-agent without this service's project, and the conversation as text in place of a fork", async () => {
    const { session, gemini } = twoServices(
      [call("agent", { tasks: [{ prompt: "check", conversation: "fork", model: GEMINI }] }), "done"], { projectId: "p" });
    await session.runTurn("Remember amber");
    expect(gemini.sent[0]).toContain("Remember amber");
    expect(gemini.projects_).toEqual([undefined]);
  });
});

describe("the conversation of a session", () => {
  it("keeps the summary /compact wrote when the project changes before the next message", async () => {
    const { backend, sent } = recording(["a1", "MODEL SUMMARY", "a2"]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    await session.runTurn("start");
    await session.compactNow();
    expect(session.usageTotals.requests).toBe(2);
    session.setProject("p");
    await session.runTurn("on");
    expect(sent[2].content).toContain("MODEL SUMMARY");
  });

  it("does not compact a conversation it has just rewound", async () => {
    const { backend } = recording(["a", "b"]);
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = (params, callbacks, signal) => {
      callbacks.onUsage?.({ input_tokens: 9_000 });
      return stream(params, callbacks, signal);
    };
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    await session.runTurn("one");
    await session.runTurn("two");
    // A smaller model from here on.
    session.contextWindow = 10_000;
    expect(session.needsCompaction()).toBe(true);
    // Back to the second turn: the same chat goes on, from the first reply.
    session.rewind(2);
    expect(session.chatId).toBeDefined();
    expect(session.needsCompaction()).toBe(false);
  });

  it("keeps the sandbox turned off after a restart with another default", () => {
    const backend = new MockQwenBackend();
    const first = new AgentSession({ cwd: tmp(), backend, model: MODEL, sandbox: "workspace" });
    first.sandbox = "off";
    const second = new AgentSession({ cwd: tmp(), backend, model: MODEL, sandbox: "workspace" });
    second.restore(first.snapshot());
    expect(second.sandbox).toBe("off");
  });

  it("can still load older messages after a restart", async () => {
    const backend = new MockQwenBackend();
    const cwd = tmp();
    const author = new AgentSession({ cwd, backend, model: MODEL });
    for (let i = 0; i < 12; i += 1) await author.runTurn(`message ${i}`);
    const first = new AgentSession({ cwd, backend, model: MODEL });
    await first.attachChat(author.chatId!);
    const second = new AgentSession({ cwd, backend, model: MODEL });
    second.restore(first.snapshot());
    expect((await second.loadOlderMessages()).messages.length).toBeGreaterThan(0);
  });

  it("does not send the history again to the chat that holds it", async () => {
    const { backend, sent } = recording(["a", "b"]);
    const cwd = tmp();
    const first = new AgentSession({ cwd, backend, model: MODEL });
    await first.runTurn("one");
    const second = new AgentSession({ cwd, backend, model: MODEL });
    second.restore(first.snapshot());
    await second.runTurn("two");
    expect(sent[1].content).toContain("# System Instructions");
    expect(sent[1].content).not.toContain("# Previous Conversation Context");
  });

  it("marks the request for a protected file, and not the upload of one", async () => {
    const cwd = tmp();
    const backend = new MockQwenBackend([
      { answer: call("write_file", { path: ".chatrig/settings.json", content: "{}" }) + call("write_file", { path: "a.txt", content: "" }) + call("read_file", { path: ".chatrig/p.png" }) },
      { answer: "done" },
    ]);
    const asked: Array<boolean | undefined> = [];
    await new AgentSession({ cwd, backend, model: MODEL, mode: "approval-required" }).runTurn("go", {
      requestPermission: async (ev) => { asked.push(ev.protected); return "reject_once"; },
    });
    expect(asked).toEqual([true, undefined, undefined]);
  });

  it("ends as cancelled when the approval question is given up, and closes the tool call", async () => {
    const controller = new AbortController();
    const backend = new MockQwenBackend([{ answer: call("write_file", { path: "a.txt", content: "x" }) }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL, mode: "approval-required" });
    const statuses: string[] = [];
    const res = await session.runTurn("go", {
      requestPermission: async () => { controller.abort(); throw new Error("cancelled"); },
      onToolUpdate: (ev) => statuses.push(ev.status),
    }, controller.signal);
    expect(res.stopReason).toBe("cancelled");
    expect(statuses).toEqual(["failed"]);
  });

  it("closes the call that a cancel stopped before it ran", async () => {
    const controller = new AbortController();
    const backend = new MockQwenBackend([{ answer: call("write_file", { path: "a.txt", content: "x" }) }]);
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL, mode: "approval-required" });
    const statuses: string[] = [];
    await session.runTurn("go", {
      requestPermission: async () => { controller.abort(); return "allow_once"; },
      onToolUpdate: (ev) => statuses.push(ev.status),
    }, controller.signal);
    expect(statuses).toEqual(["failed"]);
  });

  it("runs the calls of a reply it had to recover", async () => {
    const cwd = tmp();
    const backend = new StallingBackend([{ answer: "Done" }]);
    backend.reply = { id: "lost-reply", content: `Writing.${call("write_file", { path: "r.txt", content: "x" })}` };
    const session = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access" });
    backend.stall = true;
    await session.runTurn("make it").catch(() => {});
    const res = await session.runTurn("make it");
    expect(fs.existsSync(path.join(cwd, "r.txt"))).toBe(true);
    expect(res.text).toBe("Writing.\nDone");
    expect(session.promptHistory()).toEqual(["make it"]);
  });

  const UNSENT = "which did not reach you";

  it("sends the results of the last step with the next message after the step limit", async () => {
    const { backend, sent } = recording([call("write_file", { path: "r.txt", content: "x" }), "ok", "ok"]);
    const cwd = tmp();
    const first = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access", maxSteps: 1 });
    expect((await first.runTurn("go")).stopReason).toBe("max_steps");
    const second = new AgentSession({ cwd, backend, model: MODEL, mode: "full-access" });
    second.restore(first.snapshot());
    await second.runTurn("continue");
    expect(sent[1].content).toContain(UNSENT);
    expect(sent[1].content).toContain("r.txt");
    await second.runTurn("more");
    expect(sent[2].content).not.toContain(UNSENT);
  });

  it.each(["cancel", "error"])("keeps the results of finished calls after a %s", async (kind) => {
    const controller = new AbortController();
    const { backend, sent } = recording([call("probe", {}), "ok"]);
    const stream = backend.streamTurn.bind(backend);
    let turns = 0;
    backend.streamTurn = (params, callbacks, signal) => {
      turns += 1;
      return kind === "error" && turns === 2 ? Promise.reject(new Error("offline")) : stream(params, callbacks, signal);
    };
    const probe = {
      name: "probe", title: "Probe", kind: "execute" as const, description: "", parameters: { type: "object", properties: {} },
      execute: async () => {
        if (kind === "cancel") controller.abort();
        return { ok: true, output: "did the thing" };
      },
    };
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL, mode: "full-access", tools: [probe] });
    await session.runTurn("go", {}, controller.signal).catch(() => {});
    await session.runTurn("next");
    expect(sent.at(-1)!.content).toContain("did the thing");
  });

  it("does not show those results as the person's words", () => {
    expect(stripClientContext("hi\n\n# Results of your last tool calls, which did not reach you before the turn stopped\n<local_tool_response>x</local_tool_response>")).toBe("hi");
  });
});

describe("the client's terminal", () => {
  const params = acp.methods.client.terminal;

  it("returns what a stopped command had printed", async () => {
    const controller = new AbortController();
    const client = {
      request: (method: string, _params: unknown, options?: { cancellationSignal?: AbortSignal }) => {
        if (method === params.create) return Promise.resolve({ terminalId: "t" });
        if (method === params.waitForExit) {
          return new Promise((_, reject) => {
            options?.cancellationSignal?.addEventListener("abort", () => reject(new Error("cancelled")));
            controller.abort();
          });
        }
        return Promise.resolve({ output: "half the log", truncated: false });
      },
    };
    const res = await executeClientTerminal(client as never, "s", tmp(), { command: "x" }, controller.signal);
    expect(res.output).toBe("Command cancelled.\n\nhalf the log");
  });

  it("ends a terminal that the client reports after the cancel", async () => {
    const controller = new AbortController();
    const requested: string[] = [];
    const client = {
      request: (method: string, _params: unknown, options?: { cancellationSignal?: AbortSignal }) => {
        requested.push(method);
        if (method !== params.create) return Promise.resolve({});
        return new Promise((resolve, reject) => {
          options?.cancellationSignal?.addEventListener("abort", () => reject(new Error("cancelled")));
          setTimeout(() => resolve({ terminalId: "late" }), 50);
          controller.abort();
        });
      },
    };
    await executeClientTerminal(client as never, "s", tmp(), { command: "x" }, controller.signal);
    await vi.waitFor(() => expect(requested).toEqual([params.create, params.kill, params.release]));
  });
});

describe("cancel while a chat is being created", () => {
  /** createChat that only ends when its signal does. */
  const slow = () => {
    const backend = new MockQwenBackend();
    const seen: Array<AbortSignal | undefined> = [];
    backend.createChat = (_model, _type, _project, signal?: AbortSignal) => new Promise<string>((_, reject) => {
      seen.push(signal);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return { backend, seen };
  };

  it("ends the turn", async () => {
    const { backend, seen } = slow();
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    const controller = new AbortController();
    const turn = session.runTurn("hi", {}, controller.signal).then(() => "ended", () => "ended");
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    controller.abort();
    await expect(turn).resolves.toBe("ended");
  });

  it.each([
    ["ask_qwen", { prompt: "hi" }],
    ["generate_image", { prompt: "a cat" }],
    ["qwen_web", { mode: "search", prompt: "hi" }],
  ])("ends %s", async (name, args) => {
    const { backend, seen } = slow();
    const controller = new AbortController();
    const run = executeBuiltinTool(name, args, tmp(), controller.signal, { backend });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    controller.abort();
    await expect(run).resolves.toMatchObject({ ok: false });
  });
});

describe("cancel while an image downloads", () => {
  /** A download that only ends when its signal does. */
  const stuck = () => {
    const backend = new MockQwenBackend();
    const seen: Array<AbortSignal | undefined> = [];
    backend.downloadImage = (_url: string, signal?: AbortSignal) => new Promise<Buffer>((_, reject) => {
      seen.push(signal);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return { backend, seen };
  };

  it.each([
    ["an input image", { prompt: "edit", images: ["https://example.com/a.png"] }],
    ["a generated image", { prompt: "a cat" }],
  ])("stops the tool at %s", async (_name, args) => {
    const { backend, seen } = stuck();
    backend.streamTurn = async (params) => ({ chatId: params.chatId, answer: "", thought: "", aborted: false, images: ["https://example.com/1.png", "https://example.com/2.png"] }) as unknown as QwenTurnResult;
    const controller = new AbortController();
    const cwd = tmp();
    const run = executeBuiltinTool("generate_image", args, cwd, controller.signal, { backend });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    controller.abort();
    await expect(run).resolves.toMatchObject({ ok: false, output: expect.stringMatching(/cancel|abort/i) });
    expect(seen).toHaveLength(1);
  });
});

describe("programs a command leaves running", () => {
  const exists = (file: string) => vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 6_000, interval: 100 });
  const running = (pid: number) => {
    try {
      // A zombie has ended.
      return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };

  it("keep running when they print after the shell has ended", { timeout: 10_000 }, async () => {
    const cwd = tmp();
    const marker = path.join(cwd, "marker");
    const res = await executeBuiltinTool("bash", { command: "(sleep 2; echo log >&2; echo log; echo alive > marker) & echo started" }, cwd);
    expect(res.output).toContain("still running");
    await exists(marker);
  });

  it.runIf(process.platform === "linux")("are stopped by bash_kill after the job's own shell has ended", { timeout: 10_000 }, async () => {
    const cwd = tmp();
    const context = { jobsDir: tmp() };
    const file = path.join(cwd, "pid");
    const started = await executeBuiltinTool("bash", { command: "sleep 37 & echo $! > pid", background: true }, cwd, undefined, context);
    const id = /job_\w+/.exec(started.output)![0];
    await exists(file);
    const pid = Number(await vi.waitFor(() => {
      const text = fs.readFileSync(file, "utf8").trim();
      expect(text).not.toBe("");
      return text;
    }));
    await vi.waitFor(async () => expect((await executeBuiltinTool("bash_output", { id }, cwd, undefined, context)).output).toContain("exited"));
    expect(running(pid)).toBe(true);
    const res = await executeBuiltinTool("bash_kill", { id }, cwd, undefined, context);
    expect(res.output).toContain("Stopped");
    await vi.waitFor(() => expect(running(pid)).toBe(false));
  });

  it("are not signalled in a group that does not carry the job's id", () => {
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const made: BackgroundJob = {
        id: "job_stale001", pid: other.pid!, command: "sleep 1 &", cwd: tmp(), startedAt: "2020-01-01T00:00:00.000Z",
        logPath: path.join(tmp(), "log"), exitPath: path.join(tmp(), "exit"), readOffset: 0,
      };
      fs.writeFileSync(made.exitPath, "0\n");
      // The job ended long before `other` started: without /proc, that is how a reused id is told apart.
      fs.utimesSync(made.exitPath, new Date(made.startedAt), new Date(made.startedAt));
      expect(new JobStore(tmp()).kill(made)).toBe(false);
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("a resumed web chat", () => {
  it("does not show chatrig's own messages as the person's", async () => {
    const mine = "read the note";
    const own = [
      buildToolFollowUpMessage(mine, ['<local_tool_response>\n{"id":"1","output":"x"}\n</local_tool_response>'], []),
      "Your built-in tools (python, functions.*, the code sandbox) cannot reach the tools listed in <local_tools> or the user's workspace.",
      "Your built-in web sandbox and artifact tools cannot reach the tools listed in <local_tools> or the user's local workspace.",
      "Your own web search, widgets and code tools are off for anything the client's functions in <local_tools> can do.",
      refusedToolNudge("read_file"),
      "A Stop hook asked you to continue: run the tests\n\n# Original user request\nread the note",
      "Pause the task. Write a compact handover summary of this conversation so that work can continue in a new chat without it.",
    ];
    const backend = new MockQwenBackend();
    backend.getChatHistory = async () => ({
      chatId: "c1", title: "t", chatType: "t2t", models: [], currentId: "m0", currentResponseIds: [],
      messages: [mine, ...own].map((content, i) => ({ id: `m${i}`, parentId: null, role: "user" as const, content })),
    }) as never;
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    await session.attachChat("c1");
    const state = session.snapshot();
    expect(state.transcript.filter((e) => e.role === "user" && !isToolFollowUp(e.content)).map((e) => e.content)).toEqual([mine]);
    expect(state.checkpoints.map((c) => c.prompt)).toEqual([mine]);
  });
});

describe("results that did not reach the model", () => {
  const RESULTS = "<local_tool_response>\n{\"id\":\"1\",\"output\":\"secret file\"}\n</local_tool_response>";

  it("stay out of web mode prompts and go with the next chat message", async () => {
    const backend = new MockQwenBackend();
    const sent: string[] = [];
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = (params, callbacks, signal) => {
      sent.push(params.content);
      return stream(params, callbacks, signal);
    };
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    session.restore({ ...session.snapshot(), unsentResults: RESULTS });
    session.setWebMode("video");
    await session.runTurn("a cat video");
    expect(sent.at(-1)).not.toContain("secret file");
    session.setWebMode("chat");
    await session.runTurn("and now?");
    expect(sent.find((content) => content.includes("and now?"))).toContain("secret file");
    expect(session.snapshot().unsentResults).toBeUndefined();
  });
});

describe("a prompt a client wrapped in its own context", () => {
  it("is listed as what the person typed", async () => {
    const session = new AgentSession({ cwd: tmp(), backend: new MockQwenBackend(), model: MODEL });
    await session.runTurn(`<runtime_info>\n${"x".repeat(400)}\n</runtime_info>\nfix the parser`);
    expect(session.promptHistory()).toEqual(["fix the parser"]);
    expect(session.rewind()).toBe("fix the parser");
  });
});

describe("tool calls without their closing tags", () => {
  const A = '{"name":"read_file","arguments":{"path":"a"}}';
  const B = '{"name":"read_file","arguments":{"path":"b"}}';
  const open = "<local_tool_call>";
  const close = "</local_tool_call>";
  const shown = (reply: string, size: number) => {
    const filter = new ToolStreamFilter();
    let out = "";
    for (let i = 0; i < reply.length; i += size) out += filter.push(reply.slice(i, i + size));
    return out + filter.flush();
  };

  it.each([
    ["neither call closed", `${open}\n${A}\n${open}\n${B}`],
    ["the second one closed", `${open}\n${A}\n${open}\n${B}\n${close}`],
    ["both fenced", `${open}\n\`\`\`json\n${A}\n\`\`\`\n${open}\n\`\`\`json\n${B}\n\`\`\``],
    ["XML calls", `${open}\n<function=read_file><parameter=path>a</parameter></function>\n${open}\n<function=read_file><parameter=path>b</parameter></function>`],
  ])("runs both and shows neither with %s", (_name, reply) => {
    const calls = extractToolCalls(`Reading.\n${reply}`);
    expect(calls.map((c) => c.ok && c.arguments.path)).toEqual(["a", "b"]);
    for (const size of [1, 7, 10_000]) expect(shown(`Reading.\n${reply}`, size).trim()).toBe("Reading.");
  });

  it("leaves a format example in a code block at the end of a reply as text", () => {
    const reply = `The format is:\n\`\`\`\n${open}\n{"name": "<function-name>", "arguments": {<args>}}\n\`\`\``;
    expect(extractToolCalls(reply)).toEqual([]);
    for (const size of [1, 7, 10_000]) expect(shown(reply, size)).toBe(reply);
  });

  it("does not run an example in a code block that a real call follows", () => {
    const calls = extractToolCalls(`\`\`\`\n${open}\n${A}\n\`\`\`\n${open}\n${B}\n${close}`);
    expect(calls.filter((c) => c.ok && c.arguments.path === "a")).toEqual([]);
  });
});

describe.each(["ripgrep", "the built-in search"])("secrets in a search, %s", (search) => {
  function project(): string {
    if (search !== "ripgrep") {
      const shim = tmp();
      fs.writeFileSync(path.join(shim, "rg"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
      vi.stubEnv("PATH", `${shim}${path.delimiter}${process.env.PATH}`);
    }
    const cwd = tmp();
    const files = [".env", "app/.env.local", ".npmrc", "certs/server.key", "id_ed25519", "notes.txt", "private/a.txt", ".env.example", "src/a.ts"];
    for (const file of [...files, ".chatrig/permissions.json"]) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), `needle ${file}\n`);
    }
    fs.writeFileSync(path.join(cwd, ".chatrig/permissions.json"), JSON.stringify({ deny: ["read_file(notes.txt)", "read_file(private/*)"] }));
    return cwd;
  }
  const found = async (args: Record<string, unknown>, cwd: string) =>
    [...(await executeBuiltinTool("grep", { pattern: "needle", ...args }, cwd)).output.matchAll(/needle (\S+)/g)].map((m) => m[1]).sort();

  it("leaves out secret files and paths read_file is denied", async () => {
    expect(await found({}, project())).toEqual([".env.example", "src/a.ts"]);
  });

  it("does not search a denied file named outright", async () => {
    const cwd = project();
    expect(await found({ path: "notes.txt" }, cwd)).toEqual([]);
    expect(await found({ path: "private" }, cwd)).toEqual([]);
  });

  it("searches a secret file asked for by name, as read_file would read it", async () => {
    expect(await found({ path: ".env" }, project())).toEqual([".env"]);
  });
});

describe("the Linux sandbox", () => {
  function withSubmodules(): { cwd: string; modules: string[] } {
    const cwd = tmp();
    const git = path.join(cwd, ".git");
    // A name may hold slashes, and a submodule may have submodules.
    const modules = ["modules/plain", "modules/libs/deep", "modules/plain/modules/inner"].map((name) => path.join(git, name));
    for (const dir of [git, ...modules]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "HEAD"), "ref: refs/heads/main\n");
      fs.writeFileSync(path.join(dir, "config"), "");
    }
    return { cwd, modules };
  }

  it("locks the hooks and config of submodules, and their folders in place", () => {
    const { cwd, modules } = withSubmodules();
    const args = sandbox.bubblewrapArgs(cwd, "workspace", "bash", "true");
    const bound = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
    for (const dir of modules) {
      expect(bound("--ro-bind")).toEqual(expect.arrayContaining([path.join(dir, "hooks"), path.join(dir, "config")]));
      expect(bound("--bind")).toContain(dir);
      expect(sandbox.seatbeltProfile(cwd, "workspace")).toContain(`(subpath "${path.join(dir, "hooks")}")`);
    }
    // A folder that could be renamed would take its hooks along and leave room for others.
    expect(bound("--bind")).toContain(path.join(cwd, ".git", "modules", "libs"));
  });

  it("hides the processes outside from the command", () => {
    expect(sandbox.bubblewrapArgs(tmp(), "workspace", "bash", "true")).toContain("--unshare-pid");
  });
});

// The review of the second round.

describe("the sandbox and links a command can make", () => {
  const binds = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
  const build = (cwd: string) => sandbox.bubblewrapArgs(cwd, "workspace", "bash", "true");
  /** A writable bind follows links in its source, so a source that is not its own real path is somewhere else. */
  const followsNoLink = (args: string[]) => {
    for (const source of binds(args, "--bind")) expect(fs.realpathSync(source)).toBe(source);
  };

  it("does not bind or create anything through a linked .git", () => {
    const [cwd, victim] = [tmp(), tmp("victim-")];
    fs.symlinkSync(victim, path.join(cwd, ".git"));
    const args = build(cwd);
    followsNoLink(args);
    expect(binds(args, "--bind")).not.toContain(path.join(cwd, ".git"));
    expect(fs.readdirSync(victim)).toEqual([]);
  });

  it.each([".git/modules", ".git/modules/plain/modules"])("does not walk a linked %s", (link) => {
    const [cwd, victim] = [tmp(), tmp("victim-")];
    fs.mkdirSync(path.join(victim, "other"));
    fs.writeFileSync(path.join(victim, "other", "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(cwd, path.dirname(link)), { recursive: true });
    if (link !== ".git/modules") fs.writeFileSync(path.join(cwd, ".git/modules/plain/HEAD"), "ref: refs/heads/main\n");
    fs.symlinkSync(victim, path.join(cwd, link));
    const args = build(cwd);
    followsNoLink(args);
    expect(binds(args, "--bind")).not.toContain(path.join(cwd, link));
    expect(fs.readdirSync(path.join(victim, "other"))).toEqual(["HEAD"]);
  });

  it("binds nothing read-only that is read-only already, so a link cannot bring back the outer /proc or /dev", () => {
    const cwd = tmp();
    const module = path.join(cwd, ".git", "modules", "x");
    fs.mkdirSync(module, { recursive: true });
    fs.writeFileSync(path.join(module, "HEAD"), "ref: refs/heads/main\n");
    fs.symlinkSync("/proc", path.join(module, "hooks"));
    fs.symlinkSync("/dev", path.join(module, "config"));
    const readOnly = binds(build(cwd), "--ro-bind").slice(1);
    expect(readOnly).not.toContain("/proc");
    expect(readOnly).not.toContain("/dev");
  });

  it("does not follow a cache folder that was swapped for a link inside the workspace", () => {
    const [home, victim] = [os.homedir(), tmp("victim-")];
    fs.symlinkSync(victim, path.join(home, ".npm"));
    fs.mkdirSync(path.join(home, ".bun", "install"), { recursive: true });
    fs.symlinkSync(victim, path.join(home, ".bun", "install", "cache"));
    expect(build(home)).not.toContain(victim);
    expect(sandbox.seatbeltProfile(home, "workspace")).not.toContain(`(subpath "${victim}")`);
  });

  it("does not follow a temporary folder that was swapped for a link", () => {
    const [temp, victim] = [tmp(), tmp("victim-")];
    const cwd = tmp();
    fs.symlinkSync(victim, path.join(temp, "t"));
    vi.stubEnv("TMPDIR", path.join(temp, "t"));
    expect(build(cwd)).not.toContain(victim);
    expect(sandbox.seatbeltProfile(cwd, "workspace")).not.toContain(`(subpath "${victim}")`);
  });

  it("refuses a workspace reached through a link in a writable folder", () => {
    const [outer, victim] = [tmp(), tmp("victim-")];
    fs.mkdirSync(path.join(victim, ".git"));
    const cwd = path.join(outer, "work");
    fs.symlinkSync(victim, cwd);
    expect(() => build(cwd)).toThrow("link");
    expect(() => sandbox.seatbeltProfile(cwd, "workspace")).toThrow("link");
    expect(fs.readdirSync(victim)).toEqual([".git"]);
    expect(fs.readdirSync(path.join(victim, ".git"))).toEqual([]);
  });

  // /dev/shm is writable for the test and is not one of the sandbox's writable folders.
  describe.runIf(fs.existsSync("/dev/shm"))("outside the writable folders", () => {
    const shared = () => {
      const dir = fs.mkdtempSync("/dev/shm/chatrig-bugs-");
      temporary.push(dir);
      return dir;
    };

    it("follows a user's own link to the workspace", () => {
      const [outer, cwd] = [shared(), tmp()];
      fs.symlinkSync(cwd, path.join(outer, "work"));
      expect(binds(build(path.join(outer, "work")), "--bind")).toContain(cwd);
    });

    it("does not create the config folder through a linked parent", () => {
      const [home, victim] = [os.homedir(), shared()];
      fs.symlinkSync(victim, path.join(home, ".config"));
      build(home);
      expect(fs.readdirSync(victim)).toEqual([]);
    });
  });
});

describe("a recovered prompt and the results that did not reach the model", () => {
  const RESULTS = "<local_tool_response>\n{\"id\":\"1\",\"output\":\"secret file\"}\n</local_tool_response>";

  async function dropped(webMode: "chat" | "video") {
    const backend = new StallingBackend([{ answer: "Recovered turn" }, { answer: "Next" }]);
    const sent: string[] = [];
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = (params, callbacks) => {
      sent.push(params.content);
      return stream(params, callbacks);
    };
    const session = new AgentSession({ cwd: tmp(), backend, model: MODEL });
    session.restore({ ...session.snapshot(), unsentResults: RESULTS });
    session.setWebMode(webMode);
    backend.stall = true;
    backend.reply = { id: "late", content: "Here it is" };
    await expect(session.runTurn("do it")).rejects.toThrow("stopped coming");
    expect((await session.runTurn("do it")).text).toBe("Here it is");
    return { session, sent };
  }

  it("keeps them when the recovered prompt did not carry them", async () => {
    const { session, sent } = await dropped("video");
    expect(session.snapshot().unsentResults).toBe(RESULTS);
    session.setWebMode("chat");
    await session.runTurn("and now?");
    expect(sent.at(-1)).toContain("secret file");
  });

  it("drops them when the recovered prompt carried them", async () => {
    const { session } = await dropped("chat");
    expect(session.snapshot().unsentResults).toBeUndefined();
  });
});

describe("background jobs where processes are listed with ps", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const onMacOs = () => Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
  });

  /** A finished job whose process id is now `pid`, its exit file written `ago` milliseconds before now. */
  function finished(pid: number, ago: number) {
    const dir = tmp();
    const made: BackgroundJob = { id: "job_abc", pid, command: "x", cwd: dir, startedAt: new Date(Date.now() - 60_000).toISOString(), logPath: path.join(dir, "job_abc.log"), exitPath: path.join(dir, "job_abc.exit"), readOffset: 0 };
    fs.writeFileSync(made.exitPath, "0\n");
    const when = new Date(Date.now() - ago);
    fs.utimesSync(made.exitPath, when, when);
    return { store: new JobStore(dir), made };
  }
  /** Signals are noted and not sent: a wrong answer here must not stop the test run. */
  function noSignals() {
    const sent: number[] = [];
    const real = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => (signal === 0 ? real(pid, 0) : (sent.push(pid), true)));
    return sent;
  }

  it("leaves a group that was formed after the job ended alone", () => {
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const { store, made } = finished(other.pid!, 10_000);
      const sent = noSignals();
      onMacOs();
      expect(store.kill(made)).toBe(false);
      expect(sent).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      other.kill("SIGKILL");
    }
  });

  it("never signals chatrig's own group", () => {
    const own = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }));
    const { store, made } = finished(own, 0);
    const sent = noSignals();
    onMacOs();
    expect(store.kill(made)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("stops what a finished job left running", async () => {
    const cwd = tmp();
    const store = new JobStore(tmp());
    const job = store.start("sleep 20 >/dev/null 2>&1 & echo $!", cwd);
    await vi.waitFor(() => expect(store.status(job)).toMatchObject({ state: "exited" }), { timeout: 5_000 });
    const left = Number(store.output(job).trim());
    try {
      onMacOs();
      expect(store.kill(job)).toBe(true);
      await vi.waitFor(() => expect(running(left)).toBe(false), { timeout: 5_000 });
    } finally {
      if (running(left)) process.kill(left, "SIGKILL");
    }
  });
});

/** Whether a process runs; one that ended and waits to be collected does not. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return process.platform !== "linux";
  }
}

describe("several XML calls in one block", () => {
  const call_ = (name: string, value: string) => `<function=${name}>\n<parameter=command>${value}</parameter>\n</function>`;
  const two = `${call_("bash", "echo one")}\n${call_("bash", "grep '</tool_call>' src")}`;

  it.each([["closed", `<tool_call>\n${two}\n</tool_call>`], ["without its closing tag", `<tool_call>\n${two}`]])("runs all of them, %s", (_name, block) => {
    const calls = extractToolCalls(block);
    expect(calls.map((c) => (c.ok ? c.arguments.command : c.error))).toEqual(["echo one", "grep '</tool_call>' src"]);
    for (const size of [1, 7, block.length]) {
      const filter = new ToolStreamFilter();
      let shown = "";
      for (let at = 0; at < block.length; at += size) shown += filter.push(block.slice(at, at + size));
      expect((shown + filter.flush()).trim()).toBe("");
    }
  });

  it("says so when a later one is cut off", () => {
    expect(extractToolCalls(`<tool_call>\n${call_("bash", "echo one")}\n<function=bash>\n<parameter=command>echo`))
      .toMatchObject([{ ok: false, error: expect.stringContaining("cut off") }]);
  });
});

describe.runIf(process.platform === "linux")("a hook's processes", () => {
  const session = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3];

  it("keep the controlling terminal", async () => {
    const cwd = tmp();
    hooks(cwd, { UserPromptSubmit: hook("cat /proc/$$/stat") });
    const outcome = await new HookRunner(cwd, "s").run("UserPromptSubmit", {});
    // A session of its own has no terminal.
    expect(session(outcome.context!)).toBe(session(fs.readFileSync("/proc/self/stat", "utf8")));
  });

  it("all stop when its time is up, also the orphaned and the stubborn", async () => {
    const cwd = tmp();
    const script = [
      "sleep 30 & echo $! >> pids",
      "(sleep 30 & echo $! >> pids)",
      `bash -c 'trap "" TERM; echo $$ >> pids; exec sleep 30' &`,
      `bash -c 'sleep 30 & echo $! >> pids; wait'`,
    ].join("\n");
    hooks(cwd, { PreToolUse: hook(script, { timeout: 1 }) });
    let pids: number[] = [];
    try {
      await new HookRunner(cwd, "s").run("PreToolUse", {}, "bash");
      pids = fs.readFileSync(path.join(cwd, "pids"), "utf8").trim().split("\n").map(Number);
      expect(pids).toHaveLength(4);
      await vi.waitFor(() => expect(pids.filter(running)).toEqual([]), { timeout: 4_000 });
    } finally {
      for (const pid of pids.filter(running)) process.kill(pid, "SIGKILL");
    }
  }, 15_000);
});
