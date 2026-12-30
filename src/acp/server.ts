import { ensureHelperDaemon } from "../browser/daemon.js";
import fs from "node:fs";
import crypto from "node:crypto";
import { Readable, Writable } from "node:stream";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { AgentSession, RESUME_HISTORY_MESSAGES, type PermissionDecision } from "../agent/session.js";
import { checkpointDirName } from "../agent/file-changes.js";
import { expandUserCommand, loadCustomCommands } from "../agent/extensions.js";
import { parseSandboxMode, type SandboxMode } from "../agent/sandbox.js";
import { formatLimits } from "../qwen/limits.js";
import { formatUsageReport } from "../qwen/usage-ledger.js";
import { isToolFollowUp, visibleUserText } from "../agent/history.js";
import { ToolStreamFilter } from "../agent/tool-parser.js";
import { McpTools } from "./mcp.js";
import { SessionStore, sessionsDir } from "./session-store.js";
import { deleteChats, deletedT3Sessions, queueChatDeletions } from "../agent/chat-cleanup.js";
import { AccountPool, backendAccount, chatRef, parseChatRef, startingModel } from "../qwen/accounts.js";
import { executeClientTerminal } from "./terminal.js";
import { probeCdpEndpoint, readSavedBrowserState } from "../browser/broker.js";
import {
  currentAccount,
  DEFAULT_PERMISSION_MODE,
  defaultModelFor,
  inService,
  SERVICES,
  serviceOfChat,
  serviceOfModel,
  type HarnessProvider,
  envValue,
  getCdpUrlOverride,
  getDefaultModelId,
  getHarnessPaths,
  isMockBackendEnabled,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
  normalizePermissionMode,
} from "../config.js";
import { AuthRequiredError, isQwenOverloaded, QwenApiError, VerificationRequiredError } from "../errors.js";
import { readCachedModelsSync } from "../qwen/browser-backend.js";
import { cliCommand, cliName, createBrowserBackend, serviceName } from "../backends.js";
import { createProject, getProject, listProjectChats, listProjects, type QwenProject } from "../qwen/workspace-api.js";
import {
  asCompletionFile,
  IMAGE_MODELS,
  MockQwenBackend,
  type QwenBackend,
  type QwenChatHistory,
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
  /**
   * Show a resumed chat's history as one formatted message. T3 joins history
   * chunks sent during a turn into the turn's reply text.
   */
  inlineHistory?: boolean;
  notifyChain: Promise<void>;
  /** The Chrome named on the command line. */
  cdpUrl?: string;
  /** The session's own mode while a read-only turn runs in plan mode. */
  savedMode?: AgentPermissionMode;
  /** What /chats and /projects last showed, so that their numbers keep meaning the same rows. */
  listedChats?: { of: string; rows: QwenChatSummary[] };
  listedProjects?: { of: string; rows: QwenProject[] };
}

/** Built-in commands for the session's service plus the user's custom commands for this workspace. */
function availableCommands(cwd: string, service: HarnessProvider): acp.AvailableCommand[] {
  const custom = loadCustomCommands(cwd)
    // A custom /review never runs: the built-in one takes its name.
    .filter((c) => !BUILTIN_COMMAND_NAMES.has(c.name) && c.name !== "review")
    .map((c) => ({ name: c.name, description: c.description, ...(c.argumentHint ? { input: { hint: c.argumentHint } } : {}) }));
  return [...providerCommands(service), ...custom];
}

const ACP_COMMANDS: acp.AvailableCommand[] = [
  { name: "models", description: "List chat, image, and video models." },
  { name: "model", description: "Choose the chat model.", input: { hint: "model ID" } },
  { name: "image-model", description: "Choose the image model.", input: { hint: "image model ID" } },
  { name: "video-model", description: "Choose the video model.", input: { hint: "video model ID" } },
  { name: "web-mode", description: "Choose a Qwen Web mode.", input: { hint: "mode ID, e.g. chat or artifacts" } },
  { name: "mode", description: "Set the approval mode.", input: { hint: "plan | ask | auto-edit | yolo" } },
  { name: "thinking", description: "Set the thinking mode.", input: { hint: "enabled | auto | disabled" } },
  { name: "sandbox", description: "Set the shell sandbox.", input: { hint: "off | workspace | workspace-offline" } },
  { name: "search", description: "Toggle web search.", input: { hint: "on | off" } },
  { name: "chats", description: "List recent Qwen Web chats." },
  { name: "projects", description: "List chat.qwen.ai projects." },
  { name: "project", description: "Create new chats inside a Qwen project.", input: { hint: "project ID, number from /projects, or none" } },
  { name: "project-new", description: "Create and select a Qwen Web project.", input: { hint: "project name" } },
  { name: "resume", description: "Resume a Qwen Web chat.", input: { hint: "chat ID or number from /chats" } },
  { name: "new", description: "Start a fresh Qwen Web chat." },
  { name: "clear", description: "Delete the web chats this session created and start a fresh conversation." },
  { name: "limits", description: "Show Qwen Web plan, usage pools and per-model daily limits." },
  { name: "usage", description: "Show request and token statistics and the plan cost per request.", input: { hint: "days, default 7" } },
  { name: "history", description: "List conversation rewind points." },
  { name: "compact", description: "Summarize the conversation and continue in a new web chat to free context." },
  { name: "review", description: "Review uncommitted changes, or changes against a base branch, without editing.", input: { hint: "optional base branch" } },
  { name: "older", description: "Show earlier messages of the current web chat." },
  { name: "rewind", description: "Rewind the conversation and the agent's file edits before a user turn.", input: { hint: "turn number (default: last); add 'chat' to keep files" } },
  { name: "fork", description: "Start a new web chat from the current conversation.", input: { hint: "optional turn number" } },
  { name: "steer", description: "Interrupt the current turn and continue with a new instruction.", input: { hint: "instruction" } },
];

