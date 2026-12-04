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
  turnCounter: z.number().int().nonnegative(),
  transcript: z.array(transcriptEntry),
  checkpoints: z.array(position.extend({
    offset: z.number().int().nonnegative(),
    prompt: z.string(),
  })),
});

export type ConversationState = z.infer<typeof conversationState>;
export type TranscriptEntry = z.infer<typeof transcriptEntry>;
export type ConversationCheckpoint = ConversationState["checkpoints"][number];

export function isToolFollowUp(content: string): boolean {
  return content.trimStart().startsWith("<local_tool_response>");
}

export function visibleUserText(content: string): string {
  if (!content.startsWith("# System Instructions (Coding Agent Harness)")) return content;
  const replay = "\n# Current Input\n";
  const replayIndex = content.indexOf(replay);
  if (replayIndex >= 0) return content.slice(replayIndex + replay.length);
  const toolsEnd = "</local_tools>";
  const toolsEndIndex = content.indexOf(toolsEnd);
  return toolsEndIndex >= 0 ? content.slice(toolsEndIndex + toolsEnd.length).trimStart() : content;
}
