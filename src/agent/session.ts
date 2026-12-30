import crypto from "node:crypto";
import { DEFAULT_ACCOUNT, DEFAULT_PERMISSION_MODE, defaultModelFor, inService, isProvisionalChatId, serviceName, serviceOfChat, serviceOfModel, SERVICES, type AgentPermissionMode, type HarnessProvider, type ThinkingSetting } from "../config.js";
import { isQwenLimitReached, isQwenOverloaded, isReplyFailed, QwenApiError } from "../errors.js";
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SIZE,
  type QwenBackend,
  type QwenChatHistory,
  type QwenChatMessage,
  type QwenChatType,
  type QwenCompletionFile,
  type QwenTurnResult,
  type QwenUsage,
} from "../qwen/protocol.js";
import { DEFAULT_VIDEO_MODEL, WEB_MODES, type VideoModel, type WebMode } from "../qwen/web-modes.js";
import { buildAgentSystemPreamble, buildToolFollowUpMessage, toolsForMode } from "./prompt.js";
import { cloneChat } from "../qwen/workspace-api.js";
import { deleteChats } from "./chat-cleanup.js";
import { AccountPool, backendAccount, backendService, chatRef, seatId } from "../qwen/accounts.js";
import { readLimitsCache } from "../qwen/limits.js";
import { claudeModelForPlan } from "../claude/models.js";
import { geminiModelForPlan } from "../gemini/models.js";
import {
  composeSubagentMessage,
  fitReports,
  formatContextFiles,
  formatTranscript,
  parseSubagentTasks,
  type SubagentTask,
} from "./subagents.js";
import { isToolFollowUp, OWN_MESSAGE, UNSENT_RESULTS_HEADING, visibleUserText, type ConversationCheckpoint, type ConversationState, type TranscriptEntry } from "./history.js";
import { FileCheckpointStore, previewFileChange, type FileChange } from "./file-changes.js";
import { PermissionRules, ruleForCall } from "./permissions.js";
import { isProtectedPath, type SandboxMode } from "./sandbox.js";
import { HookRunner, type HookOutcome } from "./hooks.js";
import { addUsage, emptyTotals, type UsageTotals } from "../qwen/usage-ledger.js";
import { extractToolCalls, ToolStreamFilter } from "./tool-parser.js";
import {
  describeToolCall,
  executeBuiltinTool,
  getToolSpec,
  isWorkspacePath,
  resolvePathInCwd,
  serviceTools,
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
  /** Proposed file change for write_file / edit_file, shown before approval. */
  diff?: FileChange;
  /** Set when asking to write a file that grants permissions or runs commands: it is asked about every time. */
  protected?: boolean;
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
  onCheckpoint?: () => void;
  executeShell?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolExecutionResult>;
  /** Status messages from the harness itself, e.g. automatic compaction. */
  onNotice?: (text: string) => void;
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
  /** Directory for per-turn file originals; in memory when omitted. */
  checkpointDir?: string;
  /** A sub-agent records its edits in its parent's file checkpoints, under the parent's turn. */
  parentCheckpoints?: { store: FileCheckpointStore; turn: number };
  /** OS sandbox for shell commands (default off). */
  sandbox?: SandboxMode;
  /** Directory for background job state. */
  jobsDir?: string;
  /** Marks a sub-agent session, which cannot start further sub-agents. */
  subagent?: boolean;
  /** What a sub-agent's system section contains, as chosen by the lead agent. */
  subagentContext?: SubagentContext;
  /** Backends of the other Qwen accounts, for continuing when this account runs out of limits. */
  accounts?: AccountPool;
}

export interface SubagentContext {
  instructions: boolean;
  skills: boolean;
  /** Tool allowlist; undefined = every tool of the mode. */
  tools?: string[];
  system?: string;
}


const SUBAGENT_CONCURRENCY = 3;

const COMPACT_PROMPT = [
  `${OWN_MESSAGE.compaction} so that work can continue in a new chat without it.`,
  "Include: the user's goal and constraints, decisions made and why, files created or changed, commands and results that matter,",
  "the current state, open problems, and the next concrete steps. Use short bullet points, at most 500 words. Do not call tools.",
].join(" ");

/** Messages loaded and shown when an existing web chat is resumed. */
export const RESUME_HISTORY_MESSAGES = 10;

/**
 * A service's default thinking. Gemini's and ChatGPT's "enabled" mean their High level, which uses up limits fast:
 * Gemini keeps the account's setting, ChatGPT thinks at Medium.
 */
function defaultThinking(service: HarnessProvider): ThinkingSetting {
  return service === "qwen" ? "enabled" : "auto";
}

/** A reply as the user sees it, without its tool calls. */
function visibleReply(content: string): string {
  const filter = new ToolStreamFilter();
  return filter.push(content) + filter.flush();
}

export class AgentSession {
  readonly id: string;
  readonly cwd: string;
  /** Changes when the session continues on another account or service (failover, or a model of another service). */
  backend: QwenBackend;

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
  /** The projects of services the conversation has moved away from. */
  private parkedProjects: Partial<Record<HarnessProvider, { account: string; id: string }>> = {};
  /** OS sandbox applied to shell commands. */
  sandbox: SandboxMode;
  /** The sandbox the session started with: a saved "off" has to win over another default after a restart. */
  private readonly defaultSandbox: SandboxMode;
  private readonly jobsDir?: string;
  private readonly isSubagent: boolean;
  private readonly subagentContext?: SubagentContext;
  private readonly accounts?: AccountPool;
  private readonly allowedTools?: ReadonlySet<string>;
  /** Web chats created by this session; deleted with it (session/delete, /clear, a deleted T3 thread). */
  ownedChatIds: string[] = [];
  private readonly hooks: HookRunner;
  /** Context window of the current model, used for automatic compaction. */
  contextWindow?: number;
  private lastInputTokens = 0;
  /** Requests and tokens used by this session, for /usage. */
  usageTotals: UsageTotals = emptyTotals();
  private chatModel?: string;
  private initializedPreamble = false;
  private transcript: TranscriptEntry[] = [];
  private checkpoints: ConversationCheckpoint[] = [];
  private readonly externalTools: Map<string, ExternalTool>;
  private permissionDecisions = new Map<string, boolean>();
  private preambleMode?: AgentPermissionMode;
  private turnCounter = 0;
  private pendingPrompt?: string;
  private pendingParentId?: string | null;
  private pendingWaited?: boolean;
  /** Pagination cursor for messages older than the loaded window of a resumed chat, and that chat. */
  private olderHistory?: { chatId: string; cursor: string };
  /** Results of tool calls that ran but have not reached the web chat; they go with the next message. */
  private unsentResults?: string;
  private contextSummary?: string;
  private plan: PlanEntry[] = [];
  private readonly fileCheckpoints: FileCheckpointStore;
  private readonly checkpointTurn?: number;
  private readonly permissionRules: PermissionRules;
  private reportedProblems = new Set<string>();

