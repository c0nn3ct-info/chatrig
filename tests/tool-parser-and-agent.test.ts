import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { extractToolCalls, ToolStreamFilter } from "../src/agent/tool-parser.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";
import type {
  QwenAuthStatus,
  QwenBackend,
  QwenStreamCallbacks,
  QwenStreamTurnParams,
  QwenTurnResult,
} from "../src/qwen/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-harness-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ToolStreamFilter and extractToolCalls", () => {
  it("strips chunked <tool_call> tags cleanly without leaking into visible text", () => {
    const filter = new ToolStreamFilter();
    const chunks = [
      "Checking ",
      "the file now.\n<to",
      "ol_call>\n{\"name\":\"read_file\",",
      "\"arguments\":{\"path\":\"a.ts\"}}\n</tool_",
      "call>\nDone check",
      "ing.",
    ];

    let visible = "";
    for (const c of chunks) {
      visible += filter.push(c);
    }
    visible += filter.flush();

    expect(visible).toBe("Checking the file now.\n\nDone checking.");
    expect(visible).not.toContain("<tool_call>");
    expect(visible).not.toContain("read_file");
  });

  it("parses JSON, fenced JSON, XML function style, and reports malformed JSON", () => {
    const sample = [
      '<local_tool_call>\n```json\n{"name":"read_file","arguments":{"path":"src/index.ts"}}\n```\n</local_tool_call>',
      '<tool_call>\n<function=edit_file><parameter=path>a.ts</parameter><parameter=old_string>foo</parameter><parameter=new_string>bar</parameter></function>\n</tool_call>',
      "<local_tool_call>\n{broken json\n</local_tool_call>",
    ].join("\n");

    const parsed = extractToolCalls(sample);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      ok: true,
      name: "read_file",
      arguments: { path: "src/index.ts" },
    });
    expect(parsed[1]).toMatchObject({
      ok: true,
      name: "edit_file",
      arguments: { path: "a.ts", old_string: "foo", new_string: "bar" },
    });
    expect(parsed[2].ok).toBe(false);
  });
});

describe("Built-in coding tools", () => {
  it("executes write_file, read_file, edit_file, list_dir, glob, grep, and bash", async () => {
    const cwd = makeTempDir();

    const w = await executeBuiltinTool(
      "write_file",
      { path: "sub/demo.ts", content: "const greeting = 'hello';\nexport default greeting;\n" },
      cwd,
    );
    expect(w.ok).toBe(true);

    const r = await executeBuiltinTool("read_file", { path: "sub/demo.ts", start_line: 1, end_line: 2 }, cwd);
    expect(r.ok).toBe(true);
    expect(r.output).toContain("1: const greeting = 'hello';");

    const e = await executeBuiltinTool(
      "edit_file",
      { path: "sub/demo.ts", old_string: "'hello'", new_string: "'world'" },
      cwd,
    );
    expect(e.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "sub/demo.ts"), "utf8")).toContain("'world'");

    const ld = await executeBuiltinTool("list_dir", { depth: 3 }, cwd);
    expect(ld.ok).toBe(true);
    expect(ld.output).toContain("demo.ts");

    const gl = await executeBuiltinTool("glob", { pattern: "**/*.ts" }, cwd);
    expect(gl.ok).toBe(true);
    expect(gl.output).toContain("sub/demo.ts");

    const gr = await executeBuiltinTool("grep", { pattern: "greeting", include: "*.ts" }, cwd);
    expect(gr.ok).toBe(true);
    expect(gr.output).toContain("demo.ts:1:");

    const sh = await executeBuiltinTool("bash", { command: "cat sub/demo.ts" }, cwd);
    expect(sh.ok).toBe(true);
    expect(sh.output).toContain("world");
  });
});

