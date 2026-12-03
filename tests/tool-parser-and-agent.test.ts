import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { extractToolCalls, ToolStreamFilter } from "../src/agent/tool-parser.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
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
  it("chains parentId from response_id across tool steps", async () => {
    const cwd = makeTempDir();
    const seenCalls: Array<{ chatId: string; parentId: string | null; content: string }> = [];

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

        if (seenCalls.length === 1) {
          callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "resp-step-1" });
          const answer =
            'Working on it.\n<tool_call>\n{"name":"write_file","arguments":{"path":"out.txt","content":"42"}}\n</tool_call>';
          callbacks.onTextDelta?.(answer);
          return { chatId: params.chatId, responseId: "resp-step-1", thought: "", answer };
        }

        callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "resp-step-2" });
        const answer = "All done.";
        callbacks.onTextDelta?.(answer);
        return { chatId: params.chatId, responseId: "resp-step-2", thought: "", answer };
      },
    };

    const session = new AgentSession({
      cwd,
      backend: stubBackend,
      model: "qwen3.7-plus",
    });

    const visibleChunks: string[] = [];
    const res = await session.runTurn("Write out.txt", {
      onTextDelta: (d) => visibleChunks.push(d),
    });

    expect(res.stopReason).toBe("end_turn");
    expect(res.steps).toBe(2);
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0].parentId).toBeNull();
    expect(seenCalls[1].parentId).toBe("resp-step-1");
    expect(seenCalls[1].content).toContain("<local_tool_response>");
    expect(fs.readFileSync(path.join(cwd, "out.txt"), "utf8")).toBe("42");
    expect(visibleChunks.join("")).not.toContain("<tool_call>");
    expect(visibleChunks.join("")).not.toContain("<local_tool_call>");
    expect(visibleChunks.join("")).toContain("All done.");
  });

  it("resets broken chatId after a failed first turn and replays context without duplication on model switch", async () => {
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

    // Switch model and verify new chat is created with clean history replay (no duplicated prompt)
    session.model = "qwen3.8-max";
    const okTurn2 = await session.runTurn("question on new model");
    expect(okTurn2.text).toBe("Reply #3 from qwen3.8-max");
    expect(seenPayloads[2].chatId).toBe("chat-3-qwen3.8-max");
    expect(seenPayloads[2].content).toContain("# Previous Conversation Context");
    expect(seenPayloads[2].content).toContain("hello after recovery");
    const occurrences = seenPayloads[2].content.split("question on new model").length - 1;
    expect(occurrences).toBe(1);
  });
});