  constructor(opts: AgentSessionOptions) {
    this.id = opts.id ?? `sess_${crypto.randomUUID().slice(0, 12)}`;
    this.cwd = opts.cwd;
    this.backend = opts.backend;
    this.accounts = opts.accounts;
    this.model = opts.model;
    this.thinking = opts.thinking ?? defaultThinking(backendService(opts.backend));
    this.autoSearch = opts.autoSearch ?? false;
    this.mode = opts.mode ?? DEFAULT_PERMISSION_MODE;
    this.maxSteps = opts.maxSteps ?? 40;
    // Web modes are Qwen Web's: another service has no chats of those types.
    this.webMode = backendService(opts.backend) === "qwen" ? opts.webMode ?? "chat" : "chat";
    this.videoModel = opts.videoModel ?? DEFAULT_VIDEO_MODEL;
    this.imageModel = opts.imageModel ?? DEFAULT_IMAGE_MODEL;
    this.projectId = opts.projectId || undefined;
    this.fileCheckpoints = opts.parentCheckpoints?.store ?? new FileCheckpointStore(opts.checkpointDir);
    this.checkpointTurn = opts.parentCheckpoints?.turn;
    this.sandbox = this.defaultSandbox = opts.sandbox ?? "off";
    this.jobsDir = opts.jobsDir;
    this.isSubagent = opts.subagent === true;
    this.subagentContext = opts.subagentContext;
    this.allowedTools = opts.subagentContext?.tools ? new Set(opts.subagentContext.tools) : undefined;
    this.hooks = new HookRunner(opts.cwd, this.id);
    this.permissionRules = new PermissionRules(opts.cwd);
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
    this.pendingPrompt = undefined;
    this.contextSummary = undefined;
    this.plan = [];
    this.olderHistory = undefined;
    this.unsentResults = undefined;
    this.lastInputTokens = 0;
    // Turn numbers start over: the old originals would be restored over files of the new conversation.
    this.fileCheckpoints.discard(0);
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
      parkedProjects: Object.keys(this.parkedProjects).length ? { ...this.parkedProjects } : undefined,
      sandbox: this.sandbox === "off" && this.defaultSandbox === "off" ? undefined : this.sandbox,
      unsentResults: this.unsentResults,
      olderHistory: this.olderHistory,
      lastInputTokens: this.lastInputTokens || undefined,
      usageTotals: this.usageTotals.requests ? { ...this.usageTotals } : undefined,
      pendingPrompt: this.pendingPrompt, contextSummary: this.contextSummary,
      pendingParentId: this.pendingPrompt === undefined ? undefined : this.pendingParentId,
      pendingWaited: this.pendingPrompt === undefined ? undefined : this.pendingWaited,
      plan: this.plan.length ? [...this.plan] : undefined,
      transcript: [...this.transcript], checkpoints: [...this.checkpoints], turnCounter: this.turnCounter,
      ownedChatIds: this.ownedChatIds.length ? [...this.ownedChatIds] : undefined,
      account: this.account === DEFAULT_ACCOUNT ? undefined : this.account,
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
    this.parkedProjects = { ...state.parkedProjects };
    this.sandbox = state.sandbox ?? this.sandbox;
    this.lastInputTokens = state.lastInputTokens ?? 0;
    this.usageTotals = state.usageTotals ? { ...state.usageTotals } : emptyTotals();
    this.turnCounter = state.turnCounter;
    this.pendingPrompt = state.pendingPrompt;
    this.pendingParentId = state.pendingParentId;
    this.pendingWaited = state.pendingWaited;
    this.contextSummary = state.contextSummary;
    this.plan = [...(state.plan ?? [])];
    this.unsentResults = state.unsentResults;
    this.olderHistory = state.olderHistory;
    this.transcript = [...state.transcript];
    this.checkpoints = [...state.checkpoints];
    this.ownedChatIds = [...(state.ownedChatIds ?? [])];
    // A session that continued on another account or service keeps working there; its model says which service.
    const account = state.account ?? DEFAULT_ACCOUNT;
    const service = serviceOfModel(state.model);
    if (account !== this.account || service !== this.service) {
      const backend = this.accounts?.get(account, service);
      if (backend) this.backend = backend;
    }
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
    // A service that cannot branch a chat continues in a new one with the conversation so far.
    const keepChat = Boolean(checkpoint.responseId) && this.backend.canBranch !== false;
    this.chatId = keepChat ? checkpoint.chatId : undefined;
    this.chatModel = keepChat ? checkpoint.chatModel : undefined;
    this.lastResponseId = checkpoint.responseId;
    this.chatType = checkpoint.chatType;
    this.pendingPrompt = undefined;
    this.contextSummary = undefined;
    this.plan = [];
    this.initializedPreamble = false;
    this.unsentResults = undefined;
    // Measured before the cut: the next reply reports the size again.
    this.lastInputTokens = 0;
    // Later file records no longer match this conversation point.
    this.fileCheckpoints.discard(turn);
    return checkpoint.prompt;
  }

  /** Rewinds the conversation and restores files changed by write_file/edit_file since that turn. */
  rewindWithFiles(turn: number = this.checkpoints.length): { prompt: string; restored: string[]; skipped: string[] } {
    if (!this.checkpoints[turn - 1] || !Number.isSafeInteger(turn)) {
      throw new Error("Choose a turn number from /history.");
    }
    const files = this.fileCheckpoints.restore(turn);
    return { prompt: this.rewind(turn), ...files };
  }

  /** The turn that file edits are recorded under. */
  private fileTurn(): number {
    return this.checkpointTurn ?? Math.max(1, this.checkpoints.length);
  }

  /** Number of files changed per turn, for /history. */
  changedFilesByTurn(): Map<number, number> {
    return this.fileCheckpoints.changedTurns();
  }

  /** Share of the context window after which the next turn compacts first. */
  static readonly AUTO_COMPACT_RATIO = 0.8;

  /** Whether the last reply used enough of the context window to compact before the next turn. */
  needsCompaction(): boolean {
    const window = this.contextWindow ?? 128_000;
    return Boolean(this.chatId) && this.webMode === "chat" && this.chatType === "t2t" &&
      this.lastInputTokens > window * AgentSession.AUTO_COMPACT_RATIO;
  }

  /**
   * Asks Qwen to summarize the current chat, then continues in a new web chat
   * that starts with that summary (Qwen Web cannot trim a chat's history).
   */
  async compactNow(signal?: AbortSignal): Promise<string> {
    if (!this.chatId || this.webMode !== "chat" || this.chatType !== "t2t") {
      throw new Error("Nothing to compact: there is no active coding chat.");
    }
    const res = await this.backend.streamTurn({
      chatId: this.chatId,
      parentId: this.lastResponseId,
      model: this.model,
      content: COMPACT_PROMPT,
      thinking: "disabled",
      autoSearch: false,
    }, {}, signal);
    addUsage(this.usageTotals, res.usage);
    if (res.aborted || signal?.aborted) throw new Error("Compaction cancelled.");
    const filter = new ToolStreamFilter();
    const summary = (filter.push(res.answer) + filter.flush()).trim();
    if (!summary) throw new Error("Qwen returned an empty summary; the chat was not compacted.");
    this.contextSummary = `${summary}\n\n(Summary written before continuing in a new chat; earlier chat: ${this.chatLink(this.chatId!)})`;
    this.leaveChat();
    return summary;
  }