describe("AgentSession multi-step tool loop", () => {
  it("denies supervised execution when there is no approval client", async () => {
    const session = new AgentSession({
      cwd: makeTempDir(),
      backend: new MockQwenBackend(),
      model: "qwen3.7-plus",
      mode: "approval-required",
    });

    const statuses: string[] = [];
    await session.runTurn("[RUN_BASH]", { onToolUpdate: ({ status }) => statuses.push(status) });
    expect(statuses).toEqual(["failed"]);
  });

  it("keeps read-only inspection inside the workspace, including symlinks", async () => {
    const cwd = makeTempDir();
    const outside = path.join(makeTempDir(), "private.txt");
    fs.writeFileSync(outside, "outside marker");
    fs.symlinkSync(outside, path.join(cwd, "shortcut.txt"));
    const backend = new MockQwenBackend();
    const stream = backend.streamTurn.bind(backend);
    backend.streamTurn = (params, callbacks, signal) => {
      if (params.parentId) return stream(params, callbacks, signal);
      return Promise.resolve({
        chatId: params.chatId, responseId: "r1", thought: "",
        answer: '<local_tool_call>{"name":"read_file","arguments":{"path":"shortcut.txt"}}</local_tool_call>',
      });
    };
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "plan" });
    const result = await session.runTurn("Inspect the file");
    expect(result.text).toContain("outside the workspace");
    expect(result.text).not.toContain("outside marker");
  });

  it("preserves the task, tool results, and parentId across tool steps", async () => {
    const cwd = makeTempDir();
    const task = "Read note.txt and run the check command, then report both results.";
    fs.writeFileSync(path.join(cwd, "note.txt"), "marker: 4217\n");
    const seenCalls: Array<{ chatId: string; parentId: string | null; content: string }> = [];
    const answers = [
      'Checking the file.\n<tool_call>\n{"name":"read_file","arguments":{"path":"note.txt"}}\n</tool_call>',
      '<local_tool_call>\n{"name":"bash","arguments":{"command":"echo check-ok"}}\n</local_tool_call>',
      "4217 check-ok",
    ];

    const stubBackend: QwenBackend = {
      kind: "mock",
      async checkAuthStatus(): Promise<QwenAuthStatus> {
        return { authenticated: true };
      },
      async listModels() {
        return [];
      },
      async createChat() {
        return "chat-xyz";
      },
      async streamTurn(
        params: QwenStreamTurnParams,
        callbacks: QwenStreamCallbacks,
      ): Promise<QwenTurnResult> {
        seenCalls.push({
          chatId: params.chatId,
          parentId: params.parentId,
          content: params.content,
        });

        const responseId = `resp-step-${seenCalls.length}`;
        const answer = answers[seenCalls.length - 1];
        callbacks.onResponseCreated?.({ chatId: params.chatId, responseId });
        callbacks.onTextDelta?.(answer);
        return { chatId: params.chatId, responseId, thought: "", answer };
      },
    };

    const session = new AgentSession({
      cwd,
      backend: stubBackend,
      model: "qwen3.7-plus",
    });

    const visibleChunks: string[] = [];
    const res = await session.runTurn(task, {
      onTextDelta: (d) => visibleChunks.push(d),
      requestPermission: async () => "allow_once",
    });

    expect(res.stopReason).toBe("end_turn");
    expect(res.steps).toBe(3);
    expect(seenCalls.map(({ parentId }) => parentId)).toEqual([null, "resp-step-1", "resp-step-2"]);
    expect(seenCalls.map(({ chatId }) => chatId)).toEqual(["chat-xyz", "chat-xyz", "chat-xyz"]);
    for (const { content } of seenCalls.slice(1)) {
      expect(content).toContain(task);
      expect(content).toContain("<local_tool_response>");
    }
    expect(seenCalls[1].content).toContain('"arguments":{"path":"note.txt"}');
    expect(seenCalls[1].content).toContain("marker: 4217");
    expect(seenCalls[2].content).toContain("Read note.txt (succeeded)");
    expect(seenCalls[2].content).toContain('"arguments":{"command":"echo check-ok"}');
    expect(seenCalls[2].content).toContain("STDOUT:\\ncheck-ok");
    expect(visibleChunks.join("")).not.toContain("<tool_call>");
    expect(visibleChunks.join("")).not.toContain("<local_tool_call>");
    expect(visibleChunks.join("")).toContain("4217 check-ok");
  });

  it("resets a failed first chat and keeps the recovered chat on model switch", async () => {
    const cwd = makeTempDir();
    let createdChats = 0;
    const seenPayloads: Array<{ chatId: string; model: string; content: string }> = [];

    const stubBackend: QwenBackend = {
      kind: "mock",
      async checkAuthStatus(): Promise<QwenAuthStatus> {
        return { authenticated: true };
      },
      async listModels() {
        return [];
      },
      async createChat(modelId: string) {
        createdChats += 1;
        return `chat-${createdChats}-${modelId}`;
      },
      async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
        seenPayloads.push({
          chatId: params.chatId,
          model: params.model,
          content: params.content,
        });
        if (seenPayloads.length === 1) {
          throw new Error("Simulated transient Bad_Request on first turn");
        }
        const respId = `resp-${seenPayloads.length}`;
        callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: respId });
        const answer = `Reply #${seenPayloads.length} from ${params.model}`;
        callbacks.onTextDelta?.(answer);
        return { chatId: params.chatId, responseId: respId, thought: "", answer };
      },
    };

    const session = new AgentSession({
      cwd,
      backend: stubBackend,
      model: "qwen3.7-plus",
    });

    await expect(session.runTurn("first failed prompt")).rejects.toThrow("Simulated transient");
    expect(session.chatId).toBeUndefined();

    const okTurn1 = await session.runTurn("hello after recovery");
    expect(okTurn1.text).toBe("Reply #2 from qwen3.7-plus");
    expect(seenPayloads[1].chatId).toBe("chat-2-qwen3.7-plus");
    expect(seenPayloads[1].content).not.toContain("first failed prompt");

    session.model = "qwen3.8-max";
    const okTurn2 = await session.runTurn("question on new model");
    expect(okTurn2.text).toBe("Reply #3 from qwen3.8-max");
    expect(createdChats).toBe(2);
    expect(seenPayloads[2].chatId).toBe("chat-2-qwen3.7-plus");
    expect(seenPayloads[2].content).toBe("question on new model");
    const occurrences = seenPayloads[2].content.split("question on new model").length - 1;
    expect(occurrences).toBe(1);
  });

  it("restores an accepted reply after a disconnected stream without resubmitting it", async () => {
    const backend = new class extends MockQwenBackend {
      readonly parents: Array<string | null> = [];
      async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
        this.parents.push(params.parentId);
        const response = await super.streamTurn(params, callbacks);
        if (this.parents.length === 1) throw new Error("Connection closed after acceptance");
        return response;
      }
    }([{ answer: "Recovered answer" }, { answer: "Next answer" }]);
    const opts = { cwd: makeTempDir(), backend, model: "qwen3.7-plus" };
    const session = new AgentSession(opts);
    let state: ReturnType<AgentSession["snapshot"]> | undefined;
    await expect(session.runTurn("first request", { onCheckpoint: () => { state = session.snapshot(); } }))
      .rejects.toThrow("Connection closed");
    expect(state?.responseId).toBeTruthy();

    const resumed = new AgentSession(opts);
    resumed.restore(state!);
    const answer = await resumed.runTurn("first request");
    expect(answer.text).toBe("Recovered answer");
    expect(backend.parents).toHaveLength(1);
    expect(resumed.snapshot().transcript.map(({ content }) => content)).toEqual(["first request", "Recovered answer"]);
    await resumed.runTurn("next request");
    expect(backend.parents).toEqual([null, state?.responseId]);
  });

  it.each(["plan", "approval-required"] as const)("requires permission before read_file uploads a document in %s", async (mode) => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, "sample.pdf"), "%PDF-1.7 test");
    let uploads = 0;
    const backend = new class extends MockQwenBackend {
      async uploadFile(file: Parameters<MockQwenBackend["uploadFile"]>[0]) {
        uploads++;
        return super.uploadFile(file);
      }
    }([
      { answer: '<local_tool_call>{"name":"read_file","arguments":{"path":"sample.pdf"}}</local_tool_call>' },
      { answer: "Done" },
    ]);
    const session = new AgentSession({ cwd, backend, mode, model: "qwen3.7-plus" });
    const approvals: string[] = [];
    await session.runTurn("Read the document", { requestPermission: async ({ title }) => {
      approvals.push(title);
      return "reject_once";
    } });
    expect(uploads).toBe(0);
    expect(approvals).toEqual(mode === "plan" ? [] : ["Upload sample.pdf to Qwen Web"]);
  });
});

