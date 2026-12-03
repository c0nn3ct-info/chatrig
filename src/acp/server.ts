import crypto from "node:crypto";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { AgentSession, type PermissionDecision } from "../agent/session.js";
import { probeCdpEndpoint, readSavedBrowserState } from "../browser/broker.js";
import {
  getCdpUrlOverride,
  getDefaultModelId,
  isMockBackendEnabled,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
} from "../config.js";
import { AuthRequiredError, VerificationRequiredError } from "../errors.js";
import { BrowserQwenBackend, readCachedModelsSync } from "../qwen/browser-backend.js";
import {
  IMAGE_MODELS,
  MockQwenBackend,
  type QwenBackend,
  type QwenChatSummary,
  type QwenCompletionFile,
} from "../qwen/protocol.js";

const VALID_MODES: AgentPermissionMode[] = [
  "full-access",
  "auto-accept-edits",
  "approval-required",
  "plan",
];

const VALID_THINKING: ThinkingSetting[] = ["enabled", "auto", "disabled"];

interface AcpSessionRecord {
  session: AgentSession;
  models: QwenModelInfo[];
  chats: QwenChatSummary[];
  activeAbort?: AbortController;
  notifyChain: Promise<void>;
}

function redirectConsoleToStderr(): void {
  const writeErr = (...args: unknown[]) => {
    const line = args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ");
    process.stderr.write(`${line}\n`);
  };
  console.log = writeErr;
  console.info = writeErr;
  console.warn = writeErr;
  console.debug = writeErr;
}

function mergeCurrentModel(models: QwenModelInfo[], currentModel: string): QwenModelInfo[] {
  if (models.some((m) => m.id === currentModel)) {
    return models;
  }
  return [
    {
      id: currentModel,
      name: currentModel,
      supportsThinking: true,
      supportsVision: false,
      supportsSearch: true,
    },
    ...models,
  ];
}

function buildConfigOptions(
  session: AgentSession,
  models: QwenModelInfo[],
  chats: QwenChatSummary[],
): acp.SessionConfigOption[] {
  const chatModels = models.filter(
    (m) => !m.chatTypes || m.chatTypes.length === 0 || m.chatTypes.includes("t2t"),
  );
  const modelList = mergeCurrentModel(chatModels, session.model);
  const chatOptions: Array<{ value: string; name: string; description: string | null }> = [
    { value: "", name: "New chat", description: "Start a fresh chat.qwen.ai conversation" },
  ];
  const listed = chats.slice(0, 15);
  if (session.chatId && !listed.some((c) => c.id === session.chatId)) {
    listed.unshift({
      id: session.chatId,
      title: `Current chat (${session.chatId.slice(0, 8)}…)`,
      chatType: session.chatType,
    });
  }
  for (const c of listed) {
    const title = c.title.length > 60 ? `${c.title.slice(0, 57)}…` : c.title;
    const updated = c.updatedAt
      ? new Date(c.updatedAt * 1000).toISOString().slice(0, 10)
      : undefined;
    chatOptions.push({
      value: c.id,
      name: title,
      description: [c.chatType, updated].filter(Boolean).join(" · "),
    });
  }
  return [
    {
      id: "model",
      name: "Model",
      description: "Qwen Web model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: modelList.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description ?? null,
      })),
    },
    {
      id: "image_model",
      name: "Image model",
      description: "Qwen Web image model used by generate_image and image chats",
      category: "model_config",
      type: "select",
      currentValue: session.imageModel,
      options: IMAGE_MODELS.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
    },
    {
      id: "chat",
      name: "Chat",
      description: "Continue an existing chat.qwen.ai conversation or start a new one",
      category: "model_config",
      type: "select",
      currentValue: session.chatId ?? "",
      options: chatOptions,
    },
    {
      id: "thinking",
      name: "Thinking",
      description: "Reasoning mode sent to chat.qwen.ai",
      category: "thought_level",
      type: "select",
      currentValue: session.thinking,
      options: [
        { value: "enabled", name: "Thinking", description: "Always enable thinking" },
        { value: "auto", name: "Auto", description: "Let Qwen choose automatically" },
        { value: "disabled", name: "Fast", description: "Disable thinking for faster replies" },
      ],
    },
    {
      id: "search",
      name: "Web Search",
      description: "Allow Qwen Web auto search",
      category: "model_config",
      type: "select",
      currentValue: session.autoSearch ? "on" : "off",
      options: [
        { value: "off", name: "Off", description: "Disable web auto_search" },
        { value: "on", name: "On", description: "Enable web auto_search" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      description: "Tool approval mode",
      category: "mode",
      type: "select",
      currentValue: session.mode,
      options: [
        { value: "full-access", name: "Full Access", description: "Auto-approve all local tools" },
        {
          value: "auto-accept-edits",
          name: "Auto Accept Edits",
          description: "Auto-approve file edits; ask for shell commands",
        },
        {
          value: "approval-required",
          name: "Approval Required",
          description: "Ask before editing files or running shell commands",
        },
        { value: "plan", name: "Plan", description: "Read-only inspection and planning" },
      ],
    },
  ];
}

