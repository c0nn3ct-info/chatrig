import crypto from "node:crypto";
import { Readable, Writable } from "node:stream";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { AgentSession, type PermissionDecision } from "../agent/session.js";
import { isToolFollowUp } from "../agent/history.js";
import { ToolStreamFilter } from "../agent/tool-parser.js";
import { McpTools } from "./mcp.js";
import { SessionStore } from "./session-store.js";
import { executeClientTerminal } from "./terminal.js";
import { probeCdpEndpoint, readSavedBrowserState } from "../browser/broker.js";
import {
  DEFAULT_PERMISSION_MODE,
  getCdpUrlOverride,
  getDefaultModelId,
  getHarnessPaths,
  isMockBackendEnabled,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
} from "../config.js";
import { AuthRequiredError, QwenApiError, VerificationRequiredError } from "../errors.js";
import { BrowserQwenBackend, readCachedModelsSync } from "../qwen/browser-backend.js";
import { createProject, getProject, listProjectChats, listProjects, type QwenProject } from "../qwen/workspace-api.js";
import {
  asCompletionFile,
  IMAGE_MODELS,
  MockQwenBackend,
  type QwenBackend,
  type QwenChatSummary,
  type QwenCompletionFile,
} from "../qwen/protocol.js";
import { DEFAULT_VIDEO_MODEL, VIDEO_MODELS, WEB_MODES, parseVideoModel, parseWebMode, type VideoModel, type WebMode } from "../qwen/web-modes.js";

const VALID_MODES: AgentPermissionMode[] = [
  "full-access",
  "auto-accept-edits",
  "approval-required",
  "plan",
];

const VALID_THINKING: ThinkingSetting[] = ["enabled", "auto", "disabled"];
const WORKSPACE_CHOICES_TIMEOUT_MS = 8_000;

interface AcpSessionRecord {
  session: AgentSession;
  models: QwenModelInfo[];
  chats: QwenChatSummary[];
  projects: QwenProject[];
  activeAbort?: AbortController;
  activeDone?: Promise<void>;
  activePrompt?: string;
  configuring?: boolean;
  closed?: boolean;
  notifyChain: Promise<void>;
}

const ACP_COMMANDS: acp.AvailableCommand[] = [
  { name: "models", description: "List chat, image, and video models." },
  { name: "model", description: "Choose the chat model.", input: { hint: "model ID" } },
  { name: "image-model", description: "Choose the image model.", input: { hint: "image model ID" } },
  { name: "video-model", description: "Choose the video model.", input: { hint: "video model ID" } },
  { name: "web-mode", description: "Choose a Qwen Web mode.", input: { hint: "mode ID, e.g. chat or artifacts" } },
  { name: "thinking", description: "Set the thinking mode.", input: { hint: "enabled | auto | disabled" } },
  { name: "search", description: "Toggle web search.", input: { hint: "on | off" } },
  { name: "chats", description: "List recent Qwen Web chats." },
  { name: "projects", description: "List chat.qwen.ai projects." },
  { name: "project", description: "Create new chats inside a Qwen project.", input: { hint: "project ID, number from /projects, or none" } },
  { name: "project-new", description: "Create and select a Qwen Web project.", input: { hint: "project name" } },
  { name: "resume", description: "Resume a Qwen Web chat.", input: { hint: "chat ID or number from /chats" } },
  { name: "new", description: "Start a fresh Qwen Web chat." },
  { name: "history", description: "List conversation rewind points." },
  { name: "rewind", description: "Rewind the conversation before a user turn.", input: { hint: "turn number, defaults to the last turn" } },
  { name: "fork", description: "Start a new web chat from the current conversation.", input: { hint: "optional turn number" } },
  { name: "steer", description: "Interrupt the current turn and continue with a new instruction.", input: { hint: "instruction" } },
];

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
  projects: QwenProject[] = [],
): acp.SessionConfigOption[] {
  const projectOptions: Array<{ value: string; name: string; description: string | null }> = [
    { value: "", name: "No project", description: "Create regular chats" },
    ...projects.slice(0, 30).map((project) => ({
      value: project.id,
      name: project.name || project.id,
      description: project.instruction ? project.instruction.replace(/\s+/g, " ").slice(0, 80) : null,
    })),
  ];
  if (session.projectId && !projects.some((project) => project.id === session.projectId)) {
    projectOptions.push({ value: session.projectId, name: `Project ${session.projectId.slice(0, 8)}…`, description: null });
  }
  const chatModels = models.filter(
    (m) => !m.chatTypes || m.chatTypes.length === 0 || m.chatTypes.includes("t2t"),
  );
  const modelList = mergeCurrentModel(chatModels, session.model);
  const chatOptions: Array<{ value: string; name: string; description: string | null }> = [
    {
      value: session.chatId ? `new:${session.chatId}` : "",
      name: "New chat",
      description: "Start a fresh chat.qwen.ai conversation",
    },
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
      id: "web_mode",
      name: "Qwen Web mode",
      description: "Use the coding agent or select a direct Qwen Web capability",
      category: "model_config",
      type: "select",
      currentValue: session.webMode,
      options: Object.entries(WEB_MODES).map(([value, mode]) => ({
        value, name: value === "chat" ? "Coding agent" : mode.label,
      })),
    },
    {
      id: "video_model",
      name: "Video model",
      description: "Video generation model used in the direct video mode",
      category: "model_config",
      type: "select",
      currentValue: session.videoModel,
      options: Object.keys(VIDEO_MODELS).map((value) => ({ value, name: value })),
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
      id: "project",
      name: "Project",
      description: "New chats are created in this chat.qwen.ai project and use its instruction and files",
      category: "model_config",
      type: "select",
      currentValue: session.projectId ?? "",
      options: projectOptions,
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
    } else if (block.type === "image" || block.type === "audio") {
      parts.push(`[Attached ${block.type}: ${block.mimeType}]`);
    }
  }
  return parts.join("\n\n");
}