describe("overload recovery", () => {
  it("continues from the previous reply when a turn failed with quota_limit", async () => {
    const { QwenApiError } = await import("../src/errors.js");
    const parents: Array<string | null> = [];
    let call = 0;
    const backend = new class extends MockQwenBackend {
      async streamTurn(params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks): Promise<QwenTurnResult> {
        call++;
        parents.push(params.parentId);
        if (call === 2) {
          callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "failed-response" });
          throw new QwenApiError('Qwen stream error: {"code":"quota_limit","details":"high demand"}');
        }
        return super.streamTurn(params, callbacks);
      }
    }();
    const session = new AgentSession({ cwd: makeTempDir(), backend, model: "qwen3.7-plus" });
    const first = await session.runTurn("first");
    await expect(session.runTurn("second")).rejects.toThrow("quota_limit");
    const retried = await session.runTurn("second");
    expect(retried.stopReason).toBe("end_turn");
    expect(parents[1]).toBe(first.responseId);
    expect(parents[2]).toBe(first.responseId);
  });
});

describe("ToolStreamFilter orphan closing tags", () => {
  it("drops a closing tool tag that has no opening tag, even when split across chunks", () => {
    const filter = new ToolStreamFilter();
    const out = ["Assess the page.\n</tool", "_call>\nLive at http://localhost:4173"].map((c) => filter.push(c)).join("") + filter.flush();
    expect(out).toBe("Assess the page.\n\nLive at http://localhost:4173");
  });

  it("keeps ordinary text that only looks like the start of a tag", () => {
    const filter = new ToolStreamFilter();
    const out = filter.push("a </b> c </tool") + filter.flush();
    expect(out).toBe("a </b> c </tool");
  });
});
