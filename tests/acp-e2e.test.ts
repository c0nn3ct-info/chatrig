import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BIN_PATH = path.join(REPO_ROOT, "bin/chatrig");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-acp-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("chatrig acp end-to-end", () => {
  it("handles initialize, session/new, model switch, tool execution, permissions, and cancel over stdio", async () => {
    const cwd = makeTempDir();
    const child = spawn(BIN_PATH, ["acp"], {
      cwd,
      env: {
        HOME: os.homedir(),
        PATH: "/usr/bin:/bin",
        CHATRIG_MOCK_BACKEND: "1",
        CHATRIG_HOME: process.env.CHATRIG_HOME,
        CHATRIG_CHROME_PATH: process.env.CHATRIG_CHROME_PATH,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stderrLogs: string[] = [];
    child.stderr.on("data", (d: Buffer) => stderrLogs.push(d.toString("utf8")));

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );

    const updates: acp.SessionNotification[] = [];
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const terminalCommands: string[] = [];

    const clientApp = acp
      .client({ name: "vitest-acp-client" })
      .onNotification(acp.methods.client.session.update, async ({ params }) => {
        updates.push(params);
      })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        permissionRequests.push(params);
        return {
          outcome: {
            outcome: "selected",
            optionId: "allow_once",
          },
        };
      })
      .onRequest(acp.methods.client.terminal.create, async ({ params }) => {
        terminalCommands.push(params.args?.at(-1) ?? "");
        return { terminalId: "test-terminal" };
      })
      .onRequest(acp.methods.client.terminal.waitForExit, async () => ({ exitCode: 0 }))
      .onRequest(acp.methods.client.terminal.output, async () => ({ output: "mock_bash_ok", truncated: false }))
      .onRequest(acp.methods.client.terminal.release, async () => ({}));

    try {
      await clientApp.connectWith(stream, async (agent) => {
        const initRes = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { terminal: true },
          clientInfo: { name: "vitest", version: "1.0.0" },
        });
        expect(initRes.protocolVersion).toBe(acp.PROTOCOL_VERSION);
        expect(initRes.agentInfo?.name).toBe("chatrig");

        const sessionRes = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        expect(sessionRes.sessionId).toBeTruthy();
        const modelOpt = sessionRes.configOptions?.find((o) => o.id === "model");
        expect(modelOpt).toBeDefined();
        expect(modelOpt?.category).toBe("model");

        const setModelRes = await agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: sessionRes.sessionId,
          configId: "model",
          value: "qwen4-max",
        });
        const updatedModelOpt = setModelRes.configOptions.find((o) => o.id === "model");
        expect(updatedModelOpt?.type === "select" && updatedModelOpt.currentValue).toBe("qwen4-max");

        const slash = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: sessionRes.sessionId,
          prompt: [{ type: "text", text: "/model qwen3.7-plus" }],
        });
        expect(slash.stopReason).toBe("end_turn");
        expect(updates.some(({ update }) => update.sessionUpdate === "available_commands_update" &&
          update.availableCommands.some(({ name }) => name === "model"))).toBe(true);
        expect(updates.some(({ update }) => update.sessionUpdate === "config_option_update" &&
          update.configOptions.some((option) => option.id === "model" &&
            option.type === "select" && option.currentValue === "qwen3.7-plus"))).toBe(true);

        // Switch to approval-required so write_file triggers session/request_permission
        await agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: sessionRes.sessionId,
          configId: "mode",
          value: "approval-required",
        });

        updates.length = 0;
        const promptRes = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: sessionRes.sessionId,
          prompt: [{ type: "text", text: "Please [EDIT_FILE]" }],
        });

        expect(promptRes.stopReason).toBe("end_turn");
        expect(permissionRequests).toHaveLength(1);
        expect(fs.readFileSync(path.join(cwd, "hello.txt"), "utf8")).toBe("hello from qwen mock\n");

        const kinds = updates.map((u) => u.update.sessionUpdate);
        expect(kinds).toContain("agent_thought_chunk");
        expect(kinds).toContain("tool_call");
        expect(kinds).toContain("tool_call_update");
        expect(kinds).toContain("agent_message_chunk");

        const messageText = updates
          .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
          .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
          .join("");
        expect(messageText).toContain("qwen3.7-plus");
        expect(messageText).not.toContain("<tool_call>");
        expect(messageText).not.toContain("<local_tool_call>");

        const shell = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: sessionRes.sessionId,
          prompt: [{ type: "text", text: "Run [RUN_BASH]" }],
        });
        expect(shell.stopReason).toBe("end_turn");
        expect(terminalCommands).toEqual(["echo mock_bash_ok"]);
        expect(permissionRequests).toHaveLength(2);
        expect(permissionRequests[1].toolCall.content).toEqual([
          { type: "content", content: { type: "text", text: expect.stringContaining("echo mock_bash_ok") } },
        ]);

        // Verify session/cancel aborts an active turn cleanly
        const slowPromise = agent.request(acp.methods.agent.session.prompt, {
          sessionId: sessionRes.sessionId,
          prompt: [{ type: "text", text: "Run [CANCEL_SLOW]" }],
        });
        await new Promise((r) => setTimeout(r, 150));
        await agent.notify(acp.methods.agent.session.cancel, {
          sessionId: sessionRes.sessionId,
        });
        const cancelRes = await slowPromise;
        expect(cancelRes.stopReason).toBe("cancelled");
      });
    } finally {
      child.kill("SIGTERM");
    }

    expect(stderrLogs.join("")).not.toContain("UnhandledPromiseRejection");
  }, 20_000);

  it("lists, loads and continues an existing chat over stdio and renders generated images", async () => {
    const cwd = makeTempDir();
    const child = spawn(BIN_PATH, ["acp"], {
      cwd,
      env: {
        HOME: os.homedir(),
        PATH: "/usr/bin:/bin",
        CHATRIG_MOCK_BACKEND: "1",
        CHATRIG_HOME: process.env.CHATRIG_HOME,
        CHATRIG_CHROME_PATH: process.env.CHATRIG_CHROME_PATH,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stderrLogs: string[] = [];
    child.stderr.on("data", (d: Buffer) => stderrLogs.push(d.toString("utf8")));

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );

    const updates: acp.SessionNotification[] = [];
    const clientApp = acp
      .client({ name: "vitest-acp-client" })
      .onNotification(acp.methods.client.session.update, async ({ params }) => {
        updates.push(params);
      });

    try {
      await clientApp.connectWith(stream, async (agent) => {
        await agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        });

        const listed = await agent.request(acp.methods.agent.session.list, { cwd });
        const sessionId = listed.sessions[0].sessionId;
        expect(sessionId).toBe("mock-existing-chat");
        const resumeRes = await agent.request(acp.methods.agent.session.load, { sessionId, cwd, mcpServers: [] });
        const resumedChatOpt = resumeRes.configOptions?.find((o) => o.id === "chat");
        expect(resumedChatOpt?.type === "select" && resumedChatOpt.currentValue).toBe("mock-existing-chat");
        const resumedModelOpt = resumeRes.configOptions?.find((o) => o.id === "model");
        expect(resumedModelOpt?.type === "select" && resumedModelOpt.currentValue).toBe("qwen3.7-plus");
        expect(updates.map(({ update }) => update)).toEqual(expect.arrayContaining([
          expect.objectContaining({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "previous question" } }),
          expect.objectContaining({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "previous answer" } }),
        ]));

        updates.length = 0;
        const promptRes = await agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "continue the previous topic" }],
        });
        expect(promptRes.stopReason).toBe("end_turn");
        const messageText = updates
          .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
          .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
          .join("");
        expect(messageText).toContain("Mock response from qwen3.7-plus");

        // New chat + image generation marker: images must arrive as markdown chunks
        await agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "chat",
          value: "",
        });
        updates.length = 0;
        const imgRes = await agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "[GENERATE_IMAGE] a red circle" }],
        });
        expect(imgRes.stopReason).toBe("end_turn");
        const imgText = updates
          .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
          .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
          .join("");
        expect(imgText).toContain("![generated image](https://cdn.qwenlm.ai/mock/t2i/");
      });
    } finally {
      child.kill("SIGTERM");
    }

    expect(stderrLogs.join("")).not.toContain("UnhandledPromiseRejection");
  }, 20_000);
});
