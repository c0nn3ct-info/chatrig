import crypto from "node:crypto";
import { QwenApiError } from "../errors.js";
import type { QwenUsageLimits } from "./limits.js";
import type { QwenBilling, UsageRecord } from "./usage-ledger.js";
import { buildVideoMetadata, WEB_MODES, type VideoModel, type WebChatType, type WebMode, type WebSubType } from "./web-modes.js";
import {
  DEFAULT_FALLBACK_MODELS,
  type QwenModelInfo,
  type ThinkingSetting,
} from "../config.js";

export const QWEN_WEB_CLIENT_VERSION = "0.3.55";

export const DEFAULT_IMAGE_MODEL = "qwen-image-3.0";
export const DEFAULT_IMAGE_SIZE = "1:1";

export type QwenChatType = WebChatType | "t2i" | "image_edit" | "i2v";
export type QwenSubChatType = QwenChatType | WebSubType;

export interface QwenImageModelInfo {
  id: string;
  name: string;
  description: string;
  defaultSize: string;
  sizes: string[];
  memberOnly?: boolean;
}

export const IMAGE_SIZES = ["1:1", "3:4", "4:3", "16:9", "9:16"];

// Mirrors the web client's image model catalog (qwen-chat-fe main.js).
export const IMAGE_MODELS: QwenImageModelInfo[] = [
  {
    id: "qwen-image-3.0",
    name: "Qwen-Image 3.0",
    description: "Balances quality and speed",
    defaultSize: "16:9",
    sizes: IMAGE_SIZES,
  },
  {
    id: "qwen-image-3.0-pro",
    name: "Qwen-Image 3.0 Pro",
    description: "Rich details, realistic textures (member only)",
    defaultSize: "auto",
    sizes: ["auto", ...IMAGE_SIZES],
    memberOnly: true,
  },
];

export function getImageModelInfo(id: string): QwenImageModelInfo | undefined {
  return IMAGE_MODELS.find((m) => m.id === id);
}

export function resolveImageSize(
  modelId: string,
  requested: string | undefined,
  hasInputImages: boolean,
): string {
  const info = getImageModelInfo(modelId);
  if (hasInputImages && (!requested || requested === "origin")) return "origin";
  if (requested && (info ? info.sizes.includes(requested) : IMAGE_SIZES.includes(requested))) {
    return requested;
  }
  return info?.defaultSize ?? DEFAULT_IMAGE_SIZE;
}

export interface QwenCompletionFile {
  type: string;
  name: string;
  file_type: string;
  showType: string;
  file_class: string;
  status: "uploaded";
  url: string;
  id?: string;
  size?: number;
  file?: {
    id: string;
    filename: string;
    meta: { name: string; size: number; content_type: string; parse_meta: { parse_status: "success" } };
  };
}

export interface QwenUploadedFile {
  id: string;
  url: string;
  name: string;
  fileType: string;
  size: number;
}

export function asCompletionFile(upload: QwenUploadedFile): QwenCompletionFile {
  const type = ["image", "audio", "video"].find((prefix) => upload.fileType.startsWith(`${prefix}/`)) ?? "file";
  return {
    type, name: upload.name, file_type: upload.fileType, showType: type, status: "uploaded",
    file_class: type === "image" ? "vision" : type === "file" ? "document" : type,
    url: upload.url, id: upload.id, size: upload.size,
    ...(type === "file" && {
      file: {
        id: upload.id,
        filename: upload.name,
        meta: { name: upload.name, size: upload.size, content_type: upload.fileType, parse_meta: { parse_status: "success" } },
      },
    }),
  };
}

export function formatQwenTimezoneHeader(date: Date = new Date()): string {
  return date.toString().replace(/\s*\(.+\)$/, "");
}

export interface QwenFeatureConfig {
  thinking_enabled: boolean;
  output_schema: "phase";
  research_mode: "normal" | "advance";
  auto_thinking: boolean;
  thinking_mode: "Thinking" | "Auto" | "Fast";
  thinking_format?: "summary";
  auto_search: boolean;
}

export interface QwenNewChatRequest {
  chatId: "";
  models: [string];
  project_id: string;
  timestamp: number;
  chat_type: QwenChatType;
  chat_mode: "normal";
}

export interface QwenCompletionMessage {
  id: null;
  fid: string;
  parentId: string | null;
  childrenIds: [string];
  role: "user";
  content: string;
  user_action: "chat";
  files: QwenCompletionFile[];
  timestamp: number;
  models: [string];
  model: "";
  chat_type: QwenChatType;
  feature_config: QwenFeatureConfig;
  extra: { meta: { subChatType: QwenSubChatType; size?: string; model?: string; biz_data?: string; videoGenerationMode?: string } };
  sub_chat_type: QwenSubChatType;
  parent_id: string | null;
}

export interface QwenCompletionRequest {
  stream: boolean;
  version: "2.1";
  incremental_output: true;
  chatId: string;
  parentId: string;
  chat_id: string;
  chat_mode: "normal";
  model: string;
  parent_id: string | null;
  messages: [QwenCompletionMessage];
  timestamp: number;
  size?: string;
}

export interface QwenUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  output_tokens_details?: {
    reasoning_tokens?: number;
    text_tokens?: number;
  };
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  input_tokens_details?: {
    text_tokens?: number;
  };
}

export interface QwenNativeFunctionCall {
  id?: string;
  name: string;
  arguments: string;
}

export interface QwenTurnResult {
  chatId: string;
  responseId?: string;
  thought: string;
  answer: string;
  functionCalls?: QwenNativeFunctionCall[];
  images?: string[];
  /** Download links of other generated media (audio, video), originals first. */
  media?: string[];
  usage?: QwenUsage;
  aborted?: boolean;
}

export interface QwenMediaJob {
  taskId: string;
  chatId: string;
  responseId: string;
  chatType: QwenChatType;
  subChatType: QwenSubChatType;
  status: "running" | "success" | "failed";
  createdAt: string;
  updatedAt: string;
  answer?: string;
  error?: string;
}

export interface QwenStreamCallbacks {
  /** Status messages such as automatic retries while Qwen Web is overloaded. */
  onNotice?: (text: string) => void;
  onResponseCreated?: (info: { chatId: string; responseId: string; parentId?: string }) => void;
  onThoughtDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onUsage?: (usage: QwenUsage) => void;
}

export interface QwenAuthStatus {
  authenticated: boolean;
  reason?: string;
  /** The service itself showed there is no sign-in; absent when the check could not tell. */
  signedOut?: boolean;
  userId?: string;
  chatCount?: number;
}

export interface QwenStreamTurnParams {
  chatId: string;
  parentId: string | null;
  model: string;
  content: string;
  thinking: ThinkingSetting;
  autoSearch: boolean;
  chatType?: QwenChatType;
  imageModel?: string;
  imageSize?: string;
  files?: QwenCompletionFile[];
  webMode?: WebMode;
  advancedResearch?: boolean;
  videoModel?: VideoModel;
  videoRatio?: string;
  videoDuration?: number;
  /** A tool of the provider's web app to switch on for this turn (Gemini: deep_research, canvas, ...). */
  webTool?: string;
  /** Start the chat as one the service keeps out of its history (Gemini's temporary chats). */
  temporary?: boolean;
  /**
   * The turn offers tools the client runs (the OpenAI proxy's `tools`): a service whose model reaches for its own
   * web search or widgets instead is asked again to call the client's tool when one fits.
   */
  clientTools?: boolean;
  /** Answer a question a running task asked (Gemini Tasks): an offered option or text. */
  taskAnswer?: string;
  /** The chat of the task that taskAnswer answers. */
  taskChatId?: string;
}

