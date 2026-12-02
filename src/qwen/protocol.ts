import crypto from "node:crypto";
import {
  DEFAULT_FALLBACK_MODELS,
  type QwenModelInfo,
  type ThinkingSetting,
} from "../config.js";

export interface QwenFeatureConfig {
  thinking_enabled: boolean;
  output_schema: "phase";
  research_mode: "normal";
  auto_thinking: boolean;
  thinking_mode: "Thinking" | "Auto" | "Fast";
  thinking_format: "summary";
  auto_search: boolean;
}

export interface QwenNewChatRequest {
  chatId: "";
  models: [string];
  project_id: "";
  timestamp: number;
  chat_type: "t2t";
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
  files: [];
  timestamp: number;
  models: [string];
  model: "";
  chat_type: "t2t";
  feature_config: QwenFeatureConfig;
  extra: { meta: { subChatType: "t2t" } };
  sub_chat_type: "t2t";
  parent_id: string | null;
}

export interface QwenCompletionRequest {
  stream: true;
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

export interface QwenTurnResult {
  chatId: string;
  responseId?: string;
  thought: string;
  answer: string;
  usage?: QwenUsage;
  aborted?: boolean;
}

export interface QwenStreamCallbacks {
  onResponseCreated?: (info: { chatId: string; responseId: string; parentId?: string }) => void;
  onThoughtDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onUsage?: (usage: QwenUsage) => void;
}

export interface QwenAuthStatus {
  authenticated: boolean;
  reason?: string;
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
}

export interface QwenBackend {
  readonly kind: "browser" | "mock";
  checkAuthStatus(opts?: { createTabIfMissing?: boolean }): Promise<QwenAuthStatus>;
  listModels(forceRefresh?: boolean): Promise<QwenModelInfo[]>;
  createChat(modelId: string): Promise<string>;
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
): QwenNewChatRequest {
  return {
    chatId: "",
    models: [modelId],
    project_id: "",
    timestamp: Math.trunc(nowMs),
    chat_type: "t2t",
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
}): QwenCompletionRequest {
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const parentNullable = opts.parentId && opts.parentId.length > 0 ? opts.parentId : null;
  const parentStr = parentNullable ?? "";
  const fid = opts.fid ?? crypto.randomUUID();
  const childId = opts.childId ?? crypto.randomUUID();
  const featureConfig = buildFeatureConfig(opts.thinking ?? "enabled", opts.autoSearch ?? false);

  return {
    stream: true,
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
        files: [],
        timestamp: nowSec,
        models: [opts.model],
        model: "",
        chat_type: "t2t",
        feature_config: featureConfig,
        extra: { meta: { subChatType: "t2t" } },
        sub_chat_type: "t2t",
        parent_id: parentNullable,
      },
    ],
    timestamp: nowSec,
  };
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
      content: string;
      summaryTitle?: string;
      summaryThought?: string;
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

  return {
    type: "delta",
    phase,
    status,
    content,
    summaryTitle,
    summaryThought,
    responseId,
    usage,
  };
}

export class QwenSseAccumulator {
  chatId: string;
  responseId?: string;
  thought = "";
  answer = "";
  usage?: QwenUsage;
  done = false;
  error?: string;

  private lastSummaryTitle = "";
  private lastSummaryThought = "";
  private emittedSummaryBlock = false;
  private finishedAnswer = false;

  constructor(chatId: string) {
    this.chatId = chatId;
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

  feedLine(rawLine: string, callbacks?: QwenStreamCallbacks): ParsedQwenSseEvent {
    const evt = parseQwenSseLine(rawLine);

    if (evt.type === "ignore") {
      return evt;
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

    if (evt.responseId && !this.responseId) {
      this.responseId = evt.responseId;
    }
    if (evt.usage) {
      this.usage = evt.usage;
      callbacks?.onUsage?.(evt.usage);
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

    if (evt.phase === "answer") {
      if (evt.content) {
        this.emitAnswer(evt.content, callbacks);
      }
      if (evt.status === "finished") {
        this.finishedAnswer = true;
        this.done = true;
      }
      return evt;
    }

    // Other phases (e.g. search / function / custom): preserve answer content if present
    if (evt.content && !this.finishedAnswer) {
      this.emitAnswer(evt.content, callbacks);
    }
    return evt;
  }

  result(aborted = false): QwenTurnResult {
    return {
      chatId: this.chatId,
      responseId: this.responseId,
      thought: this.thought,
      answer: this.answer,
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

    // Skip pure image/video-only models when chatTypes is explicitly provided without t2t
    if (chatTypes && chatTypes.length > 0 && !chatTypes.includes("t2t")) {
      continue;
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

export class MockQwenBackend implements QwenBackend {
  readonly kind = "mock" as const;
  private chatSeq = 0;
  private turnSeq = 0;

  async checkAuthStatus(): Promise<QwenAuthStatus> {
    return {
      authenticated: true,
      userId: "mock-user",
      chatCount: this.chatSeq,
    };
  }

  async listModels(): Promise<QwenModelInfo[]> {
    return [...DEFAULT_FALLBACK_MODELS];
  }

  async createChat(): Promise<string> {
    this.chatSeq += 1;
    return `mock-chat-${this.chatSeq}`;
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

    const content = params.content;

    if (content.includes("[CANCEL_SLOW]")) {
      emitThought("Thinking through slow task...\n");
      emitText("Starting slow operation");
      for (let i = 0; i < 40; i += 1) {
        if (signal?.aborted) {
          return acc.result(true);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (signal?.aborted) {
          return acc.result(true);
        }
      }
      emitText(" finished.");
      return acc.result(false);
    }

    const toolRespMatch = /<tool_response>\s*([\s\S]*?)\s*<\/tool_response>/.exec(content);
    if (toolRespMatch) {
      emitThought("Reviewing tool output.\n");
      const summary = toolRespMatch[1].slice(0, 200);
      emitText(`Completed using model ${params.model}. Tool summary: ${summary}`);
      return acc.result(false);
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
      emitText(`<tool_call>\n${toolJson}\n</tool_call>`);
      return acc.result(false);
    }

    if (content.includes("[RUN_BASH]")) {
      emitThought("I will run the requested shell command.\n");
      const toolJson = JSON.stringify({
        name: "bash",
        arguments: {
          command: "echo mock_bash_ok",
        },
      });
      emitText(`<tool_call>\n${toolJson}\n</tool_call>`);
      return acc.result(false);
    }

    if (content.includes("[OPENAI_TOOL_CALL]")) {
      emitThought("Calling custom OpenAI tool.\n");
      const toolJson = JSON.stringify({
        name: "get_weather",
        arguments: { city: "Lisbon" },
      });
      emitText(`<tool_call>\n${toolJson}\n</tool_call>`);
      return acc.result(false);
    }

    emitThought("Analyzing user request.\n");
    emitText(`Mock response from ${params.model}: ${content.split("\n").pop() ?? content}`);
    return acc.result(false);
  }
}
