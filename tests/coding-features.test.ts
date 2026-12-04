import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildAgentSystemPreamble } from "../src/agent/prompt.js";
import { AgentSession, type TurnToolStartEvent } from "../src/agent/session.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const call = (name: string, args: Record<string, unknown>) =>
  `<local_tool_call>${JSON.stringify({ name, arguments: args })}</local_tool_call>`;

beforeEach(() => {
  // Keep the user's global instruction and permission files out of tests.
  process.env.XDG_CONFIG_HOME = tmp("qwen-config-");
});

describe("instruction files", () => {
  it("adds repository instruction files from root to cwd, once per file", () => {
    const repo = tmp("qwen-instr-");
    fs.mkdirSync(path.join(repo, ".git"));
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "Root rule: use pnpm.");
    fs.symlinkSync(path.join(repo, "AGENTS.md"), path.join(repo, "CLAUDE.md"));
    const pkg = path.join(repo, "packages", "web");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "QWEN.md"), "Package rule: no default exports.");

    const preamble = buildAgentSystemPreamble(pkg, "approval-required");
    expect(preamble).toContain("# Project Instructions");
    expect(preamble.indexOf("Root rule")).toBeLessThan(preamble.indexOf("Package rule"));
    expect(preamble.split("Root rule").length - 1).toBe(1);
  });

  it("ignores parent folders outside a repository", () => {
    const parent = tmp("qwen-instr-parent-");
    fs.writeFileSync(path.join(parent, "AGENTS.md"), "Unrelated parent rule");
    const cwd = path.join(parent, "work");
    fs.mkdirSync(cwd);
    expect(buildAgentSystemPreamble(cwd, "approval-required")).not.toContain("Unrelated parent rule");
  });
});

describe("file edits", () => {
  it("shows the proposed change before approval and restores files with /rewind", async () => {
    const cwd = tmp("qwen-edit-");
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\n");
    const backend = new MockQwenBackend([
      { answer: call("edit_file", { path: "a.txt", old_string: "two", new_string: "TWO" }) },
      { answer: "edited" },
      { answer: call("write_file", { path: "new.txt", content: "fresh" }) },
      { answer: "written" },
    ]);
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "approval-required" });
    const starts: TurnToolStartEvent[] = [];
    const callbacks = { onToolStart: (ev: TurnToolStartEvent) => starts.push(ev), requestPermission: async () => "allow_once" as const };

    await session.runTurn("edit it", callbacks);
    await session.runTurn("add a file", callbacks);
    expect(starts[0].diff).toEqual({ path: path.join(cwd, "a.txt"), oldText: "one\ntwo\n", newText: "one\nTWO\n" });
    expect(starts[1].diff).toEqual({ path: path.join(cwd, "new.txt"), oldText: null, newText: "fresh" });
    expect(session.changedFilesByTurn()).toEqual(new Map([[1, 1], [2, 1]]));

    const second = session.rewindWithFiles(2);
    expect(second.restored).toEqual([path.join(cwd, "new.txt")]);
    expect(fs.existsSync(path.join(cwd, "new.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("one\nTWO\n");

    session.rewindWithFiles(1);
    expect(fs.readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("one\ntwo\n");
  });

  it("keeps file records across processes when a checkpoint directory is used", async () => {
    const cwd = tmp("qwen-edit-disk-");
    const checkpointDir = tmp("qwen-checkpoints-");
    fs.writeFileSync(path.join(cwd, "a.txt"), "before");
    const backend = new MockQwenBackend([
      { answer: call("write_file", { path: "a.txt", content: "after" }) },
      { answer: "done" },
    ]);
    const first = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access", checkpointDir });
    await first.runTurn("change it");
    const restarted = new AgentSession({ cwd, backend, model: "qwen3.7-plus", checkpointDir });
    restarted.restore(first.snapshot());
    expect(restarted.rewindWithFiles(1).restored).toEqual([path.join(cwd, "a.txt")]);
    expect(fs.readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("before");
  });
});

describe("saved permission rules", () => {
  it("allows matching commands without asking and saves 'always allow' to the project", async () => {
    const cwd = tmp("qwen-perm-");
    fs.mkdirSync(path.join(cwd, ".qwen-web"));
    fs.writeFileSync(path.join(cwd, ".qwen-web", "permissions.json"), JSON.stringify({ allow: ["bash(echo saved*)"] }));
    const backend = new MockQwenBackend([
      { answer: call("bash", { command: "echo saved rule" }) },
      { answer: call("bash", { command: "echo other" }) },
      { answer: "done" },
    ]);
    const asked: string[] = [];
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "approval-required" });
    await session.runTurn("run", { requestPermission: async (ev) => {
      asked.push(String(ev.rawInput.command));
      return "allow_always";
    } });
    expect(asked).toEqual(["echo other"]);
    const saved = JSON.parse(fs.readFileSync(path.join(cwd, ".qwen-web", "permissions.json"), "utf8"));
    expect(saved.allow).toEqual(["bash(echo saved*)", "bash(echo other)"]);
  });

  it("applies deny rules even in full-access", async () => {
    const cwd = tmp("qwen-perm-deny-");
    const configDir = path.join(process.env.XDG_CONFIG_HOME!, "qwen-web");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "permissions.json"), JSON.stringify({ deny: ["bash(rm *)"] }));
    const backend = new MockQwenBackend([
      { answer: call("bash", { command: "rm -rf build" }) },
      { answer: "stopped" },
    ]);
    const updates: string[] = [];
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus", mode: "full-access" });
    await session.runTurn("clean", { onToolUpdate: (ev) => updates.push(ev.output ?? "") });
    expect(updates.join("\n")).toContain("Rejected by saved permission rule bash(rm *)");
  });
});