async function uploadPromptFiles(
  backend: QwenBackend,
  blocks: acp.ContentBlock[],
  signal?: AbortSignal,
): Promise<{ files: QwenCompletionFile[]; notes: string[] }> {
  const files: QwenCompletionFile[] = [];
  const notes: string[] = [];
  if (!backend.uploadFile) return { files, notes };
  let idx = 0;
  for (const block of blocks) {
    const attachment = block.type === "image" || block.type === "audio"
      ? { data: block.data, mime: block.mimeType, name: undefined }
      : block.type === "resource" && "blob" in block.resource
        ? { data: block.resource.blob, mime: block.resource.mimeType ?? "application/octet-stream", name: path.basename(block.resource.uri) }
        : undefined;
    if (!attachment) continue;
    if (signal?.aborted) break;
    idx += 1;
    const { mime } = attachment;
    const name = attachment.name || `attachment-${idx}.${mime.split("/")[1]?.replace("jpeg", "jpg") ?? "bin"}`;
    try {
      const uploaded = await backend.uploadFile({
        name,
        mime,
        data: Buffer.from(attachment.data, "base64"),
        signal,
      });
      files.push(asCompletionFile(uploaded));
    } catch (err) {
      notes.push(`[Attachment ${name} upload failed: ${(err as Error).message}]`);
    }
  }
  return { files, notes };
}

function queueSessionUpdate(
  record: AcpSessionRecord,
  client: acp.AgentContext,
  update: acp.SessionUpdate,
): void {
  if (record.closed) return;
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

function replaySessionHistory(record: AcpSessionRecord, client: acp.AgentContext): void {
  for (const entry of record.session.snapshot().transcript) {
    if (entry.role === "user" && isToolFollowUp(entry.content)) continue;
    const filter = new ToolStreamFilter();
    const content = entry.role === "user" ? entry.content : filter.push(entry.content) + filter.flush();
    const images = entry.images?.map((url) => `![image](${url})`).join("\n");
    const text = [content.trim(), images].filter(Boolean).join("\n\n");
    if (text) queueSessionUpdate(record, client, {
      sessionUpdate: entry.role === "user" ? "user_message_chunk" : "agent_message_chunk",
      messageId: crypto.randomUUID(),
      content: { type: "text", text },
    });
  }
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
          configOptions: buildConfigOptions(record.session, record.models, record.chats, record.projects),
        });
      }
    } catch {
      // Non-fatal background refresh failure
    }
  }
}

