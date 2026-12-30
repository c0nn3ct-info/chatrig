export class HarnessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class AuthRequiredError extends HarnessError {
  constructor(
    message = "Authentication required for chat.qwen.ai. Run `chatrig login` and sign in manually in the Chrome window.",
  ) {
    super("AUTH_REQUIRED", message);
  }
}

export class VerificationRequiredError extends HarnessError {
  constructor(
    message = "chat.qwen.ai returned a verification or security challenge. Open Chrome via `chatrig login` and complete verification manually in the visible browser window.",
  ) {
    super("VERIFICATION_REQUIRED", message);
  }
}

export class BrowserUnavailableError extends HarnessError {
  constructor(message: string) {
    super("BROWSER_UNAVAILABLE", message);
  }
}

export class QwenApiError extends HarnessError {
  readonly status?: number;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(message: string, opts?: { status?: number; requestId?: string; details?: unknown }) {
    super("QWEN_API_ERROR", message);
    this.status = opts?.status;
    this.requestId = opts?.requestId;
    this.details = opts?.details;
  }
}

/** Marks an error the service reported for a reply it had started. */
export function replyFailed<T extends Error>(err: T): T {
  return Object.assign(err, { replyFailed: true });
}

export function isReplyFailed(err: unknown): boolean {
  return err instanceof Error && (err as { replyFailed?: boolean }).replyFailed === true;
}

/**
 * Qwen Web reports a busy model as `quota_limit` ("The service is currently
 * experiencing high demand"). It is transient: the same request usually
 * succeeds when sent again a little later.
 */
export function isQwenOverloaded(err: unknown): boolean {
  return err instanceof QwenApiError &&
    /quota_limit|high demand|too many requests|rate.?limit|overloaded|server is busy|\b429\b/i.test(err.message);
}

/** Prefix of errors raised when Qwen Web reports that a usage limit is used up. */
export const QWEN_LIMIT_REACHED_PREFIX = "Qwen Web usage limit reached:";

export function isQwenLimitReached(err: unknown): boolean {
  return err instanceof QwenApiError && err.message.startsWith(QWEN_LIMIT_REACHED_PREFIX);
}