function buildSessionModeState(currentMode: AgentPermissionMode): acp.SessionModeState {
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: "full-access", name: "Full Access", description: "Auto-approve all local tools" },
      {
        id: "auto-accept-edits",
        name: "Auto Accept Edits",
        description: "Auto-approve file edits; ask for shell commands",
      },
      {
        id: "approval-required",
        name: "Approval Required",
        description: "Ask before editing files or running shell commands",
      },
      { id: "plan", name: "Plan", description: "Read-only inspection and planning" },
    ],
  };
}

function promptBlocksToText(blocks: acp.ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "resource") {
      const res = block.resource;
      if ("text" in res && typeof res.text === "string") {
        parts.push(`[Resource: ${res.uri}]\n${res.text}`);
      } else {
        parts.push(`[Binary resource: ${res.uri}]`);
      }
    } else if (block.type === "resource_link") {
      parts.push(`[Resource Link: ${block.name} (${block.uri})]`);
    } else if (block.type === "image") {
      parts.push(`[Attached image: ${block.mimeType}]`);
    } else {
      parts.push(`[Attached ${block.type} content omitted]`);
    }
  }
  return parts.join("\n\n");
}

async function uploadPromptImages(
  backend: QwenBackend,
  blocks: acp.ContentBlock[],
): Promise<{ files: QwenCompletionFile[]; notes: string[] }> {
  const files: QwenCompletionFile[] = [];
  const notes: string[] = [];
  if (!backend.uploadFile) return { files, notes };
  let idx = 0;
  for (const block of blocks) {
    if (block.type !== "image") continue;
    idx += 1;
    const mime = block.mimeType || "image/png";
    const name = `attachment-${idx}.${mime.split("/")[1]?.replace("jpeg", "jpg") ?? "png"}`;
    try {
      const uploaded = await backend.uploadFile({
        name,
        mime,
        data: Buffer.from(block.data, "base64"),
      });
      files.push({
        type: "image",
        name: uploaded.name,
        file_type: uploaded.fileType,
        showType: "image",
        file_class: "vision",
        status: "uploaded",
        url: uploaded.url,
        id: uploaded.id,
        size: uploaded.size,
      });
    } catch (err) {
      notes.push(`[Attached image ${name} upload failed: ${(err as Error).message}]`);
    }
  }
  return { files, notes };
}

function queueSessionUpdate(
  record: AcpSessionRecord,
  client: acp.AgentContext,
  update: acp.SessionUpdate,
): void {
  record.notifyChain = record.notifyChain
    .then(() =>
      client.notify(acp.methods.client.session.update, {
        sessionId: record.session.id,
        update,
      }),
    )
    .catch((err) => {
      process.stderr.write(`[qwen-web acp] Failed to send session/update: ${String(err)}\n`);
    });
}