/** Appends compact request records to a local file, keeping it under ~2 MB. */
function makeFileTracer(file: string): (event: Record<string, unknown>) => void {
  return (event) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 2_000_000) {
        fs.renameSync(file, `${file}.1`);
      }
      fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...event })}\n`, { mode: 0o600 });
    } catch {
      // Tracing must never break the agent.
    }
  };
}

/** Commands for Qwen Web features that other providers do not have. */
const QWEN_ONLY_COMMANDS = new Set(["image-model", "video-model", "web-mode", "search"]);

const isChatModel = (m: QwenModelInfo) => !m.chatTypes || m.chatTypes.length === 0 || m.chatTypes.includes("t2t");

/** A plain UUID of version 4 is a Qwen Web chat's id (ChatGPT's are of version 8, Claude's start with "cl_"). */
const BARE_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The services that may hold a chat, the likeliest first; `own` when the id says nothing. */
function chatServices(chatId: string, own: HarnessProvider): HarnessProvider[] {
  const named = serviceOfChat(chatId);
  if (named !== "qwen") return [named];
  if (!BARE_UUID_V4.test(chatId.trim())) return [own];
  // Older ChatGPT chats and ids copied out of claude.ai links have this form too.
  return own === "chatgpt" || own === "claude" ? [own, "qwen"] : ["qwen"];
}

/**
 * Attaches a web chat on the service that holds it, then applies the model that was asked for: one of another
 * service moves the conversation there, as switching models does.
 */
export async function resumeChat(session: AgentSession, chatId: string, webMode?: WebMode, model?: string): Promise<QwenChatHistory> {
  const own = session.service;
  const { thinking } = session;
  const services = chatServices(chatId, own);
  let history: QwenChatHistory | undefined;
  let failure: unknown;
  for (const [i, service] of services.entries()) {
    if (service !== session.service) {
      try {
        session.setModel(defaultModelFor(service));
      } catch {
        // Out of reach from here: the current service says what it makes of the id.
      }
    }
    try {
      history = await session.attachChat(chatId, webMode);
      break;
    } catch (err) {
      // What the likeliest service said is the telling error: another one's "not found" would end a
      // session over a passing fault. A sign-in that is needed is always reported.
      if (failure === undefined || err instanceof AuthRequiredError) failure = err;
      if (i === services.length - 1 || err instanceof AuthRequiredError) throw failure;
    }
  }
  // Attaching takes the chat's model.
  if (model) session.setModel(model);
  // Going to the chat's service and back must not change the thinking level that was asked for.
  if (session.service === own) session.thinking = thinking;
  return history!;
}

/** What a service calls its projects. */
function projectNoun(provider: HarnessProvider): string {
  return provider === "gemini"
    ? "Gemini notebook"
    : provider === "chatgpt"
      ? "ChatGPT project"
      : provider === "claude"
        ? "Claude project"
        : "Qwen Web project";
}

const shortProjectNoun = (provider: HarnessProvider) => (provider === "qwen" ? "Qwen project" : projectNoun(provider));

/** The slash commands of the service a session runs on, worded for it. */
function providerCommands(provider: HarnessProvider): acp.AvailableCommand[] {
  if (provider === "qwen") return ACP_COMMANDS;
  const service = serviceName(provider);
  return ACP_COMMANDS
    .filter((c) => !QWEN_ONLY_COMMANDS.has(c.name))
    .map((c) => {
      const description = c.name === "limits"
        ? "Show the plan and the 5-hour and weekly usage windows."
        : c.name === "models" ? "List the chat models."
          : c.description.replace(/Qwen Web project|Qwen project|chat\.qwen\.ai projects?/g, projectNoun(provider)).replace(/Qwen Web/g, service);
      return { ...c, description };
    });
}

const BUILTIN_COMMAND_NAMES = new Set(ACP_COMMANDS.filter((c) => c.name !== "review").map((c) => c.name));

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

/** A service's chat models from its cache, each saying which service it runs on. */
function serviceModels(service: HarnessProvider): QwenModelInfo[] {
  return inService(service, () => readCachedModelsSync().models).map((m) => ({ ...m, description: m.description ?? serviceName(service) }));
}

/** The models of all services: a service's only once one of its accounts is signed in, or when the session is on it. */
function allModels(accounts: AccountPool, current?: HarnessProvider): QwenModelInfo[] {
  const reachable = (service: HarnessProvider) => service === current || (accounts.canCreate && accounts.accountsOf(service).length > 0);
  return SERVICES.filter(reachable).flatMap(serviceModels);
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

/** Config options of Qwen Web features that other providers do not have. */
const QWEN_ONLY_OPTIONS = new Set(["image_model", "web_mode", "video_model", "search"]);

/** The session options for a session on a service other than Qwen Web, worded for it. */
function providerConfigOptions(options: acp.SessionConfigOption[], provider: HarnessProvider): acp.SessionConfigOption[] {
  const service = serviceName(provider);
  return options.filter((o) => !QWEN_ONLY_OPTIONS.has(o.id)).map((o) => {
    if (o.id === "chat") return { ...o, description: `Continue an existing ${service} chat or start a new one` };
    if (o.id === "project") {
      return provider === "gemini"
        ? { ...o, name: "Notebook", description: "New chats are created in this Gemini notebook and use its instructions" }
        : { ...o, description: `New chats are created in this ${projectNoun(provider)} and use its instructions` };
    }
    if (o.id === "thinking" && o.type === "select" && provider === "chatgpt") {
      return {
        ...o,
        description: "Power in the ChatGPT model picker",
        options: [
          { value: "enabled", name: "High", description: "Extended thinking; uses more of the usage limits" },
          { value: "auto", name: "Medium", description: "Standard thinking" },
          { value: "disabled", name: "Instant", description: "Answers at once (may still think on hard questions)" },
        ],
      } as acp.SessionConfigOption;
    }
    if (o.id === "thinking" && o.type === "select" && provider === "claude") {
      return {
        ...o,
        description: "Effort in the Claude model picker",
        options: [
          { value: "enabled", name: "High", description: "Extended thinking; uses more of the usage limits" },
          { value: "auto", name: "Medium", description: "Balanced thinking (Claude default)" },
          { value: "disabled", name: "Low", description: "Fastest responses with minimal thinking" },
        ],
      } as acp.SessionConfigOption;
    }
    if (o.id === "thinking" && o.type === "select") {
      return {
        ...o,
        description: "Thinking level in the Gemini model picker",
        options: [
          { value: "enabled", name: "High", description: "Extra thorough; uses more of the usage limits" },
          { value: "auto", name: "Account setting", description: "Keep the level chosen in the web app" },
          { value: "disabled", name: "Low", description: "Fast and efficient" },
        ],
      } as acp.SessionConfigOption;
    }
    return o;
  });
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
  const chatModels = models.filter(isChatModel);
  const modelList = mergeCurrentModel(chatModels, session.model);
  const chatOptions: Array<{ value: string; name: string; description: string | null }> = [
    {
      value: session.chatId ? `new:${session.chatId}` : "",
      name: "New chat",
      description: `Start a fresh ${serviceName(session.service)} conversation`,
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
  const options: acp.SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      description: "Qwen Web, Gemini Web, ChatGPT and Claude models; one of another service moves the conversation there",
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
      id: "sandbox",
      name: "Sandbox",
      description: "OS sandbox for shell commands",
      category: "model_config",
      type: "select",
      currentValue: session.sandbox,
      options: [
        { value: "off", name: "Off", description: "Commands run with your normal rights" },
        { value: "workspace", name: "Workspace", description: "Writes only inside the project, temp and caches" },
        { value: "workspace-offline", name: "Workspace, offline", description: "Workspace writes and no network except localhost" },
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
        { value: "full-access", name: "Full Access (yolo)", description: "Auto-approve all local tools" },
        {
          value: "auto-accept-edits",
          name: "Auto Accept Edits (auto-edit)",
          description: "Auto-approve file edits; ask for shell commands",
        },
        {
          value: "approval-required",
          name: "Approval Required (ask)",
          description: "Ask before editing files or running shell commands",
        },
        { value: "plan", name: "Plan", description: "Read-only inspection and planning" },
      ],
    },
  ];
  return session.service === "qwen" ? options : providerConfigOptions(options, session.service);
}

function buildSessionModeState(currentMode: AgentPermissionMode): acp.SessionModeState {
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: "full-access", name: "Full Access (yolo)", description: "Auto-approve all local tools" },
      {
        id: "auto-accept-edits",
        name: "Auto Accept Edits (auto-edit)",
        description: "Auto-approve file edits; ask for shell commands",
      },
      {
        id: "approval-required",
        name: "Approval Required (ask)",
        description: "Ask before editing files or running shell commands",
      },
      { id: "plan", name: "Plan", description: "Read-only inspection and planning" },
    ],
  };
}

/** The file name a resource address ends in. */
function resourceName(uri: string): string {
  const base = path.basename(uri);
  try {
    return path.basename(decodeURIComponent(base));
  } catch {
    return base;
  }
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
        ? { data: block.resource.blob, mime: block.resource.mimeType ?? "application/octet-stream", name: resourceName(block.resource.uri) }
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
      process.stderr.write(`[chatrig acp] Failed to send session/update: ${String(err)}\n`);
    });
}

/** Renders chat messages as one markdown message for clients that cannot show history items. */
function formatHistoryInline(entries: Array<{ role: string; text: string }>, service: HarnessProvider): string {
  const speaker = service === "qwen" ? "Qwen" : serviceName(service);
  return entries.map(({ role, text }) => {
    const clipped = text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
    return `**${role === "user" ? "You" : speaker}:**\n${clipped}`;
  }).join("\n\n---\n\n");
}

function replaySessionHistory(record: AcpSessionRecord, client: acp.AgentContext, inline = false): void {
  const visible = record.session.snapshot().transcript.flatMap((entry) => {
    if (entry.role === "user" && isToolFollowUp(entry.content)) return [];
    const filter = new ToolStreamFilter();
    const content = entry.role === "user" ? visibleUserText(entry.content) : filter.push(entry.content) + filter.flush();
    const images = entry.images?.map((url) => `![image](${url})`).join("\n");
    const text = [content.trim(), images].filter(Boolean).join("\n\n");
    return text ? [{ role: entry.role, text }] : [];
  });
  // Long chats would flood the client; show only the latest messages.
  const latest = visible.slice(-RESUME_HISTORY_MESSAGES);
  if (inline) {
    queueSessionUpdate(record, client, {
      sessionUpdate: "agent_message_chunk",
      messageId: crypto.randomUUID(),
      content: { type: "text", text: `${formatHistoryInline(latest, record.session.service) || "_The chat has no messages yet._"}\n\n---\n\n` },
    });
    return;
  }
  for (const { role, text } of latest) {
    queueSessionUpdate(record, client, {
      sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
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
    const service = backend.provider ?? "qwen";
    const cdpOverride = record.cdpUrl ?? getCdpUrlOverride();
    const state = inService(service, () => readSavedBrowserState());
    const target = cdpOverride ?? state?.cdpUrl;
    if (!target) return;
    const alive = await probeCdpEndpoint(target, 1000);
    if (!alive) return;

    try {
      // This service's live list, beside the other services' cached ones.
      const live = (await backend.listModels(false)).map((m) => ({ ...m, description: m.description ?? serviceName(service) }));
      const next = [...live, ...record.models.filter((m) => serviceOfModel(m.id) !== service)];
      const prevIds = record.models.map((m) => m.id).join(",");
      const nextIds = next.map((m) => m.id).join(",");
      if (live.length > 0 && prevIds !== nextIds) {
        record.models = next;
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
  return projectId && (backend.apiRequest || backend.projectsApi)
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
    const target = record.cdpUrl ?? getCdpUrlOverride() ?? inService(record.session.service, () => readSavedBrowserState())?.cdpUrl;
    if (!target || !(await probeCdpEndpoint(target, 1_000))) return;
  }
  // A list that arrives late must not replace the one of the service or project the session moved to.
  const canApply = () => !signal.aborted && !record.closed && backend === record.session.backend && projectId === record.session.projectId;
  if (!canApply()) return;

  await Promise.allSettled([
    (backend.apiRequest || backend.projectsApi) && listProjects(backend, signal).then((projects) => {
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
      const before = record.session.service;
      try {
        record.session.setModel(val);
      } catch (err) {
        throw acp.RequestError.invalidParams({ configId, value: val }, (err as Error).message);
      }
      record.models = mergeCurrentModel(record.models, val);
      if (record.session.service !== before) {
        // The chats, the projects and the commands are the new service's now.
        record.chats = [];
        record.projects = [];
        await loadWorkspaceChoices(record, signal);
        queueSessionUpdate(record, client, { sessionUpdate: "available_commands_update", availableCommands: availableCommands(record.session.cwd, record.session.service) });
      }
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
      // Attaching the current chat again would post its history again and renumber the rewind points, and a
      // client sending back the empty choice of a chat not yet started must not drop the retained context.
      if (val === (record.session.chatId ?? "")) break;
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
        replaySessionHistory(record, client, record.inlineHistory === true);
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
        if (!backend.apiRequest && !backend.projectsApi) {
          throw acp.RequestError.invalidParams({ configId }, "This backend does not support projects.");
        }
        try {
          const project = await getProject(backend, projectId, signal);
          record.projects = [...record.projects, project];
        } catch (err) {
          throw acp.RequestError.invalidParams({ configId, value: val }, `Unknown ${shortProjectNoun(record.session.service)}: ${(err as Error).message}`);
        }
      }
      if ((record.session.projectId ?? "") !== projectId) {
        record.session.setProject(projectId);
        record.chats = [];
        await loadWorkspaceChoices(record, signal);
      }
      break;
    }
    case "sandbox": {
      try {
        record.session.sandbox = parseSandboxMode(val);
      } catch (err) {
        throw acp.RequestError.invalidParams({ configId, value: val }, (err as Error).message);
      }
      break;
    }
    case "mode": {
      const mode = normalizePermissionMode(val);
      if (!mode) {
        throw acp.RequestError.invalidParams(
          { configId: configId, value: val },
          `Invalid mode '${val}'. Expected one of: ${VALID_MODES.join(", ")} (aliases: ask, auto-edit, yolo)`,
        );
      }
      record.session.mode = mode;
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
  const { service } = record.session;
  const usage = () => `Usage: /${command.name} <${command.input!.hint}>`;
  const projectList = () => `${service}:${record.session.account}`;
  const chatList = () => `${projectList()}:${record.session.projectId ?? ""}`;
  if (QWEN_ONLY_COMMANDS.has(command.name) && service !== "qwen") {
    return `/${command.name} works on Qwen Web only; this conversation runs on ${serviceName(service)}.`;
  }
  if (command.name === "models") {
    return [
      "Chat models", ...record.models.filter(isChatModel).map((model) => model.id),
      ...(service === "qwen"
        ? ["Image models", ...IMAGE_MODELS.map((model) => model.id), "Video models", ...Object.keys(VIDEO_MODELS)]
        : []),
    ].join("\n");
  }
  if (command.name === "chats") {
    record.chats = await listWorkspaceChats(record.session.backend, record.session.projectId, signal);
    record.listedChats = { of: chatList(), rows: record.chats };
    publishConfig(record, client);
    return record.chats.slice(0, 20).map((chat, index) => `${index + 1}. ${chat.title} (${chat.id})`).join("\n")
      || `No ${serviceName(record.session.service)} chats found.`;
  }
  if (command.name === "projects") {
    const backend = record.session.backend;
    if (!backend.apiRequest && !backend.projectsApi) return "This backend does not support projects.";
    record.projects = await listProjects(backend, signal);
    record.listedProjects = { of: projectList(), rows: record.projects };
    publishConfig(record, client);
    return record.projects.map((project, index) =>
      `${index + 1}. ${project.name} (${project.id})${project.id === record.session.projectId ? " — current" : ""}`
    ).join("\n") || `No ${shortProjectNoun(service)}s found.`;
  }
  if (command.name === "project" && /^\d+$/.test(value)) {
    const shown = record.listedProjects?.of === projectList() ? record.listedProjects.rows : record.projects;
    value = shown[Number(value) - 1]?.id ?? "";
    if (!value) return "Choose an existing number from /projects.";
  }
  if (command.name === "web-mode" && !value) {
    return Object.entries(WEB_MODES).map(([id, mode]) => `${id} — ${mode.label}`).join("\n");
  }
  if (command.name === "usage") {
    if (value && !/^0*[1-9]\d*$/.test(value)) return usage();
    const backend = record.session.backend;
    const days = Math.min(90, Math.max(1, Number(value) || 7));
    const billing = await backend.getBilling?.(signal).catch(() => undefined);
    return formatUsageReport({ records: backend.readUsage?.() ?? [], days, billing, session: record.session.usageTotals });
  }
  if (command.name === "limits") {
    const backend = record.session.backend;
    if (!backend.getUsageLimits) return `This backend cannot read ${serviceName(record.session.service)} limits.`;
    try {
      return formatLimits(await backend.getUsageLimits(signal));
    } catch (err) {
      return `Could not read ${serviceName(record.session.service)} limits: ${(err as Error).message}`;
    }
  }
  if (command.name === "compact") {
    try {
      const summary = await record.session.compactNow(signal);
      publishConfig(record, client);
      return `Compacted. The next request starts a new ${serviceName(record.session.service)} chat with this summary:\n\n${summary}`;
    } catch (err) {
      return (err as Error).message;
    }
  }
  if (command.name === "older") {
    const page = await record.session.loadOlderMessages();
    const entries = page.messages
      .filter((m) => !(m.role === "user" && isToolFollowUp(m.content)))
      .map((m) => {
        const filter = new ToolStreamFilter();
        const text = m.role === "user" ? visibleUserText(m.content) : filter.push(m.content) + filter.flush();
        const images = m.images?.map((url) => `![image](${url})`).join("\n");
        return { role: m.role, text: [text.trim(), images].filter(Boolean).join("\n\n") };
      })
      .filter(({ text }) => text);
    if (entries.length === 0) return "No earlier messages in this chat.";
    return `${formatHistoryInline(entries, service)}\n\n---\n\n${page.hasMore ? "Run /older again for earlier messages." : "This is the beginning of the chat."}`;
  }
  if (command.name === "history") {
    const prompts = record.session.promptHistory();
    const changed = record.session.changedFilesByTurn();
    return prompts.map((prompt, i) => {
      const files = changed.get(i + 1);
      return `${i + 1}. ${prompt.replace(/\s+/g, " ")}${files ? ` (${files} file${files > 1 ? "s" : ""} changed)` : ""}`;
    }).join("\n") || "This conversation has no rewind points.";
  }
  if (command.name === "rewind" || command.name === "fork") {
    const words = value.split(/\s+/).filter(Boolean);
    const chatOnly = words.includes("chat");
    const [turnArg, ...extra] = words.filter((word) => word !== "chat");
    // A mistyped argument must not rewind another turn, or restore files that were meant to stay.
    if (extra.length > 0) return usage();
    const turn = turnArg === undefined ? undefined : Number(turnArg);
    try {
      if (command.name === "rewind") {
        if (chatOnly) {
          const prompt = record.session.rewind(turn);
          publishConfig(record, client);
          return `Rewound before: ${prompt}\nWorkspace files are unchanged.`;
        }
        const { prompt, restored, skipped } = record.session.rewindWithFiles(turn);
        publishConfig(record, client);
        return [
          `Rewound before: ${prompt}`,
          restored.length ? `Restored files:\n${restored.map((f) => `- ${f}`).join("\n")}` : "No files were changed by the agent since then.",
          skipped.length ? `Not restored (too large, binary, not UTF-8 or unwritable):\n${skipped.map((f) => `- ${f}`).join("\n")}` : "",
          "Changes made through shell commands are not tracked.",
        ].filter(Boolean).join("\n");
      }
      record.session.fork(turn);
      publishConfig(record, client);
      return "The next request will start a new web chat with the retained context.";
    } catch (err) {
      return (err as Error).message;
    }
  }
  if (command.name === "clear") {
    const session = record.session;
    const attached = session.chatId && !session.ownsCurrentChat() ? session.chatId : undefined;
    const { deleted, failed, skipped } = await session.deleteOwnedChats(signal);
    queueChatDeletions([...failed.map(({ id }) => id), ...skipped]);
    session.resetConversation();
    const gone = new Set(deleted.map((ref) => parseChatRef(ref).chatId));
    record.chats = record.chats.filter((chat) => !gone.has(chat.id));
    publishConfig(record, client);
    return [
      deleted.length ? `Deleted ${deleted.length} web chat${deleted.length > 1 ? "s" : ""} created in this session.`
        : failed.length || skipped.length ? "" : "This session has no web chats of its own to delete.",
      attached ? `The attached chat ${attached} was not created here and is kept.` : "",
      failed.length ? `Could not delete ${failed.length} now (${failed[0].error}); they will be deleted later while Chrome runs.` : "",
      skipped.length ? `${skipped.length} chat${skipped.length > 1 ? "s" : ""} of another account will be deleted while that account's Chrome runs.` : "",
      "The next message starts a fresh conversation.",
    ].filter(Boolean).join("\n");
  }
  if (command.input && !value) return usage();
  if (command.name === "project-new") {
    if (record.session.mode === "plan") return "Project creation is unavailable in read-only plan mode.";
    if (/\r|\n/.test(value)) return "Provide the project name on one line.";
    const projectId = await createProject(record.session.backend, { name: value }, signal);
    record.session.setProject(projectId);
    record.session.resetConversation();
    record.projects = [{ id: projectId, name: value, icon: "", instruction: "" }, ...record.projects];
    record.chats = [];
    publishConfig(record, client);
    return `Created ${projectNoun(record.session.service)} "${value}". The next message will start a chat in it.`;
  }

  const chatAction = command.name === "resume" || command.name === "new";
  const configId = chatAction ? "chat" : command.name.replaceAll("-", "_");
  if (command.name === "resume" && /^\d+$/.test(value)) {
    const shown = record.listedChats?.of === chatList() ? record.listedChats.rows : record.chats;
    value = shown[Number(value) - 1]?.id ?? "";
    if (!value) return "Choose an existing number from /chats.";
  }
  await configureSession(record, configId, command.name === "new" ? "new" : value, client, signal);
  publishConfig(record, client);
  return command.name === "new" ? "Ready for a new chat." : `${command.name}: ${value}`;
}

