import * as acp from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { SessionStore } from "../src/acp/session-store.js";
import { createProject, listProjectChats, listProjects } from "../src/qwen/workspace-api.js";
import { MockQwenBackend, type QwenStreamTurnParams } from "../src/qwen/protocol.js";

function initialize(client: acp.ClientContext) {
  return client.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "t3-code", version: "test" },
  });
}

const workspace = { cwd: process.cwd(), mcpServers: [] };
const prompt = (client: acp.ClientContext, sessionId: string, text: string) =>
  client.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
const select = (client: acp.ClientContext, sessionId: string, configId: string, value: string) =>
  client.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value });

function values(config: acp.SessionConfigOption[] | null | undefined, id: string) {
  const option = config?.find((item) => item.id === id);
  return option?.type === "select"
    ? option.options.flatMap((item) => "value" in item ? [item] : item.options)
    : [];
}

it("includes ready chat and project choices in the initial response and scopes chats to the selected project", async () => {
  const backend = new MockQwenBackend();
  const projectId = await createProject(backend, { name: "Documents" });
  const projectChat = await backend.createChat("qwen3.7-plus", "t2t", projectId);
  const list = backend.listChats.bind(backend);
  backend.listChats = async (opts) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return list(opts);
  };
  await acp.client({ name: "picker" }).connectWith(createAcpAgentApp({ backend }), async (agent: acp.ClientContext) => {
    await initialize(agent);
    const opened: acp.NewSessionResponse = await agent.request(acp.methods.agent.session.new, workspace);
    const { sessionId, configOptions } = opened;
    expect(values(configOptions, "chat")).toContainEqual(expect.objectContaining({ value: "mock-existing-chat" }));
    expect(values(configOptions, "project")).toContainEqual(expect.objectContaining({ value: projectId, name: "Documents" }));

    const selected = await select(agent, sessionId, "project", projectId);
    expect(values(selected.configOptions, "chat").map(({ value }) => value)).toEqual(["", projectChat]);
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});

it("creates a clean project chat and applies a New chat choice only to its original chat", async () => {
  const backend = new MockQwenBackend();
  const inputs: QwenStreamTurnParams[] = [];
  const stream = backend.streamTurn.bind(backend);
  backend.streamTurn = (params, callbacks, signal) => {
    inputs.push(params);
    return stream(params, callbacks, signal);
  };
  const store = new SessionStore();
  const app = () => createAcpAgentApp({ backend, store });
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "picker" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });

  let sessionId: string;
  let newChoice: string;
  await client.connectWith(app(), async (agent) => {
    await initialize(agent);
    ({ sessionId } = await agent.request(acp.methods.agent.session.new, workspace));
    await prompt(agent, sessionId, "Old private context");
    await prompt(agent, sessionId, "/project-new New project");
    const projects = await listProjects(backend);
    expect(projects.map(({ name }) => name)).toEqual(["New project"]);
    expect(await listProjectChats(backend, projects[0].id)).toEqual([]);
    expect(inputs).toHaveLength(1);
    await prompt(agent, sessionId, "Clean first prompt");
    expect(inputs[1].parentId).toBeNull();
    expect(inputs[1].content).not.toContain("Old private context");
    expect((await listProjectChats(backend, projects[0].id)).map(({ id }) => id)).toEqual([inputs[1].chatId]);

    const current = updates.filter((update) => update.sessionUpdate === "config_option_update").at(-1);
    newChoice = values(current?.configOptions, "chat").find(({ name }) => name === "New chat")!.value;
    await select(agent, sessionId, "chat", newChoice);
    await prompt(agent, sessionId, "Another chat in the same project");
    expect(inputs[2].chatId).not.toBe(inputs[1].chatId);
    expect(inputs[2].parentId).toBeNull();
    expect(inputs[2].content).not.toContain("Clean first prompt");
    expect(await listProjectChats(backend, projects[0].id)).toHaveLength(2);
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
  await client.connectWith(app(), async (agent) => {
    await initialize(agent);
    await agent.request(acp.methods.agent.session.resume, { ...workspace, sessionId });
    await select(agent, sessionId, "chat", newChoice);
    await prompt(agent, sessionId, "Continue after a reconnect");
    expect(inputs[3].chatId).toBe(inputs[2].chatId);
    expect(inputs[3].parentId).not.toBeNull();
    await agent.request(acp.methods.agent.session.close, { sessionId });
  });
});
