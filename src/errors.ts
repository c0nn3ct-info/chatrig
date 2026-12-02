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
    message = "Authentication required for chat.qwen.ai. Run `qwen-web login` and sign in manually in the Chrome window.",
  ) {
    super("AUTH_REQUIRED", message);
  }
}

export class VerificationRequiredError extends HarnessError {
  constructor(
    message = "chat.qwen.ai returned a verification or security challenge. Open Chrome via `qwen-web login` and complete verification manually in the visible browser window.",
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
