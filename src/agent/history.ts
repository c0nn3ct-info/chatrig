import { z } from "zod";
import type { QwenChatType } from "../qwen/protocol.js";
import { VIDEO_MODELS, WEB_MODES, type VideoModel, type WebMode } from "../qwen/web-modes.js";

const chatTypes = new Set(["i2v", ...Object.values(WEB_MODES).map((mode) => mode.chatType)]);
const position = z.object({
  chatId: z.string().optional(),
  chatModel: z.string().optional(),
  responseId: z.string().nullable(),
  chatType: z.custom<QwenChatType>((value) => typeof value === "string" && chatTypes.has(value)),
});
export const transcriptEntry = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  images: z.array(z.string()).optional(),
});
export const conversationState = position.extend({
  model: z.string(),
  thinking: z.enum(["enabled", "auto", "disabled"]),
  autoSearch: z.boolean(),
  mode: z.enum(["full-access", "auto-accept-edits", "approval-required", "plan"]),
  webMode: z.custom<WebMode>((value) => typeof value === "string" && Object.hasOwn(WEB_MODES, value)),
  videoModel: z.custom<VideoModel>((value) => typeof value === "string" && Object.hasOwn(VIDEO_MODELS, value)),
  imageModel: z.string(),
  imageSize: z.string(),
  projectId: z.string().optional(),
  parkedProjects: z.partialRecord(z.enum(["qwen", "gemini", "chatgpt", "claude"]), z.object({ account: z.string(), id: z.string() })).optional(),
  sandbox: z.enum(["off", "workspace", "workspace-offline"]).optional(),
  lastInputTokens: z.number().int().nonnegative().optional(),
  usageTotals: z.object({
    requests: z.number(), input: z.number(), output: z.number(), cached: z.number(), reasoning: z.number(),
  }).optional(),
  pendingPrompt: z.string().optional(),
  /** The reply the pending prompt was sent after. */
  pendingParentId: z.string().nullable().optional(),
  /** Recovery already found the reply empty once and asked the user to wait. */
  pendingWaited: z.boolean().optional(),
  contextSummary: z.string().optional(),
  /** Tool results the model has not seen: the turn stopped before they were sent. */
  unsentResults: z.string().optional(),
  /** Where /older goes on from, in the chat it was read from. */
  olderHistory: z.object({ chatId: z.string(), cursor: z.string() }).optional(),
  plan: z.array(z.object({ content: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })).optional(),
  turnCounter: z.number().int().nonnegative(),
  /** Web chats this session created (its own, sub-agents', ask_qwen, images); deleted with the session. */
  ownedChatIds: z.array(z.string()).optional(),
  /** The Qwen account the session works in, when it moved off its process's account; absent means "default". */
  account: z.string().optional(),
  transcript: z.array(transcriptEntry),
  checkpoints: z.array(position.extend({
    offset: z.number().int().nonnegative(),
    prompt: z.string(),
  })),
});

export type ConversationState = z.infer<typeof conversationState>;
export type TranscriptEntry = z.infer<typeof transcriptEntry>;
export type ConversationCheckpoint = ConversationState["checkpoints"][number];

/** Heads the results of an interrupted turn when they go out with the next message. */
export const UNSENT_RESULTS_HEADING = "# Results of your last tool calls, which did not reach you before the turn stopped";

/** How the messages chatrig sends on its own begin: a resumed chat must not show them as the person's. */
export const OWN_MESSAGE = {
  chatgptTools: "Your built-in tools (python, functions.*, the code sandbox) cannot reach",
  claudeTools: "Your built-in web sandbox and artifact tools cannot reach",
  ownSearch: "Your own web search, widgets and code tools are off for anything",
  stopHook: "A Stop hook asked you to continue:",
  compaction: "Pause the task. Write a compact handover summary of this conversation",
} as const;

/** A message that goes on with a turn (tool results, a request to try again) and is not one of the person's. */
export function isToolFollowUp(content: string): boolean {
  const start = content.trimStart();
  return start.startsWith("<local_tool_response>")
    || Object.values(OWN_MESSAGE).some((opening) => start.startsWith(opening))
    // The request for a call a reply said it could not make.
    || /^`[\w.-]+` is one of the client's tools in <local_tools>:/.test(start);
}

/**
 * Returns what the person typed, without the context blocks that clients such
 * as T3 wrap around prompts (`<t3_code_instructions>`, `<runtime_info>`, …).
 */
export function stripClientContext(content: string): string {
  const results = content.indexOf(`\n\n${UNSENT_RESULTS_HEADING}\n`);
  if (results >= 0) content = content.slice(0, results);
  const request = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/.exec(content);
  if (request) {
    return request[1].replace(/^\[T3 Code: [^\]\n]*\]\s*/, "").trim();
  }
  // Snake_case service blocks at line start; ordinary prose rarely uses them.
  return content.replace(/(^|\n)<([a-z][a-z0-9]*(?:_[a-z0-9]+)+)>[\s\S]*?<\/\2>[ \t]*(?=\n|$)/g, "$1").trim();
}

export function visibleUserText(content: string): string {
  if (!content.startsWith("# System Instructions (Coding Agent Harness)")) return stripClientContext(content);
  const replay = "\n# Current Input\n";
  const replayIndex = content.indexOf(replay);
  if (replayIndex >= 0) return stripClientContext(content.slice(replayIndex + replay.length));
  const toolsEnd = "</local_tools>";
  const toolsEndIndex = content.indexOf(toolsEnd);
  return stripClientContext(toolsEndIndex >= 0 ? content.slice(toolsEndIndex + toolsEnd.length) : content);
}
