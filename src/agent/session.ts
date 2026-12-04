import crypto from "node:crypto";
import { DEFAULT_PERMISSION_MODE, type AgentPermissionMode, type ThinkingSetting } from "../config.js";
import { QwenApiError } from "../errors.js";
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SIZE,
  type QwenBackend,
  type QwenChatHistory,
  type QwenChatType,
  type QwenCompletionFile,
  type QwenUsage,
} from "../qwen/protocol.js";
import { DEFAULT_VIDEO_MODEL, WEB_MODES, type VideoModel, type WebMode } from "../qwen/web-modes.js";
import { buildAgentSystemPreamble, buildToolFollowUpMessage } from "./prompt.js";
import { isToolFollowUp, visibleUserText, type ConversationCheckpoint, type ConversationState, type TranscriptEntry } from "./history.js";
import { extractToolCalls, ToolStreamFilter } from "./tool-parser.js";
import {
  describeToolCall,
  executeBuiltinTool,
  getToolSpec,
  isWorkspacePath,
  resolvePathInCwd,
  type ExternalTool,
  type PlanEntry,
  type ToolKind,
  type ToolLocation,
  type ToolExecutionResult,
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
  onPlan?: (entries: PlanEntry[]) => void;
  executeShell?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolExecutionResult>;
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
  tools?: ExternalTool[];
  webMode?: WebMode;
  videoModel?: VideoModel;
  imageModel?: string;
  projectId?: string;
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
  webMode: WebMode;
  videoModel: VideoModel;
  /** chat.qwen.ai project that new web chats are created in. */
  projectId?: string;
  private chatModel?: string;
  private initializedPreamble = false;
  private transcript: TranscriptEntry[] = [];
  private checkpoints: ConversationCheckpoint[] = [];
  private readonly externalTools: Map<string, ExternalTool>;
  private readonly permissionDecisions = new Map<string, boolean>();
  private preambleMode?: AgentPermissionMode;
  private turnCounter = 0;

  constructor(opts: AgentSessionOptions) {
    this.id = opts.id ?? `sess_${crypto.randomUUID().slice(0, 12)}`;
    this.cwd = opts.cwd;
    this.backend = opts.backend;
    this.model = opts.model;
    this.thinking = opts.thinking ?? "enabled";
    this.autoSearch = opts.autoSearch ?? false;
    this.mode = opts.mode ?? DEFAULT_PERMISSION_MODE;
    this.maxSteps = opts.maxSteps ?? 40;
    this.webMode = opts.webMode ?? "chat";
    this.videoModel = opts.videoModel ?? DEFAULT_VIDEO_MODEL;
    this.imageModel = opts.imageModel ?? DEFAULT_IMAGE_MODEL;
    this.projectId = opts.projectId || undefined;
    this.externalTools = new Map((opts.tools ?? []).map((tool) => [tool.name, tool]));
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
    this.checkpoints = [];
  }

  private position() {
    return { chatId: this.chatId, chatModel: this.chatModel, responseId: this.lastResponseId, chatType: this.chatType };
  }

  snapshot(): ConversationState {
    return {
      ...this.position(),
      model: this.model, thinking: this.thinking, autoSearch: this.autoSearch, mode: this.mode,
      webMode: this.webMode, videoModel: this.videoModel, imageModel: this.imageModel, imageSize: this.imageSize,
      projectId: this.projectId,
      transcript: [...this.transcript], checkpoints: [...this.checkpoints], turnCounter: this.turnCounter,
    };
  }

  restore(state: ConversationState): void {
    this.chatId = state.chatId;
    this.chatModel = state.chatModel;
    this.lastResponseId = state.responseId;
    this.chatType = state.chatType;
    this.model = state.model;
    this.thinking = state.thinking;
    this.autoSearch = state.autoSearch;
    this.mode = state.mode;
    this.webMode = state.webMode;
    this.videoModel = state.videoModel;
    this.imageModel = state.imageModel;
    this.imageSize = state.imageSize;
    this.projectId = state.projectId;
    this.turnCounter = state.turnCounter;
    this.transcript = [...state.transcript];
    this.checkpoints = [...state.checkpoints];
    // Model-facing tools may be different after a reconnect.
    this.initializedPreamble = false;
  }

  promptHistory(): string[] {
    return this.checkpoints.map((entry) => entry.prompt);
  }

  rewind(turn: number = this.checkpoints.length): string {
    const checkpoint = this.checkpoints[turn - 1];
    if (!checkpoint || !Number.isSafeInteger(turn)) {
      throw new Error("Choose a turn number from /history.");
    }
    this.transcript.length = checkpoint.offset;
    this.checkpoints.length = turn - 1;
    this.chatId = checkpoint.responseId ? checkpoint.chatId : undefined;
    this.chatModel = checkpoint.responseId ? checkpoint.chatModel : undefined;
    this.lastResponseId = checkpoint.responseId;
    this.chatType = checkpoint.chatType;
    this.initializedPreamble = false;
    return checkpoint.prompt;
  }

  fork(turn?: number): void {
    if (this.webMode !== "chat" || this.chatType !== "t2t") {
      throw new Error("Switch to Coding agent mode to fork the conversation with its text history.");
    }
    if (turn !== undefined) this.rewind(turn);
    this.chatId = undefined;
    this.chatModel = undefined;
    this.lastResponseId = null;
    this.initializedPreamble = false;
    this.checkpoints = this.checkpoints.map((checkpoint) => ({
      ...checkpoint, chatId: undefined, chatModel: undefined, responseId: null,
    }));
  }

  /**
   * Binds new web chats to a Qwen project (empty id = no project). Project
   * context applies when a chat is created, so the next request opens a new
   * chat in that project and replays recent text context like /fork.
   */
  setProject(projectId: string | undefined): void {
    const next = projectId?.trim() || undefined;
    if (next === this.projectId) return;
    this.projectId = next;
    this.chatId = undefined;
    this.chatModel = undefined;
    this.lastResponseId = null;
    this.initializedPreamble = false;
    this.checkpoints = this.checkpoints.map((checkpoint) => ({
      ...checkpoint, chatId: undefined, chatModel: undefined, responseId: null,
    }));
  }

  setWebMode(mode: WebMode): void {
    if (mode === "chat" && (this.webMode !== "chat" || this.chatType !== "t2t")) {
      this.initializedPreamble = false;
    }
    this.webMode = mode;
    if (mode === "chat") this.chatType = "t2t";
  }

  async attachChat(chatId: string, webMode?: WebMode): Promise<QwenChatHistory> {
    if (!this.backend.getChatHistory) {
      throw new QwenApiError("This backend does not support loading existing chat history.");
    }
    const history = await this.backend.getChatHistory(chatId);
    this.chatId = history.chatId;
    this.chatType =
      history.chatType === "t2i" || history.chatType === "image_edit" ? history.chatType : "t2t";
    const lastUser = [...history.messages].reverse().find((m) => m.role === "user");
    const modes = Object.keys(WEB_MODES) as WebMode[];
    const subType = lastUser?.extraMeta?.subChatType ?? history.chatType;
    const recordedMode = modes.find((mode) => WEB_MODES[mode].chatType === history.chatType && WEB_MODES[mode].subType === subType);
    if (webMode) {
      this.setWebMode(webMode);
    } else {
      this.webMode = recordedMode ?? (history.chatType === "i2v" || history.chatType === "t2v" ? "video" : "chat");
    }

    const chatModel = history.models[0];
    if (chatModel) {
      this.model = chatModel;
      this.chatModel = chatModel;
    } else {
      this.chatModel = this.model;
    }
    this.lastResponseId = history.currentResponseIds[0] ?? history.currentId;
    this.transcript = history.messages.map((m) => ({
      role: m.role, content: m.role === "user" ? visibleUserText(m.content) : m.content, images: m.images,
    }));
    this.checkpoints = history.messages.flatMap((message, offset) => {
      if (message.role !== "user" || isToolFollowUp(message.content)) return [];
      return [{ ...this.position(), responseId: message.parentId, offset, prompt: visibleUserText(message.content).slice(0, 240) }];
    });

    if (this.chatType !== "t2t") {
      this.initializedPreamble = true;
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
      // A resumed web chat may have been opened with a different local tool inventory.
      this.initializedPreamble = Boolean(
        this.externalTools.size === 0 &&
        firstUser?.content.includes("# System Instructions (Coding Agent Harness)"),
      );
    }
    this.preambleMode = this.mode;
    return history;
  }

  private formatContextReplayPrompt(nextMessage: string): string {
    const preamble = buildAgentSystemPreamble(this.cwd, this.mode, [...this.externalTools.values()]);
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
    const webOnly = this.webMode !== "chat" || this.chatType !== "t2t";
    const isFirstMessageInChat = !webOnly &&
      (!this.chatId || !this.initializedPreamble || this.preambleMode !== this.mode);
    const newChatType = this.webMode === "chat" ? this.chatType : WEB_MODES[this.webMode].chatType;
    if (!this.chatId) {
      this.chatId = await this.backend.createChat(this.model, newChatType, this.projectId);
      this.chatModel = this.model;
      this.lastResponseId = null;
      this.initializedPreamble = false;
    }

    const payloadContent = isFirstMessageInChat
      ? this.formatContextReplayPrompt(messageText)
      : messageText;

    const hasFiles = Boolean(files && files.length > 0);
    const hasImage = files?.some((file) => file.type === "image");
    const effectiveType = hasImage && newChatType === "t2i" ? "image_edit" : newChatType;
    const isImage = effectiveType === "image_edit" || effectiveType === "t2i";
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
          webMode: this.webMode,
          videoModel: this.videoModel,
          imageModel: isImage ? this.imageModel : undefined,
          imageSize: effectiveType === "image_edit" ? "origin" : isImage ? this.imageSize : undefined,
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
      if (!webOnly) {
        this.initializedPreamble = true;
        this.preambleMode = this.mode;
      }
      this.chatModel = this.model;
      if (outcome.res.responseId) {
        this.lastResponseId = outcome.res.responseId;
      }
      return outcome;
    } catch (err) {
      // Keep the selected web conversation if a continuation or stop races with
      // Qwen. A second chat would hide the failure and lose the remote history.
      if (!webOnly && !hadExistingChat && !this.lastResponseId && !signal?.aborted) {
        this.chatId = undefined;
        this.chatModel = undefined;
        this.initializedPreamble = false;
      }
      throw err;
    }
  }

  private async checkToolPermission(
    event: TurnToolStartEvent,
    callbacks: AgentTurnCallbacks,
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (event.kind === "think") return { allowed: true };
    const inspects = event.kind === "read" || event.kind === "search";
    const pathArg = typeof event.rawInput.path === "string" ? event.rawInput.path : undefined;
    const withinWorkspace = (inspects || event.kind === "edit") &&
      isWorkspacePath(this.cwd, resolvePathInCwd(this.cwd, pathArg));
    if (this.mode === "plan") {
      if (inspects && withinWorkspace) {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: inspects
          ? "Rejected: path is outside the workspace in read-only plan mode."
          : "Rejected: plan mode permits only read-only workspace inspection.",
      };
    }

    if (this.mode === "full-access") {
      return { allowed: true };
    }

    if (withinWorkspace && (inspects || this.mode === "auto-accept-edits")) {
      return { allowed: true };
    }

    const key = JSON.stringify([event.name, event.rawInput]);
    const remembered = this.permissionDecisions.get(key);
    if (remembered !== undefined) return { allowed: remembered };
    const decision = await callbacks.requestPermission?.(event);
    if (decision === "allow_always" || decision === "reject_always") {
      this.permissionDecisions.set(key, decision === "allow_always");
    }
    if (decision === "allow_once" || decision === "allow_always") {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: decision
        ? `User denied permission to run '${event.name}'.`
        : `No approval client is available for '${event.name}'.`,
    };
  }

  async runTurn(
    userPrompt: string,
    callbacks: AgentTurnCallbacks = {},
    signal?: AbortSignal,
    opts?: { files?: QwenCompletionFile[] },
  ): Promise<AgentTurnResult> {
    this.turnCounter += 1;
    if (!signal?.aborted) {
      this.checkpoints.push({ ...this.position(), offset: this.transcript.length, prompt: userPrompt.slice(0, 240) });
    }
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
      this.transcript.push({ role: "assistant", content: res.answer, images: res.images });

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
        this.chatType !== "t2t" || this.webMode !== "chat"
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
      const toolAttachments: QwenCompletionFile[] = [];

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

        const externalTool = this.externalTools.get(call.name);
        if (!externalTool && !getToolSpec(call.name)) {
          responseBlocks.push(
            `<local_tool_response>\n${JSON.stringify({ id: call.id, ok: false, error: `Unknown tool: ${call.name}` })}\n</local_tool_response>`,
          );
          continue;
        }
        const meta = externalTool
          ? { title: externalTool.title, kind: externalTool.kind, locations: undefined }
          : describeToolCall(call.name, call.arguments, this.cwd);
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

        callbacks.onToolUpdate?.({
          toolCallId: call.id,
          status: "in_progress",
          locations: meta.locations,
        });

        let execRes: ToolExecutionResult;
        if (externalTool) {
          execRes = await externalTool.execute(call.arguments, signal);
        } else if (call.name === "bash" && callbacks.executeShell) {
          execRes = await callbacks.executeShell(call.arguments, signal);
        } else {
          execRes = await executeBuiltinTool(call.name, call.arguments, this.cwd, signal, {
            backend: this.backend,
            model: this.model,
            imageModel: this.imageModel,
            chatId: this.chatId,
            parentId: this.lastResponseId,
            projectId: this.projectId,
            onWebTurn: (responseId) => {
              this.lastResponseId = responseId;
            },
            onPlan: callbacks.onPlan,
          });
        }
        currentTools.push(`${meta.title} (${execRes.ok ? "succeeded" : "failed"})`);
        if (execRes.attachments) toolAttachments.push(...execRes.attachments);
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
      pendingFiles = toolAttachments.length > 0 ? toolAttachments : undefined;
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
