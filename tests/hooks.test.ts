import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { MockQwenBackend, type QwenStreamTurnParams } from "../src/qwen/protocol.js";

let cwd = "";
beforeEach(() => {
  process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-hooks-config-"));
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qwen-hooks-")));
  fs.mkdirSync(path.join(cwd, ".qwen-web"));
  fs.writeFileSync(path.join(cwd, ".qwen-web", "settings.json"), JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo 'Team rule: answer in English.'" }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "grep -q 'rm ' && { echo 'no deleting' >&2; exit 2; } || exit 0" }] }],
    PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo 'run the formatter' >&2; exit 2" }] }],
    Stop: [{ hooks: [{ type: "command", command: "if [ -f stopped-once ]; then exit 0; else touch stopped-once; echo 'add tests' >&2; exit 2; fi" }] }],
  } }));
});

const call = (name: string, args: Record<string, unknown>) =>
  `<local_tool_call>${JSON.stringify({ name, arguments: args })}</local_tool_call>`;

it("runs prompt, tool and stop hooks in Claude Code's format", async () => {
  const backend = new MockQwenBackend([
    { answer: call("bash", { command: "rm -rf build" }) },
    { answer: call("write_file", { path: "a.txt", content: "x" }) },
    { answer: "first done" },
    { answer: "tests added" },
  ]);
  const seen: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    seen.push(params);
    return stream(params, callbacks, signal);
  };
  const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access" });
  const res = await session.runTurn("do the work");
  expect(seen[0].content).toContain("# Context from hooks\nTeam rule: answer in English.");
  expect(seen[1].content).toContain("Blocked by a PreToolUse hook: no deleting");
  expect(seen[2].content).toContain("PostToolUse hook feedback: run the formatter");
  expect(fs.readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("x");
  expect(seen[3].content).toContain("A Stop hook asked you to continue: add tests");
  expect(res.text).toContain("tests added");
  expect(seen).toHaveLength(4);
});

it("blocks a prompt when UserPromptSubmit exits with 2", async () => {
  fs.writeFileSync(path.join(cwd, ".qwen-web", "settings.json"), JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "grep -q secret && { echo 'contains a secret' >&2; exit 2; } || exit 0" }] }],
  } }));
  const backend = new MockQwenBackend();
  const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus" });
  const res = await session.runTurn("my secret is 123");
  expect(res.text).toContain("Prompt blocked by a UserPromptSubmit hook: contains a secret");
  expect(res.chatId).toBeUndefined();
});
