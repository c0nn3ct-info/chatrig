import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { ExternalTool } from "../agent/tools.js";

const envEntry = z.object({ name: z.string(), value: z.string() });
const serverConfig = z.array(z.union([
  z.object({
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(envEntry).default([]),
  }),
  z.object({
    name: z.string().min(1),
    type: z.enum(["http", "sse"]),
    url: z.string().url(),
    headers: z.array(envEntry).default([]),
  }),
]));

export function readMcpConfig(file?: string): McpServer[] {
  if (!file) return [];
  const config: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
  return serverConfig.parse(config) as McpServer[];
}

function connectTransport(server: McpServer, cwd: string) {
  if ("command" in server) {
    const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
    return new StdioClientTransport({ command: server.command, args: server.args, cwd, env, stderr: "ignore" });
  }
  const url = new URL(server.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MCP HTTP transports require an HTTP(S) URL.");
  }
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const options = { requestInit: { headers } };
  return server.type === "sse"
    ? new SSEClientTransport(url, options)
    : new StreamableHTTPClientTransport(url, options);
}

export class McpTools {
  private readonly clients = new Map<Client, string | undefined>();

  async discover(servers: McpServer[], cwd: string, signal?: AbortSignal, owner?: string): Promise<ExternalTool[]> {
    const names = new Set<string>();
    const configured = servers.filter((server) => {
      if (names.has(server.name)) return false;
      names.add(server.name);
      return true;
    });
    const lists = await Promise.all(configured.map((server) => this.discoverServer(server, cwd, signal, owner)));
    const tools = new Map<string, ExternalTool>();
    for (const tool of lists.flat()) {
      if (tools.has(tool.name)) {
        throw new Error(`Duplicate model-visible MCP tool name: ${tool.name}`);
      }
      tools.set(tool.name, tool);
    }
    return [...tools.values()];
  }

  private async discoverServer(server: McpServer, cwd: string, signal?: AbortSignal, owner?: string): Promise<ExternalTool[]> {
    const client = new Client({ name: "qwen-web", version: "0.1.0" });
    this.clients.set(client, owner);
    try {
      const transport = connectTransport(server, cwd);
      const discoverySignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000);
      discoverySignal.throwIfAborted();
      let cancelConnect = () => {};
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelConnect = () => reject(discoverySignal.reason);
      });
      discoverySignal.addEventListener("abort", cancelConnect, { once: true });
      try {
        // Legacy SSE can remain pending during the transport handshake.
        await Promise.race([client.connect(transport, { signal: discoverySignal }), cancelled]);
        if (!client.getServerCapabilities()?.tools) return [];
        const tools: ExternalTool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools({ cursor }, { signal: discoverySignal });
          for (const tool of page.tools) {
            const identifier = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
            tools.push({
              name: `mcp__${identifier(server.name)}__${identifier(tool.name)}`,
              title: `${server.name}: ${tool.title ?? tool.name}`,
              description: tool.description ?? `Call ${tool.name} on the ${server.name} MCP server.`,
              parameters: tool.inputSchema,
              kind: "execute",
              execute: async (args, callSignal) => {
                try {
                  const result = await client.callTool(
                    { name: tool.name, arguments: args },
                    undefined,
                    { signal: callSignal, timeout: 300_000 },
                  );
                  const blocks = Array.isArray(result.content) ? result.content : [];
                  const text = blocks.flatMap((block) => {
                    if (block.type === "text") return [block.text];
                    if (block.type === "resource_link") return [`${block.name}: ${block.uri}`];
                    if (block.type === "resource" && "text" in block.resource) return [block.resource.text];
                    return [`[${block.type} result]`];
                  }).join("\n");
                  const output = result.structuredContent ? JSON.stringify(result.structuredContent) : text;
                  return {
                    ok: result.isError !== true,
                    output: output.length > 40_000 ? `${output.slice(0, 40_000)}\n[MCP output truncated]` : output,
                  };
                } catch (err) {
                  return { ok: false, output: callSignal?.aborted ? "MCP tool cancelled." : `MCP tool failed: ${(err as Error).message}` };
                }
              },
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      } finally {
        discoverySignal.removeEventListener("abort", cancelConnect);
      }
    } catch {
      this.clients.delete(client);
      await client.close().catch(() => {});
      if (!signal?.aborted) process.stderr.write(`[qwen-web] MCP server '${server.name}' is unavailable.\n`);
      return [];
    }
  }

  async close(owner?: string): Promise<void> {
    const clients = [...this.clients].filter(([, scope]) => owner === undefined || scope === owner).map(([client]) => client);
    for (const client of clients) this.clients.delete(client);
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}
