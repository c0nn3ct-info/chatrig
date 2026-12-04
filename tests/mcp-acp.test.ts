import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { McpTools } from "../src/acp/mcp.js";
import { createAcpAgentApp } from "../src/acp/server.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";

const server = `
const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") {
    result = { protocolVersion: request.params.protocolVersion, serverInfo: { name: "t3-fixture", version: "1" }, capabilities: { tools: {} } };
  } else if (request.method === "tools/list") {
    result = { tools: [{ name: "delegate_task", description: "Delegate a task", inputSchema: {
      type: "object", properties: { task: { type: "string" } }, required: ["task"]
    } }] };
  } else if (request.method === "tools/call" && request.params.name === "delegate_task") {
    writeFileSync(process.env.MCP_TEST_LOG, request.params.arguments.task);
    result = { content: [{ type: "text", text: "completed-by-peer" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});

`;

it("uses ACP-injected T3-style MCP tools in the agent loop after client approval", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-mcp-test-"));
  const log = path.join(cwd, "called.txt");
  const mcp = new McpTools();
  const backend = new MockQwenBackend();
  const seen: string[] = [];
  const original = backend.streamTurn.bind(backend);
  backend.streamTurn = async (params, callbacks, signal) => {
    seen.push(params.content);
    if (params.content.startsWith("<local_tool_response>")) return original(params, callbacks, signal);
    return {
      chatId: params.chatId, responseId: `tool-${seen.length}`, thought: "",
      answer: '<local_tool_call>{"name":"mcp__t3_code__delegate_task","arguments":{"task":"review a coding change"}}</local_tool_call>',
    };
  };
  const app = createAcpAgentApp({ backend, mcp });
  const approvalTitles: string[] = [];
  const client = acp.client({ name: "mcp-test" })
    .onNotification(acp.methods.client.session.update, async () => {})
    .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
      approvalTitles.push(params.toolCall.title ?? "");
      return { outcome: { outcome: "selected", optionId: approvalTitles.length === 1 ? "reject_once" : "allow_once" } };
    });

  try {
    await client.connectWith(app, async (agent) => {
      const init = await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "mcp-test", version: "1" },
      });
      expect(init.agentCapabilities?.mcpCapabilities).toMatchObject({ http: true, sse: true });
      const { sessionId } = await agent.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [{
          name: "t3_code", command: process.execPath, args: ["-e", server],
          env: [{ name: "MCP_TEST_LOG", value: log }],
        }],
      });
      const prompt = { sessionId, prompt: [{ type: "text" as const, text: "Ask another agent to review the change." }] };
      await agent.request(acp.methods.agent.session.prompt, prompt);
      expect(seen[0]).toContain("mcp__t3_code__delegate_task");
      expect(seen[1]).toContain("User denied permission");
      expect(fs.existsSync(log)).toBe(false);
      await agent.request(acp.methods.agent.session.prompt, prompt);
      expect(fs.readFileSync(log, "utf8")).toBe("review a coding change");
      expect(seen.at(-1)).toContain("completed-by-peer");
      expect(approvalTitles).toEqual(["t3_code: delegate_task", "t3_code: delegate_task"]);
    });
  } finally {
    await mcp.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("discovers and invokes a T3-style Streamable HTTP MCP server with its ACP headers", async () => {
  const authorization: Array<string | undefined> = [];
  const server = createServer(async (req, res) => {
    authorization.push(req.headers.authorization);
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: rpc.params?.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "t3-fixture", version: "1" },
      },
      "tools/list": { tools: [{ name: "orchestrator_capabilities", inputSchema: { type: "object" } }] },
      "tools/call": { content: [{ type: "text", text: "available" }], structuredContent: { next: "delegate_task" } },
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: results[rpc.method] }));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP fixture server did not bind a port.");
  const mcp = new McpTools();
  try {
    const tools = await mcp.discover([{
      type: "http", name: "t3-code", url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: "Authorization", value: "Bearer fixture" }],
    }], process.cwd());
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__t3-code__orchestrator_capabilities"]);
    expect(await tools[0].execute({})).toEqual({ ok: true, output: '{"next":"delegate_task"}' });
    expect(authorization).not.toHaveLength(0);
    expect(authorization.every((header) => header === "Bearer fixture")).toBe(true);
  } finally {
    await mcp.close();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});

it("cancels MCP discovery if a legacy SSE server opens without announcing its endpoint", async () => {
  const controller = new AbortController();
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
    setTimeout(() => controller.abort(), 30);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("SSE fixture server did not bind a port.");
  const mcp = new McpTools();
  try {
    expect(await mcp.discover([{
      type: "sse", name: "hanging-sse", url: `http://127.0.0.1:${address.port}/sse`, headers: [],
    }], process.cwd(), controller.signal)).toEqual([]);
  } finally {
    await mcp.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});
