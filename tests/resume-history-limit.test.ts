import * as acp from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { createAcpAgentApp } from "../src/acp/server.js";
import { AgentSession } from "../src/agent/session.js";
import { MockQwenBackend, parseChatHistoryResponse } from "../src/qwen/protocol.js";

async function longChat(backend: MockQwenBackend, turns: number): Promise<string> {
  const chatId = await backend.createChat("qwen3.7-plus");
  let parentId: string | null = null;
  for (let i = 1; i <= turns; i += 1) {
    const res = await backend.streamTurn(
      { chatId, parentId, model: "qwen3.7-plus", content: `question ${i}`, thinking: "disabled", autoSearch: false },
      {},
    );
    parentId = res.responseId ?? null;
  }
  return chatId;
}

it("reads the pagination flag of a partially loaded chat", () => {
  const history = parseChatHistoryResponse({
    success: true,
    data: {
      id: "c1",
      chat: {
        history: {
          currentId: "a2",
          messages: {
            u2: { id: "u2", role: "user", content: "q2", parentId: "a1", childrenIds: ["a2"] },
            a2: { id: "a2", role: "assistant", content: "r2", parentId: "u2", childrenIds: [] },
          },
          pagination: { enabled: true, has_more_older: true },
        },
      },
    },
  }, "c1");
  expect(history.messages.map((m) => m.id)).toEqual(["u2", "a2"]);
  expect(history.hasMoreOlder).toBe(true);
});

it("resumes a long chat with only its latest messages", async () => {
  const backend = new MockQwenBackend();
  const chatId = await longChat(backend, 30);
  const session = new AgentSession({ cwd: process.cwd(), backend, model: "qwen3.7-plus" });
  const history = await session.attachChat(chatId);
  expect(history.hasMoreOlder).toBe(true);
  expect(history.messages).toHaveLength(20);
  expect(session.promptHistory().at(-1)).toContain("question 30");
  expect(session.promptHistory()).toHaveLength(10);
});

it("replays only the last 10 messages when ACP loads a long chat", async () => {
  const backend = new MockQwenBackend();
  const chatId = await longChat(backend, 30);
  const updates: acp.SessionUpdate[] = [];
  const client = acp.client({ name: "history-limit-test" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => { updates.push(params.update); });
  await client.connectWith(createAcpAgentApp({ backend }), async (agent) => {
    await agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "history-limit-test", version: "1" },
    });
    await agent.request(acp.methods.agent.session.load, { sessionId: chatId, cwd: process.cwd(), mcpServers: [] });
    await agent.request(acp.methods.agent.session.close, { sessionId: chatId });
  });
  const replayed = updates
    .filter((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk")
    .map((u) => (u as { content: { text: string } }).content.text);
  expect(replayed).toHaveLength(10);
  expect(replayed[0]).toContain("question 26");
  expect(replayed.join("\n")).not.toContain("question 25");
});

it("hides T3 context blocks in replayed user messages", async () => {
  const { visibleUserText } = await import("../src/agent/history.js");
  expect(visibleUserText("<t3_code_instructions>\n## mode\nlong text\n</t3_code_instructions>\n\nReal question")).toBe("Real question");
});

it("shows only the request inside T3 user_request wrappers", async () => {
  const { visibleUserText } = await import("../src/agent/history.js");
  const wrapped = "<user_request>\n[T3 Code: the agent in T3 thread \"x\" sent this message, not the user.]\n\nReply GAMMA\n</user_request>\n\n<runtime_info>info</runtime_info>\n\n<pull_request_linking>\nrules\n</pull_request_linking>";
  expect(visibleUserText(wrapped)).toBe("Reply GAMMA");
  expect(visibleUserText("Use <b>bold</b> here")).toBe("Use <b>bold</b> here");
});