export interface QwenChatSummary {
  id: string;
  title: string;
  chatType: string;
  updatedAt?: number;
  createdAt?: number;
  pinned?: boolean;
  projectId?: string;
}

export interface QwenChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parentId: string | null;
  childrenIds: string[];
  model?: string;
  timestamp?: number;
  images?: string[];
  files?: QwenCompletionFile[];
  extraMeta?: Record<string, unknown>;
}

export interface QwenChatHistory {
  chatId: string;
  title: string;
  chatType: string;
  models: string[];
  currentId: string | null;
  currentResponseIds: string[];
  messages: QwenChatMessage[];
  /** True when Qwen reports older messages beyond this page. */
  hasMoreOlder?: boolean;
  /** Pass this cursor back to getChatHistory to fetch the preceding page. */
  olderCursor?: string;
}

export interface QwenChatHistoryOptions {
  /** Load up to N user turns (each turn is a user message and its reply). */
  turns?: number;
  olderCursor?: string;
  /** The previous page's oldest message parentId, when known. */
  olderBoundaryId?: string | null;
}

export type QwenApiMethod = "GET" | "POST" | "PUT" | "DELETE";

/** Projects of a service: named spaces with an instruction that new chats can be started in. */
export interface BackendProjects {
  list(signal?: AbortSignal): Promise<import("./workspace-api.js").QwenProject[]>;
  get(id: string, signal?: AbortSignal): Promise<import("./workspace-api.js").QwenProject>;
  create(input: { name: string; instruction?: string }, signal?: AbortSignal): Promise<string>;
  update(id: string, changes: { name?: string; instruction?: string }, signal?: AbortSignal): Promise<void>;
  remove(id: string, signal?: AbortSignal): Promise<void>;
  chats(id: string, page: number, signal?: AbortSignal): Promise<QwenChatSummary[]>;
}

