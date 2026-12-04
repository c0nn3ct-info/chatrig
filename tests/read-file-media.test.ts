import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import { MockQwenBackend, type QwenStreamCallbacks, type QwenStreamTurnParams } from "../src/qwen/protocol.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "qwen-read-media-"));
}

describe("read_file media", () => {
  it("attaches an image instead of returning bytes", async () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, "shot.png"), PNG);
    const res = await executeBuiltinTool("read_file", { path: "shot.png" }, cwd, undefined, { backend: new MockQwenBackend() });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("Opened image");
    expect(res.attachments).toEqual([expect.objectContaining({ type: "image", file_class: "vision", name: "shot.png" })]);
  });

  it("attaches documents and rejects other binary files", async () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, "spec.pdf"), "%PDF-1.4 mock");
    fs.writeFileSync(path.join(cwd, "blob.bin"), Buffer.from([1, 0, 2, 3]));
    const backend = new MockQwenBackend();
    const doc = await executeBuiltinTool("read_file", { path: "spec.pdf" }, cwd, undefined, { backend });
    expect(doc.attachments?.[0]).toMatchObject({ type: "file", file_class: "document" });
    const bin = await executeBuiltinTool("read_file", { path: "blob.bin" }, cwd, undefined, { backend });
    expect(bin.ok).toBe(false);
    expect(bin.output).toContain("binary file");
  });

  it("sends an opened image with the follow-up message in the same chat", async () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, "ui.jpg"), PNG);
    const backend = new MockQwenBackend();
    const seen: QwenStreamTurnParams[] = [];
    const answers = [
      '<local_tool_call>\n{"name":"read_file","arguments":{"path":"ui.jpg"}}\n</local_tool_call>',
      "The screenshot shows a single pixel.",
    ];
    backend.streamTurn = async (params: QwenStreamTurnParams, callbacks: QwenStreamCallbacks) => {
      seen.push(params);
      const answer = answers[seen.length - 1];
      callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: `r${seen.length}` });
      return { chatId: params.chatId, responseId: `r${seen.length}`, thought: "", answer };
    };
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "approval-required" });
    const asked: string[] = [];
    const res = await session.runTurn("What is in ui.jpg?", {
      requestPermission: async ({ title }) => {
        asked.push(title);
        return "allow_once";
      },
    });
    expect(asked).toEqual(["Upload ui.jpg to Qwen Web"]);
    expect(res.stopReason).toBe("end_turn");
    expect(seen).toHaveLength(2);
    expect(seen[0].files).toBeUndefined();
    expect(seen[1].chatId).toBe(seen[0].chatId);
    expect(seen[1].chatType).toBe("t2t");
    expect(seen[1].files).toEqual([expect.objectContaining({ type: "image", name: "ui.jpg", file_type: "image/jpeg" })]);
  });
});
