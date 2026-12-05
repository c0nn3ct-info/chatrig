// Provider-neutral names for the harness's backend interface.
//
// The harness started with Qwen Web, so the types were first named after it
// (src/qwen/protocol.ts). Every provider implements the same interface;
// provider code is written against these names, and the Qwen-named ones stay
// as they are for existing code.

export type {
  BackendProjects,
  QwenAuthStatus as AuthStatus,
  QwenBackend as ChatBackend,
  QwenChatHistory as ChatHistory,
  QwenChatHistoryOptions as ChatHistoryOptions,
  QwenChatMessage as ChatMessage,
  QwenChatSummary as ChatSummary,
  QwenChatType as ChatType,
  QwenStreamCallbacks as TurnCallbacks,
  QwenStreamTurnParams as TurnParams,
  QwenTurnResult as TurnResult,
  QwenUploadedFile as UploadedFile,
  QwenUsage as TurnUsage,
} from "../qwen/protocol.js";
export type { QwenModelInfo as ModelInfo } from "../config.js";
export type { QwenUsageLimits as UsageLimits, QwenLimitPool as LimitPool } from "../qwen/limits.js";
export {
  QwenApiError as WebChatError,
  QWEN_LIMIT_REACHED_PREFIX as LIMIT_REACHED_PREFIX,
  isQwenLimitReached as isLimitReached,
  isQwenOverloaded as isServiceOverloaded,
} from "../errors.js";
