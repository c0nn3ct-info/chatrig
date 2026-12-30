import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/agent/session.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import {
  MockQwenBackend,
  parseChatHistoryResponse,
  QwenSseAccumulator,
} from "../src/qwen/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-resume-img-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Shape captured live from GET /api/v2/chats/{id} (t2t chat with a tool loop).
const T2T_HISTORY_PAYLOAD = {
  success: true,
  data: {
    id: "chat-t2t",
    title: "Read note.txt",
    chat_type: "t2t",
    models: ["qwen4-max"],
    chat: {
      models: ["qwen4-max"],
      history: {
        currentId: "resp-2",
        currentResponseIds: ["resp-2"],
        messages: {
          "user-1": {
            id: "user-1",
            role: "user",
            content: "# System Instructions (Coding Agent Harness)\nRead note.txt",
            models: ["qwen4-max"],
            parentId: null,
            childrenIds: ["resp-1"],
            timestamp: 1796302172,
            extra: { meta: { subChatType: "t2t" } },
          },
          "resp-1": {
            id: "resp-1",
            role: "assistant",
            model: "qwen4-max",
            parentId: "user-1",
            childrenIds: ["user-2"],
            content_list: [
              {
                content: '<local_tool_call>\n{"name":"read_file","arguments":{"path":"note.txt"}}\n</local_tool_call>',
                phase: "answer",
                status: "finished",
                response_id: "resp-1",
              },
            ],
          },
          "user-2": {
            id: "user-2",
            role: "user",
            content: "<local_tool_response>\n{\"ok\":true,\"output\":\"80916\"}\n</local_tool_response>",
            models: ["qwen4-max"],
            parentId: "resp-1",
            childrenIds: ["resp-2"],
            timestamp: 1796302177,
          },
          "resp-2": {
            id: "resp-2",
            role: "assistant",
            model: "qwen4-max",
            parentId: "user-2",
            childrenIds: [],
            content_list: [{ content: "80916", phase: "answer", status: "finished" }],
          },
          "branch-other": {
            id: "branch-other",
            role: "assistant",
            model: "qwen4-max",
            parentId: "user-1",
            childrenIds: [],
            content_list: [{ content: "regenerated alternative", phase: "answer" }],
          },
        },
      },
    },
  },
};

