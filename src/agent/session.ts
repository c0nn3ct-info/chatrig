import crypto from "node:crypto";
import type { AgentPermissionMode, ThinkingSetting } from "../config.js";
import { AuthRequiredError, QwenApiError, VerificationRequiredError } from "../errors.js";
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SIZE,
  type QwenBackend,
  type QwenChatHistory,
  type QwenChatType,
  type QwenCompletionFile,
  type QwenUsage,
} from "../qwen/protocol.js";
import { buildAgentSystemPreamble, buildToolFollowUpMessage } from "./prompt.js";
import { extractToolCalls, ToolStreamFilter } from "./tool-parser.js";
import {
  describeToolCall,
  executeBuiltinTool,
  type ToolKind,
  type ToolLocation,
} from "./tools.js";

export type PermissionDecision =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always";

export interface TurnToolStartEvent {
  toolCallId: string;
  name: string;
  title: string;
  kind: ToolKind;
  rawInput: Record<string, unknown>;
  locations?: ToolLocation[];
}

export interface TurnToolUpdateEvent {
  toolCallId: string;
  status: "in_progress" | "completed" | "failed";
  output?: string;
  rawOutput?: unknown;
  locations?: ToolLocation[];
}

export interface AgentTurnCallbacks {
  onThoughtDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onToolStart?: (event: TurnToolStartEvent) => void;
  onToolUpdate?: (event: TurnToolUpdateEvent) => void;
  requestPermission?: (event: TurnToolStartEvent) => Promise<PermissionDecision>;
  onUsage?: (usage: QwenUsage) => void;
}

export interface AgentTurnResult {
  stopReason: "end_turn" | "cancelled" | "max_steps";
  text: string;
  thought: string;
  steps: number;
  chatId?: string;
  responseId?: string;
  images?: string[];
}

export interface AgentSessionOptions {
  id?: string;
  cwd: string;
  backend: QwenBackend;
  model: string;
  thinking?: ThinkingSetting;
  autoSearch?: boolean;
  mode?: AgentPermissionMode;
  maxSteps?: number;
}

interface TranscriptEntry {
  role: "user" | "assistant";
  content: string;
}

export class AgentSession {
  readonly id: string;
  readonly cwd: string;
  readonly backend: QwenBackend;

  model: string;
  thinking: ThinkingSetting;
  autoSearch: boolean;
  mode: AgentPermissionMode;
  maxSteps: number;

  chatId?: string;
  lastResponseId: string | null = null;
  chatType: QwenChatType = "t2t";
  imageModel: string = DEFAULT_IMAGE_MODEL;
  imageSize: string = DEFAULT_IMAGE_SIZE;
  private chatModel?: string;
  private initializedPreamble = false;
  private transcript: TranscriptEntry[] = [];
  private alwaysAllowedKinds = new Set<ToolKind>();
  private alwaysRejectedKinds = new Set<ToolKind>();
  private turnCounter = 0;

  constructor(opts: AgentSessionOptions) {
    this.id = opts.id ?? `sess_${crypto.randomUUID().slice(0, 12)}`;
    this.cwd = opts.cwd;
    this.backend = opts.backend;
    this.model = opts.model;
    this.thinking = opts.thinking ?? "enabled";
    this.autoSearch = opts.autoSearch ?? false;
    this.mode = opts.mode ?? "full-access";
    this.maxSteps = opts.maxSteps ?? 40;
  }

  resetConversation(): void {
    this.chatId = undefined;
    this.chatModel = undefined;
    this.lastResponseId = null;
    this.chatType = "t2t";
    this.imageModel = DEFAULT_IMAGE_MODEL;
    this.imageSize = DEFAULT_IMAGE_SIZE;
    this.initializedPreamble = false;
    this.transcript = [];
  }