function publishConfig(record: AcpSessionRecord, client: acp.AgentContext): void {
  queueSessionUpdate(record, client, {
    sessionUpdate: "config_option_update",
    configOptions: buildConfigOptions(record.session, record.models, record.chats, record.projects),
  });
}

function listWorkspaceChats(backend: QwenBackend, projectId?: string, signal?: AbortSignal) {
  return projectId && backend.apiRequest
    ? listProjectChats(backend, projectId, 1, signal)
    : backend.listChats?.({ signal }) ?? Promise.resolve([]);
}

async function refreshWorkspaceChoices(
  record: AcpSessionRecord,
  signal: AbortSignal,
  onChange: () => void,
): Promise<void> {
  const { backend, projectId } = record.session;
  if (backend.kind === "browser") {
    // The settings probe should not launch Chrome just to fill a picker.
    const target = getCdpUrlOverride() ?? readSavedBrowserState()?.cdpUrl;
    if (!target || !(await probeCdpEndpoint(target, 1_000))) return;
  }
  const canApply = () => !signal.aborted && !record.closed && projectId === record.session.projectId;
  if (!canApply()) return;

  await Promise.allSettled([
    backend.apiRequest && listProjects(backend, signal).then((projects) => {
      if (canApply() && JSON.stringify(projects) !== JSON.stringify(record.projects)) {
        record.projects = projects;
        onChange();
      }
    }),
    listWorkspaceChats(backend, projectId, signal).then((chats) => {
      if (canApply() && JSON.stringify(chats) !== JSON.stringify(record.chats)) {
        record.chats = chats;
        onChange();
      }
    }),
  ]);
}

async function loadWorkspaceChoices(record: AcpSessionRecord, signal: AbortSignal): Promise<boolean> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let changed = false;
  try {
    await Promise.race([
      refreshWorkspaceChoices(record, AbortSignal.any([signal, deadline.signal]), () => { changed = true; }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          deadline.abort();
          resolve();
        }, WORKSPACE_CHOICES_TIMEOUT_MS);
      }),
    ]);
    return changed;
  } finally {
    clearTimeout(timer);
  }
}