export interface QwenBackend {
  readonly kind: "browser" | "mock";
  /** The web chat service behind this backend (default "qwen"). */
  readonly provider?: "qwen" | "gemini" | "chatgpt" | "claude";
  /** Built-in tools this backend cannot serve; sessions do not offer them. */
  readonly excludedTools?: ReadonlySet<string>;
  /** The web address of a chat, for links in summaries and reports. */
  chatUrl?(chatId: string): string;
  /**
   * False when a chat cannot continue from an earlier reply (rewind then starts
   * a new chat with the conversation so far). Default true.
   */
  readonly canBranch?: boolean;
  /** False when chats cannot be cloned (a "fork" subagent then gets the conversation as text). Default true. */
  readonly canFork?: boolean;
  /** Deletes a web chat; without it, chats are deleted through the Qwen Web API. */
  deleteChat?(chatId: string, signal?: AbortSignal): Promise<void>;
  /** Copies a chat from its latest reply (a forked sub-agent continues there); without it, the Qwen Web API clones. */
  cloneChat?(chatId: string, signal?: AbortSignal): Promise<{ id: string; title: string }>;
  /** The service's projects (Gemini notebooks); without it, projects use the Qwen Web API. */
  readonly projectsApi?: BackendProjects;
  checkAuthStatus(opts?: { createTabIfMissing?: boolean }): Promise<QwenAuthStatus>;
  listModels(forceRefresh?: boolean): Promise<QwenModelInfo[]>;
  createChat(modelId: string, chatType?: QwenChatType, projectId?: string, signal?: AbortSignal): Promise<string>;
  /** Runs an action in the session's test browser tab (open, snapshot, click, type, screenshot, ...). */
  browserAction?(key: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ url: string; title: string; text: string; screenshot?: Buffer }>;
  /** Plan price, credit balance and credit history of the Qwen Web account. */
  getBilling?(signal?: AbortSignal): Promise<QwenBilling>;
  /** This machine's logged Qwen Web requests since `sinceMs`. */
  readUsage?(sinceMs?: number): UsageRecord[];
  /** Plan, credit pools, per-model daily caps and agent credits of the Qwen Web account. */
  getUsageLimits?(signal?: AbortSignal): Promise<QwenUsageLimits>;
  /** Renders a page in a separate browser tab and returns its visible text. */
  renderPage?(url: string, signal?: AbortSignal): Promise<{ title: string; text: string; status?: number; urls?: string[] }>;
  /** Calls a chat.qwen.ai `/api/v2` endpoint and returns its `data` payload. */
  apiRequest?(method: QwenApiMethod, apiPath: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
  listChats?(opts?: { page?: number; signal?: AbortSignal }): Promise<QwenChatSummary[]>;
  getChatHistory?(chatId: string, opts?: QwenChatHistoryOptions): Promise<QwenChatHistory>;
  downloadImage?(url: string, signal?: AbortSignal): Promise<Buffer>;
  uploadFile?(file: { name: string; mime: string; data: Buffer; signal?: AbortSignal }): Promise<QwenUploadedFile>;
  listMediaJobs?(): Promise<QwenMediaJob[]>;
  refreshMediaJob?(taskId: string, signal?: AbortSignal): Promise<QwenMediaJob | undefined>;
  streamTurn(
    params: QwenStreamTurnParams,
    callbacks: QwenStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<QwenTurnResult>;
  close?(): Promise<void>;
}

export function buildFeatureConfig(
  thinking: ThinkingSetting,
  autoSearch: boolean,
): QwenFeatureConfig {
  if (thinking === "disabled") {
    return {
      thinking_enabled: false,
      output_schema: "phase",
      research_mode: "normal",
      auto_thinking: false,
      thinking_mode: "Fast",
      thinking_format: "summary",
      auto_search: autoSearch,
    };
  }
  if (thinking === "auto") {
    return {
      thinking_enabled: true,
      output_schema: "phase",
      research_mode: "normal",
      auto_thinking: true,
      thinking_mode: "Auto",
      thinking_format: "summary",
      auto_search: autoSearch,
    };
  }
  return {
    thinking_enabled: true,
    output_schema: "phase",
    research_mode: "normal",
    auto_thinking: false,
    thinking_mode: "Thinking",
    thinking_format: "summary",
    auto_search: autoSearch,
  };
}

export function buildNewChatRequest(
  modelId: string,
  nowMs: number = Date.now(),
  chatType: QwenChatType = "t2t",
  projectId = "",
): QwenNewChatRequest {
  return {
    chatId: "",
    models: [modelId],
    project_id: projectId,
    timestamp: Math.trunc(nowMs),
    chat_type: chatType,
    chat_mode: "normal",
  };
}

export function buildCompletionRequest(opts: {
  chatId: string;
  parentId?: string | null;
  model: string;
  content: string;
  thinking?: ThinkingSetting;
  autoSearch?: boolean;
  nowMs?: number;
  fid?: string;
  childId?: string;
  chatType?: QwenChatType;
  imageModel?: string;
  imageSize?: string;
  files?: QwenCompletionFile[];
  webMode?: WebMode;
  advancedResearch?: boolean;
  videoModel?: VideoModel;
  videoRatio?: string;
  videoDuration?: number;
}): QwenCompletionRequest {
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const parentNullable = opts.parentId && opts.parentId.length > 0 ? opts.parentId : null;
  const parentStr = parentNullable ?? "";
  const fid = opts.fid ?? crypto.randomUUID();
  const childId = opts.childId ?? crypto.randomUUID();
  const web = opts.webMode && opts.webMode !== "chat" ? WEB_MODES[opts.webMode] : undefined;
  const files = opts.files ?? [];
  const hasImageInput = files.some((file) => file.type === "image");
  let chatType = web?.chatType ?? opts.chatType ?? "t2t";
  if (opts.webMode === "video" && hasImageInput) chatType = "i2v";
  if (opts.webMode === "image" && hasImageInput) chatType = "image_edit";
  const isImage = chatType === "t2i" || chatType === "image_edit";
  const subType = isImage ? chatType : web?.subType ?? chatType;
  const imageSize =
    opts.imageSize ?? (chatType === "image_edit" || (isImage && hasImageInput) ? "origin" : DEFAULT_IMAGE_SIZE);
  const featureConfig: QwenFeatureConfig = isImage
    ? {
        thinking_enabled: false,
        output_schema: "phase",
        research_mode: "normal",
        auto_thinking: false,
        thinking_mode: "Fast",
        auto_search: opts.autoSearch ?? true,
      }
    : buildFeatureConfig(
        subType === "deep_research" || subType === "deep_research_webdev" ? "disabled" : opts.thinking ?? "enabled",
        subType === "search" || (opts.autoSearch ?? false),
      );
  if (subType === "deep_research" && opts.advancedResearch) featureConfig.research_mode = "advance";
  const videoMetadata = opts.webMode === "video"
    ? buildVideoMetadata({ model: opts.videoModel, ratio: opts.videoRatio, duration: opts.videoDuration, files })
    : undefined;

  const request: QwenCompletionRequest = {
    stream: !(web && "async" in web),
    version: "2.1",
    incremental_output: true,
    chatId: opts.chatId,
    parentId: parentStr,
    chat_id: opts.chatId,
    chat_mode: "normal",
    model: opts.model,
    parent_id: parentNullable,
    messages: [
      {
        id: null,
        fid,
        parentId: parentNullable,
        childrenIds: [childId],
        role: "user",
        content: opts.content,
        user_action: "chat",
        files,
        timestamp: nowSec,
        models: [opts.model],
        model: "",
        chat_type: chatType,
        feature_config: featureConfig,
        extra: {
          meta: isImage
            ? {
                subChatType: chatType,
                size: imageSize,
                model: opts.imageModel ?? DEFAULT_IMAGE_MODEL,
              }
            : { subChatType: subType, ...videoMetadata },
        },
        sub_chat_type: subType,
        parent_id: parentNullable,
      },
    ],
    timestamp: nowSec,
  };
  if (isImage) {
    request.size = imageSize;
  } else if (videoMetadata) {
    request.size = videoMetadata.size;
  }
  return request;
}

export function parseAsyncCompletion(payload: unknown): {
  responseId: string;
  parentId?: string;
  taskId?: string;
  answer: string;
} {
  const data = (payload as { data?: Record<string, unknown> } | null)?.data;
  if (typeof data?.message_id !== "string" || !data.message_id) {
    throw new Error("Qwen returned no message ID for the asynchronous turn.");
  }
  const message = Array.isArray(data.messages) ? data.messages.at(-1) : undefined;
  const taskId: unknown = message?.extra?.wanx?.task_id ?? message?.extra?.aipodcast?.task_id;
  return {
    responseId: data.message_id,
    parentId: typeof data.parent_id === "string" ? data.parent_id : undefined,
    taskId: typeof taskId === "string" && taskId ? taskId : undefined,
    answer: typeof message?.content === "string" ? message.content : "",
  };
}

export interface QwenDeltaFunctionCallChunk {
  index?: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export type ParsedQwenSseEvent =
  | { type: "done" }
  | {
      type: "response.created";
      chatId: string;
      responseId: string;
      parentId?: string;
    }
  | {
      type: "delta";
      phase: string;
      status?: string;
      role?: string;
      content: string;
      summaryTitle?: string;
      summaryThought?: string;
      functionCalls?: QwenDeltaFunctionCallChunk[];
      imageUrls?: string[];
      responseId?: string;
      usage?: QwenUsage;
      errorMessage?: string;
    }
  | { type: "error"; message: string; code?: string | number }
  | { type: "ignore" };

function joinStringArray(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const parts = value.filter((item): item is string => typeof item === "string");
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return undefined;
}

export function extractImageUrls(extra: unknown): string[] {
  const urls: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const infos = obj.resource_infos;
    if (Array.isArray(infos)) {
      for (const item of infos) {
        if (item && typeof item === "object") {
          const entry = item as Record<string, unknown>;
          // image_edit streams list the input reference first; only outputs are results.
          if (entry.type === "ref_image") continue;
          const image = entry.image;
          if (typeof image === "string" && image.trim()) {
            urls.push(image.trim());
          }
        }
      }
    }
    if (obj.tool_result && typeof obj.tool_result === "object") {
      visit(obj.tool_result);
    }
    if (obj.wanx && typeof obj.wanx === "object") {
      visit(obj.wanx);
    }
  };
  visit(extra);
  return [...new Set(urls)];
}

export function parseQwenSseLine(rawLine: string): ParsedQwenSseEvent {
  const line = rawLine.trim();
  if (!line || line.startsWith(":")) {
    return { type: "ignore" };
  }
  if (!line.startsWith("data:")) {
    return { type: "ignore" };
  }

  const payloadText = line.slice(5).trim();
  if (!payloadText) {
    return { type: "ignore" };
  }
  if (payloadText === "[DONE]") {
    return { type: "done" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return { type: "ignore" };
  }

  if (!parsed || typeof parsed !== "object") {
    return { type: "ignore" };
  }

  const obj = parsed as Record<string, unknown>;

  if (obj["response.created"] && typeof obj["response.created"] === "object") {
    const created = obj["response.created"] as Record<string, unknown>;
    const chatId = typeof created.chat_id === "string" ? created.chat_id : "";
    const responseId = typeof created.response_id === "string" ? created.response_id : "";
    const parentId = typeof created.parent_id === "string" ? created.parent_id : undefined;
    if (responseId) {
      return { type: "response.created", chatId, responseId, parentId };
    }
  }

  if (obj.error && typeof obj.error === "object") {
    const err = obj.error as Record<string, unknown>;
    const message =
      (typeof err.message === "string" && err.message) ||
      (typeof err.detail === "string" && err.detail) ||
      JSON.stringify(err);
    const code =
      typeof err.code === "string" || typeof err.code === "number" ? err.code : undefined;
    return { type: "error", message, code };
  }

  if (obj.success === false && typeof obj.data === "object" && obj.data) {
    const d = obj.data as Record<string, unknown>;
    const msg =
      (typeof d.details === "string" && d.details) ||
      (typeof d.message === "string" && d.message) ||
      JSON.stringify(obj);
    return { type: "error", message: msg };
  }

  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  if (choices.length === 0) {
    return { type: "ignore" };
  }

  const first = choices[0] as Record<string, unknown> | undefined;
  const delta = (first?.delta && typeof first.delta === "object"
    ? first.delta
    : first?.message && typeof first.message === "object"
      ? first.message
      : undefined) as Record<string, unknown> | undefined;

  if (!delta) {
    return { type: "ignore" };
  }

  const phase = typeof delta.phase === "string" ? delta.phase : "answer";
  const status = typeof delta.status === "string" ? delta.status : undefined;
  const content = typeof delta.content === "string" ? delta.content : "";
  const extra = delta.extra && typeof delta.extra === "object"
    ? (delta.extra as Record<string, unknown>)
    : undefined;
  const summaryTitleObj = extra?.summary_title as Record<string, unknown> | undefined;
  const summaryThoughtObj = extra?.summary_thought as Record<string, unknown> | undefined;
  const summaryTitle = joinStringArray(summaryTitleObj?.content);
  const summaryThought = joinStringArray(summaryThoughtObj?.content);
  const responseId = typeof obj.response_id === "string" ? obj.response_id : undefined;
  const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as QwenUsage) : undefined;

  const functionCalls: QwenDeltaFunctionCallChunk[] = [];
  if (delta.function_call && typeof delta.function_call === "object") {
    const fc = delta.function_call as Record<string, unknown>;
    const id =
      (typeof fc.id === "string" && fc.id) ||
      (typeof delta.function_id === "string" && delta.function_id) ||
      undefined;
    const name =
      (typeof fc.name === "string" && fc.name) ||
      (typeof delta.tool_name === "string" && delta.tool_name) ||
      undefined;
    const args = typeof fc.arguments === "string" ? fc.arguments : undefined;
    if (name !== undefined || args !== undefined) {
      functionCalls.push({ id, name, arguments: args });
    }
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const item of delta.tool_calls) {
      if (!item || typeof item !== "object") continue;
      const tc = item as Record<string, unknown>;
      const fn =
        tc.function && typeof tc.function === "object"
          ? (tc.function as Record<string, unknown>)
          : undefined;
      const index = typeof tc.index === "number" ? tc.index : undefined;
      const id = typeof tc.id === "string" ? tc.id : undefined;
      const name = typeof fn?.name === "string" ? fn.name : undefined;
      const args = typeof fn?.arguments === "string" ? fn.arguments : undefined;
      if (name !== undefined || args !== undefined || id !== undefined) {
        functionCalls.push({ index, id, name, arguments: args });
      }
    }
  }

  const imageUrls = extractImageUrls(extra);

  return {
    type: "delta",
    phase,
    status,
    role: typeof delta.role === "string" ? delta.role : undefined,
    content,
    summaryTitle,
    summaryThought,
    functionCalls: functionCalls.length > 0 ? functionCalls : undefined,
    imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
    responseId,
    usage,
  };
}

const SERVER_INTERNAL_PHASES = new Set([
  "thinking_summary",
  "think",
  "thinking",
  "web_search",
  "search",
  "code_interpreter",
]);

/**
 * Qwen Web streams native function-call arguments cumulatively (each frame
 * repeats the whole string so far); OpenAI-style streams send increments.
 */
function mergeArgumentChunk(current: string, chunk: string): string {
  if (current && chunk.startsWith(current)) return chunk;
  return current + chunk;
}

function isCompleteJsonObject(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function normalizeNativeFunctionCallObject(fc: QwenNativeFunctionCall): Record<string, unknown> {
  const raw = fc.arguments.trim();
  if (!raw) {
    return { name: fc.name, arguments: {} };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (
        (keys.length === 1 && keys[0] === "arguments") ||
        (keys.length === 2 && obj.name === fc.name && "arguments" in obj)
      ) {
        const inner = obj.arguments;
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          return { name: fc.name, arguments: inner };
        }
      }
      return { name: fc.name, arguments: obj };
    }
  } catch {
    // Keep raw string so extractToolCalls reports a self-correcting ToolParseError
  }
  return { name: fc.name, arguments: raw };
}