  async attachChat(chatId: string): Promise<QwenChatHistory> {
    if (!this.backend.getChatHistory) {
      throw new QwenApiError("This backend does not support loading existing chat history.");
    }
    const history = await this.backend.getChatHistory(chatId);
    this.chatId = history.chatId;
    this.chatType =
      history.chatType === "t2i" || history.chatType === "image_edit" ? history.chatType : "t2t";

    const chatModel = history.models[0];
    if (chatModel) {
      this.model = chatModel;
      this.chatModel = chatModel;
    } else {
      this.chatModel = this.model;
    }
    this.lastResponseId = history.currentResponseIds[0] ?? history.currentId;
    this.transcript = history.messages.map((m) => ({ role: m.role, content: m.content }));

    if (this.chatType !== "t2t") {
      this.initializedPreamble = true;
      const lastUser = [...history.messages].reverse().find((m) => m.role === "user");
      const meta = lastUser?.extraMeta;
      if (meta) {
        if (typeof meta.model === "string" && meta.model.trim()) {
          this.imageModel = meta.model.trim();
        }
        if (typeof meta.size === "string" && meta.size.trim()) {
          this.imageSize = meta.size.trim();
        }
      }
    } else {
      const firstUser = history.messages.find((m) => m.role === "user");
      this.initializedPreamble = Boolean(
        firstUser?.content.includes("# System Instructions (Coding Agent Harness)"),
      );
    }
    return history;
  }

  private formatContextReplayPrompt(nextMessage: string): string {
    const preamble = buildAgentSystemPreamble(this.cwd, this.mode);
    if (this.transcript.length === 0) {
      return `${preamble}\n\n${nextMessage}`;
    }

    const recent = this.transcript.slice(-12).map((item) => {
      const snippet =
        item.content.length > 3000
          ? `${item.content.slice(0, 3000)}\n... [truncated]`
          : item.content;
      return `[${item.role.toUpperCase()}]\n${snippet}`;
    });

    return [
      preamble,
      "",
      "# Previous Conversation Context",
      recent.join("\n\n"),
      "",
      "# Current Input",
      nextMessage,
    ].join("\n");
  }

  private async ensureChatAndStream(
    messageText: string,
    callbacks: AgentTurnCallbacks,
    signal?: AbortSignal,
    files?: QwenCompletionFile[],
  ) {
    const modelChanged = Boolean(this.chatId && this.chatModel && this.chatModel !== this.model);
    if (modelChanged) {
      this.chatId = undefined;
      this.chatModel = undefined;
      this.lastResponseId = null;
      this.initializedPreamble = false;
    }

    const hadExistingChat = Boolean(this.chatId);
    const isFirstMessageInChat = !this.chatId || !this.initializedPreamble;
    if (!this.chatId) {
      this.chatId = await this.backend.createChat(this.model, this.chatType);
      this.chatModel = this.model;
      this.lastResponseId = null;
      this.initializedPreamble = false;
    }

    const payloadContent = isFirstMessageInChat
      ? this.formatContextReplayPrompt(messageText)
      : messageText;

    const hasFiles = Boolean(files && files.length > 0);
    const effectiveType: QwenChatType =
      hasFiles && this.chatType === "t2i" ? "image_edit" : this.chatType;
    const runStream = async (chatId: string, parentId: string | null, content: string) => {
      const filter = new ToolStreamFilter();
      let emittedText = "";
      const res = await this.backend.streamTurn(
        {
          chatId,
          parentId,
          model: this.model,
          content,
          thinking: this.thinking,
          autoSearch: this.autoSearch,
          chatType: effectiveType,
          imageModel: effectiveType !== "t2t" ? this.imageModel : undefined,
          imageSize: effectiveType === "image_edit" ? "origin" : effectiveType !== "t2t" ? this.imageSize : undefined,
          files: hasFiles ? files : undefined,
        },
        {
          onResponseCreated: (info) => {
            this.chatId = info.chatId;
            this.lastResponseId = info.responseId;
          },
          onThoughtDelta: (delta) => callbacks.onThoughtDelta?.(delta),
          onTextDelta: (delta) => {
            const visible = filter.push(delta);
            if (visible) {
              emittedText += visible;
              callbacks.onTextDelta?.(visible);
            }
          },
          onUsage: (usage) => callbacks.onUsage?.(usage),
        },
        signal,
      );
      const tail = filter.flush();
      if (tail) {
        emittedText += tail;
        callbacks.onTextDelta?.(tail);
      }
      return { res, emittedText };
    };

    try {
      const outcome = await runStream(this.chatId, this.lastResponseId, payloadContent);
      this.initializedPreamble = true;
      this.chatModel = this.model;
      if (outcome.res.responseId) {
        this.lastResponseId = outcome.res.responseId;
      }
      return outcome;
    } catch (err) {
      if (
        err instanceof AuthRequiredError ||
        err instanceof VerificationRequiredError ||
        signal?.aborted
      ) {
        if (!this.initializedPreamble) {
          this.chatId = undefined;
          this.chatModel = undefined;
          this.lastResponseId = null;
        }
        throw err;
      }

      // If reusing an existing chat failed (e.g. deleted chat or upstream reset), spin up a fresh chat with replay context once
      if (hadExistingChat) {
        this.chatId = undefined;
        this.chatModel = undefined;
        this.lastResponseId = null;
        this.initializedPreamble = false;
        const freshChatId = await this.backend.createChat(this.model, this.chatType);
        this.chatId = freshChatId;
        this.chatModel = this.model;
        const replayContent = this.formatContextReplayPrompt(messageText);
        try {
          const outcome = await runStream(freshChatId, null, replayContent);
          this.initializedPreamble = true;
          if (outcome.res.responseId) {
            this.lastResponseId = outcome.res.responseId;
          }
          return outcome;
        } catch (retryErr) {
          this.chatId = undefined;
          this.chatModel = undefined;
          this.lastResponseId = null;
          this.initializedPreamble = false;
          throw retryErr;
        }
      }

      this.chatId = undefined;
      this.chatModel = undefined;
      this.lastResponseId = null;
      this.initializedPreamble = false;
      throw err;
    }
  }