async function configureSession(
  record: AcpSessionRecord,
  configId: string,
  val: string,
  client: acp.AgentContext,
  signal: AbortSignal,
): Promise<void> {
  switch (configId) {
    case "model": {
      record.session.model = val;
      record.models = mergeCurrentModel(record.models, val);
      break;
    }
    case "image_model": {
      if (!IMAGE_MODELS.some((m) => m.id === val)) {
        throw acp.RequestError.invalidParams(
          { configId: configId, value: val },
          `Invalid image model '${val}'. Expected one of: ${IMAGE_MODELS.map((m) => m.id).join(", ")}`,
        );
      }
      record.session.imageModel = val;
      break;
    }
    case "web_mode": {
      try {
        record.session.setWebMode(parseWebMode(val));
      } catch (err) {
        throw acp.RequestError.invalidParams({ configId: configId }, (err as Error).message);
      }
      break;
    }
    case "video_model": {
      try {
        record.session.videoModel = parseVideoModel(val);
      } catch (err) {
        throw acp.RequestError.invalidParams({ configId: configId }, (err as Error).message);
      }
      break;
    }
    case "thinking": {
      if (!VALID_THINKING.includes(val as ThinkingSetting)) {
        throw acp.RequestError.invalidParams(
          { configId: configId, value: val },
          `Invalid thinking value '${val}'. Expected one of: ${VALID_THINKING.join(", ")}`,
        );
      }
      record.session.thinking = val as ThinkingSetting;
      break;
    }
    case "search": {
      if (val !== "on" && val !== "off") {
        throw acp.RequestError.invalidParams(
          { configId: configId, value: val },
          "Invalid search value. Expected 'on' or 'off'.",
        );
      }
      record.session.autoSearch = val === "on";
      break;
    }
    case "chat": {
      if (val.startsWith("new:")) {
        // A stored T3 selection may be sent again when a session reconnects.
        if (record.session.chatId && val === `new:${record.session.chatId}`) record.session.resetConversation();
        break;
      }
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
        replaySessionHistory(record, client);
      } catch (err) {
        throw acp.RequestError.internalError(
          { configId: configId, value: val },
          `Failed to resume chat: ${(err as Error).message}`,
        );
      }
      break;
    }
    case "project": {
      const projectId = val === "none" ? "" : val.trim();
      if (projectId && !record.projects.some((project) => project.id === projectId)) {
        const backend = record.session.backend;
        if (!backend.apiRequest) {
          throw acp.RequestError.invalidParams({ configId }, "This backend does not support Qwen projects.");
        }
        try {
          const project = await getProject(backend, projectId, signal);
          record.projects = [...record.projects, project];
        } catch (err) {
          throw acp.RequestError.invalidParams({ configId, value: val }, `Unknown Qwen project: ${(err as Error).message}`);
        }
      }
      if ((record.session.projectId ?? "") !== projectId) {
        record.session.setProject(projectId);
        record.chats = [];
        await loadWorkspaceChoices(record, signal);
      }
      break;
    }
    case "mode": {
      if (!VALID_MODES.includes(val as AgentPermissionMode)) {
        throw acp.RequestError.invalidParams(
          { configId: configId, value: val },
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
        { configId: configId },
        `Unknown config option '${configId}'.`,
      );
  }
}

async function runSlashCommand(
  prompt: string,
  record: AcpSessionRecord,
  client: acp.AgentContext,
  signal: AbortSignal,
): Promise<string | undefined> {
  const match = /^\/([\w-]+)(?:\s+(.*))?$/s.exec(prompt.trim());
  const command = ACP_COMMANDS.find((item) => item.name === match?.[1]);
  if (!command || command.name === "steer") return undefined;
  let value = match?.[2]?.trim() ?? "";
  if (command.name === "models") {
    return [
      "Chat models", ...record.models.map((model) => model.id),
      "Image models", ...IMAGE_MODELS.map((model) => model.id),
      "Video models", ...Object.keys(VIDEO_MODELS),
    ].join("\n");
  }
  if (command.name === "chats") {
    record.chats = await listWorkspaceChats(record.session.backend, record.session.projectId, signal);
    publishConfig(record, client);
    return record.chats.slice(0, 20).map((chat, index) => `${index + 1}. ${chat.title} (${chat.id})`).join("\n")
      || "No Qwen Web chats found.";
  }
  if (command.name === "projects") {
    const backend = record.session.backend;
    if (!backend.apiRequest) return "This backend does not support Qwen projects.";
    record.projects = await listProjects(backend, signal);
    publishConfig(record, client);
    return record.projects.map((project, index) =>
      `${index + 1}. ${project.name} (${project.id})${project.id === record.session.projectId ? " — current" : ""}`
    ).join("\n") || "No Qwen projects found.";
  }
  if (command.name === "project" && /^\d+$/.test(value)) {
    value = record.projects[Number(value) - 1]?.id ?? "";
    if (!value) return "Choose an existing number from /projects.";
  }
  if (command.name === "web-mode" && !value) {
    return Object.entries(WEB_MODES).map(([id, mode]) => `${id} — ${mode.label}`).join("\n");
  }
  if (command.name === "history") {
    const prompts = record.session.promptHistory();
    return prompts.map((prompt, i) => `${i + 1}. ${prompt.replace(/\s+/g, " ")}`).join("\n")
      || "This conversation has no rewind points.";
  }
  if (command.name === "rewind" || command.name === "fork") {
    const turn = value ? Number(value) : undefined;
    try {
      if (command.name === "rewind") {
        const prompt = record.session.rewind(turn);
        return `Rewound before: ${prompt}\nWorkspace files are unchanged.`;
      }
      record.session.fork(turn);
      return "The next request will start a new web chat with the retained context.";
    } catch (err) {
      return (err as Error).message;
    }
  }
  if (command.input && !value) return `Usage: /${command.name} <${command.input.hint}>`;
  if (command.name === "project-new") {
    if (record.session.mode === "plan") return "Project creation is unavailable in read-only plan mode.";
    if (/\r|\n/.test(value)) return "Provide the project name on one line.";
    const projectId = await createProject(record.session.backend, { name: value }, signal);
    record.session.setProject(projectId);
    record.session.resetConversation();
    record.projects = [{ id: projectId, name: value, icon: "", instruction: "" }, ...record.projects];
    record.chats = [];
    publishConfig(record, client);
    return `Created Qwen Web project "${value}". The next message will start a chat in it.`;
  }

  const chatAction = command.name === "resume" || command.name === "new";
  const configId = chatAction ? "chat" : command.name.replaceAll("-", "_");
  if (command.name === "resume" && /^\d+$/.test(value)) {
    value = record.chats[Number(value) - 1]?.id ?? "";
    if (!value) return "Choose an existing number from /chats.";
  }
  await configureSession(record, configId, command.name === "new" ? "" : value, client, signal);
  publishConfig(record, client);
  return command.name === "new" ? "Ready for a new chat." : `${command.name}: ${value}`;
}

export function createAcpAgentApp(opts: {
  backend: QwenBackend;
  defaultModel?: string;
  mode?: AgentPermissionMode;
  thinking?: ThinkingSetting;
  autoSearch?: boolean;
  maxSteps?: number;
  resume?: string;
  continueLatest?: boolean;
  mcpServers?: acp.McpServer[];
  mcp?: McpTools;
  webMode?: WebMode;
  videoModel?: VideoModel;
  imageModel?: string;
  projectId?: string;
  store?: SessionStore;
}): acp.AgentApp {
  const { backend } = opts;
  const defaultModel = opts.defaultModel ?? getDefaultModelId();
  const sessions = new Map<string, AcpSessionRecord>();
  const mcp = opts.mcp ?? new McpTools();
  const store = opts.store ?? new SessionStore();
  let terminalSupported = false;

  async function createRecord(
    id: string,
    cwd: string,
    requestedServers: acp.McpServer[],
    signal: AbortSignal,
    initial?: ReturnType<AgentSession["snapshot"]>,
  ): Promise<AcpSessionRecord> {
    const models = backend.kind === "mock" ? await backend.listModels(false) : readCachedModelsSync().models;
    const model = initial?.model ?? (models.some((item) => item.id === defaultModel) ? defaultModel : models[0]?.id ?? defaultModel);
    try {
      const tools = await mcp.discover([...requestedServers, ...(opts.mcpServers ?? [])], cwd, signal, id);
      signal.throwIfAborted();
      const session = new AgentSession({
        id, cwd, backend, model, tools,
        thinking: opts.thinking, autoSearch: opts.autoSearch, mode: opts.mode ?? DEFAULT_PERMISSION_MODE,
        maxSteps: opts.maxSteps, webMode: opts.webMode, videoModel: opts.videoModel ?? DEFAULT_VIDEO_MODEL,
        imageModel: opts.imageModel, projectId: opts.projectId,
      });
      if (initial) session.restore(initial);
      return { session, models, chats: [], projects: [], notifyChain: Promise.resolve() };
    } catch (err) {
      await mcp.close(id);
      throw err;
    }
  }

  const workspace = (cwd: string) => path.resolve(cwd || process.cwd());
  const save = (record: AcpSessionRecord) => store.save(record.session.id, record.session.cwd, record.session.snapshot());
  const ready = (record: AcpSessionRecord, client: acp.AgentContext, replay = false) => {
    setImmediate(() => {
      queueSessionUpdate(record, client, { sessionUpdate: "available_commands_update", availableCommands: ACP_COMMANDS });
      if (replay) replaySessionHistory(record, client);
    });
  };
  const config = (record: AcpSessionRecord) => ({
    modes: buildSessionModeState(record.session.mode),
    configOptions: buildConfigOptions(record.session, record.models, record.chats, record.projects),
  });
  const loading = new Set<string>();

  async function openExisting(
    params: acp.LoadSessionRequest | acp.ResumeSessionRequest,
    client: acp.AgentContext,
    signal: AbortSignal,
    replay: boolean,
  ) {
    const { sessionId } = params;
    const cwd = workspace(params.cwd);
    const live = sessions.get(sessionId);
    if (loading.has(sessionId) || live?.activeAbort || live?.configuring || live?.closed) {
      throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
    }
    const saved = store.read(sessionId);
    if (saved && saved.cwd !== cwd) {
      throw acp.RequestError.invalidParams(undefined, "This session belongs to a different working directory.");
    }
    if (!saved && !/^[a-zA-Z0-9-]{1,80}$/.test(sessionId)) throw acp.RequestError.sessionNotFound(sessionId);
    loading.add(sessionId);
    if (live) live.configuring = true;
    try {
      if (live) {
        await mcp.close(sessionId);
        live.closed = true;
        sessions.delete(sessionId);
      }
      const record = await createRecord(sessionId, cwd, params.mcpServers ?? [], signal, saved?.state);
      try {
        if (!saved) await record.session.attachChat(sessionId);
        await loadWorkspaceChoices(record, signal);
        signal.throwIfAborted();
        save(record);
      } catch (err) {
        await mcp.close(sessionId);
        if (err instanceof QwenApiError && err.status === 404) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw err;
      }
      sessions.set(sessionId, record);
      if (replay) {
        replaySessionHistory(record, client);
        await record.notifyChain;
      }
      ready(record, client);
      return config(record);
    } finally {
      loading.delete(sessionId);
      if (live) live.configuring = false;
    }
  }

  return acp
    .agent({ name: "qwen-web" })
    .onRequest(acp.methods.agent.initialize, async ({ params }) => {
      // Toad 0.6 omits process-group termination and its kill handler mismatches
      // the ACP sessionId field. Use the local process-group runner for it.
      terminalSupported = params.clientCapabilities?.terminal === true &&
        params.clientInfo?.name?.toLowerCase() !== "toad";
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {}, close: {} },
          mcpCapabilities: { http: true, sse: true },
          promptCapabilities: {
            embeddedContext: true,
            image: true,
            audio: true,
          },
        },
        agentInfo: {
          name: "qwen-web",
          title: "Qwen Web Browser Harness",
          version: "0.1.0",
        },
      };
    })
    .onRequest(acp.methods.agent.session.new, async ({ params, client, signal }) => {
      const sessionId = `qwen_${crypto.randomUUID().slice(0, 12)}`;
      const record = await createRecord(sessionId, workspace(params.cwd), params.mcpServers, signal);
      let resume = opts.resume;
      try {
        if (!resume && opts.continueLatest) resume = (await backend.listChats?.())?.[0]?.id;
        if (resume) await record.session.attachChat(resume, opts.webMode);
        else if (opts.continueLatest) throw acp.RequestError.invalidParams(undefined, "No existing Qwen Web chats found.");
        await loadWorkspaceChoices(record, signal);
        signal.throwIfAborted();
        save(record);
      } catch (err) {
        await mcp.close(sessionId);
        throw err;
      }
      sessions.set(sessionId, record);
      void maybeRefreshModelsInBackground(record, backend, client);
      ready(record, client, Boolean(resume));
      return { sessionId, ...config(record) };
    })
    .onRequest(acp.methods.agent.session.list, async ({ params }) => {
      const page = params?.cursor == null ? 1 : Number(params.cursor);
      if (!Number.isSafeInteger(page) || page < 1) throw acp.RequestError.invalidParams();
      const cwd = workspace(params?.cwd ?? process.cwd());
      const all = store.list();
      const saved = params?.cwd ? all.filter(({ entry }) => entry.cwd === cwd) : all;
      const known = new Set([...all.map(({ id }) => id), ...saved.map(({ entry }) => entry.state.chatId)]);
      const local = page === 1 ? saved.map(({ id, entry }) => ({
        sessionId: id, cwd: entry.cwd, updatedAt: entry.updatedAt,
        title: entry.state.checkpoints[0]?.prompt ?? "New Qwen Web chat",
      })) : [];
      let web: QwenChatSummary[];
      try {
        web = await backend.listChats?.({ page }) ?? [];
      } catch (err) {
        if (local.length && (err instanceof AuthRequiredError || err instanceof VerificationRequiredError)) {
          return { sessions: local };
        }
        throw err;
      }
      const online = web.filter(({ id }) => !known.has(id)).map((chat) => ({
        sessionId: chat.id, cwd, title: chat.title,
        updatedAt: chat.updatedAt && Number.isFinite(chat.updatedAt) ? new Date(chat.updatedAt * 1000).toISOString() : undefined,
      }));
      const sessionsByDate = [...local, ...online].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
      return { sessions: sessionsByDate, nextCursor: web.length ? String(page + 1) : undefined };
    })
    .onRequest(acp.methods.agent.session.load, ({ params, client, signal }) => openExisting(params, client, signal, true))
    .onRequest(acp.methods.agent.session.resume, ({ params, client, signal }) => openExisting(params, client, signal, false))
    .onRequest(acp.methods.agent.session.close, async ({ params }) => {
      const record = sessions.get(params.sessionId);
      if (!record) return {};
      if (record.configuring) throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      record.configuring = true;
      record.activeAbort?.abort();
      await record.activeDone;
      record.closed = true;
      sessions.delete(params.sessionId);
      await mcp.close(params.sessionId);
      return {};
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async ({ params, client, signal }) => {
      const record = sessions.get(params.sessionId);
      if (!record) {
        throw acp.RequestError.sessionNotFound(params.sessionId);
      }
      if (record.activeAbort || record.configuring) {
        throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      }

      if (
        typeof params.value !== "string" ||
        (!params.value.trim() && params.configId !== "chat" && params.configId !== "project")
      ) {
        throw acp.RequestError.invalidParams(
          { configId: params.configId },
          "Expected a non-empty string value.",
        );
      }
      const val = params.value.trim();

      record.configuring = true;
      try {
        await configureSession(record, params.configId, val, client, signal);
        save(record);
      } finally {
        record.configuring = false;
      }

      const configOptions = buildConfigOptions(record.session, record.models, record.chats, record.projects);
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
      if (record.activeAbort || record.configuring) {
        throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      }
      if (!VALID_MODES.includes(params.modeId as AgentPermissionMode)) {
        throw acp.RequestError.invalidParams(
          { modeId: params.modeId },
          `Invalid modeId '${params.modeId}'.`,
        );
      }
      record.session.mode = params.modeId as AgentPermissionMode;
      save(record);
      queueSessionUpdate(record, client, {
        sessionUpdate: "current_mode_update",
        currentModeId: record.session.mode,
      });
      queueSessionUpdate(record, client, {
        sessionUpdate: "config_option_update",
        configOptions: buildConfigOptions(record.session, record.models, record.chats, record.projects),
      });
      await record.notifyChain;
      return {};
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
      const record = sessions.get(params.sessionId);
      if (!record) {
        throw acp.RequestError.sessionNotFound(params.sessionId);
      }
      if (record.configuring || record.closed) {
        throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      }
      const text = promptBlocksToText(params.prompt);
      const control = params.prompt.every((block) => block.type === "text")
        ? /^\/([\w-]+)(?:\s+(.*))?$/s.exec(text.trim())
        : null;
      const command = ACP_COMMANDS.find(({ name }) => name === control?.[1]);
      const isSteer = command?.name === "steer";
      if (isSteer && !control?.[2]?.trim()) {
        throw acp.RequestError.invalidParams(undefined, "Usage: /steer <instruction>.");
      }
      const previous = record.activeDone;
      if (previous && command && !isSteer) {
        throw acp.RequestError.invalidParams(undefined, "Wait for the active turn or cancel it before running this command.");
      }
      const previousPrompt = record.activePrompt;
      const ac = new AbortController();
      const instruction = isSteer ? control![2].trim() : text;
      if (signal.aborted) return { stopReason: "cancelled" as const };
      record.activeAbort?.abort();
      record.activeAbort = ac;
      record.activePrompt = instruction;
      let settle!: () => void;
      record.activeDone = new Promise<void>((resolve) => { settle = resolve; });
      const onReqAbort = () => ac.abort();
      if (signal.aborted) ac.abort();
      else signal.addEventListener("abort", onReqAbort, { once: true });

      try {
        if (previous) {
          await previous;
          // Let the predecessor's ACP response reach the client before emitting
          // updates under the same session ID for the replacement prompt.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (ac.signal.aborted) return { stopReason: "cancelled" as const };
        if (command && !isSteer) {
          const reply = await runSlashCommand(text, record, client, ac.signal);
          if (reply !== undefined) {
            queueSessionUpdate(record, client, {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply },
            });
            await record.notifyChain;
            return { stopReason: "end_turn" as const };
          }
        }
        const { files, notes } = await uploadPromptFiles(record.session.backend, params.prompt, ac.signal);
        const steerText = previous && previousPrompt
          ? `# Interrupted request\n${previousPrompt}\n\n# Latest user instruction\n${instruction}`
          : instruction;
        const userText = [steerText, ...notes].filter(Boolean).join("\n\n");
        const previousChatId = record.session.chatId;
        const result = await record.session.runTurn(
          userText,
          {
            executeShell: terminalSupported
              ? (args, signal) => executeClientTerminal(client, record.session.id, record.session.cwd, args, signal)
              : undefined,
            onPlan: (entries) => queueSessionUpdate(record, client, {
              sessionUpdate: "plan",
              entries: entries.map((entry) => ({ ...entry, priority: "medium" })),
            }),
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
                  content: [{
                    type: "content",
                    content: { type: "text", text: JSON.stringify({ cwd: record.session.cwd, arguments: ev.rawInput }, null, 2) },
                  }],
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

        if (record.session.chatId !== previousChatId) publishConfig(record, client);
        void maybeRefreshModelsInBackground(record, backend, client);
        void loadWorkspaceChoices(record, ac.signal).then((changed) => {
          if (changed) publishConfig(record, client);
        });

        await record.notifyChain;

        if (result.stopReason === "cancelled") {
          return { stopReason: "cancelled" as const };
        }
        if (result.stopReason === "max_steps") {
          return { stopReason: "max_turn_requests" as const };
        }
        return { stopReason: "end_turn" as const };
      } catch (err) {
        if (ac.signal.aborted) {
          await record.notifyChain;
          return { stopReason: "cancelled" as const };
        }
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

        throw acp.RequestError.internalError(undefined, (err as Error).message);
      } finally {
        signal.removeEventListener("abort", onReqAbort);
        try {
          save(record);
        } finally {
          if (record.activeAbort === ac) {
            record.activeAbort = undefined;
            record.activePrompt = undefined;
            record.activeDone = undefined;
          }
          settle();
        }
      }
    })
    .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
      const record = sessions.get(params.sessionId);
      record?.activeAbort?.abort();
    });
}

export async function runAcpServer(
  opts?: Omit<Parameters<typeof createAcpAgentApp>[0], "backend" | "mcp" | "store"> & {
    cdpUrl?: string;
    headless?: boolean;
  },
): Promise<void> {
  redirectConsoleToStderr();

  const backend: QwenBackend = isMockBackendEnabled()
    ? new MockQwenBackend()
    : new BrowserQwenBackend({ cdpUrl: opts?.cdpUrl, headless: opts?.headless });

  const mcp = new McpTools();
  const persistent = backend.kind === "browser" || process.env.QWEN_HARNESS_HOME;
  const store = new SessionStore(persistent ? path.join(getHarnessPaths().home, "sessions") : undefined);
  const app = createAcpAgentApp({ ...opts, backend, mcp, store });

  const stdoutWeb = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const stdinWeb = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(stdoutWeb, stdinWeb);

  const connection = app.connect(stream);
  try {
    await connection.closed;
  } finally {
    await mcp.close();
    await backend.close?.();
  }
}