async function maybeRefreshModelsInBackground(
  record: AcpSessionRecord,
  backend: QwenBackend,
  client: acp.AgentContext,
): Promise<void> {
  if (backend.kind === "browser") {
    const cdpOverride = getCdpUrlOverride();
    const state = readSavedBrowserState();
    const target = cdpOverride ?? state?.cdpUrl;
    if (!target) return;
    const alive = await probeCdpEndpoint(target, 1000);
    if (!alive) return;

    try {
      const live = await backend.listModels(false);
      const prevIds = record.models.map((m) => m.id).join(",");
      const nextIds = live.map((m) => m.id).join(",");
      if (live.length > 0 && prevIds !== nextIds) {
        record.models = live;
        queueSessionUpdate(record, client, {
          sessionUpdate: "config_option_update",
          configOptions: buildConfigOptions(record.session, record.models, record.chats),
        });
      }
    } catch {
      // Non-fatal background refresh failure
    }
  }

  if (backend.listChats) {
    try {
      const chats = await backend.listChats();
      const prevIds = record.chats.map((c) => c.id).join(",");
      const nextIds = chats.map((c) => c.id).join(",");
      const currentMissing = Boolean(
        record.session.chatId && !chats.some((c) => c.id === record.session.chatId),
      );
      if (nextIds !== prevIds || currentMissing) {
        record.chats = chats;
        queueSessionUpdate(record, client, {
          sessionUpdate: "config_option_update",
          configOptions: buildConfigOptions(record.session, record.models, record.chats),
        });
      }
    } catch {
      // Non-fatal background chat list refresh failure
    }
  }
}