  private async checkToolPermission(
    event: TurnToolStartEvent,
    callbacks: AgentTurnCallbacks,
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (this.mode === "plan") {
      if (event.kind === "read" || event.kind === "search") {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: "Rejected: session is in read-only 'plan' mode; edits and shell execution are disabled.",
      };
    }

    if (this.mode === "full-access") {
      return { allowed: true };
    }

    if (this.mode === "auto-accept-edits" && event.kind !== "execute") {
      return { allowed: true };
    }

    if (this.mode === "approval-required" && (event.kind === "read" || event.kind === "search")) {
      return { allowed: true };
    }

    if (this.alwaysAllowedKinds.has(event.kind)) {
      return { allowed: true };
    }
    if (this.alwaysRejectedKinds.has(event.kind)) {
      return {
        allowed: false,
        reason: `Rejected: user previously denied '${event.kind}' tool operations for this session.`,
      };
    }

    if (!callbacks.requestPermission) {
      return { allowed: true };
    }

    const decision = await callbacks.requestPermission(event);
    if (decision === "allow_always") {
      this.alwaysAllowedKinds.add(event.kind);
      return { allowed: true };
    }
    if (decision === "allow_once") {
      return { allowed: true };
    }
    if (decision === "reject_always") {
      this.alwaysRejectedKinds.add(event.kind);
    }
    return {
      allowed: false,
      reason: `User denied permission to run '${event.name}'.`,
    };
  }