  /** Leaves the current web chat: the next request opens a new one. */
  private leaveChat(): void {
    this.pendingPrompt = undefined;
    this.chatId = undefined;
    this.chatModel = undefined;
    this.lastResponseId = null;
    this.initializedPreamble = false;
    this.lastInputTokens = 0;
    // Earlier rewind points referred to the old chat; they now replay text context instead.
    this.checkpoints = this.checkpoints.map((checkpoint) => ({
      ...checkpoint, chatId: undefined, chatModel: undefined, responseId: null,
    }));
  }

  /** Readies the conversation as text for a new chat, without replacing the summary /compact already wrote. */
  private carryContext(): void {
    if (this.chatId || !this.contextSummary) this.compact();
  }

  fork(turn?: number): void {
    if (this.webMode !== "chat" || this.chatType !== "t2t") {
      throw new Error("Switch to Coding agent mode to fork the conversation with its text history.");
    }
    if (turn !== undefined) this.rewind(turn);
    this.carryContext();
    this.leaveChat();
  }

  /**
   * Binds new web chats to a Qwen project (empty id = no project). Project
   * context applies when a chat is created, so the next request opens a new
   * chat in that project and replays recent text context like /fork.
   */
  setProject(projectId: string | undefined): void {
    const next = projectId?.trim() || undefined;
    if (next === this.projectId) return;
    this.carryContext();
    this.projectId = next;
    this.leaveChat();
  }

  setWebMode(mode: WebMode): void {
    if (this.service !== "qwen" && mode !== "chat") return;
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
    const history = await this.backend.getChatHistory(chatId, { turns: RESUME_HISTORY_MESSAGES });
    // The checkpoints below are numbered anew, so earlier file originals no longer belong to any of them.
    this.fileCheckpoints.discard(0);
    this.olderHistory = history.olderCursor ? { chatId: history.chatId, cursor: history.olderCursor } : undefined;
    this.unsentResults = undefined;
    this.lastInputTokens = 0;
    this.pendingPrompt = undefined;
    this.contextSummary = undefined;
    this.plan = [];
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
    // chatrig's own messages stay whole: cut down, they would read as something the person typed.
    this.transcript = history.messages.map((m) => ({
      role: m.role, content: m.role === "user" && !isToolFollowUp(m.content) ? visibleUserText(m.content) : m.content, images: m.images,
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
      // Only recent turns are loaded, so the preamble of a long harness chat may
      // be out of view; tool follow-ups show the chat already speaks the protocol.
      const harnessChat =
        firstUser?.content.includes("# System Instructions (Coding Agent Harness)") ||
        (history.hasMoreOlder && history.messages.some((m) => m.role === "user" && isToolFollowUp(m.content)));
      // A resumed web chat may have been opened with a different local tool inventory.
      this.initializedPreamble = Boolean(this.externalTools.size === 0 && harnessChat);
    }
    this.preambleMode = this.mode;
    return history;
  }

  /**
   * Loads the page of messages before the ones already shown for the current
   * web chat. Returns an empty page once the beginning of the chat is reached.
   */
  async loadOlderMessages(): Promise<{ messages: QwenChatMessage[]; hasMore: boolean }> {
    const older = this.olderHistory;
    // The cursor belongs to the chat it came from, which the session may have left.
    if (!older || older.chatId !== this.chatId || !this.backend.getChatHistory) {
      return { messages: [], hasMore: false };
    }
    const page = await this.backend.getChatHistory(older.chatId, {
      turns: RESUME_HISTORY_MESSAGES, olderCursor: older.cursor,
    });
    this.olderHistory = page.olderCursor ? { chatId: older.chatId, cursor: page.olderCursor } : undefined;
    return { messages: page.messages, hasMore: Boolean(page.olderCursor) };
  }

  /** The account this session's requests go to. */
  get account(): string {
    return backendAccount(this.backend);
  }

  /** The web chat service this session's lead agent runs on. */
  get service(): HarnessProvider {
    return backendService(this.backend);
  }

  /**
   * Changes the model. A model of another service moves the conversation there: a new chat on that service,
   * opened with a summary of this one, as account failover does. Throws when that service cannot be reached.
   */
  setModel(model: string): void {
    const service = serviceOfModel(model);
    if (service !== this.service) {
      const backend = this.serviceBackend(service);
      if (!backend) throw new Error(`${serviceName(service)} is not available in this session.`);
      const from = this.service;
      this.continueOnAccount(backend);
      // Each service has its own default thinking; a session still on the old one takes the new one's.
      if (this.thinking === defaultThinking(from)) this.thinking = defaultThinking(service);
    }
    this.model = model;
  }

  private noteChatCreated(chatId: string, service: HarnessProvider = chatId.startsWith("new:") ? "gemini" : serviceOfChat(chatId)): void {
    // A tool of another web chat creates its chats there, under that service's account.
    const account = service === this.service ? this.account : backendAccount(this.serviceBackend(service) ?? this.backend);
    const ref = chatRef(account, chatId);
    if (chatId && !this.ownedChatIds.includes(ref)) this.ownedChatIds.push(ref);
  }

  /** A chat created under a provisional id got its real one. */
  private renameOwnedChat(from: string, to: string): void {
    const index = this.ownedChatIds.indexOf(chatRef(this.account, from));
    if (index >= 0) this.ownedChatIds[index] = chatRef(this.account, to);
  }

  /** Whether the current web chat is one this session created (not one it attached to). */
  ownsCurrentChat(): boolean {
    return Boolean(this.chatId) && this.ownedChatIds.includes(chatRef(this.account, this.chatId!));
  }

  /**
   * Deletes the web chats this session created. Chats it only attached to
   * (resumed or picked from the chat list) are never touched. Chats that are
   * already gone count as deleted.
   */
  async deleteOwnedChats(signal?: AbortSignal): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }>; skipped: string[] }> {
    const result = await deleteChats((account, service) => this.backendFor(account, service), this.ownedChatIds, signal);
    this.ownedChatIds = this.ownedChatIds.filter((id) => !result.deleted.includes(id));
    return result;
  }


  /**
   * Continues in a copy of a web chat, from its latest reply, so a forked
   * sub-agent sees the whole conversation as Qwen saw it. The next message
   * carries this session's own system section and tools.
   */
  async forkFrom(chatId: string, signal?: AbortSignal): Promise<void> {
    if (!this.backend.getChatHistory) throw new QwenApiError("This backend cannot load chat history.");
    const clone = await cloneChat(this.backend, chatId, signal);
    this.noteChatCreated(clone.id, this.service);
    const history = await this.backend.getChatHistory(clone.id, { turns: 2 });
    this.chatId = clone.id;
    this.chatModel = history.models[0] ?? this.model;
    this.chatType = "t2t";
    this.webMode = "chat";
    this.lastResponseId = history.currentResponseIds[0] ?? history.currentId;
    this.transcript = [];
    this.checkpoints = [];
    this.contextSummary = undefined;
    this.initializedPreamble = false;
  }