export function createAcpAgentApp(opts: {
  backend: QwenBackend;
  defaultModel?: string;
}): acp.AgentApp {
  const { backend } = opts;
  const defaultModel = opts.defaultModel ?? getDefaultModelId();
  const sessions = new Map<string, AcpSessionRecord>();

  return acp
    .agent({ name: "qwen-web" })
    .onRequest(acp.methods.agent.initialize, async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: {
          embeddedContext: true,
        },
      },
      agentInfo: {
        name: "qwen-web",
        title: "Qwen Web Browser Harness",
        version: "0.1.0",
      },
    }))
    .onRequest(acp.methods.agent.session.new, async ({ params, client }) => {
      const models =
        backend.kind === "mock"
          ? await backend.listModels(false)
          : readCachedModelsSync().models;

      const selectedModel = models.some((m) => m.id === defaultModel)
        ? defaultModel
        : (models[0]?.id ?? defaultModel);

      const sessionId = `qwen_${crypto.randomUUID().slice(0, 12)}`;
      const session = new AgentSession({
        id: sessionId,
        cwd: params.cwd || process.cwd(),
        backend,
        model: selectedModel,
        thinking: "enabled",
        autoSearch: false,
        mode: "full-access",
      });

      const record: AcpSessionRecord = {
        session,
        models,
        chats: [],
        notifyChain: Promise.resolve(),
      };
      sessions.set(sessionId, record);

      void maybeRefreshModelsInBackground(record, backend, client);

      return {
        sessionId,
        modes: buildSessionModeState(session.mode),
        configOptions: buildConfigOptions(session, models, record.chats),
      };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async ({ params, client }) => {
      const record = sessions.get(params.sessionId);
      if (!record) {
        throw acp.RequestError.sessionNotFound(params.sessionId);
      }

      if (
        typeof params.value !== "string" ||
        (!params.value.trim() && params.configId !== "chat")
      ) {
        throw acp.RequestError.invalidParams(
          { configId: params.configId },
          "Expected a non-empty string value.",
        );
      }
      const val = params.value.trim();

      switch (params.configId) {
        case "model": {
          record.session.model = val;
          record.models = mergeCurrentModel(record.models, val);
          break;
        }
        case "image_model": {
          if (!IMAGE_MODELS.some((m) => m.id === val)) {
            throw acp.RequestError.invalidParams(
              { configId: params.configId, value: val },
              `Invalid image model '${val}'. Expected one of: ${IMAGE_MODELS.map((m) => m.id).join(", ")}`,
            );
          }
          record.session.imageModel = val;
          break;
        }
        case "thinking": {
          if (!VALID_THINKING.includes(val as ThinkingSetting)) {
            throw acp.RequestError.invalidParams(
              { configId: params.configId, value: val },
              `Invalid thinking value '${val}'. Expected one of: ${VALID_THINKING.join(", ")}`,
            );
          }
          record.session.thinking = val as ThinkingSetting;
          break;
        }
        case "search": {
          if (val !== "on" && val !== "off") {
            throw acp.RequestError.invalidParams(
              { configId: params.configId, value: val },
              "Invalid search value. Expected 'on' or 'off'.",
            );
          }
          record.session.autoSearch = val === "on";
          break;
        }
        case "chat": {
          if (val === "" || val === "new") {
            record.session.resetConversation();
            break;
          }
          try {
            const history = await record.session.attachChat(val);
            if (!record.chats.some((c) => c.id === history.chatId)) {
              record.chats = [
                {
                  id: history.chatId,
                  title: history.title,
                  chatType: history.chatType,
                },
                ...record.chats,
              ];
            }
            record.models = mergeCurrentModel(record.models, record.session.model);
          } catch (err) {
            throw acp.RequestError.internalError(
              { configId: params.configId, value: val },
              `Failed to resume chat: ${(err as Error).message}`,
            );
          }
          break;
        }
        case "mode": {
          if (!VALID_MODES.includes(val as AgentPermissionMode)) {
            throw acp.RequestError.invalidParams(
              { configId: params.configId, value: val },
              `Invalid mode '${val}'. Expected one of: ${VALID_MODES.join(", ")}`,
            );
          }
          record.session.mode = val as AgentPermissionMode;
          queueSessionUpdate(record, client, {
            sessionUpdate: "current_mode_update",
            currentModeId: record.session.mode,
          });
          break;
        }
        default:
          throw acp.RequestError.invalidParams(
            { configId: params.configId },
            `Unknown config option '${params.configId}'.`,
          );
      }

      const configOptions = buildConfigOptions(record.session, record.models, record.chats);
      queueSessionUpdate(record, client, {
        sessionUpdate: "config_option_update",
        configOptions,
      });
      await record.notifyChain;
      return { configOptions };
    })
    .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
      const record = sessions.get(params.sessionId);
      if (!record) {
        throw acp.RequestError.sessionNotFound(params.sessionId);
      }
      if (!VALID_MODES.includes(params.modeId as AgentPermissionMode)) {
        throw acp.RequestError.invalidParams(
          { modeId: params.modeId },
          `Invalid modeId '${params.modeId}'.`,
        );
      }
      record.session.mode = params.modeId as AgentPermissionMode;
      queueSessionUpdate(record, client, {
        sessionUpdate: "current_mode_update",
        currentModeId: record.session.mode,
      });
      queueSessionUpdate(record, client, {
        sessionUpdate: "config_option_update",
        configOptions: buildConfigOptions(record.session, record.models, record.chats),
      });
      await record.notifyChain;
      return {};
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
      const record = sessions.get(params.sessionId);
      if (!record) {
        throw acp.RequestError.sessionNotFound(params.sessionId);
      }

      const ac = new AbortController();
      record.activeAbort = ac;
      const onReqAbort = () => ac.abort();
      if (signal.aborted) ac.abort();
      else signal.addEventListener("abort", onReqAbort, { once: true });

      const { files, notes } = await uploadPromptImages(record.session.backend, params.prompt);
      const userText = [promptBlocksToText(params.prompt), ...notes].filter(Boolean).join("\n\n");

      try {
        const result = await record.session.runTurn(
          userText,
          {
            onThoughtDelta: (delta) => {
              queueSessionUpdate(record, client, {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: delta },
              });
            },
            onTextDelta: (delta) => {
              queueSessionUpdate(record, client, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: delta },
              });
            },
            onToolStart: (ev) => {
              queueSessionUpdate(record, client, {
                sessionUpdate: "tool_call",
                toolCallId: ev.toolCallId,
                title: ev.title,
                name: ev.name,
                kind: ev.kind,
                status: "pending",
                rawInput: ev.rawInput,
                locations: ev.locations?.map((loc) => ({
                  path: loc.path,
                  line: loc.line ?? null,
                })),
              });
            },
            onToolUpdate: (ev) => {
              queueSessionUpdate(record, client, {
                sessionUpdate: "tool_call_update",
                toolCallId: ev.toolCallId,
                status: ev.status,
                content: ev.output
                  ? [
                      {
                        type: "content",
                        content: { type: "text", text: ev.output },
                      },
                    ]
                  : undefined,
                rawOutput: ev.rawOutput,
                locations: ev.locations?.map((loc) => ({
                  path: loc.path,
                  line: loc.line ?? null,
                })),
              });
            },
            requestPermission: async (ev): Promise<PermissionDecision> => {
              // Ensure tool_call notification lands before permission prompt
              await record.notifyChain;
              const permReq: acp.RequestPermissionRequest = {
                sessionId: record.session.id,
                toolCall: {
                  toolCallId: ev.toolCallId,
                  title: ev.title,
                  name: ev.name,
                  kind: ev.kind,
                  rawInput: ev.rawInput,
                  locations: ev.locations?.map((loc) => ({
                    path: loc.path,
                    line: loc.line ?? null,
                  })),
                },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
                  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
                ],
              };
              const resp = await client.request<
                acp.RequestPermissionResponse,
                acp.RequestPermissionRequest
              >(
                acp.CLIENT_METHODS.session_request_permission,
                permReq,
                { cancellationSignal: ac.signal, stopWaitingOnCancel: true },
              );

              if (resp.outcome.outcome === "cancelled") {
                return "reject_once";
              }
              const optId = resp.outcome.optionId;
              if (
                optId === "allow_once" ||
                optId === "allow_always" ||
                optId === "reject_once" ||
                optId === "reject_always"
              ) {
                return optId;
              }
              return "reject_once";
            },
          },
          ac.signal,
          { files: files.length > 0 ? files : undefined },
        );

        if (result.images && result.images.length > 0) {
          queueSessionUpdate(record, client, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `\n\n${result.images.map((url) => `![generated image](${url})`).join("\n")}\n`,
            },
          });
        }

        void maybeRefreshModelsInBackground(record, backend, client);

        await record.notifyChain;

        if (result.stopReason === "cancelled") {
          return { stopReason: "cancelled" as const };
        }
        if (result.stopReason === "max_steps") {
          return { stopReason: "max_turn_requests" as const };
        }
        return { stopReason: "end_turn" as const };
      } catch (err) {
        if (err instanceof AuthRequiredError || err instanceof VerificationRequiredError) {
          queueSessionUpdate(record, client, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `\n\n**Qwen Web Login / Verification Required**\n\n${err.message}\n\nRun \`qwen-web login\` in your terminal (or complete sign-in/verification directly in the Chrome window), then retry your message.\n`,
            },
          });
          await record.notifyChain;
          return { stopReason: "end_turn" as const };
        }

        if (ac.signal.aborted) {
          await record.notifyChain;
          return { stopReason: "cancelled" as const };
        }

        throw acp.RequestError.internalError(undefined, (err as Error).message);
      } finally {
        signal.removeEventListener("abort", onReqAbort);
        if (record.activeAbort === ac) {
          record.activeAbort = undefined;
        }
      }
    })
    .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
      const record = sessions.get(params.sessionId);
      record?.activeAbort?.abort();
    });
}

export async function runAcpServer(opts?: {
  cdpUrl?: string;
  headless?: boolean;
  defaultModel?: string;
}): Promise<void> {
  redirectConsoleToStderr();

  const backend: QwenBackend = isMockBackendEnabled()
    ? new MockQwenBackend()
    : new BrowserQwenBackend({ cdpUrl: opts?.cdpUrl, headless: opts?.headless });

  const app = createAcpAgentApp({ backend, defaultModel: opts?.defaultModel });

  const stdoutWeb = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const stdinWeb = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(stdoutWeb, stdinWeb);

  const connection = app.connect(stream);
  await connection.closed;
  await backend.close?.();
}