export class QwenSseAccumulator {
  chatId: string;
  responseId?: string;
  thought = "";
  answer = "";
  usage?: QwenUsage;
  done = false;
  error?: string;
  // t2i streams carry the server's internal generate_image function_call deltas;
  // those are the web UI's own image pipeline, not client tool requests.
  imageMode = false;
  // Web tools can follow a finished narration segment in the same stream.
  waitForStreamEnd = false;
  /**
   * Set when the model issued a native function call that the Qwen server
   * rejected ("Tool X does not exists."). The call is meant for the client, so
   * the stream should stop here and the call runs locally.
   */
  stoppedForNativeCall = false;

  private lastSummaryTitle = "";
  private lastSummaryThought = "";
  private emittedSummaryBlock = false;
  private finishedAnswer = false;
  private completedFunctionCalls: QwenNativeFunctionCall[] = [];
  private activeFunctionCall: QwenNativeFunctionCall | null = null;
  private indexedToolCalls = new Map<number, QwenNativeFunctionCall>();
  private splitFunctionCallOnNextArgs = false;
  private imageBuffer = "";
  private collectedImages: string[] = [];

  constructor(chatId: string) {
    this.chatId = chatId;
  }

  private pushImage(url: string): void {
    const trimmed = url.trim();
    if (trimmed && !this.collectedImages.includes(trimmed)) {
      this.collectedImages.push(trimmed);
    }
  }