  /**
   * Built-in tools left out of the tool list: those the backend cannot serve, the tools of a service this session
   * cannot reach (no signed-in account of it), plus `extra`.
   */
  private excludedTools(extra: string[]): Set<string> {
    const out = new Set([...(this.backend.excludedTools ?? []), ...extra]);
    for (const service of SERVICES) {
      if (service === this.service) continue;
      const reachable = Boolean(this.accounts?.canCreate) && this.accounts!.accountsOf(service).length > 0;
      if (!reachable) for (const name of serviceTools(service)) out.add(name);
    }
    return out;
  }

  /** The web address of a chat on this session's service. */
  chatLink(chatId: string): string {
    return this.backend.chatUrl?.(chatId) ?? `https://chat.qwen.ai/c/${chatId}`;
  }

  /** Tool names a sub-agent may be given for an access level. */
  private subagentToolNames(access: "read_only" | "full"): string[] {
    const mode: AgentPermissionMode = access === "full" && this.mode !== "plan" ? this.mode : "plan";
    return toolsForMode(mode, [...this.externalTools.values()], this.excludedTools(["agent"])).map((t) => t.name);
  }

  /** The exact system section and first message a sub-agent receives. */
  private async prepareSubagent(task: SubagentTask): Promise<{ child: AgentSession; message: string }> {
    const mode: AgentPermissionMode = task.access === "full" && this.mode !== "plan" ? this.mode : "plan";
    const available = this.subagentToolNames(task.access);
    const tools = task.tools?.filter((t) => available.includes(t));
    // A sub-agent may run on another service: its model says which.
    const model = task.model ?? this.model;
    const service = serviceOfModel(model);
    const backend = this.serviceBackend(service);
    if (!backend) throw new Error(`${model} runs on ${serviceName(service)}, which is not available in this session.`);
    const child = new AgentSession({
      cwd: this.cwd, backend, model, thinking: task.thinking ?? (service === this.service ? this.thinking : defaultThinking(service)), mode,
      maxSteps: Math.min(this.maxSteps, 25), sandbox: this.sandbox, imageModel: this.imageModel, videoModel: this.videoModel,
      // A project belongs to one service.
      projectId: service === this.service ? this.projectId : undefined,
      jobsDir: this.jobsDir, subagent: true, tools: [...this.externalTools.values()], accounts: this.accounts,
      parentCheckpoints: { store: this.fileCheckpoints, turn: this.fileTurn() },
      subagentContext: { instructions: task.instructions, skills: task.skills, tools, system: task.system },
    });
    // "Always" answers hold for the whole session, and each problem is reported once.
    child.permissionDecisions = this.permissionDecisions;
    child.reportedProblems = this.reportedProblems;
    let conversation: string | undefined;
    if (task.conversation === "summary") conversation = this.buildSummary();
    else if (task.conversation === "recent") conversation = formatTranscript(this.transcript.slice(-task.recentEntries));
    else if (task.conversation === "full") conversation = formatTranscript(this.transcript);
    const denied = task.files.find((file) => this.permissionRules.decide("read_file", { path: file.path })?.decision === "deny");
    if (denied) throw new Error(`a saved permission rule denies reading ${denied.path}.`);
    const files = task.files.length ? formatContextFiles(this.cwd, task.files) : undefined;
    return { child, message: composeSubagentMessage(task, { conversation: conversation || undefined, files }) };
  }

  /**
   * Runs sub-tasks in child sessions, each in its own web chat, and returns
   * their final reports. The lead agent chooses each sub-agent's context: the
   * message, files, how much of this conversation, instruction files, skills,
   * tools and extra system instructions. Tool events and approval requests are
   * forwarded to this session's client with a sub-agent prefix.
   */
  private async runSubagents(
    args: Record<string, unknown>,
    callId: string,
    callbacks: AgentTurnCallbacks,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult> {
    if (this.isSubagent) return { ok: false, output: "Sub-agents cannot start further sub-agents." };
    const parsed = parseSubagentTasks(args, this.subagentToolNames("full"));
    if ("error" in parsed) return { ok: false, output: `Error: ${parsed.error}` };
    const { tasks } = parsed;
    // A chat is copied only on its own service, and not every service can; then a fork gets the conversation as text.
    for (const task of tasks) {
      if (task.conversation === "fork" && (this.backend.canFork === false || serviceOfModel(task.model ?? this.model) !== this.service)) {
        task.conversation = "full";
      }
    }
    const forkable = Boolean(this.chatId) && this.webMode === "chat" && this.chatType === "t2t";
    if (tasks.some((t) => t.conversation === "fork") && !forkable) {
      return { ok: false, output: "Error: conversation \"fork\" needs an active coding chat; use \"full\" to pass the conversation as text." };
    }
    for (const [i, task] of tasks.entries()) {
      const allowed = this.subagentToolNames(task.access);
      const denied = task.tools?.filter((t) => !allowed.includes(t)) ?? [];
      if (denied.length) {
        return { ok: false, output: `Error: task ${i + 1}: ${denied.join(", ")} need access "full"${this.mode === "plan" ? ", which plan mode does not allow" : ""}.` };
      }
    }
    const prepared: Array<{ child: AgentSession; message: string }> = [];
    try {
      for (const task of tasks) prepared.push(await this.prepareSubagent(task));
    } catch (err) {
      return { ok: false, output: `Error: ${(err as Error).message}` };
    }

    if (args.dry_run === true) {
      const previews = prepared.map(({ child, message }, i) => {
        const fork = tasks[i].conversation === "fork"
          ? "\n\n[conversation: fork - the sub-agent continues in a copy of this web chat, so it also sees everything above]"
          : "";
        return `## Sub-agent ${i + 1}: exact first message\n${child.formatContextReplayPrompt(message)}${fork}`;
      });
      return { ok: true, output: previews.join("\n\n").slice(0, 120_000) };
    }

    const reports: string[] = new Array(tasks.length);
    let okCount = 0;
    let next = 0;
    const worker = async () => {
      while (next < tasks.length && !signal?.aborted) {
        const index = next++;
        const label = `[sub-agent ${index + 1}]`;
        const { child, message } = prepared[index];
        const title = tasks[index].prompt.split("\n")[0].slice(0, 100);
        try {
          if (tasks[index].conversation === "fork") await child.forkFrom(this.chatId!, signal);
          // Each sub-agent counts its own calls from the start, so their ids carry this call's and its number.
          const id = (ev: { toolCallId: string }) => `${callId}_sa${index + 1}_${ev.toolCallId}`;
          const res = await child.runTurn(message, {
            onToolStart: (ev) => callbacks.onToolStart?.({ ...ev, toolCallId: id(ev), title: `${label} ${ev.title}` }),
            onToolUpdate: (ev) => callbacks.onToolUpdate?.({ ...ev, toolCallId: id(ev) }),
            requestPermission: callbacks.requestPermission
              ? (ev) => callbacks.requestPermission!({ ...ev, toolCallId: id(ev), title: `${label} ${ev.title}` })
              : undefined,
            onNotice: (text) => callbacks.onNotice?.(`${label} ${text}`),
            executeShell: callbacks.executeShell,
          }, signal);
          if (res.stopReason === "end_turn") okCount++;
          const link = res.chatId ? `\n[chat: ${this.chatLink(res.chatId)}]` : "";
          const status = res.stopReason === "end_turn" ? "" : ` (stopped: ${res.stopReason})`;
          reports[index] = `## Sub-agent ${index + 1}${status}: ${title}\n${res.text.trim() || "(no report)"}${link}`;
        } catch (err) {
          reports[index] = `## Sub-agent ${index + 1} failed: ${title}\n${(err as Error).message}`;
        } finally {
          for (const ref of child.ownedChatIds) if (!this.ownedChatIds.includes(ref)) this.ownedChatIds.push(ref);
          for (const key of Object.keys(this.usageTotals) as Array<keyof UsageTotals>) this.usageTotals[key] += child.usageTotals[key];
          callbacks.onCheckpoint?.();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SUBAGENT_CONCURRENCY, tasks.length) }, worker));
    return { ok: okCount > 0, output: fitReports(reports.filter(Boolean)) };
  }

