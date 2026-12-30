import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome } from "../config.js";
import { QWEN_WEB_CLIENT_VERSION } from "./protocol.js";

// Qwen Web calls made from Node without Chrome. The browser backend saves the
// session (cookies, user agent, access token) whenever it is connected; this
// client reuses it to renew the access token and to call the endpoints that
// need no browser: account services (limits, plan, billing) and, where Qwen
// allows it, read-only chat API requests. Generation still goes through Chrome,
// where Qwen's anti-bot script signs the requests.
//
// The session file holds sign-in cookies in plain text (Chrome keeps them
// encrypted), so it is written with mode 0600 inside the 0700 harness home.

export const ENTITLEMENT_HOST = "https://sg-entitlement.qwen.com";
export const MEMBER_HOST = "https://sg-member.qwen.com";
/** The account-service requests behind the limits report. */
export const USAGE_LIMIT_REQUESTS: AccountServiceRequest[] = [
  { name: "credits", url: `${ENTITLEMENT_HOST}/api/entitlement/credits/query`, method: "GET" },
  { name: "agent", url: `${ENTITLEMENT_HOST}/api/entitlement/agent/usage`, method: "GET" },
  { name: "plan", url: `${MEMBER_HOST}/api/member/level/query`, method: "POST" },
];
const CHAT_ORIGIN = "https://chat.qwen.ai";
const AUTH_ORIGIN = "https://auth.qwen.ai";
/** After the chat API refuses a request made without the browser, stop trying for this long. */
const CHAT_API_BLOCK_MS = 6 * 60 * 60_000;

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
}

export interface SessionSnapshot {
  version: 1;
  savedAt: number;
  userAgent?: string;
  cookies: SessionCookie[];
  token?: string;
  tokenExpiresAt?: number;
  /** Chat API requests without the browser are skipped until this time. */
  chatApiBlockedUntil?: number;
  /** A refresh rotated the refresh_token cookie; the browser backend copies it back into Chrome. */
  cookiesChangedAt?: number;
  /** The refresh token that rotation replaced, which Chrome still holds. */
  cookiesRotatedFrom?: string;
}

/** Whether Chrome has yet to get a refresh token that Node renewed. */
export function unappliedCookieRotation(snap: SessionSnapshot | undefined): snap is SessionSnapshot {
  return Boolean(snap?.cookiesChangedAt && snap.cookiesChangedAt > snap.savedAt);
}

/** `promise`, or the signal's reason as soon as it aborts. The work itself goes on and its result is dropped. */
export function unlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Renewals in flight in this process, by session file. */
const renewals = new Map<string, Promise<string>>();

export interface AccountServiceRequest {
  name: string;
  url: string;
  method: "GET" | "POST";
  params?: Record<string, string>;
  body?: unknown;
}

export type AccountServiceResult = { name: string; data?: unknown; error?: string };

export interface JsonResponse {
  status: number;
  contentType: string;
  url: string;
  json?: unknown;
  text: string;
}

export function sessionSnapshotPath(account?: string): string {
  return path.join(accountHome(account), "session.json");
}

export function readSessionSnapshot(account?: string): SessionSnapshot | undefined {
  try {
    const snap = JSON.parse(fs.readFileSync(sessionSnapshotPath(account), "utf8")) as SessionSnapshot;
    return snap?.version === 1 && Array.isArray(snap.cookies) ? snap : undefined;
  } catch {
    return undefined;
  }
}

export function writeSessionSnapshot(snap: SessionSnapshot, account?: string): void {
  const file = sessionSnapshotPath(account);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snap), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // best effort
  }
}

export function updateSessionSnapshot(patch: Partial<SessionSnapshot>, account?: string): void {
  const current = readSessionSnapshot(account);
  if (current) writeSessionSnapshot({ ...current, ...patch }, account);
}

const isQwenDomain = (domain: string) => /(^|\.)qwen\.(ai|com)$/i.test(domain.replace(/^\./, ""));

/** Keeps only Qwen cookies; everything else in the profile stays in Chrome. */
export function qwenCookies(cookies: SessionCookie[]): SessionCookie[] {
  return cookies
    .filter((c) => isQwenDomain(c.domain))
    .map(({ name, value, domain, path: p, expires }) => ({ name, value, domain, path: p, expires }));
}