  private flushImageBuffer(): void {
    const text = this.imageBuffer.trim();
    this.imageBuffer = "";
    if (!text) return;
    const urls = text.match(/https?:\/\/[^\s"'<>]+/g);
    if (urls && urls.length > 0) {
      for (const url of urls) {
        this.pushImage(url);
      }
    } else {
      this.pushImage(text);
    }
  }

  private emitThought(delta: string, callbacks?: QwenStreamCallbacks): void {
    if (!delta) return;
    this.thought += delta;
    callbacks?.onThoughtDelta?.(delta);
  }

  private emitAnswer(delta: string, callbacks?: QwenStreamCallbacks): void {
    if (!delta) return;
    this.answer += delta;
    callbacks?.onTextDelta?.(delta);
  }

  private accumulateFunctionCallChunks(
    chunks: QwenDeltaFunctionCallChunk[],
    status?: string,
  ): void {
    for (const chunk of chunks) {
      if (typeof chunk.index === "number") {
        let existing = this.indexedToolCalls.get(chunk.index);
        if (!existing) {
          existing = {
            id: chunk.id,
            name: chunk.name ?? "",
            arguments: "",
          };
          this.indexedToolCalls.set(chunk.index, existing);
        } else {
          if (chunk.id && !existing.id) existing.id = chunk.id;
          if (chunk.name && !existing.name) existing.name = chunk.name;
        }
        if (chunk.arguments) {
          existing.arguments = mergeArgumentChunk(existing.arguments, chunk.arguments);
        }
        continue;
      }

      const name = chunk.name?.trim();
      const argsDelta = chunk.arguments ?? "";

      if (!this.activeFunctionCall) {
        if (!name) continue;
        this.activeFunctionCall = {
          id: chunk.id,
          name,
          arguments: argsDelta,
        };
        this.splitFunctionCallOnNextArgs = false;
      } else {
        const idChanged = Boolean(
          chunk.id && this.activeFunctionCall.id && chunk.id !== this.activeFunctionCall.id,
        );
        const nameChanged = Boolean(name && name !== this.activeFunctionCall.name);

        if (idChanged || nameChanged) {
          this.completedFunctionCalls.push(this.activeFunctionCall);
          this.activeFunctionCall = {
            id: chunk.id,
            name: name ?? this.activeFunctionCall.name,
            arguments: argsDelta,
          };
          this.splitFunctionCallOnNextArgs = false;
        } else if (argsDelta === "" && isCompleteJsonObject(this.activeFunctionCall.arguments)) {
          // Empty arguments after a complete JSON object marks either a trailing status chunk
          // or the opening frame of a second call to the same function.
          this.splitFunctionCallOnNextArgs = true;
        } else if (this.splitFunctionCallOnNextArgs && argsDelta.length > 0) {
          this.completedFunctionCalls.push(this.activeFunctionCall);
          this.activeFunctionCall = {
            id: chunk.id,
            name: name ?? this.activeFunctionCall.name,
            arguments: argsDelta,
          };
          this.splitFunctionCallOnNextArgs = false;
        } else {
          if (chunk.id && !this.activeFunctionCall.id) {
            this.activeFunctionCall.id = chunk.id;
          }
          this.activeFunctionCall.arguments = mergeArgumentChunk(this.activeFunctionCall.arguments, argsDelta);
        }
      }

      if (status === "finished" && this.activeFunctionCall) {
        this.completedFunctionCalls.push(this.activeFunctionCall);
        this.activeFunctionCall = null;
        this.splitFunctionCallOnNextArgs = false;
      }
    }
  }

  private collectFunctionCalls(): QwenNativeFunctionCall[] {
    const all: QwenNativeFunctionCall[] = [...this.completedFunctionCalls];
    if (this.activeFunctionCall && this.activeFunctionCall.name) {
      all.push(this.activeFunctionCall);
    }
    const sortedIndices = [...this.indexedToolCalls.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const tc = this.indexedToolCalls.get(idx);
      if (tc && tc.name) {
        all.push(tc);
      }
    }
    return all;
  }

  feedLine(rawLine: string, callbacks?: QwenStreamCallbacks): ParsedQwenSseEvent {
    const evt = parseQwenSseLine(rawLine);

    if (evt.type === "ignore" || this.stoppedForNativeCall) {
      return evt.type === "ignore" ? evt : { type: "ignore" };
    }

    if (evt.type === "done") {
      this.done = true;
      return evt;
    }

    if (evt.type === "error") {
      this.error = evt.message;
      return evt;
    }

    if (evt.type === "response.created") {
      // Some turns stream multiple candidate responses (response_index 0/1);
      // keep only the first one, which the server also marks as current.
      if (this.responseId && evt.responseId !== this.responseId) {
        return { type: "ignore" };
      }
      if (evt.chatId) {
        this.chatId = evt.chatId;
      }
      this.responseId = evt.responseId;
      callbacks?.onResponseCreated?.({
        chatId: this.chatId,
        responseId: evt.responseId,
        parentId: evt.parentId,
      });
      return evt;
    }

    if (evt.responseId && this.responseId && evt.responseId !== this.responseId) {
      return { type: "ignore" };
    }
    if (evt.responseId && !this.responseId) {
      this.responseId = evt.responseId;
    }
    if (evt.usage) {
      this.usage = evt.usage;
      callbacks?.onUsage?.(evt.usage);
    }

    if (evt.functionCalls && !this.imageMode && !SERVER_INTERNAL_PHASES.has(evt.phase)) {
      this.accumulateFunctionCallChunks(evt.functionCalls, evt.status);
    }

    if (
      evt.role === "function" &&
      !this.imageMode &&
      !SERVER_INTERNAL_PHASES.has(evt.phase) &&
      this.collectFunctionCalls().length > 0
    ) {
      this.stoppedForNativeCall = true;
      this.finishedAnswer = true;
      this.done = true;
      return { type: "ignore" };
    }

    if (evt.phase === "image_gen") {
      if (evt.content) {
        this.imageBuffer += evt.content;
      }
      for (const url of evt.imageUrls ?? []) {
        this.pushImage(url);
      }
      if (evt.status === "finished") {
        this.flushImageBuffer();
      }
      return evt;
    }

    if (evt.phase === "thinking_summary") {
      if (evt.summaryTitle && evt.summaryTitle !== this.lastSummaryTitle) {
        if (evt.summaryTitle.startsWith(this.lastSummaryTitle) && this.lastSummaryTitle.length > 0) {
          this.emitThought(evt.summaryTitle.slice(this.lastSummaryTitle.length), callbacks);
        } else {
          const prefix = this.emittedSummaryBlock ? "\n" : "";
          this.emitThought(`${prefix}${evt.summaryTitle}\n`, callbacks);
          this.emittedSummaryBlock = true;
        }
        this.lastSummaryTitle = evt.summaryTitle;
      }

      if (evt.summaryThought && evt.summaryThought !== this.lastSummaryThought) {
        if (evt.summaryThought.startsWith(this.lastSummaryThought)) {
          this.emitThought(evt.summaryThought.slice(this.lastSummaryThought.length), callbacks);
        } else {
          const prefix = this.emittedSummaryBlock ? "\n" : "";
          this.emitThought(`${prefix}${evt.summaryThought}`, callbacks);
        }
        this.emittedSummaryBlock = true;
        this.lastSummaryThought = evt.summaryThought;
      }

      if (evt.content) {
        this.emitThought(evt.content, callbacks);
      }
      return evt;
    }

    if (evt.phase === "think" || evt.phase === "thinking") {
      this.emitThought(evt.content, callbacks);
      return evt;
    }

    if (evt.phase === "web_search" || evt.phase === "search") {
      return evt;
    }

    if (evt.phase === "answer") {
      if (evt.content) {
        this.emitAnswer(evt.content, callbacks);
      }
      if (evt.status === "finished" && !this.waitForStreamEnd) {
        this.finishedAnswer = true;
        this.done = true;
      }
      return evt;
    }

    if (evt.phase === "finished" && evt.status === "finished") {
      this.finishedAnswer = true;
      this.done = true;
      return evt;
    }

    // Other phases (e.g. tool_call / function_call / custom): preserve answer content if present
    if (evt.content && !this.finishedAnswer) {
      this.emitAnswer(evt.content, callbacks);
    }
    return evt;
  }

  result(aborted = false): QwenTurnResult {
    this.flushImageBuffer();
    const functionCalls = this.collectFunctionCalls();
    let finalAnswer = this.answer;
    if (functionCalls.length > 0 && !/<(?:local_)?tool_call>/i.test(finalAnswer)) {
      const blocks = functionCalls.map(
        (fc) => `<local_tool_call>\n${JSON.stringify(normalizeNativeFunctionCallObject(fc))}\n</local_tool_call>`,
      );
      finalAnswer = finalAnswer
        ? `${finalAnswer}\n${blocks.join("\n")}`
        : blocks.join("\n");
    }

    return {
      chatId: this.chatId,
      responseId: this.responseId,
      thought: this.thought,
      answer: finalAnswer,
      functionCalls: functionCalls.length > 0 ? functionCalls : undefined,
      images: this.collectedImages.length > 0 ? [...this.collectedImages] : undefined,
      usage: this.usage,
      aborted,
    };
  }
}

export function parseModelsResponse(payload: unknown): QwenModelInfo[] {
  let rawItems: unknown[] = [];

  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      rawItems = obj.data;
    } else if (obj.data && typeof obj.data === "object") {
      const nested = obj.data as Record<string, unknown>;
      if (Array.isArray(nested.data)) {
        rawItems = nested.data;
      } else if (Array.isArray(nested.models)) {
        rawItems = nested.models;
      }
    } else if (Array.isArray(obj.models)) {
      rawItems = obj.models;
    }
  }

  const seen = new Set<string>();
  const models: QwenModelInfo[] = [];

  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const id =
      (typeof m.id === "string" && m.id.trim()) ||
      (typeof m.model === "string" && m.model.trim()) ||
      (typeof m.slug === "string" && m.slug.trim()) ||
      "";
    if (!id || seen.has(id)) continue;

    const info = m.info && typeof m.info === "object" ? (m.info as Record<string, unknown>) : undefined;
    if (info?.is_active === false || m.disabled === true || m.is_active === false) {
      continue;
    }

    const meta =
      (info?.meta && typeof info.meta === "object" ? (info.meta as Record<string, unknown>) : undefined) ||
      (m.meta && typeof m.meta === "object" ? (m.meta as Record<string, unknown>) : undefined);

