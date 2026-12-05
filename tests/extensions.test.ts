import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { beforeEach, expect, it } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { buildAgentSystemPreamble } from "../src/agent/prompt.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import { expandUserCommand } from "../src/agent/extensions.js";
import { MockQwenBackend, type QwenStreamTurnParams } from "../src/qwen/protocol.js";

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

let cwd = "";
beforeEach(() => {
  process.env.XDG_CONFIG_HOME = tmp("qwen-ext-config-");
  cwd = tmp("qwen-ext-");
  fs.mkdirSync(path.join(cwd, ".agents", "commands"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".agents", "commands", "fix-issue.md"),
    "---\ndescription: Fix a GitHub issue\nargument-hint: issue number\n---\nFix issue #$1 and explain: $ARGUMENTS");
  fs.mkdirSync(path.join(cwd, ".qwen-web", "skills", "release"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".qwen-web", "skills", "release", "SKILL.md"),
    "---\nname: release\ndescription: How to cut a release\n---\nBump the version, then tag.");
  fs.writeFileSync(path.join(cwd, ".qwen-web", "skills", "release", "checklist.md"), "- changelog");
});

it("expands custom commands with $ARGUMENTS and positional placeholders", () => {
  expect(expandUserCommand(cwd, "/fix-issue 42 urgent")).toEqual({
    kind: "prompt", prompt: "Fix issue #42 and explain: 42 urgent", readOnly: false, name: "fix-issue",
  });
  expect(expandUserCommand(cwd, "/unknown")).toBeUndefined();
  expect(expandUserCommand(cwd, "not a command")).toBeUndefined();
});

it("lists skills in the preamble and loads one with the skill tool", async () => {
  expect(buildAgentSystemPreamble(cwd, "approval-required")).toContain("- release: How to cut a release");
  const res = await executeBuiltinTool("skill", { name: "release" }, cwd);
  expect(res.output).toContain("Bump the version, then tag.");
  expect(res.output).toContain(path.join(cwd, ".qwen-web", "skills", "release", "checklist.md"));
  expect((await executeBuiltinTool("skill", { name: "nope" }, cwd)).ok).toBe(false);
});

it("builds /review from uncommitted changes and runs it read-only over ACP", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  fs.writeFileSync(path.join(cwd, "app.ts"), "export const x = 1;\n");
  git("add", "app.ts");
  expect(expandUserCommand(cwd, "/review")).toMatchObject({ kind: "prompt", readOnly: true });
  expect((expandUserCommand(cwd, "/review") as { prompt: string }).prompt).toContain("+export const x = 1;");

  const backend = new MockQwenBackend();
  const seen: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    seen.push(params);
    return stream(params, callbacks, signal);
  };
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "ext-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  await client.connectWith(createAcpAgentApp({ backend, mode: "full-access" }), async (agent) => {
    await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "ext-test", version: "1" } });
    const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
    await new Promise((resolve) => setImmediate(resolve));
    const commands = updates.find((u) => u.sessionUpdate === "available_commands_update") as { availableCommands: Array<{ name: string }> };
    expect(commands.availableCommands.map((c) => c.name)).toEqual(expect.arrayContaining(["review", "fix-issue"]));
    await agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "/review" }] });
    expect(seen[0].content).toContain("READ-ONLY PLAN MODE");
    expect(seen[0].content).toContain("+export const x = 1;");
    await agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "/fix-issue 7" }] });
    expect(seen[1].content).toContain("Fix issue #7");
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});
