import { describe, expect, it } from "vitest";
import { QwenSseAccumulator } from "../src/qwen/protocol.js";
import { extractToolCalls } from "../src/agent/tool-parser.js";

describe("native function calls rejected by Qwen Web", () => {
  it("stops at the server rejection and turns the call into a local tool call", async () => {
    const delta = (d: Record<string, unknown>) =>
      `data: ${JSON.stringify({ choices: [{ delta: { phase: "answer", status: "typing", ...d } }], response_id: "r1" })}`;
    const lines = [
      'data: {"response.created":{"chat_id":"c1","parent_id":"p0","response_id":"r1","response_index":"0"}}',
      delta({ role: "assistant", content: "I'll read the diagram.png file.\n\n" }),
      delta({ role: "assistant", content: "", function_call: { name: "read_file", arguments: "" } }),
      delta({ role: "assistant", content: "", function_call: { name: "read_file", arguments: '{"path": "diagram' } }),
      delta({ role: "assistant", content: "", function_call: { name: "read_file", arguments: '{"path": "diagram.png"}' } }),
      delta({ role: "function", content: "Tool read_file does not exists.", name: "read_file" }),
      delta({ role: "assistant", content: "Let me check what files are available" }),
      delta({ role: "assistant", content: "", function_call: { name: "list_dir", arguments: "{}" } }),
    ];
    const acc = new QwenSseAccumulator("c1");
    const visible: string[] = [];
    for (const line of lines) acc.feedLine(line, { onTextDelta: (d) => visible.push(d) });
    expect(acc.stoppedForNativeCall).toBe(true);
    expect(acc.done).toBe(true);
    const result = acc.result();
    expect(visible.join("")).toBe("I'll read the diagram.png file.\n\n");
    expect(result.answer).not.toContain("does not exists");
    expect(result.answer).not.toContain("list_dir");
    expect(extractToolCalls(result.answer, "t")).toEqual([
      expect.objectContaining({ name: "read_file", arguments: { path: "diagram.png" } }),
    ]);
  });
});