    const caps =
      (m.capabilities && typeof m.capabilities === "object"
        ? (m.capabilities as Record<string, unknown>)
        : undefined) ||
      (meta?.capabilities && typeof meta.capabilities === "object"
        ? (meta.capabilities as Record<string, unknown>)
        : undefined);

    const chatTypesRaw = m.chat_types ?? m.chatTypes ?? meta?.chat_types ?? meta?.chat_type ?? m.chat_type;
    let chatTypes: string[] | undefined;
    if (Array.isArray(chatTypesRaw)) {
      chatTypes = chatTypesRaw.filter((x): x is string => typeof x === "string");
    } else if (typeof chatTypesRaw === "string" && chatTypesRaw.trim()) {
      chatTypes = [chatTypesRaw.trim()];
    }

    const name =
      (typeof m.name === "string" && m.name.trim()) ||
      (typeof m.display_name === "string" && m.display_name.trim()) ||
      (typeof info?.name === "string" && info.name.trim()) ||
      id;

    const description =
      (typeof m.description === "string" && m.description.trim()) ||
      (typeof meta?.description === "string" && meta.description.trim()) ||
      undefined;

    const ctxRaw = m.context_window ?? m.max_context_length ?? meta?.max_context_length ?? meta?.context_window;
    const contextWindow = typeof ctxRaw === "number" && Number.isFinite(ctxRaw) ? ctxRaw : undefined;

    seen.add(id);
    models.push({
      id,
      name,
      description,
      contextWindow,
      supportsThinking: caps?.thinking === false ? false : true,
      supportsVision: Boolean(caps?.vision),
      supportsSearch: caps?.search === false ? false : true,
      chatTypes,
    });
  }

  return models;
}

export function parseChatsResponse(payload: unknown): QwenChatSummary[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const data = (payload as Record<string, unknown>).data;
    if (Array.isArray(data)) {
      rawItems = data;
    }
  }

  const chats: QwenChatSummary[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" ? c.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    chats.push({
      id,
      title: (typeof c.title === "string" && c.title.trim()) || "Untitled chat",
      chatType: typeof c.chat_type === "string" ? c.chat_type : "t2t",
      updatedAt: typeof c.updated_at === "number" ? c.updated_at : undefined,
      createdAt: typeof c.created_at === "number" ? c.created_at : undefined,
      pinned: c.pinned === true,
      projectId: typeof c.project_id === "string" && c.project_id ? c.project_id : undefined,
    });
  }
  return chats;
}

function parseHistoryMessage(raw: Record<string, unknown>, key: string): QwenChatMessage | null {
  const id = (typeof raw.id === "string" && raw.id) || key;
  const role = raw.role === "user" || raw.role === "assistant" ? raw.role : null;
  if (!id || !role) return null;

  const parentId = typeof raw.parentId === "string" ? raw.parentId
    : typeof raw.parent_id === "string" ? raw.parent_id : null;
  const childrenIds = Array.isArray(raw.childrenIds)
    ? raw.childrenIds.filter((x): x is string => typeof x === "string")
    : [];
  const timestamp = typeof raw.timestamp === "number" ? raw.timestamp : undefined;
  const extraMeta =
    raw.extra && typeof raw.extra === "object"
      ? ((raw.extra as Record<string, unknown>).meta as Record<string, unknown> | undefined)
      : undefined;

  if (role === "user") {
    const models = Array.isArray(raw.models)
      ? raw.models.filter((x): x is string => typeof x === "string")
      : [];
    const files = Array.isArray(raw.files)
      ? (raw.files.filter(
          (f): f is QwenCompletionFile =>
            Boolean(f) && typeof f === "object" && typeof (f as QwenCompletionFile).url === "string",
        ) as QwenCompletionFile[])
      : undefined;
    return {
      id,
      role,
      content: typeof raw.content === "string" ? raw.content : "",
      parentId,
      childrenIds,
      model: models[0],
      timestamp,
      files: files && files.length > 0 ? files : undefined,
      extraMeta: extraMeta && typeof extraMeta === "object" ? extraMeta : undefined,
    };
  }

  const contentList = Array.isArray(raw.content_list) ? raw.content_list : [];
  const answerParts: string[] = [];
  const images: string[] = [];
  for (const entry of contentList) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const phase = typeof e.phase === "string" ? e.phase : "";
    const content = typeof e.content === "string" ? e.content : "";
    if (phase === "image_gen") {
      if (content.trim()) images.push(content.trim());
      images.push(...extractImageUrls(e.extra));
    } else if (phase === "answer" || phase === "") {
      if (content) answerParts.push(content);
    }
  }
  let content = answerParts.join("");
  if (!content && typeof raw.content === "string") {
    content = raw.content;
  }
  if (images.length === 0 && typeof raw.content === "string" && /^https?:\/\//.test(raw.content.trim())) {
    images.push(raw.content.trim());
  }

  return {
    id,
    role,
    content,
    parentId,
    childrenIds,
    model: typeof raw.model === "string" ? raw.model : undefined,
    timestamp,
    images: images.length > 0 ? [...new Set(images)] : undefined,
  };
}

function historyBranch(messages: ReadonlyMap<string, QwenChatMessage>, headId: string | null | undefined): QwenChatMessage[] {
  const branch: QwenChatMessage[] = [];
  const visited = new Set<string>();
  let message = headId ? messages.get(headId) : undefined;
  while (message && !visited.has(message.id)) {
    visited.add(message.id);
    branch.push(message);
    message = message.parentId ? messages.get(message.parentId) : undefined;
  }
  return branch.reverse();
}

export function parseChatHistoryResponse(payload: unknown, chatId: string, opts?: QwenChatHistoryOptions): QwenChatHistory {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const data = obj.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : {};
  const chat = data.chat && typeof data.chat === "object" ? (data.chat as Record<string, unknown>) : {};
  const history =
    chat.history && typeof chat.history === "object" ? (chat.history as Record<string, unknown>) : {};
  const rawMessages =
    history.messages && typeof history.messages === "object"
      ? (history.messages as Record<string, unknown>)
      : {};

  const parsedById = new Map<string, QwenChatMessage>();
  for (const [key, value] of Object.entries(rawMessages)) {
    if (!value || typeof value !== "object") continue;
    const msg = parseHistoryMessage(value as Record<string, unknown>, Array.isArray(rawMessages) ? "" : key);
    if (msg) {
      parsedById.set(msg.id, msg);
    }
  }

  const currentId = typeof history.currentId === "string" ? history.currentId : null;
  const currentResponseIds = Array.isArray(history.currentResponseIds)
    ? history.currentResponseIds.filter((x): x is string => typeof x === "string")
    : [];

  const pagination = history.pagination as { has_more_older?: unknown; oldest_id?: unknown; newest_id?: unknown } | undefined;
  const hasMoreOlder = pagination?.has_more_older === true;
  const oldestId = typeof pagination?.oldest_id === "string" ? pagination.oldest_id : undefined;
  const newestId = typeof pagination?.newest_id === "string" && pagination.newest_id ? pagination.newest_id : undefined;

  let headId: string | null | undefined;
  if (opts?.olderCursor) {
    // The chat's current head can lie outside a historical page. A known parent
    // of the cursor pins the page to the branch already being read.
    const cursorMessage = parsedById.get(opts.olderCursor);
    headId = opts.olderBoundaryId !== undefined ? opts.olderBoundaryId
      : cursorMessage ? cursorMessage.parentId : newestId;
    if (headId === opts.olderCursor) headId = null;
  } else if (currentId && parsedById.has(currentId)) {
    headId = currentId;
  } else {
    headId = newestId ?? (currentId === null ? currentResponseIds[0] : undefined);
  }
  const branch = historyBranch(parsedById, headId);
  const olderCursor = hasMoreOlder && oldestId && oldestId === branch[0]?.id && oldestId !== opts?.olderCursor
    ? oldestId : undefined;

  const models = Array.isArray(data.models)
    ? data.models.filter((x): x is string => typeof x === "string")
    : Array.isArray(chat.models)
      ? chat.models.filter((x): x is string => typeof x === "string")
      : [];

  return {
    chatId: (typeof data.id === "string" && data.id) || chatId,
    title: (typeof data.title === "string" && data.title) || "Untitled chat",
    chatType: typeof data.chat_type === "string" ? data.chat_type : "t2t",
    models,
    currentId,
    currentResponseIds,
    messages: branch,
    hasMoreOlder,
    ...(olderCursor ? { olderCursor } : {}),
  };
}