/** What session/list calls a session: the first thing the person typed, without the context a client wraps it in. */
function sessionTitle(state: ReturnType<AgentSession["snapshot"]>): string {
  const first = state.transcript.find((entry) => entry.role === "user" && !isToolFollowUp(entry.content));
  const typed = first ? visibleUserText(first.content).replace(/\s+/g, " ").trim().slice(0, 240) : "";
  return typed || (state.checkpoints[0]?.prompt ?? `New ${serviceName(serviceOfModel(state.model))} chat`);
}

export function createAcpAgentApp(opts: {
  backend: QwenBackend;
  /** The model asked for: new sessions start on it even when the cached list does not know it. */
  defaultModel?: string;
  /** The model new sessions start on when none was asked for (default: CHATRIG_DEFAULT_MODEL, else Qwen Web's). */
  startModel?: string;
  mode?: AgentPermissionMode;
  thinking?: ThinkingSetting;
  autoSearch?: boolean;
  maxSteps?: number;
  resume?: string;
  continueLatest?: boolean;
  mcpServers?: acp.McpServer[];
  mcp?: McpTools;
  /** Other Qwen accounts, for account failover (default: only `backend`). */
  accounts?: AccountPool;
  webMode?: WebMode;
  videoModel?: VideoModel;
  imageModel?: string;
  projectId?: string;
  store?: SessionStore;
  /** Directory for per-session file originals used by /rewind; in memory when omitted. */
  checkpointRoot?: string;
  sandbox?: SandboxMode;
  jobsDir?: string;
  /** Records incoming client requests for diagnosing client behaviour. */
  trace?: (event: Record<string, unknown>) => void;
  /** On session/close, delete the web chats of sessions whose T3 Code thread was deleted. */
  cleanupDeletedT3Threads?: boolean;
  /** The Chrome named with --cdp: the pickers are filled from it. */
  cdpUrl?: string;
}): acp.AgentApp {
  const { backend } = opts;
  const accounts = opts.accounts ?? new AccountPool(backend);
  const defaultModel = opts.defaultModel ?? opts.startModel ?? getDefaultModelId();
  const namedModel = opts.defaultModel !== undefined || defaultModel === envValue("CHATRIG_DEFAULT_MODEL");
  const sessions = new Map<string, AcpSessionRecord>();
  const mcp = opts.mcp ?? new McpTools();
  const store = opts.store ?? new SessionStore();
  let terminalSupported = false;
  let clientName = "";

  async function createRecord(
    id: string,
    cwd: string,
    requestedServers: acp.McpServer[],
    signal: AbortSignal,
    initial?: ReturnType<AgentSession["snapshot"]>,
  ): Promise<AcpSessionRecord> {
    const models = backend.kind === "mock" ? await backend.listModels(false) : allModels(accounts, initial ? serviceOfModel(initial.model) : backend.provider ?? "qwen");
    // A built-in default that is gone from the list gives way to another model of its own service only.
    const model = initial?.model ?? (namedModel || models.some((item) => item.id === defaultModel)
      ? defaultModel
      : models.find((item) => serviceOfModel(item.id) === serviceOfModel(defaultModel))?.id ?? defaultModel);
    try {
      const tools = await mcp.discover([...requestedServers, ...(opts.mcpServers ?? [])], cwd, signal, id);
      signal.throwIfAborted();
      const session = new AgentSession({
        id, cwd, backend, model, tools, accounts,
        thinking: opts.thinking, autoSearch: opts.autoSearch, mode: opts.mode ?? DEFAULT_PERMISSION_MODE,
        maxSteps: opts.maxSteps, webMode: opts.webMode, videoModel: opts.videoModel ?? DEFAULT_VIDEO_MODEL,
        imageModel: opts.imageModel, projectId: opts.projectId,
        checkpointDir: opts.checkpointRoot ? path.join(opts.checkpointRoot, checkpointDirName(id)) : undefined,
        sandbox: opts.sandbox, jobsDir: opts.jobsDir,
      });
      if (initial) session.restore(initial);
      return {
        session, models, chats: [], projects: [], notifyChain: Promise.resolve(),
        inlineHistory: clientName.startsWith("t3"),
        cdpUrl: opts.cdpUrl,
      };
    } catch (err) {
      await mcp.close(id);
      throw err;
    }
  }

  const workspace = (cwd: string) => path.resolve(cwd || process.cwd());
  const save = (record: AcpSessionRecord) => {
    const state = record.session.snapshot();
    // A restart during /review must not leave the session in plan mode.
    store.save(record.session.id, record.session.cwd, record.savedMode ? { ...state, mode: record.savedMode } : state);
  };
  /** Deletes a session's own web chats (queued for later when that fails) and its local state. */
  const removeSession = async (id: string, ownedChats: readonly string[]) => {
    const { failed, skipped } = await deleteChats((account, service) => accounts.get(account, service), ownedChats, AbortSignal.timeout(30_000))
      .catch((err: Error) => ({ failed: ownedChats.map((chat) => ({ id: chat, error: err.message })), skipped: [] as string[] }));
    queueChatDeletions([...failed.map((chat) => chat.id), ...skipped]);
    store.remove(id);
    if (opts.checkpointRoot) fs.rmSync(path.join(opts.checkpointRoot, checkpointDirName(id)), { recursive: true, force: true });
  };
  const ready = (record: AcpSessionRecord, client: acp.AgentContext, replay = false) => {
    setImmediate(() => {
      queueSessionUpdate(record, client, { sessionUpdate: "available_commands_update", availableCommands: availableCommands(record.session.cwd, record.session.service) });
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
    // Not saved here, so a web chat of session/list: Gemini's ids are "c_<hex>", Claude's "cl_<uuid>".
    if (!saved && !/^([a-zA-Z0-9-]{1,80}|c_[0-9a-f]{1,78}|cl_[0-9a-f-]{36})$/i.test(sessionId)) {
      throw acp.RequestError.sessionNotFound(sessionId);
    }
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
        if (!saved) await resumeChat(record.session, sessionId);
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

  const trace = (method: string, params: unknown) => {
    if (!opts.trace) return;
    const p = (params ?? {}) as Record<string, unknown>;
    // Prompt text stays out of the log unless explicitly requested.
    const blocks = Array.isArray(p.prompt) ? (p.prompt as Array<{ type?: string; text?: string }>) : undefined;
    const prompt = !blocks ? undefined : envValue("CHATRIG_TRACE_PROMPTS") === "1"
      ? blocks.map((b) => (b.type === "text" ? b.text ?? "" : `[${b.type}]`)).join(" ").slice(0, 80)
      : blocks.map((b) => (b.type === "text" ? `text:${b.text?.length ?? 0}` : String(b.type))).join(",");
    opts.trace({
      method, sessionId: p.sessionId, configId: p.configId, value: p.value, modeId: p.modeId, cwd: p.cwd, prompt,
      clientInfo: (p.clientInfo as { name?: string } | undefined)?.name,
    });
  };

  return acp
    .agent({ name: cliName() })
    .onRequest(acp.methods.agent.initialize, async ({ params }) => {
      trace("initialize", params);
      clientName = params.clientInfo?.name?.toLowerCase() ?? "";
      terminalSupported = params.clientCapabilities?.terminal === true;
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {} },
          mcpCapabilities: { http: true, sse: true },
          promptCapabilities: {
            embeddedContext: true,
            image: true,
            audio: true,
          },
        },
        agentInfo: {
          name: cliName(),
          title: "chatrig",
          version: "0.2.2",
        },
      };
    })
    .onRequest(acp.methods.agent.session.new, async ({ params, client, signal }) => {
      trace("session.new", params);
      const sessionId = `qwen_${crypto.randomUUID().slice(0, 12)}`;
      const record = await createRecord(sessionId, workspace(params.cwd), params.mcpServers, signal);
      let resume = opts.resume;
      try {
        // With --project, the latest chat of that project.
        if (!resume && opts.continueLatest) resume = (await listWorkspaceChats(record.session.backend, record.session.projectId, signal))[0]?.id;
        if (resume) {
          await resumeChat(record.session, resume, opts.webMode, opts.defaultModel);
        } else if (opts.continueLatest) throw acp.RequestError.invalidParams(undefined, `No existing ${serviceName(record.session.service)} chats found.`);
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
      trace("session.list", params);
      const page = params?.cursor == null ? 1 : Number(params.cursor);
      if (!Number.isSafeInteger(page) || page < 1) throw acp.RequestError.invalidParams();
      const cwd = workspace(params?.cwd ?? process.cwd());
      const all = store.list();
      // Sessions that never reached Qwen have nothing to resume.
      const used = all.filter(({ entry }) => entry.state.chatId || entry.state.transcript.length > 0);
      const saved = params?.cwd ? used.filter(({ entry }) => entry.cwd === cwd) : used;
      const known = new Set([...all.map(({ id }) => id), ...saved.map(({ entry }) => entry.state.chatId)]);
      const local = page === 1 ? saved.map(({ id, entry }) => ({
        sessionId: id, cwd: entry.cwd, updatedAt: entry.updatedAt,
        title: sessionTitle(entry.state),
      })) : [];
      let web: QwenChatSummary[];
      try {
        web = await backend.listChats?.({ page }) ?? [];
      } catch (err) {
        if (!local.length) throw err;
        process.stderr.write(`[chatrig acp] Could not list web chats: ${(err as Error).message}\n`);
        return { sessions: local };
      }
      const online = web.filter(({ id }) => !known.has(id)).map((chat) => ({
        sessionId: chat.id, cwd, title: chat.title,
        updatedAt: chat.updatedAt && Number.isFinite(chat.updatedAt) ? new Date(chat.updatedAt * 1000).toISOString() : undefined,
      }));
      const sessionsByDate = [...local, ...online].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
      return { sessions: sessionsByDate, nextCursor: web.length ? String(page + 1) : undefined };
    })
    .onRequest(acp.methods.agent.session.load, ({ params, client, signal }) => {
      trace("session.load", params);
      return openExisting(params, client, signal, true);
    })
    .onRequest(acp.methods.agent.session.resume, ({ params, client, signal }) => {
      trace("session.resume", params);
      return openExisting(params, client, signal, false);
    })
    .onRequest(acp.methods.agent.session.close, async ({ params }) => {
      trace("session.close", params);
      const record = sessions.get(params.sessionId);
      if (!record) return {};
      if (record.configuring) throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      record.configuring = true;
      record.activeAbort?.abort();
      await record.activeDone;
      record.closed = true;
      sessions.delete(params.sessionId);
      await mcp.close(params.sessionId);
      // T3 Code deletes a thread with a plain session/close; its state database
      // tells the two apart. The helper daemon retries anything left over.
      if (opts.cleanupDeletedT3Threads && (await deletedT3Sessions([params.sessionId])).has(params.sessionId)) {
        await removeSession(params.sessionId, record.session.ownedChatIds);
      }
      return {};
    })
    .onRequest(acp.methods.agent.session.delete, async ({ params }) => {
      trace("session.delete", params);
      // A load still running would save the session again after it was deleted.
      if (loading.has(params.sessionId)) throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      const record = sessions.get(params.sessionId);
      if (record) {
        if (record.configuring) throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
        record.configuring = true;
        record.activeAbort?.abort();
        await record.activeDone;
        record.closed = true;
        sessions.delete(params.sessionId);
        await mcp.close(params.sessionId);
      }
      const saved = record ? undefined : store.read(params.sessionId);
      if (record || saved) {
        await removeSession(params.sessionId, record?.session.ownedChatIds ?? saved?.state.ownedChatIds ?? []);
      } else {
        // An entry of session/list that is a web chat without a local session.
        const known = store.list().some(({ entry }) => entry.state.chatId === params.sessionId);
        if (known) throw acp.RequestError.invalidParams(undefined, "Delete the local session that uses this chat instead.");
        // A session of this agent that is already gone, not a web chat.
        if (params.sessionId.startsWith("qwen_")) return {};
        const own = backend.provider ?? "qwen";
        const [service] = chatServices(params.sessionId, own);
        const target = service === own ? backend : accounts.get(backendAccount(backend), service);
        if (!target) throw acp.RequestError.internalError(undefined, `Could not delete the web chat: ${serviceName(service)} is not available in this session.`);
        const { failed } = await deleteChats(() => target, [chatRef(backendAccount(backend), params.sessionId)], AbortSignal.timeout(20_000));
        if (failed.length) throw acp.RequestError.internalError(undefined, `Could not delete the web chat: ${failed[0].error}`);
      }
      return {};
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async ({ params, client, signal }) => {
      trace("session.setConfigOption", params);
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
      trace("session.setMode", params);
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
      trace("session.prompt", params);
      const record = sessions.get(params.sessionId);
      if (!record) {
        throw acp.RequestError.sessionNotFound(params.sessionId);
      }
      if (record.configuring || record.closed) {
        throw acp.RequestError.invalidParams(undefined, "Wait for the active session operation to finish.");
      }
      const text = promptBlocksToText(params.prompt);
      // With attachments or @-mentions, the command is what the typed text block says.
      const typed = params.prompt.every((block) => block.type === "text") ? undefined : params.prompt.find((block) => block.type === "text");
      const head = typed ? typed.text : text;
      const attached = typed ? promptBlocksToText(params.prompt.filter((block) => block !== typed)) : "";
      const control = /^\/([\w-]+)(?:\s+(.*))?$/s.exec(head.trim());
      // /review and the user's own commands expand into a normal prompt.
      const expanded = control ? expandUserCommand(record.session.cwd, head, BUILTIN_COMMAND_NAMES) : undefined;
      if (expanded?.kind === "error") {
        queueSessionUpdate(record, client, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: expanded.message } });
        await record.notifyChain;
        return { stopReason: "end_turn" as const };
      }
      const named = expanded ? undefined : ACP_COMMANDS.find(({ name }) => name === control?.[1]);
      // A command beside attachments must not swallow them: a picture or a file makes it a message,
      // and so does text after a command that takes no argument.
      const isMessage = typed !== undefined && named !== undefined && named.name !== "steer" && (
        params.prompt.some((block) => block.type === "image" || block.type === "audio" || (block.type === "resource" && "blob" in block.resource))
        || (!named.input && Boolean(control?.[2]?.trim())));
      const command = isMessage ? undefined : named;
      const isSteer = command?.name === "steer";
      // A bare /steer beside an attachment steers with the attachment.
      if (isSteer && !control?.[2]?.trim() && !typed) {
        throw acp.RequestError.invalidParams(undefined, "Usage: /steer <instruction>.");
      }
      const previous = record.activeDone;
      if (previous && command && !isSteer) {
        throw acp.RequestError.invalidParams(undefined, "Wait for the active turn or cancel it before running this command.");
      }
      const previousPrompt = record.activePrompt;
      const ac = new AbortController();
      const expandedText = isSteer ? (control![2] ?? "").trim() : expanded?.prompt;
      const instruction = expandedText === undefined ? text : [expandedText, attached].filter(Boolean).join("\n\n");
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
          const reply = await runSlashCommand(head, record, client, ac.signal);
          if (reply !== undefined) {
            queueSessionUpdate(record, client, {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply },
            });
            await record.notifyChain;
            return { stopReason: ac.signal.aborted ? "cancelled" as const : "end_turn" as const };
          }
        }
        const { files, notes } = await uploadPromptFiles(record.session.backend, params.prompt, ac.signal);
        const steerText = previous && previousPrompt
          ? `# Interrupted request\n${previousPrompt}\n\n# Latest user instruction\n${instruction}`
          : instruction;
        const userText = [steerText, ...notes].filter(Boolean).join("\n\n");
        const previousChatId = record.session.chatId;
        record.session.contextWindow = record.models.find((m) => m.id === record.session.model)?.contextWindow;
        // /review runs read-only whatever the session mode is.
        const restoreMode = expanded?.readOnly && record.session.mode !== "plan" ? record.session.mode : undefined;
        if (restoreMode) {
          record.savedMode = restoreMode;
          record.session.mode = "plan";
        }
        const startedOn = record.session.backend;
        /** After a failover to another web chat or account, the pickers and commands are the new one's. */
        const followMove = () => {
          if (record.session.backend === startedOn) return;
          record.chats = [];
          record.projects = [];
          record.models = mergeCurrentModel(record.models, record.session.model);
          queueSessionUpdate(record, client, { sessionUpdate: "available_commands_update", availableCommands: availableCommands(record.session.cwd, record.session.service) });
          publishConfig(record, client);
        };
        /** The diffs of this turn's edits: a result's content would replace them in the client. */
        const diffs = new Map<string, acp.ToolCallContent>();
        const result = await record.session.runTurn(
          userText,
          {
            executeShell: terminalSupported
              ? (args, signal) => executeClientTerminal(client, record.session.id, record.session.cwd, args, signal, record.session.sandbox)
              : undefined,
            onPlan: (entries) => queueSessionUpdate(record, client, {
              sessionUpdate: "plan",
              entries: entries.map((entry) => ({ ...entry, priority: "medium" })),
            }),
            // Persist the accepted response id so a crash or restart resumes the same web chat.
            onCheckpoint: () => save(record),
            onNotice: (text) => queueSessionUpdate(record, client, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `_${text}_\n\n` },
            }),
            onUsage: (usage) => {
              const used = usage.input_tokens ?? usage.total_tokens;
              const size = record.models.find((m) => m.id === record.session.model)?.contextWindow;
              if (used && size) queueSessionUpdate(record, client, { sessionUpdate: "usage_update", used, size });
            },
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
              if (ev.diff) diffs.set(ev.toolCallId, { type: "diff", ...ev.diff });
              queueSessionUpdate(record, client, {
                sessionUpdate: "tool_call",
                toolCallId: ev.toolCallId,
                title: ev.title,
                name: ev.name,
                kind: ev.kind,
                status: "pending",
                rawInput: ev.rawInput,
                content: ev.diff ? [{ type: "diff", ...ev.diff }] : undefined,
                locations: ev.locations?.map((loc) => ({
                  path: loc.path,
                  line: loc.line ?? null,
                })),
              });
            },
            onToolUpdate: (ev) => {
              const diff = ev.status === "completed" ? diffs.get(ev.toolCallId) : undefined;
              queueSessionUpdate(record, client, {
                sessionUpdate: "tool_call_update",
                toolCallId: ev.toolCallId,
                status: ev.status,
                content: ev.output
                  ? [
                      ...(diff ? [diff] : []),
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
              // No "always" holds for a protected file, so it is not offered for one.
              const guarded = ev.protected === true;
              const permReq: acp.RequestPermissionRequest = {
                sessionId: record.session.id,
                toolCall: {
                  toolCallId: ev.toolCallId,
                  title: ev.title,
                  name: ev.name,
                  kind: ev.kind,
                  rawInput: ev.rawInput,
                  content: [
                    ...(ev.diff ? [{ type: "diff" as const, ...ev.diff }] : []),
                    {
                      type: "content" as const,
                      content: { type: "text" as const, text: JSON.stringify({ cwd: record.session.cwd, arguments: ev.rawInput }, null, 2) },
                    },
                  ],
                  locations: ev.locations?.map((loc) => ({
                    path: loc.path,
                    line: loc.line ?? null,
                  })),
                },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  ...(guarded ? [] : [{ optionId: "allow_always", name: "Always allow", kind: "allow_always" as const }]),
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
        ).finally(() => {
          if (restoreMode) record.session.mode = restoreMode;
          record.savedMode = undefined;
          followMove();
        });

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
              text: `\n\n**${serviceName(record.session.service)} Login / Verification Required**\n\n${err.message}\n${
                // Most of these errors already say what to run.
                err.message.includes("chatrig login")
                  ? ""
                  : `\nRun \`${cliCommand(`login ${record.session.service}`)}\` in your terminal (or complete sign-in/verification directly in the Chrome window), then retry your message.\n`
              }`,
            },
          });
          await record.notifyChain;
          return { stopReason: "end_turn" as const };
        }

        // A value the person typed was refused: the web chat had no part in it.
        const refused = err instanceof acp.RequestError && err.code === -32602;

        // A failed prompt makes clients such as T3 discard the ACP session and
        // start a new one, which loses the web chat. Report the error and keep it.
        queueSessionUpdate(record, client, {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: isQwenOverloaded(err)
              ? `\n\n**${serviceName(record.session.service)} is still overloaded after several retries.** Send the request again in a minute; the conversation continues from the last reply.\n`
              : refused
                ? `\n\n**Error:** ${err.message.replace(/^Invalid params: /, "")}\n`
                : `\n\n**${serviceName(record.session.service)} error:** ${(err as Error).message}\n`,
          },
        });
        await record.notifyChain;
        return { stopReason: "end_turn" as const };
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
  // Feed T3 Code's usage bars and close idle Chrome, one daemon per service; never block startup.
  for (const service of SERVICES) void inService(service, () => ensureHelperDaemon()).catch(() => {});

  // Without -m, sessions start on the default model, or on another service when only that one is signed in.
  const startModel = opts?.defaultModel ?? (isMockBackendEnabled() ? getDefaultModelId() : startingModel(getDefaultModelId()));
  const backend: QwenBackend = isMockBackendEnabled()
    ? new MockQwenBackend()
    : createBrowserBackend({ service: serviceOfModel(startModel), cdpUrl: opts?.cdpUrl, headless: opts?.headless });

  const accounts = new AccountPool(backend, backend.kind === "browser"
    ? {
        create: (account, service) => createBrowserBackend({
          service, account, headless: opts?.headless,
          // --cdp names the Chrome of the account in use; another account has its own.
          cdpUrl: account === currentAccount() ? opts?.cdpUrl : undefined,
        }),
      }
    : {});
  const mcp = new McpTools();
  const persistent = backend.kind === "browser" || envValue("CHATRIG_HOME");
  const store = new SessionStore(persistent ? sessionsDir() : undefined);
  const trace = persistent ? makeFileTracer(path.join(getHarnessPaths().logsDir, "acp-trace.ndjson")) : undefined;
  const checkpointRoot = persistent ? path.join(getHarnessPaths().home, "checkpoints") : undefined;
  const jobsDir = persistent ? path.join(getHarnessPaths().home, "jobs") : undefined;
  const app = createAcpAgentApp({ ...opts, startModel, backend, accounts, mcp, store, trace, checkpointRoot, jobsDir, cleanupDeletedT3Threads: backend.kind === "browser" });

  const stdoutWeb = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const stdinWeb = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(stdoutWeb, stdinWeb);

  const connection = app.connect(stream);
  try {
    await connection.closed;
  } finally {
    await mcp.close();
    await accounts.close();
    await backend.close?.();
  }
}