// Shape captured live from a t2i chat history (image URL in content_list + extra.tool_result).
const T2I_HISTORY_PAYLOAD = {
  success: true,
  data: {
    id: "chat-t2i",
    title: "New chat",
    chat_type: "t2i",
    models: ["qwen3.7-plus"],
    chat: {
      history: {
        currentId: "img-resp-1",
        currentResponseIds: ["img-resp-1"],
        messages: {
          "img-user-1": {
            id: "img-user-1",
            role: "user",
            content: "red circle on white background",
            models: ["qwen3.7-plus"],
            parentId: null,
            childrenIds: ["img-resp-1"],
            extra: { meta: { subChatType: "t2i", size: "3:4", model: "qwen-image-3.0-pro" } },
          },
          "img-resp-1": {
            id: "img-resp-1",
            role: "assistant",
            model: "qwen3.7-plus",
            parentId: "img-user-1",
            childrenIds: [],
            content: "https://cdn.qwenlm.ai/output/u/t2i/img-resp-1/tsk_abc.png?key=token",
            content_list: [
              {
                content: "https://cdn.qwenlm.ai/output/u/t2i/img-resp-1/tsk_abc.png?key=token",
                phase: "image_gen",
                status: "finished",
                extra: {
                  tool_result: {
                    record_id: "tsk_abc",
                    status: "finish",
                    resource_infos: [
                      {
                        type: "generate_image",
                        image: "https://cdn.qwenlm.ai/output/u/t2i/img-resp-1/tsk_abc.png?key=token",
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      },
    },
  },
};

describe("parseChatHistoryResponse", () => {
  it("walks the current branch in order and skips regenerated side branches", () => {
    const hist = parseChatHistoryResponse(T2T_HISTORY_PAYLOAD, "chat-t2t");
    expect(hist.chatId).toBe("chat-t2t");
    expect(hist.chatType).toBe("t2t");
    expect(hist.models).toEqual(["qwen4-max"]);
    expect(hist.currentResponseIds).toEqual(["resp-2"]);
    expect(hist.messages.map((m) => m.id)).toEqual(["user-1", "resp-1", "user-2", "resp-2"]);
    expect(hist.messages[1].content).toContain("read_file");
    expect(hist.messages[3].content).toBe("80916");
    expect(hist.messages.map((m) => m.id)).not.toContain("branch-other");
  });

  it("extracts image URLs and t2i meta from image chats", () => {
    const hist = parseChatHistoryResponse(T2I_HISTORY_PAYLOAD, "chat-t2i");
    expect(hist.chatType).toBe("t2i");
    expect(hist.messages[0].extraMeta).toMatchObject({ size: "3:4", model: "qwen-image-3.0-pro" });
    expect(hist.messages[1].images).toEqual([
      "https://cdn.qwenlm.ai/output/u/t2i/img-resp-1/tsk_abc.png?key=token",
    ]);
  });
});

describe("QwenSseAccumulator image_gen phase", () => {
  it("ignores the server's internal generate_image function_call in image mode", () => {
    const acc = new QwenSseAccumulator("c-img");
    acc.imageMode = true;
    const lines = [
      'data: {"response.created":{"chat_id":"c-img","response_id":"r-img"}}',
      'data: {"choices":[{"delta":{"phase":"answer","status":"typing","content":"","function_call":{"name":"generate_image","arguments":"{\\"prompt\\":\\"red circle\\"}"}}}],"response_id":"r-img"}',
      'data: {"choices":[{"delta":{"phase":"image_gen","status":"finished","content":"https://cdn.qwenlm.ai/x.png"}}],"response_id":"r-img"}',
      'data: {"choices":[{"delta":{"phase":"answer","status":"finished","content":""}}],"response_id":"r-img"}',
      "data: [DONE]",
    ];
    for (const line of lines) {
      acc.feedLine(line);
    }
    const res = acc.result();
    expect(res.functionCalls).toBeUndefined();
    expect(res.answer).not.toContain("local_tool_call");
    expect(res.images).toEqual(["https://cdn.qwenlm.ai/x.png"]);
  });

  it("skips ref_image inputs and keeps only generated outputs in image_edit streams", () => {
    const acc = new QwenSseAccumulator("c-edit");
    acc.imageMode = true;
    const lines = [
      'data: {"response.created":{"chat_id":"c-edit","response_id":"r-edit"}}',
      'data: {"choices":[{"delta":{"phase":"image_gen","status":"finished","content":"https://cdn.qwenlm.ai/output/u/image_edit/r-edit/out.png?key=k","extra":{"tool_result":{"resource_infos":[{"type":"ref_image","image":"https://cdn.qwenlm.ai/u/in.png?key=k"},{"type":"generate_image","image":"https://cdn.qwenlm.ai/output/u/image_edit/r-edit/out.png?key=k"}]}}}}],"response_id":"r-edit"}',
      'data: {"choices":[{"delta":{"phase":"answer","status":"finished","content":""}}],"response_id":"r-edit"}',
      "data: [DONE]",
    ];
    for (const line of lines) acc.feedLine(line);
    expect(acc.result().images).toEqual(["https://cdn.qwenlm.ai/output/u/image_edit/r-edit/out.png?key=k"]);
  });

  it("collects incrementally streamed image URLs and tool_result resources", () => {
    const acc = new QwenSseAccumulator("c-img");
    const lines = [
      'data: {"response.created":{"chat_id":"c-img","response_id":"r-img"}}',
      'data: {"choices":[{"delta":{"phase":"image_gen","status":"typing","content":"https://cdn.qwenlm.ai/output/"}}],"response_id":"r-img"}',
      'data: {"choices":[{"delta":{"phase":"image_gen","status":"typing","content":"u/t2i/r-img/tsk_x.png?key=abc"}}],"response_id":"r-img"}',
      'data: {"choices":[{"delta":{"phase":"image_gen","status":"finished","content":"","extra":{"tool_result":{"resource_infos":[{"type":"generate_image","image":"https://cdn.qwenlm.ai/output/u/t2i/r-img/tsk_x.png?key=abc"}]}}}}],"response_id":"r-img"}',
      'data: {"choices":[{"delta":{"phase":"answer","status":"finished","content":""}}],"response_id":"r-img"}',
      "data: [DONE]",
    ];
    const visible: string[] = [];
    for (const line of lines) {
      acc.feedLine(line, { onTextDelta: (d) => visible.push(d) });
    }
    const res = acc.result();
    expect(res.images).toEqual(["https://cdn.qwenlm.ai/output/u/t2i/r-img/tsk_x.png?key=abc"]);
    expect(visible.join("")).toBe("");
    expect(res.answer).toBe("");
  });
});

describe("AgentSession.attachChat (resume)", () => {
  it("continues an existing mock chat with the correct parentId and adopted model", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const session = new AgentSession({ cwd, backend, model: "qwen3.8-max" });

    const hist = await session.attachChat("mock-existing-chat");
    expect(hist.title).toBe("Existing mock chat");
    expect(session.model).toBe("qwen3.7-plus");
    expect(session.chatId).toBe("mock-existing-chat");
    expect(session.lastResponseId).toBe("mock-resp-existing");

    const res = await session.runTurn("continue please");
    expect(res.stopReason).toBe("end_turn");
    expect(res.chatId).toBe("mock-existing-chat");

    const history = await backend.getChatHistory!("mock-existing-chat");
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.parentId).toBe("mock-resp-existing");
    // Preamble was not present in the existing chat, so it is injected once on resume.
    expect(lastUser.content).toContain("# System Instructions (Coding Agent Harness)");
    expect(lastUser.content).toContain("continue please");
  });

  it("detects an already-initialized harness preamble and does not duplicate it", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const chatId = await backend.createChat("qwen3.7-plus");
    await backend.streamTurn(
      {
        chatId,
        parentId: null,
        model: "qwen3.7-plus",
        content: "# System Instructions (Coding Agent Harness)\nfirst task",
        thinking: "enabled",
        autoSearch: false,
      },
      {},
    );

    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus" });
    await session.attachChat(chatId);
    await session.runTurn("second task");

    const history = await backend.getChatHistory!(chatId);
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.content).toBe("second task");
  });
});

describe("agent self-call tools", () => {
  it("generate_image creates a t2i chat, downloads and saves the image locally", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const res = await executeBuiltinTool(
      "generate_image",
      { prompt: "red circle", size: "3:4" },
      cwd,
      undefined,
      { backend, model: "qwen3.7-plus" },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("qwen-image-3.0");
    expect(res.output).toContain("size 3:4");
    expect(res.output).toContain("https://chat.qwen.ai/c/mock-chat-1");

    const saved = res.locations?.[0]?.path;
    expect(saved).toBeTruthy();
    expect(fs.existsSync(saved!)).toBe(true);
    expect(fs.statSync(saved!).size).toBeGreaterThan(0);
    expect(res.output).toContain(saved!);

    const chats = await backend.listChats!();
    const t2iChat = chats.find((c) => c.id === "mock-chat-1");
    expect(t2iChat?.chatType).toBe("t2i");
  });

  it("generate_image reuses the session chat instead of creating a new one", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const chatId = await backend.createChat("qwen3.7-plus", "t2t");
    await backend.streamTurn(
      {
        chatId,
        parentId: null,
        model: "qwen3.7-plus",
        content: "hello",
        thinking: "disabled",
        autoSearch: false,
      },
      {},
    );
    const historyBefore = await backend.getChatHistory!(chatId);
    const parent = historyBefore.currentResponseIds[0];

    const advanced: string[] = [];
    const res = await executeBuiltinTool(
      "generate_image",
      { prompt: "red circle", model: "qwen-image-3.0-pro", size: "auto" },
      cwd,
      undefined,
      {
        backend,
        model: "qwen3.7-plus",
        chatId,
        parentId: parent,
        onWebTurn: (rid) => advanced.push(rid!),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain(`https://chat.qwen.ai/c/${chatId}`);
    expect(res.output).toContain("qwen-image-3.0-pro");
    expect(advanced).toHaveLength(1);

    const chats = await backend.listChats!();
    expect(chats.map((c) => c.id)).toEqual(["mock-existing-chat", chatId]);
    const history = await backend.getChatHistory!(chatId);
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.parentId).toBe(parent);
    expect(lastUser.extraMeta).toMatchObject({ subChatType: "t2i", model: "qwen-image-3.0-pro", size: "auto" });
  });

  it("generate_image uploads input images and switches to image_edit with origin size", async () => {
    const cwd = makeTempDir();
    const inputPath = path.join(cwd, "in.png");
    fs.writeFileSync(inputPath, Buffer.from("fake-png-bytes"));
    const backend = new MockQwenBackend();
    const chatId = await backend.createChat("qwen3.7-plus", "t2t");

    const res = await executeBuiltinTool(
      "generate_image",
      { prompt: "add a yellow border", images: ["in.png"] },
      cwd,
      undefined,
      { backend, model: "qwen3.7-plus", chatId, parentId: null },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("Edited 1 image(s)");
    expect(res.output).toContain("1 input image(s)");
    expect(res.output).toContain("size origin");

    const history = await backend.getChatHistory!(chatId);
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.extraMeta).toMatchObject({ subChatType: "image_edit", size: "origin" });
    const chats = await backend.listChats!();
    expect(chats.map((c) => c.id)).toEqual(["mock-existing-chat", chatId]);
  });

  it("generate_image rejects missing input image paths", async () => {
    const backend = new MockQwenBackend();
    const res = await executeBuiltinTool(
      "generate_image",
      { prompt: "edit", images: ["nope.png"] },
      makeTempDir(),
      undefined,
      { backend, model: "qwen3.7-plus" },
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("Input image not found");
  });

  it("generate_image honors a custom .png path", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const res = await executeBuiltinTool(
      "generate_image",
      { prompt: "blue square", path: "art/square.png" },
      cwd,
      undefined,
      { backend, model: "qwen3.7-plus" },
    );
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(cwd, "art/square.png"))).toBe(true);
  });

  it("ask_qwen runs a separate t2t sub-chat and returns its answer", async () => {
    const backend = new MockQwenBackend();
    const res = await executeBuiltinTool(
      "ask_qwen",
      { prompt: "second opinion?", model: "qwen4-max" },
      makeTempDir(),
      undefined,
      { backend, model: "qwen3.7-plus" },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("Mock response from qwen4-max");
    expect(res.output).toContain("second opinion?");
    expect(res.output).toContain("sub-chat: https://chat.qwen.ai/c/");

    const chats = await backend.listChats!();
    expect(chats.find((c) => c.id === "mock-chat-1")?.chatType).toBe("t2t");
  });

  it("fails gracefully without a backend", async () => {
    const res = await executeBuiltinTool("generate_image", { prompt: "x" }, makeTempDir());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("requires a browser backend");
  });

  it("agent tool loop can call generate_image end-to-end", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus" });

    const originalStream = backend.streamTurn.bind(backend);
    let mainTurn = 0;
    backend.streamTurn = async (params, callbacks, signal) => {
      if (params.chatType === "t2i") {
        return originalStream(params, callbacks, signal);
      }
      mainTurn += 1;
      if (mainTurn === 1) {
        callbacks.onResponseCreated?.({ chatId: params.chatId, responseId: "r-main-1" });
        const answer =
          'Drawing now.\n<local_tool_call>\n{"name":"generate_image","arguments":{"prompt":"diagram of the agent loop"}}\n</local_tool_call>';
        callbacks.onTextDelta?.(answer);
        return { chatId: params.chatId, responseId: "r-main-1", thought: "", answer };
      }
      return originalStream(params, callbacks, signal);
    };

    const toolEvents: string[] = [];
    const res = await session.runTurn("draw the agent loop diagram", {
      onToolStart: (ev) => toolEvents.push(ev.name),
      requestPermission: async () => "allow_once",
    });

    expect(res.stopReason).toBe("end_turn");
    expect(toolEvents).toEqual(["generate_image"]);
    expect(res.steps).toBe(2);
    const files = fs.readdirSync(path.join(cwd, "qwen-images"));
    expect(files.length).toBe(1);
    expect(res.text).toContain("Completed using model");

    // The image turn landed in the session chat, and the tool follow-up parents to it.
    const chats = await backend.listChats!();
    expect(chats.map((c) => c.id)).toEqual(["mock-existing-chat", res.chatId]);
    const history = await backend.getChatHistory!(res.chatId!);
    const imageUser = history.messages.find(
      (m) => m.role === "user" && m.extraMeta?.subChatType === "t2i",
    );
    expect(imageUser).toBeTruthy();
    const imageResp = history.messages.find((m) => m.role === "assistant" && m.images?.length);
    expect(imageResp).toBeTruthy();
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.parentId).toBe(imageResp!.id);
  });
});

describe("AgentSession attached files", () => {
  it("passes uploaded files on the first turn only (vision input in t2t)", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus" });
    const uploaded = await backend.uploadFile!({
      name: "a.png",
      mime: "image/png",
      data: Buffer.from("x"),
    });
    const files = [
      {
        type: "image",
        name: uploaded.name,
        file_type: uploaded.fileType,
        showType: "image",
        file_class: "vision",
        status: "uploaded" as const,
        url: uploaded.url,
        id: uploaded.id,
        size: uploaded.size,
      },
    ];
    const res = await session.runTurn("what is on the image?", {}, undefined, { files });
    expect(res.stopReason).toBe("end_turn");
    const history = await backend.getChatHistory!(res.chatId!);
    const users = history.messages.filter((m) => m.role === "user");
    expect(users[0].files).toHaveLength(1);
    expect(users[0].files![0].url).toBe(uploaded.url);
    expect(users[0].extraMeta?.subChatType ?? "t2t").toBe("t2t");
  });

  it("switches a t2i session to image_edit with origin size when files are attached", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const chatId = await backend.createChat("qwen3.7-plus", "t2i");
    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus" });
    await session.attachChat(chatId);
    const uploaded = await backend.uploadFile!({
      name: "a.png",
      mime: "image/png",
      data: Buffer.from("x"),
    });
    const res = await session.runTurn(
      "make it blue",
      {},
      undefined,
      {
        files: [
          {
            type: "image",
            name: uploaded.name,
            file_type: uploaded.fileType,
            showType: "image",
            file_class: "vision",
            status: "uploaded",
            url: uploaded.url,
          },
        ],
      },
    );
    expect(res.images).toHaveLength(1);
    const history = await backend.getChatHistory!(chatId);
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.extraMeta).toMatchObject({ subChatType: "image_edit", size: "origin" });
    expect(lastUser.files).toHaveLength(1);
  });
});

describe("AgentSession t2i resume", () => {
  it("continues an image chat and surfaces generated images in the turn result", async () => {
    const cwd = makeTempDir();
    const backend = new MockQwenBackend();
    const chatId = await backend.createChat("qwen3.7-plus", "t2i");
    await backend.streamTurn(
      {
        chatId,
        parentId: null,
        model: "qwen3.7-plus",
        content: "red circle",
        thinking: "disabled",
        autoSearch: true,
        chatType: "t2i",
        imageModel: "qwen-image-3.0-pro",
        imageSize: "3:4",
      },
      {},
    );

    const session = new AgentSession({ cwd, backend, model: "qwen3.7-plus" });
    await session.attachChat(chatId);
    expect(session.chatType).toBe("t2i");
    expect(session.imageSize).toBe("3:4");

    const res = await session.runTurn("now make it blue");
    expect(res.stopReason).toBe("end_turn");
    expect(res.images).toHaveLength(1);
    expect(res.images![0]).toContain("https://cdn.qwenlm.ai/mock/t2i/");

    const history = await backend.getChatHistory!(chatId);
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user")!;
    expect(lastUser.content).toBe("now make it blue");
  });
});