  async runTurn(
    userPrompt: string,
    callbacks: AgentTurnCallbacks = {},
    signal?: AbortSignal,
    opts?: { files?: QwenCompletionFile[] },
  ): Promise<AgentTurnResult> {
    this.turnCounter += 1;
    let nextMessage = userPrompt;
    let pendingFiles = opts?.files;
    let aggregatedText = "";
    let aggregatedThought = "";
    const aggregatedImages: string[] = [];
    let steps = 0;
    const previousTools: string[] = [];

    while (steps < this.maxSteps) {
      if (signal?.aborted) {
        return {
          stopReason: "cancelled",
          text: aggregatedText,
          thought: aggregatedThought,
          steps,
          chatId: this.chatId,
          responseId: this.lastResponseId ?? undefined,
          images: aggregatedImages.length > 0 ? [...aggregatedImages] : undefined,
        };
      }

      steps += 1;

      const { res, emittedText } = await this.ensureChatAndStream(
        nextMessage,
        callbacks,
        signal,
        pendingFiles,
      );
      pendingFiles = undefined;
      aggregatedThought += res.thought;
      if (res.images && res.images.length > 0) {
        aggregatedImages.push(...res.images);
      }
      if (emittedText) {
        aggregatedText += (aggregatedText ? "\n" : "") + emittedText;
      }

      this.transcript.push({ role: "user", content: nextMessage });
      this.transcript.push({ role: "assistant", content: res.answer });

      if (res.aborted || signal?.aborted) {
        return {
          stopReason: "cancelled",
          text: aggregatedText,
          thought: aggregatedThought,
          steps,
          chatId: this.chatId,
          responseId: this.lastResponseId ?? undefined,
          images: aggregatedImages.length > 0 ? [...aggregatedImages] : undefined,
        };
      }

      const toolCalls =
        this.chatType !== "t2t"
          ? []
          : extractToolCalls(res.answer, `t${this.turnCounter}_s${steps}`);
      if (toolCalls.length === 0) {
        return {
          stopReason: "end_turn",
          text: aggregatedText,
          thought: aggregatedThought,
          steps,
          chatId: this.chatId,
          responseId: this.lastResponseId ?? undefined,
          images: aggregatedImages.length > 0 ? [...aggregatedImages] : undefined,
        };
      }

      const responseBlocks: string[] = [];
      const currentTools: string[] = [];

      for (const call of toolCalls) {
        if (signal?.aborted) {
          return {
            stopReason: "cancelled",
            text: aggregatedText,
            thought: aggregatedThought,
            steps,
            chatId: this.chatId,
            responseId: this.lastResponseId ?? undefined,
          };
        }

        if (!call.ok) {
          currentTools.push(`${call.id} (invalid tool call)`);
          responseBlocks.push(
            `<local_tool_response>\n${JSON.stringify({
              id: call.id,
              ok: false,
              error: call.error,
            })}\n</local_tool_response>`,
          );
          continue;
        }

        const meta = describeToolCall(call.name, call.arguments, this.cwd);
        const startEvent: TurnToolStartEvent = {
          toolCallId: call.id,
          name: call.name,
          title: meta.title,
          kind: meta.kind,
          rawInput: call.arguments,
          locations: meta.locations,
        };

        callbacks.onToolStart?.(startEvent);

        const perm = await this.checkToolPermission(startEvent, callbacks);
        if (!perm.allowed) {
          const msg = perm.reason ?? "Permission denied.";
          currentTools.push(`${meta.title} (denied)`);
          callbacks.onToolUpdate?.({
            toolCallId: call.id,
            status: "failed",
            output: msg,
            rawOutput: { ok: false, output: msg },
            locations: meta.locations,
          });
          responseBlocks.push(
            `<local_tool_response>\n${JSON.stringify({
              id: call.id,
              name: call.name,
              arguments: call.arguments,
              ok: false,
              output: msg,
            })}\n</local_tool_response>`,
          );
          continue;
        }

        callbacks.onToolUpdate?.({
          toolCallId: call.id,
          status: "in_progress",
          locations: meta.locations,
        });

        const execRes = await executeBuiltinTool(call.name, call.arguments, this.cwd, signal, {
          backend: this.backend,
          model: this.model,
          chatId: this.chatId,
          parentId: this.lastResponseId,
          onImageTurn: (responseId) => {
            this.lastResponseId = responseId;
          },
        });
        currentTools.push(`${meta.title} (${execRes.ok ? "succeeded" : "failed"})`);
        const finalLocations = execRes.locations ?? meta.locations;

        callbacks.onToolUpdate?.({
          toolCallId: call.id,
          status: execRes.ok ? "completed" : "failed",
          output: execRes.output,
          rawOutput: execRes,
          locations: finalLocations,
        });

        responseBlocks.push(
          `<local_tool_response>\n${JSON.stringify({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
            ok: execRes.ok,
            output: execRes.output,
          })}\n</local_tool_response>`,
        );
      }

      nextMessage = buildToolFollowUpMessage(userPrompt, responseBlocks, previousTools);
      previousTools.push(...currentTools);
    }

    return {
      stopReason: "max_steps",
      text: aggregatedText,
      thought: aggregatedThought,
      steps,
      chatId: this.chatId,
      responseId: this.lastResponseId ?? undefined,
    };
  }
}