interface MockChatRecord {
  id: string;
  title: string;
  chatType: QwenChatType;
  model: string;
  messages: QwenChatMessage[];
  currentId: string | null;
  currentResponseIds: string[];
  projectId?: string;
  pinned?: boolean;
  archived?: boolean;
}

interface MockProjectRecord {
  id: string;
  name: string;
  icon: string;
  custom_instruction: string;
  files: Array<Record<string, unknown>>;
}

const MOCK_PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export interface MockScriptedReply {
  answer: string;
  thought?: string;
}

export class MockQwenBackend implements QwenBackend {
  readonly kind = "mock" as const;
  /** Replies returned in order before the built-in mock behaviour applies. */
  private readonly scripted: MockScriptedReply[];
  private chatSeq = 0;
  private turnSeq = 0;
  private chats = new Map<string, MockChatRecord>([
    [
      "mock-existing-chat",
      {
        id: "mock-existing-chat",
        title: "Existing mock chat",
        chatType: "t2t",
        model: "qwen3.7-plus",
        messages: [
          {
            id: "mock-user-existing",
            role: "user",
            content: "previous question",
            parentId: null,
            childrenIds: ["mock-resp-existing"],
            model: "qwen3.7-plus",
          },
          {
            id: "mock-resp-existing",
            role: "assistant",
            content: "previous answer",
            parentId: "mock-user-existing",
            childrenIds: [],
            model: "qwen3.7-plus",
          },
        ],
        currentId: "mock-resp-existing",
        currentResponseIds: ["mock-resp-existing"],
      },
    ],
  ]);

  constructor(scripted: MockScriptedReply[] = []) {
    this.scripted = [...scripted];
  }

  async checkAuthStatus(): Promise<QwenAuthStatus> {
    return {
      authenticated: true,
      userId: "mock-user",
      chatCount: this.chats.size,
    };
  }

  async listModels(): Promise<QwenModelInfo[]> {
    return [...DEFAULT_FALLBACK_MODELS];
  }

  async createChat(modelId: string, chatType: QwenChatType = "t2t", projectId?: string): Promise<string> {
    this.chatSeq += 1;
    const id = `mock-chat-${this.chatSeq}`;
    this.chats.set(id, {
      id,
      title: "New chat",
      chatType,
      model: modelId,
      messages: [],
      currentId: null,
      currentResponseIds: [],
      projectId: projectId || undefined,
    });
    return id;
  }

  readonly projects = new Map<string, MockProjectRecord>();
  private projectSeq = 0;

  /** In-memory subset of the chat.qwen.ai `/api/v2` account endpoints. */
  async apiRequest(method: QwenApiMethod, apiPath: string, body?: unknown): Promise<unknown> {
    const url = new URL(apiPath, "https://chat.qwen.ai");
    const route = `${method} ${url.pathname.replace(/^\/api\/v2/, "")}`;
    const input = (body ?? {}) as Record<string, unknown>;
    const summary = (c: MockChatRecord) => ({
      id: c.id, title: c.title, chat_type: c.chatType, project_id: c.projectId ?? "", pinned: c.pinned === true,
    });
    const notFound = () => { throw new QwenApiError(`Qwen Web ${method} ${url.pathname} failed: not found`); };
    const projectOf = (id: string) => this.projects.get(id) ?? notFound();
    const chatOf = (id: string) => this.chats.get(id) ?? notFound();
    let m: RegExpExecArray | null;
    if (route === "GET /projects/") {
      return [...this.projects.values()].map(({ files: _files, ...p }) => p);
    }
    if (route === "POST /projects/") {
      this.projectSeq += 1;
      const id = `mock-project-${this.projectSeq}`;
      this.projects.set(id, {
        id, name: String(input.name ?? ""), icon: String(input.icon ?? ""),
        custom_instruction: String(input.custom_instruction ?? ""), files: [],
      });
      return { id };
    }
    if (route === "POST /projects/add_chat") {
      for (const chatId of input.chat_ids as string[]) chatOf(chatId).projectId = String(input.project_id ?? "") || undefined;
      return { status: true };
    }
    if ((m = /^(GET|PUT|DELETE) \/projects\/([^/]+)(\/files)?$/.exec(route))) {
      const project = projectOf(decodeURIComponent(m[2]));
      if (m[3]) return { project_id: project.id, files: project.files };
      if (method === "GET") return { id: project.id, name: project.name, icon: project.icon, custom_instruction: project.custom_instruction };
      if (method === "DELETE") {
        this.projects.delete(project.id);
        return { status: true };
      }
      if (typeof input.name === "string") project.name = input.name;
      if (typeof input.custom_instruction === "string") project.custom_instruction = input.custom_instruction;
      const removed = new Set((input.delete_files as string[] | undefined) ?? []);
      project.files = project.files.filter((file) => !removed.has(String(file.file_id)));
      for (const file of (input.add_files as Array<Record<string, unknown>> | undefined) ?? []) {
        project.files.push({ file_id: file.id, file_name: file.name, size: file.size, file_type: file.file_type, path: file.url });
      }
      return { status: true };
    }
    if (route === "GET /chats/") {
      const projectId = url.searchParams.get("project_id");
      return [...this.chats.values()].filter((c) => (projectId ? c.projectId === projectId : !c.archived)).map(summary);
    }
    if (route === "GET /chats/search") {
      const text = (url.searchParams.get("text") ?? "").toLowerCase();
      return [...this.chats.values()]
        .filter((c) => c.title.toLowerCase().includes(text) || c.messages.some((msg) => msg.content.toLowerCase().includes(text)))
        .map((c) => ({ ...summary(c), content: c.messages.find((msg) => msg.content.toLowerCase().includes(text))?.content ?? null }));
    }
    if (route === "GET /chats/pinned") return [...this.chats.values()].filter((c) => c.pinned).map(summary);
    if (route === "GET /chats/archived") return [...this.chats.values()].filter((c) => c.archived).map(summary);
    if ((m = /^POST \/chats\/([^/]+)\/(pin|archive|clone)$/.exec(route))) {
      const chat = chatOf(decodeURIComponent(m[1]));
      if (m[2] === "pin") chat.pinned = !chat.pinned;
      if (m[2] === "archive") chat.archived = !chat.archived;
      if (m[2] === "clone") {
        const id = await this.createChat(chat.model, chat.chatType, chat.projectId);
        const copy = chatOf(id);
        copy.title = `Clone of ${chat.title}`;
        copy.messages = [...chat.messages];
        copy.currentId = chat.currentId;
        copy.currentResponseIds = [...chat.currentResponseIds];
        return { id, title: copy.title };
      }
      return { id: chat.id, title: chat.title, pinned: chat.pinned === true, archived: chat.archived === true };
    }
    if ((m = /^(POST|DELETE) \/chats\/([^/]+)$/.exec(route))) {
      const chat = chatOf(decodeURIComponent(m[2]));
      if (method === "DELETE") this.chats.delete(chat.id);
      else if (typeof input.title === "string") chat.title = input.title;
      return { status: true };
    }
    if (route === "GET /memories/") return { memory_nodes: [{ memory_node_id: "mock-memory-1", content: "Prefers TypeScript." }], total: 1 };
    if (route === "GET /users/user/settings") return { memory: { enable_memory: true }, mcp: { "code-interpreter": false } };
    if (route === "GET /library/list") return { has_more: false, items: [], cursor: null };
    return notFound();
  }