  /**
   * Reconciles one accepted response after a stream disconnect without submitting a new turn. "waiting": the reply
   * is there but still empty. "lost": the history holds no reply, so the pending state is dropped and the
   * conversation continues from the reply before.
   */
  async recoverPending() {
    const prompt = this.pendingPrompt;
    if (prompt === undefined) return;
    const history = this.chatId && this.backend.getChatHistory
      ? await this.backend.getChatHistory(this.chatId, { turns: RESUME_HISTORY_MESSAGES })
      : undefined;
    const messages = history?.messages ?? [];
    const answered = (m: QwenChatMessage) => m.role === "assistant" && Boolean(m.content || m.images?.length);
    const announced = messages.find(({ id, role }) => id === this.lastResponseId && role === "assistant");
    let reply = announced && answered(announced) ? announced : undefined;
    if (!reply) {
      // The id a stream announced may not be the one in history (a thinking block's): take what follows the prompt.
      const at = messages.map((m) => m.role).lastIndexOf("user");
      const squash = (text: string) => text.replace(/\s+/g, " ").trim();
      if (at >= 0 && squash(messages[at].content).includes(squash(prompt))) {
        // The reply before the pending prompt is not its answer, should the service not have saved the prompt.
        reply = messages.slice(at + 1).filter((m) => answered(m) && m.id !== this.pendingParentId).at(-1);
      }
    }
    if (reply) {
      // Only results the prompt carried have arrived: a web mode's prompt leaves them behind.
      if (this.unsentResults && prompt.includes(this.unsentResults)) this.unsentResults = undefined;
      this.lastResponseId = reply.id;
      this.transcript.push({ role: "user", content: prompt });
      this.transcript.push({ role: "assistant", content: reply.content, images: reply.images });
      this.pendingPrompt = undefined;
      return { prompt, reply };
    }
    if (announced && !this.pendingWaited) {
      this.pendingWaited = true;
      return "waiting" as const;
    }
    this.pendingPrompt = undefined;
    this.lastResponseId = this.pendingParentId !== undefined
      ? this.pendingParentId
      : messages.filter(answered).at(-1)?.id ?? null;
    if (this.lastResponseId === null) this.initializedPreamble = false;
    return "lost" as const;
  }

  /** Text digest of the conversation: original request, recent instructions, replies and plan. */
  private buildSummary(): string {
    const requests = this.transcript.filter((entry) => entry.role === "user" && !isToolFollowUp(entry.content));
    const replies = this.transcript.filter((entry) => entry.role === "assistant").flatMap((entry) => {
      const filter = new ToolStreamFilter();
      const text = (filter.push(entry.content) + filter.flush()).trim();
      return text ? [text] : [];
    });
    const sections = [
      requests[0] && `Original request\n${visibleUserText(requests[0].content).slice(0, 1800)}`,
      requests.length > 1 && `Recent instructions\n${requests.slice(1).slice(-3).map(({ content }) => visibleUserText(content).slice(0, 900)).join("\n")}`,
      replies.length > 0 && `Recent replies and decisions\n${replies.slice(-4).map((reply) => reply.slice(0, 800)).join("\n")}`,
      this.plan.length > 0 && `Current plan\n${this.plan.slice(-16).map(({ content, status }) => `[${status}] ${content.slice(0, 250)}`).join("\n")}`,
    ];
    return sections.filter(Boolean).join("\n\n");
  }

  compact(): string {
    this.contextSummary = this.buildSummary() || undefined;
    return this.contextSummary ?? "";
  }

  formatContextReplayPrompt(nextMessage: string, inChat = false): string {
    // The service's own instruction file (QWEN.md or GEMINI.md) joins AGENTS.md.
    const preamble = inService(this.service, () => buildAgentSystemPreamble(
      this.cwd, this.mode, [...this.externalTools.values()], this.excludedTools(this.isSubagent ? ["agent"] : []),
      this.subagentContext && {
        instructions: this.subagentContext.instructions,
        skills: this.subagentContext.skills,
        allowedTools: this.allowedTools,
        system: this.subagentContext.system,
      },
    ));
    // A chat that already holds the conversation (after a restart, or a change of mode) needs the system section only.
    if (inChat || this.transcript.length === 0) {
      return `${preamble}\n\n${nextMessage}`;
    }

    const recent = this.transcript.slice(-12).map((item) => {
      const snippet =
        item.content.length > 3000
          ? `${item.content.slice(0, 3000)}\n... [truncated]`
          : item.content;
      return `[${item.role.toUpperCase()}]\n${snippet}`;
    });

    const summary = this.contextSummary ?? this.compact();
    return [
      preamble,
      ...(summary ? ["", "# Retained Working Context", summary] : []),
      "",
      "# Previous Conversation Context",
      recent.join("\n\n"),
      "",
      "# Current Input",
      nextMessage,
    ].join("\n");
  }

  private backendFor(account: string, service: HarnessProvider = this.service): QwenBackend | undefined {
    return account === this.account && service === this.service ? this.backend : this.accounts?.get(account, service);
  }

  /** The backend to use for a service: under this session's account name when that is signed in there, else another. */
  private serviceBackend(service: HarnessProvider): QwenBackend | undefined {
    if (service === this.service) return this.backend;
    if (!this.accounts) return undefined;
    const signedIn = this.accounts.accountsOf(service);
    const account = signedIn.includes(this.account) ? this.account
      : signedIn.includes(DEFAULT_ACCOUNT) || !signedIn[0] ? DEFAULT_ACCOUNT : signedIn[0];
    return this.accounts.get(account, service);
  }