function cookieHeader(cookies: SessionCookie[], url: string, now = Date.now()): string {
  const host = new URL(url).hostname;
  return cookies
    .filter((c) => {
      const d = c.domain.replace(/^\./, "");
      const live = !c.expires || c.expires <= 0 || c.expires * 1000 > now;
      return live && (host === d || host.endsWith(`.${d}`));
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function jwtTime(token: string, claim: "exp" | "iat"): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const value = payload[claim];
    return typeof value === "number" ? value * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export const jwtExpiry = (token: string): number | undefined => jwtTime(token, "exp");
export const jwtIssuedAt = (token: string): number | undefined => jwtTime(token, "iat");

const timezoneHeader = () => new Date().toString().replace(/\s*\(.+\)$/, "");

export class DirectUnavailableError extends Error {}

/** Retries connection failures (not HTTP errors): connects to Alibaba hosts time out now and then. */
async function fetchWithRetry(fetchImpl: typeof fetch, url: string, init: RequestInit, attempts = 3): Promise<Response> {
  for (let i = 1; ; i += 1) {
    try {
      return await fetchImpl(url, init);
    } catch (err) {
      if (i >= attempts || init.signal?.aborted) throw err;
      await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
}

export class DirectQwenClient {
  constructor(
    private snap: SessionSnapshot,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly account?: string,
  ) {}

  /** A client for an account's saved session, or undefined when there is none. */
  static load(fetchImpl?: typeof fetch, account?: string): DirectQwenClient | undefined {
    const snap = readSessionSnapshot(account);
    if (!snap || !snap.cookies.some((c) => c.name === "refresh_token")) return undefined;
    return new DirectQwenClient(snap, fetchImpl, account);
  }

  private baseHeaders(): Record<string, string> {
    return {
      accept: "application/json, text/plain, */*",
      ...(this.snap.userAgent ? { "user-agent": this.snap.userAgent } : {}),
      source: "web",
      version: QWEN_WEB_CLIENT_VERSION,
      timezone: timezoneHeader(),
      "x-request-id": randomUUID(),
    };
  }

  /**
   * A valid access token, renewed with the saved refresh_token cookie when needed. `rejected` is a token Qwen has
   * refused: one saved since then is used as it is, because renewing would revoke it.
   */
  async token(signal?: AbortSignal, opts?: { rejected?: string }): Promise<string> {
    const fresh = readSessionSnapshot(this.account);
    if (fresh) this.snap = fresh;
    const { token, tokenExpiresAt = 0 } = this.snap;
    if (token && token !== opts?.rejected && tokenExpiresAt - Date.now() > 180_000) return token;
    // One renewal at a time: each revokes the token the one before handed out. A caller that gives up does not
    // stop it, since Qwen may already have replaced the refresh token.
    const key = sessionSnapshotPath(this.account);
    let pending = renewals.get(key);
    if (!pending) {
      pending = this.renew().finally(() => renewals.delete(key));
      renewals.set(key, pending);
    }
    return unlessAborted(pending, signal);
  }

  private async renew(): Promise<string> {
    const url = `${AUTH_ORIGIN}/api/v2/auths/refresh`;
    const res = await fetchWithRetry(this.fetchImpl, url, {
      headers: {
        ...this.baseHeaders(),
        "x-request-origin": CHAT_ORIGIN,
        origin: CHAT_ORIGIN,
        referer: `${CHAT_ORIGIN}/`,
        cookie: cookieHeader(this.snap.cookies, url),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => undefined)) as
      | { success?: boolean; data?: { access_token?: unknown; expires_at?: unknown } }
      | undefined;
    const token = json?.success === true && typeof json.data?.access_token === "string" ? json.data.access_token : "";
    if (!token) {
      const message = "Qwen Web session could not be renewed without the browser.";
      // A failing server has not refused anything.
      throw res.status >= 500 || res.status === 429 ? new Error(message) : new DirectUnavailableError(message);
    }
    const expiresAt = typeof json?.data?.expires_at === "number" ? json.data.expires_at * 1000 : jwtExpiry(token) ?? Date.now() + 900_000;
    const patch: Partial<SessionSnapshot> = { token, tokenExpiresAt: expiresAt };
    // If Qwen ever rotates the refresh token, keep it and hand it back to Chrome later.
    const rotated = res.headers.getSetCookie?.().find((c) => c.startsWith("refresh_token="));
    const [pair = "", ...attributes] = rotated?.split(";") ?? [];
    const value = pair.slice("refresh_token=".length);
    if (value) {
      const attribute = (name: string) => attributes.map((a) => a.trim().split("=")).find(([key]) => key!.toLowerCase() === name)?.[1];
      const maxAge = attribute("max-age");
      const until = maxAge === undefined ? Date.parse(attribute("expires") ?? "") / 1000 : Date.now() / 1000 + Number(maxAge);
      const replaced = this.snap.cookies.find((c) => c.name === "refresh_token")?.value;
      patch.cookies = this.snap.cookies.map((c) =>
        c.name === "refresh_token" ? { ...c, value, ...(Number.isFinite(until) ? { expires: until } : {}) } : c);
      // Chrome still holds the token that the first rotation it has not seen replaced. Read again: Chrome may have
      // taken the last one while this renewal ran.
      const saved = readSessionSnapshot(this.account) ?? this.snap;
      patch.cookiesRotatedFrom = unappliedCookieRotation(saved) ? saved.cookiesRotatedFrom : replaced;
      patch.cookiesChangedAt = Date.now();
    }
    this.snap = { ...this.snap, ...patch };
    updateSessionSnapshot(patch, this.account);
    return token;
  }

  /** Account services (limits, plan, billing): the token is all they need. */
  async accountServiceRequests(requests: AccountServiceRequest[], signal?: AbortSignal, rejected?: string): Promise<AccountServiceResult[]> {
    const token = await this.token(signal, { rejected });
    const base = {
      biz_id: "ai_qwen", chat_client: "h5", device: "pc", fr: "pc", pr: "qwen-i18n",
      la: "en-US", tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", wv: QWEN_WEB_CLIENT_VERSION,
    };
    const results = await Promise.all(requests.map(async ({ name, url, method, params, body }): Promise<AccountServiceResult & { unauthorized?: boolean }> => {
      try {
        const res = await fetchWithRetry(this.fetchImpl, `${url}?${new URLSearchParams({ ...base, ...(params ?? {}) })}`, {
          method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            origin: CHAT_ORIGIN,
            referer: `${CHAT_ORIGIN}/`,
            ...(this.snap.userAgent ? { "user-agent": this.snap.userAgent } : {}),
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        });
        const json = (await res.json().catch(() => undefined)) as { success?: boolean; data?: unknown; errorMsg?: string; httpCode?: number } | undefined;
        if (json?.success) return { name, data: json.data };
        return { name, error: json?.errorMsg || `HTTP ${res.status}`, unauthorized: res.status === 401 || json?.httpCode === 401 };
      } catch (err) {
        return { name, error: (err as Error).message };
      }
    }));
    // Qwen may revoke an access token long before it expires: renew it once. Other requests may have failed for
    // reasons of their own.
    if (rejected === undefined && results.some((r) => r.unauthorized) && results.every((r) => r.error)) {
      const renewed = await this.accountServiceRequests(requests, signal, token).catch(() => undefined);
      if (renewed) return renewed;
    }
    if (results.every((r) => r.unauthorized)) throw new DirectUnavailableError("Qwen account services refused the saved session.");
    return results.map(({ unauthorized: _u, ...r }) => r);
  }

  /**
   * A read-only chat API request without the browser. Returns undefined when
   * Qwen refuses it (the caller then uses the browser) and stops trying for a while.
   */
  async chatApiGet(apiPath: string, signal?: AbortSignal, rejected?: string): Promise<JsonResponse | undefined> {
    if ((this.snap.chatApiBlockedUntil ?? 0) > Date.now()) return undefined;
    const token = await this.token(signal, { rejected });
    const url = `${CHAT_ORIGIN}${apiPath}`;
    const res = await fetchWithRetry(this.fetchImpl, url, {
      headers: {
        ...this.baseHeaders(),
        authorization: `Bearer ${token}`,
        referer: `${CHAT_ORIGIN}/`,
        cookie: cookieHeader(this.snap.cookies, url),
      },
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const success = res.status === 200 && json && typeof json === "object" && (json as { success?: unknown }).success !== false;
    if (success) return { status: res.status, contentType: res.headers.get("content-type") ?? "", url, json, text };
    const refused = res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400) ||
      /unauthori[sz]ed|punish|captcha|baxia|_____tmd_____/i.test(text);
    // A token Qwen revoked early is refused like any other: only a new one being refused too says that Qwen wants
    // the browser.
    if (rejected === undefined && (res.status === 401 || /unauthori[sz]ed/i.test(text))) {
      let renewed: string | undefined;
      try {
        renewed = await this.token(signal, { rejected: token });
      } catch (err) {
        if (!(err instanceof DirectUnavailableError)) return undefined;
      }
      if (renewed && renewed !== token) return this.chatApiGet(apiPath, signal, token);
    }
    if (refused) {
      this.snap.chatApiBlockedUntil = Date.now() + CHAT_API_BLOCK_MS;
      updateSessionSnapshot({ chatApiBlockedUntil: this.snap.chatApiBlockedUntil }, this.account);
    }
    return undefined;
  }
}