  async listChats(opts?: { page?: number }): Promise<QwenChatSummary[]> {
    if ((opts?.page ?? 1) > 1) return [];
    return [...this.chats.values()].map((c) => ({
      id: c.id,
      title: c.title,
      chatType: c.chatType,
    }));
  }

  async getChatHistory(chatId: string, opts?: QwenChatHistoryOptions): Promise<QwenChatHistory> {
    const record = this.chats.get(chatId);
    if (!record) {
      throw new Error(`Mock chat not found: ${chatId}`);
    }
    const byId = new Map(record.messages.map((message) => [message.id, message]));
    let headId = record.currentId ?? record.messages.at(-1)?.id;
    if (opts?.olderCursor) {
      const cursor = byId.get(opts.olderCursor);
      headId = cursor && (opts.olderBoundaryId === undefined || opts.olderBoundaryId === cursor.parentId)
        ? cursor.parentId ?? undefined : undefined;
    }
    const branch = historyBranch(byId, headId);
    const turns = Math.trunc(opts?.turns ?? 0) || (opts?.olderCursor ? 10 : 0);
    let start = 0;
    if (turns > 0) {
      const userIndexes = branch.flatMap((message, index) => (message.role === "user" ? [index] : []));
      start = userIndexes.length > turns ? userIndexes[userIndexes.length - turns] : 0;
    }
    const messages = branch.slice(start);
    return {
      chatId: record.id,
      title: record.title,
      chatType: record.chatType,
      models: [record.model],
      currentId: record.currentId,
      currentResponseIds: record.currentResponseIds,
      messages,
      hasMoreOlder: start > 0,
      ...(start > 0 ? { olderCursor: messages[0].id } : {}),
    };
  }


  async downloadImage(_url: string): Promise<Buffer> {
    return Buffer.from(MOCK_PNG_1PX);
  }

  async uploadFile(file: { name: string; mime: string; data: Buffer }): Promise<QwenUploadedFile> {
    this.turnSeq += 1;
    return {
      id: `mock-file-${this.turnSeq}`,
      url: `https://cdn.qwenlm.ai/mock/uploads/${file.name}`,
      name: file.name,
      fileType: file.mime,
      size: file.data.byteLength,
    };
  }

  private recordTurn(params: QwenStreamTurnParams, responseId: string, result: QwenTurnResult): void {
    const record = this.chats.get(params.chatId);
    if (!record) return;
    const userId = `mock-user-${this.turnSeq}`;
    record.messages.push({
      id: userId,
      role: "user",
      content: params.content,
      parentId: params.parentId,
      childrenIds: [responseId],
      model: params.model,
      files: params.files,
      extraMeta:
        params.chatType === "t2i" || params.chatType === "image_edit"
          ? {
              subChatType: params.chatType,
              size: params.imageSize ?? DEFAULT_IMAGE_SIZE,
              model: params.imageModel ?? DEFAULT_IMAGE_MODEL,
            }
          : undefined,
    });
    record.messages.push({
      id: responseId,
      role: "assistant",
      content: result.answer,
      parentId: userId,
      childrenIds: [],
      model: params.model,
      images: result.images,
    });
    record.currentId = responseId;
    record.currentResponseIds = [responseId];
    if (record.title === "New chat") {
      record.title = params.content.split("\n").pop()?.slice(0, 60) || "New chat";
    }
  }

  async streamTurn(
    params: QwenStreamTurnParams,
    callbacks: QwenStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<QwenTurnResult> {
    this.turnSeq += 1;
    const responseId = `mock-resp-${this.turnSeq}`;
    callbacks.onResponseCreated?.({
      chatId: params.chatId,
      responseId,
      parentId: params.parentId ?? undefined,
    });

    const acc = new QwenSseAccumulator(params.chatId);
    acc.responseId = responseId;

    const emitThought = (chunk: string) => {
      if (!chunk || params.thinking === "disabled") return;
      acc.thought += chunk;
      callbacks.onThoughtDelta?.(chunk);
    };
    const emitText = (chunk: string) => {
      if (!chunk) return;
      acc.answer += chunk;
      callbacks.onTextDelta?.(chunk);
    };
    const finish = (aborted: boolean): QwenTurnResult => {
      const result = acc.result(aborted);
      this.recordTurn(params, responseId, result);
      return result;
    };

    const scripted = this.scripted.shift();
    if (scripted) {
      emitThought(scripted.thought ?? "");
      emitText(scripted.answer);
      return finish(false);
    }

    const content = params.content.split("\n# Latest user instruction\n").at(-1) ?? params.content;

    if (params.chatType === "t2i" || params.chatType === "image_edit" || content.includes("[GENERATE_IMAGE]")) {
      const result: QwenTurnResult = {
        chatId: params.chatId,
        responseId,
        thought: "",
        answer: "",
        images: [`https://cdn.qwenlm.ai/mock/t2i/${responseId}.png`],
      };
      this.recordTurn(params, responseId, result);
      return result;
    }

    if (content.includes("[CANCEL_SLOW]")) {
      emitThought("Thinking through slow task...\n");
      emitText("Starting slow operation");
      for (let i = 0; i < 40; i += 1) {
        if (signal?.aborted) {
          return finish(true);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (signal?.aborted) {
          return finish(true);
        }
      }
      emitText(" finished.");
      return finish(false);
    }

    const toolRespMatch = /<(?:local_)?tool_response>\s*([\s\S]*?)\s*<\/(?:local_)?tool_response>/.exec(
      content,
    );
    if (toolRespMatch) {
      emitThought("Reviewing tool output.\n");
      const summary = toolRespMatch[1].slice(0, 200);
      emitText(`Completed using model ${params.model}. Tool summary: ${summary}`);
      return finish(false);
    }

    if (content.includes("[EDIT_FILE]")) {
      emitThought("I will create the requested file using write_file.\n");
      const toolJson = JSON.stringify({
        name: "write_file",
        arguments: {
          path: "hello.txt",
          content: "hello from qwen mock\n",
        },
      });
      emitText(`<local_tool_call>\n${toolJson}\n</local_tool_call>`);
      return finish(false);
    }

    if (content.includes("[RUN_BASH]")) {
      emitThought("I will run the requested shell command.\n");
      const toolJson = JSON.stringify({
        name: "bash",
        arguments: {
          command: "echo mock_bash_ok",
        },
      });
      emitText(`<local_tool_call>\n${toolJson}\n</local_tool_call>`);
      return finish(false);
    }

    if (content.includes("[OPENAI_TOOL_CALL]")) {
      emitThought("Calling custom OpenAI tool.\n");
      const toolJson = JSON.stringify({
        name: "get_weather",
        arguments: { city: "Lisbon" },
      });
      emitText(`<local_tool_call>\n${toolJson}\n</local_tool_call>`);
      return finish(false);
    }

    emitThought("Analyzing user request.\n");
    emitText(`Mock response from ${params.model}: ${content.split("\n").pop() ?? content}`);
    return finish(false);
  }
}