  /**
   * Sends a message; when this account has used up its Qwen Web limit, carries
   * the conversation over to the next signed-in account with limits left: a new
   * chat there, opened with a summary of this one, like /compact.
   */
  private async streamWithFailover(
    messageText: string,
    callbacks: AgentTurnCallbacks,
    signal?: AbortSignal,
    files?: QwenCompletionFile[],
  ) {
    const tried = new Set<string>();
    for (;;) {
      try {
        return await this.ensureChatAndStream(messageText, callbacks, signal, files);
      } catch (err) {
        if (!isQwenLimitReached(err) || signal?.aborted || !this.accounts) throw err;
        const from = { service: this.service, account: this.account };
        tried.add(seatId(from));
        const next = this.accounts.next(from, this.model, tried);
        const backend = next ? this.accounts.get(next.account, next.service) : undefined;
        if (!next || !backend) throw err;
        // Never the same seat twice in one turn, whatever the backend there reports itself as.
        tried.add(seatId(next));
        this.continueOnAccount(backend);
        let modelNote = "";
        if (next.service !== from.service) {
          // The next service has its own models and thinking levels.
          const model = defaultModelFor(next.service, next.account);
          modelNote = ` It continues with ${model}.`;
          if (this.thinking === defaultThinking(from.service)) this.thinking = defaultThinking(next.service);
          this.model = model;
        } else if (next.service === "gemini") {
          // The next account's plan may not offer the model (a free plan has only Auto).
          const fitted = geminiModelForPlan(this.model, inService("gemini", () => readLimitsCache(next.account))?.limits.plan?.type);
          if (fitted !== this.model) {
            modelNote = ` Its plan does not offer ${this.model}; continuing with ${fitted}.`;
            this.model = fitted;
          }
        } else if (next.service === "claude") {
          // Free Claude accounts offer Sonnet and Haiku, not Opus or Fable.
          const fitted = claudeModelForPlan(this.model, inService("claude", () => readLimitsCache(next.account))?.limits.plan?.type);
          if (fitted !== this.model) {
            modelNote = ` Its plan does not offer ${this.model}; continuing with ${fitted}.`;
            this.model = fitted;
          }
        }
        const where = next.service === from.service ? `account "${next.account}"` : `${serviceName(next.service)}${next.account === DEFAULT_ACCOUNT ? "" : ` (account "${next.account}")`}`;
        callbacks.onNotice?.(
          `Account "${from.account}" has used up its ${serviceName(from.service)} limit (${(err as Error).message.replace(/^.*?:\s*/, "")}). ` +
            `Continuing in a new chat on ${where} with a summary of this conversation.${modelNote}`,
        );
        // Files were uploaded to the first account's storage; the summary carries the context.
        files = undefined;
      }
    }
  }

  /** Moves the conversation to another account's backend; the next request opens a new chat there. */
  continueOnAccount(backend: QwenBackend): void {
    this.carryContext();
    const from = this.service;
    const fromAccount = this.account;
    this.backend = backend;
    // Web modes are Qwen Web's, and a project id means nothing to another service or account of one.
    if (this.service !== "qwen") this.webMode = "chat";
    if (this.service !== from) {
      if (this.projectId) this.parkedProjects[from] = { account: fromAccount, id: this.projectId };
      // The project was left on purpose: it must not come back with the service.
      else if (this.parkedProjects[from]?.account === fromAccount) delete this.parkedProjects[from];
      const parked = this.parkedProjects[this.service];
      this.projectId = parked?.account === this.account ? parked.id : undefined;
    } else if (this.service !== "qwen") {
      this.projectId = undefined;
    }
    this.leaveChat();
    if (this.webMode === "chat") this.chatType = "t2t";
  }

  private async ensureChatAndStream(
    messageText: string,
    callbacks: AgentTurnCallbacks,
    signal?: AbortSignal,
    files?: QwenCompletionFile[],
  ) {
    const hadExistingChat = Boolean(this.chatId);
    const webOnly = this.webMode !== "chat" || this.chatType !== "t2t";
    const isFirstMessageInChat = !webOnly &&
      (!this.chatId || !this.initializedPreamble || this.preambleMode !== this.mode);
    const newChatType = this.webMode === "chat" ? this.chatType : WEB_MODES[this.webMode].chatType;
    if (!this.chatId) {
      this.chatId = await this.backend.createChat(this.model, newChatType, this.projectId, signal);
      this.noteChatCreated(this.chatId, this.service);
      this.chatModel = this.model;
      this.lastResponseId = null;
      this.initializedPreamble = false;
    }

    const payloadContent = isFirstMessageInChat
      ? this.formatContextReplayPrompt(messageText, hadExistingChat && Boolean(this.lastResponseId))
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
          onNotice: (text) => callbacks.onNotice?.(text),
          onResponseCreated: (info) => {
            // Some services name the chat only once it has its first reply; a turn from an earlier reply may
            // continue in a branch of the chat, which the session then owns as well.
            if (info.chatId !== chatId) {
              if (parentId === null || isProvisionalChatId(chatId)) this.renameOwnedChat(chatId, info.chatId);
              else this.noteChatCreated(info.chatId, this.service);
            }
            this.chatId = info.chatId;
            this.chatModel = this.model;
            this.lastResponseId = info.responseId;
            this.pendingPrompt = messageText;
            this.pendingParentId = parentId;
            this.pendingWaited = undefined;
            callbacks.onCheckpoint?.();
          },
          onThoughtDelta: (delta) => callbacks.onThoughtDelta?.(delta),
          onTextDelta: (delta) => {
            const visible = filter.push(delta);
            if (visible) {
              emittedText += visible;
              callbacks.onTextDelta?.(visible);
            }
          },
          onUsage: (usage) => {
            if (usage.input_tokens) this.lastInputTokens = usage.input_tokens;
            callbacks.onUsage?.(usage);
          },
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

    const parentBefore = this.lastResponseId;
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
      addUsage(this.usageTotals, outcome.res.usage);
      return outcome;
    } catch (err) {
      // An overloaded model left only an empty, failed response: continue from the
      // previous reply so that simply sending the request again works.
      // The same holds when the service reports that a reply it had started failed: its partial text is not the answer.
      if ((isQwenOverloaded(err) || isQwenLimitReached(err) || isReplyFailed(err)) && this.pendingPrompt !== undefined) {
        this.lastResponseId = parentBefore;
        this.pendingPrompt = undefined;
        callbacks.onCheckpoint?.();
      }
      // The user stopped the reply: there is nothing to wait for.
      if (signal?.aborted && this.pendingPrompt !== undefined) {
        this.transcript.push({ role: "user", content: this.pendingPrompt });
        this.pendingPrompt = undefined;
        callbacks.onCheckpoint?.();
      }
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

  /** Whether a call writes a file that grants permissions or runs commands, which is always asked about. */
  private writesProtectedFile(name: string, kind: ToolKind, args: Record<string, unknown>): boolean {
    // read_file of an image is an upload, which changes nothing here.
    if (name === "read_file" || kind === "read" || kind === "search" || typeof args.path !== "string") return false;
    // Full access without a sandbox already runs any command, so asking there would protect nothing.
    if (this.mode === "full-access" && this.sandbox === "off") return false;
    return isProtectedPath(this.cwd, resolvePathInCwd(this.cwd, args.path));
  }

  private reportPermissionProblems(callbacks: AgentTurnCallbacks): void {
    for (const problem of this.permissionRules.problems()) {
      if (this.reportedProblems.has(problem)) continue;
      this.reportedProblems.add(problem);
      callbacks.onNotice?.(problem);
    }
  }

  private async checkToolPermission(
    event: TurnToolStartEvent,
    callbacks: AgentTurnCallbacks,
    /** A hook asks for the user's approval, whatever the mode and the rules allow. */
    ask: boolean,
    signal?: AbortSignal,
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (event.kind === "think" && !ask) return { allowed: true };
    this.reportPermissionProblems(callbacks);
    const saved = this.permissionRules.decide(event.name, event.rawInput);
    if (saved?.decision === "deny") {
      return { allowed: false, reason: `Rejected by saved permission rule ${saved.rule}.` };
    }
    const inspects = event.kind === "read" || event.kind === "search";
    const pathArg = typeof event.rawInput.path === "string" ? event.rawInput.path : undefined;
    const withinWorkspace = (inspects || event.kind === "edit") &&
      isWorkspacePath(this.cwd, resolvePathInCwd(this.cwd, pathArg));
    if (this.mode === "plan" && event.kind !== "fetch") {
      if (event.kind !== "think" && !(inspects && withinWorkspace)) {
        return {
          allowed: false,
          reason: inspects
            ? "Rejected: path is outside the workspace in read-only plan mode."
            : "Rejected: plan mode permits only read-only workspace inspection.",
        };
      }
      if (!ask) return { allowed: true };
    }

    const guarded = this.writesProtectedFile(event.name, event.kind, event.rawInput);
    if (!guarded && !ask) {
      if (this.mode === "full-access") return { allowed: true };
      if (withinWorkspace && (inspects || this.mode === "auto-accept-edits")) return { allowed: true };
      if (saved?.decision === "allow") return { allowed: true };
    }

    const key = JSON.stringify([event.name, event.rawInput]);
    const remembered = this.permissionDecisions.get(key);
    if (remembered !== undefined && !((guarded || ask) && remembered)) return { allowed: remembered };
    let decision: PermissionDecision | undefined;
    try {
      decision = await callbacks.requestPermission?.(guarded ? { ...event, protected: true } : event);
    } catch (err) {
      // A client that gives up on the question when the turn is cancelled.
      if (!signal?.aborted) throw err;
      return { allowed: false, reason: "Cancelled." };
    }
    // No allow rule covers a protected file, so none is saved for one.
    if (decision === "reject_always" || (decision === "allow_always" && !guarded)) {
      this.permissionDecisions.set(key, decision === "allow_always");
      try {
        // Saved to <project>/.chatrig/permissions.json so later sessions do not ask again.
        const saving = decision === "allow_always" ? "allow" : "deny";
        this.permissionRules.remember(saving, ruleForCall(event.name, event.rawInput, this.cwd, saving));
      } catch {
        // An unwritable project, or a file that cannot be read, keeps the in-session decision only.
      }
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
    this.reportPermissionProblems(callbacks);
    const chatMode = () => this.webMode === "chat" && this.chatType === "t2t";
    /** A reply found in the chat history whose tool calls still have to run. */
    let replayed: QwenChatMessage | undefined;
    if (!signal?.aborted && this.pendingPrompt !== undefined) {
      const recovered = await this.recoverPending();
      callbacks.onCheckpoint?.();
      if (recovered === "waiting") {
        throw new QwenApiError(`${serviceName(this.service)} has accepted the previous response, which is still empty in chat history. Wait for it to appear, or send your message again to go on without it.`);
      }
      if (recovered === "lost") {
        callbacks.onNotice?.("The previous reply never appeared in chat history, so the conversation continues without it.");
      } else if (recovered && (recovered.prompt === userPrompt ||
          [UNSENT_RESULTS_HEADING, "# Context from hooks"].some((heading) => recovered.prompt.startsWith(`${userPrompt}\n\n${heading}\n`)))) {
        if (chatMode() && extractToolCalls(recovered.reply.content).length > 0) {
          replayed = recovered.reply;
        } else {
          const text = visibleReply(recovered.reply.content);
          callbacks.onTextDelta?.(text);
          return {
            stopReason: "end_turn", text, thought: "", steps: 0,
            chatId: this.chatId, responseId: recovered.reply.id, images: recovered.reply.images,
          };
        }
      }
    }
    // The hooks, the compaction and the checkpoint of a replayed reply happened when it was first sent.
    const submitted: HookOutcome = replayed
      ? { block: false, allow: false }
      : await this.hooks.run("UserPromptSubmit", { prompt: userPrompt }, undefined, signal);
    if (submitted.block) {
      const text = `Prompt blocked by a UserPromptSubmit hook: ${submitted.reason}`;
      callbacks.onTextDelta?.(text);
      return { stopReason: "end_turn", text, thought: "", steps: 0, chatId: this.chatId };
    }
    if (!replayed && !signal?.aborted && this.needsCompaction()) {
      try {
        await this.compactNow(signal);
        callbacks.onNotice?.("The conversation was close to the model's context limit, so it was summarized and continues in a new Qwen Web chat.");
      } catch (err) {
        callbacks.onNotice?.(`Automatic compaction failed: ${(err as Error).message}`);
      }
    }
    this.turnCounter += 1;
    if (!replayed && !signal?.aborted) {
      this.checkpoints.push({ ...this.position(), offset: this.transcript.length, prompt: visibleUserText(userPrompt).slice(0, 240) });
    }
    let nextMessage = submitted.context ? `${userPrompt}\n\n# Context from hooks\n${submitted.context}` : userPrompt;
    // A web mode (image, video, search) takes the prompt alone: the results wait for the chat model.
    const carriesResults = chatMode();
    if (carriesResults && this.unsentResults) nextMessage += `\n\n${UNSENT_RESULTS_HEADING}\n${this.unsentResults}`;
    let stopHookContinuations = 0;
    let pendingFiles = opts?.files;
    let aggregatedText = "";
    let aggregatedThought = "";
    const aggregatedImages: string[] = [];
    let steps = 0;
    const previousTools: string[] = [];
    /** Results of the last tool calls, until a message carrying them is accepted. */
    let undelivered: string[] = [];
    const keepUndelivered = () => {
      if (undelivered.length === 0) return;
      this.unsentResults = undelivered.join("\n\n");
      callbacks.onCheckpoint?.();
    };
    const result = (stopReason: AgentTurnResult["stopReason"]): AgentTurnResult => ({
      stopReason,
      text: aggregatedText,
      thought: aggregatedThought,
      steps,
      chatId: this.chatId,
      responseId: this.lastResponseId ?? undefined,
      images: aggregatedImages.length > 0 ? [...aggregatedImages] : undefined,
    });
    const stopped = (stopReason: "cancelled" | "max_steps") => {
      keepUndelivered();
      return result(stopReason);
    };

    while (steps < this.maxSteps) {
      if (signal?.aborted) return stopped("cancelled");

      steps += 1;
      const recovered = replayed;
      replayed = undefined;

      let reply: { res: Pick<QwenTurnResult, "answer" | "thought" | "images" | "aborted">; emittedText: string };
      if (recovered) {
        const text = visibleReply(recovered.content);
        if (text) callbacks.onTextDelta?.(text);
        reply = { res: { answer: recovered.content, thought: "", images: recovered.images }, emittedText: text };
      } else {
        const entries = this.transcript.length;
        try {
          reply = await this.streamWithFailover(nextMessage, callbacks, signal, pendingFiles);
        } catch (err) {
          // A stopped reply that was accepted is in the transcript; otherwise the results may not have arrived.
          if (this.transcript.length === entries) keepUndelivered();
          throw err;
        }
      }
      const { res, emittedText } = reply;
      pendingFiles = undefined;
      aggregatedThought += res.thought;
      if (res.images && res.images.length > 0) {
        aggregatedImages.push(...res.images);
      }
      if (emittedText) {
        aggregatedText += (aggregatedText ? "\n" : "") + emittedText;
      }

      if (res.aborted || signal?.aborted) {
        // A reply the user cut off is not waited for; the conversation goes on from it.
        if (this.pendingPrompt !== undefined || res.answer) {
          this.transcript.push({ role: "user", content: nextMessage }, { role: "assistant", content: res.answer, images: res.images });
          if (carriesResults) this.unsentResults = undefined;
          undelivered = [];
        }
        this.pendingPrompt = undefined;
        callbacks.onCheckpoint?.();
        return stopped("cancelled");
      }

      // A replayed reply is in the transcript already.
      if (!recovered) {
        this.transcript.push({ role: "user", content: nextMessage });
        this.transcript.push({ role: "assistant", content: res.answer, images: res.images });
        this.pendingPrompt = undefined;
        this.contextSummary = undefined;
      }
      if (carriesResults) this.unsentResults = undefined;
      undelivered = [];
      callbacks.onCheckpoint?.();

      const toolCalls = chatMode()
        ? extractToolCalls(res.answer, `t${this.turnCounter}_s${steps}`, (name) => this.externalTools.get(name)?.parameters ?? getToolSpec(name)?.parameters)
        : [];
      if (toolCalls.length === 0) {
        // Stop hooks may send the agent back to work, a bounded number of times. A web mode has no agent to send back.
        if (chatMode() && stopHookContinuations < 3 && this.hooks.has("Stop")) {
          const stop = await this.hooks.run("Stop", { stop_hook_active: stopHookContinuations > 0, last_message: res.answer }, undefined, signal);
          if (stop.block && !signal?.aborted) {
            stopHookContinuations += 1;
            nextMessage = `${OWN_MESSAGE.stopHook} ${stop.reason}\n\n# Original user request\n${userPrompt}`;
            continue;
          }
        }
        return result("end_turn");
      }

      const responseBlocks: string[] = [];
      undelivered = responseBlocks;
      const currentTools: string[] = [];
      const toolAttachments: QwenCompletionFile[] = [];

      for (const call of toolCalls) {
        if (signal?.aborted) return stopped("cancelled");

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
        if (!externalTool && this.backend.excludedTools?.has(call.name)) {
          currentTools.push(`${call.name} (unavailable)`);
          responseBlocks.push(
            `<local_tool_response>\n${JSON.stringify({ id: call.id, ok: false, error: `Tool ${call.name} is not available with this web chat service.` })}\n</local_tool_response>`,
          );
          continue;
        }
        if (this.allowedTools && !this.allowedTools.has(call.name)) {
          currentTools.push(`${call.name} (not allowed)`);
          responseBlocks.push(
            `<local_tool_response>\n${JSON.stringify({ id: call.id, ok: false, error: `Tool ${call.name} is not available to this sub-agent. Use only: ${[...this.allowedTools].join(", ") || "no tools"}.` })}\n</local_tool_response>`,
          );
          continue;
        }
        if (!externalTool && !getToolSpec(call.name)) {
          responseBlocks.push(
            `<local_tool_response>\n${JSON.stringify({ id: call.id, ok: false, error: `Unknown tool: ${call.name}` })}\n</local_tool_response>`,
          );
          continue;
        }
        const meta = externalTool
          ? { title: externalTool.title, kind: externalTool.kind, locations: undefined }
          : describeToolCall(call.name, call.arguments, this.cwd, this.service);
        const editsFile = !externalTool && (call.name === "write_file" || call.name === "edit_file");
        const targetPath = editsFile && typeof call.arguments.path === "string"
          ? resolvePathInCwd(this.cwd, call.arguments.path)
          : undefined;
        const startEvent: TurnToolStartEvent = {
          toolCallId: call.id,
          name: call.name,
          title: meta.title,
          kind: meta.kind,
          rawInput: call.arguments,
          locations: meta.locations,
          diff: previewFileChange(call.name, call.arguments, targetPath),
        };

        callbacks.onToolStart?.(startEvent);

        const pre = await this.hooks.run("PreToolUse", { tool_name: call.name, tool_input: call.arguments }, call.name, signal);
        const perm = pre.block
          ? { allowed: false, reason: `Blocked by a PreToolUse hook: ${pre.reason}` }
          : pre.allow && !pre.ask && this.mode !== "plan" && this.permissionRules.decide(call.name, call.arguments)?.decision !== "deny" &&
              !this.writesProtectedFile(call.name, meta.kind, call.arguments)
            ? { allowed: true }
            : await this.checkToolPermission(startEvent, callbacks, pre.ask === true, signal);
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
          callbacks.onToolUpdate?.({ toolCallId: call.id, status: "failed", output: "Cancelled.", locations: meta.locations });
          return stopped("cancelled");
        }

        callbacks.onToolUpdate?.({
          toolCallId: call.id,
          status: "in_progress",
          locations: meta.locations,
        });

        if (targetPath) this.fileCheckpoints.capture(this.fileTurn(), targetPath);
        let execRes: ToolExecutionResult;
        if (externalTool) {
          execRes = await externalTool.execute(call.arguments, signal);
        } else if (call.name === "agent") {
          execRes = await this.runSubagents(call.arguments, call.id, callbacks, signal);
        } else if (call.name === "bash" && callbacks.executeShell && call.arguments.background !== true) {
          execRes = await callbacks.executeShell(call.arguments, signal);
        } else {
          execRes = await executeBuiltinTool(call.name, call.arguments, this.cwd, signal, {
            backend: this.backend,
            backendFor: (service) =>
              service === this.service || this.accounts?.accountsOf(service).length ? this.serviceBackend(service) : undefined,
            model: this.model,
            imageModel: this.imageModel,
            chatId: this.chatId,
            parentId: this.lastResponseId,
            projectId: this.projectId,
            sandbox: this.sandbox,
            jobsDir: this.jobsDir,
            browserKey: this.id,
            onChatCreated: (chatId) => this.noteChatCreated(chatId),
            onWebTurn: (responseId) => {
              this.lastResponseId = responseId;
              callbacks.onCheckpoint?.();
            },
            onPlan: (entries) => {
              this.plan = entries;
              this.contextSummary = undefined;
              callbacks.onPlan?.(entries);
              callbacks.onCheckpoint?.();
            },
          });
        }
        const post = await this.hooks.run("PostToolUse", {
          tool_name: call.name, tool_input: call.arguments, tool_response: { ok: execRes.ok, output: execRes.output.slice(0, 20_000) },
        }, call.name, signal);
        if (post.block) execRes = { ...execRes, output: `${execRes.output}\n\nPostToolUse hook feedback: ${post.reason}` };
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

    return stopped("max_steps");
  }
}
