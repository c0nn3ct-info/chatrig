import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome } from "../config.js";

// Qwen Web account limits, read the way the web client's Usage & billing page
// does: entitlements (credit pools, per-model daily caps), agent credits and
// the membership plan.

export interface QwenLimitPool {
  code: string;
  label: string;
  balance: number;
  total: number;
  resetAt?: number;
  perModel: Array<{ model: string; scope: string; usedPercent: number; refreshAt?: number }>;
}

export interface QwenUsageLimits {
  plan?: { name: string; type: string; expiresAt?: number };
  pools: QwenLimitPool[];
  agent?: { status: string; remainingPercent: number; resetAt?: number; exhausted: string[] };
  /** Parts that could not be loaded, e.g. "plan: HTTP 405". */
  errors: string[];
}

const POOL_LABELS: Record<string, string> = {
  model_shared_usage: "Model usage (shared pool)",
  daily_credits: "Daily credits",
  image_generation: "Image generations",
  video_generation: "Video generation credits",
  task_assistant: "Agent mode / Deep Research credits",
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function parseCredits(data: unknown): QwenLimitPool[] {
  const list = obj(data).entitlements;
  if (!Array.isArray(list)) return [];
  return list.map((raw) => {
    const e = obj(raw);
    const code = str(e.entitlementCode);
    return {
      code,
      label: POOL_LABELS[code] ?? code.replace(/_/g, " "),
      balance: num(e.balance) ?? 0,
      total: num(e.total) ?? 0,
      resetAt: num(e.expireAt),
      perModel: (Array.isArray(e.frequency) ? e.frequency : []).map((f) => {
        const fr = obj(f);
        return { model: str(fr.frequencyEntitlementCode), scope: str(fr.scope), usedPercent: num(fr.usedPercent) ?? 0, refreshAt: num(fr.refreshAt) };
      }),
    };
  }).filter((p) => p.code);
}

export function parseAgentUsage(data: unknown): QwenUsageLimits["agent"] {
  const d = obj(data);
  if (!d.status && d.remainingPercent === undefined) return undefined;
  const low = obj(d.lowCredits);
  return {
    status: str(d.status),
    remainingPercent: num(d.remainingPercent) ?? 0,
    resetAt: num(d.resetAt),
    exhausted: Object.entries(low).filter(([k, v]) => v === true && k !== "zeroCredits" && k !== "warnCredits").map(([k]) => k),
  };
}

export function parsePlan(data: unknown): QwenUsageLimits["plan"] {
  const d = obj(data);
  const type = str(d.memberType) || str(d.member_type) || str(d.productType);
  if (!type) return undefined;
  return { name: str(d.memberName) || type, type, expiresAt: num(d.expireTime) };
}

/** Limits from the credits, agent and plan account-service responses. */
export function buildUsageLimits(raw: Array<{ name: string; data?: unknown; error?: string }>): QwenUsageLimits {
  const part = (name: string) => raw.find((r) => r.name === name);
  return {
    plan: parsePlan(part("plan")?.data),
    pools: parseCredits(part("credits")?.data),
    agent: parseAgentUsage(part("agent")?.data),
    errors: raw.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`),
  };
}

/** Whether Qwen reports that `model` cannot be used now (empty pool or daily cap reached). */
export function modelLimitReached(limits: QwenUsageLimits, model: string): string | undefined {
  for (const pool of limits.pools) {
    const capped = pool.perModel.find((m) => m.model === model && m.usedPercent >= 100);
    if (capped) return `${model} reached its ${capped.scope.toLowerCase() || "daily"} limit${capped.refreshAt ? `; it resets ${formatTime(capped.refreshAt)}` : ""}.`;
    if (pool.code === "model_shared_usage" && pool.total > 0 && pool.balance <= 0) {
      return `The shared model usage pool is empty${pool.resetAt ? `; it resets ${formatTime(pool.resetAt)}` : ""}.`;
    }
  }
  return undefined;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatLimits(limits: QwenUsageLimits): string {
  const lines: string[] = [];
  if (limits.plan) {
    lines.push(`Plan: ${limits.plan.name}${limits.plan.expiresAt ? ` (until ${formatTime(limits.plan.expiresAt)})` : ""}`);
  }
  for (const pool of limits.pools) {
    const pct = pool.total > 0 ? ` (${Math.round((pool.balance / pool.total) * 100)}% left)` : "";
    if (pool.code.startsWith("chatgpt_") || (pool.code.startsWith("claude_") && (pool.total === 100 || pool.total === 0))) {
      // ChatGPT and Claude report shares, not request counts.
      const amount = pool.total > 0 ? `${Math.round((pool.balance / pool.total) * 100)}% left` : String(pool.balance);
      lines.push(`${pool.label}: ${amount}${pool.resetAt ? `, resets ${formatTime(pool.resetAt)}` : ""}`);
      continue;
    }
    lines.push(`${pool.label}: ${pool.balance} of ${pool.total}${pct}${pool.resetAt ? `, renews ${formatTime(pool.resetAt)}` : ""}`);
    for (const m of pool.perModel) {
      lines.push(`  - ${m.model}: ${m.usedPercent}% of the ${m.scope.toLowerCase() || "daily"} limit used`);
    }
  }
  if (limits.agent) {
    const exhausted = limits.agent.exhausted.length ? `; exhausted for: ${limits.agent.exhausted.join(", ")}` : "";
    lines.push(`Agent / research credits: ${limits.agent.remainingPercent}% left${limits.agent.resetAt ? `, reset ${formatTime(limits.agent.resetAt)}` : ""}${exhausted}`);
  }
  if (limits.errors.length) lines.push(`Not available: ${limits.errors.join("; ")}`);
  return lines.join("\n") || "No limit information was returned.";
}

// ---- Limits cache and T3 Code quota source ----
// T3 Code polls "HTTP quota sources" (settings.usageLimitSources, kind "http")
// and draws their windows as usage bars next to the provider. chatrig serves
// one from `chatrig quota-server`; every limits read also refreshes a cache so
// the bars stay current without extra Qwen requests.

export interface LimitsCache {
  /** When the sign-in was last found to be gone. */
  signedOutAt?: number;
  fetchedAt: number;
  limits: QwenUsageLimits;
}

export function limitsCachePath(account?: string): string {
  return path.join(accountHome(account), "limits-cache.json");
}

export function saveLimitsCache(limits: QwenUsageLimits, now = Date.now(), account?: string): void {
  writeLimitsCache({ fetchedAt: now, limits }, account);
}

/** Replaced in one step: a reader in another process must not take half a file for no cache at all. */
function writeLimitsCache(cache: LimitsCache, account?: string): void {
  try {
    const file = limitsCachePath(account);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // the cache is best effort
  }
}

/**
 * Records that an account's sign-in no longer works, so its cached plan and limits are not taken for a signed-in
 * account. The next successful limits reading (saveLimitsCache) clears it.
 */
export function markSignedOut(account?: string, now = Date.now()): void {
  const cache = readLimitsCache(account) ?? { fetchedAt: 0, limits: { pools: [], errors: [] } };
  writeLimitsCache({ ...cache, signedOutAt: now }, account);
}

/** Drops the signed-out mark once the service has answered as signed in. */
export function clearSignedOut(account?: string): void {
  const cache = readLimitsCache(account);
  if (!cache?.signedOutAt) return;
  const { signedOutAt: _gone, ...rest } = cache;
  writeLimitsCache(rest, account);
}

export function readLimitsCache(account?: string): LimitsCache | undefined {
  try {
    const cache = JSON.parse(fs.readFileSync(limitsCachePath(account), "utf8")) as LimitsCache;
    return typeof cache.fetchedAt === "number" && Array.isArray(cache.limits?.pools) ? cache : undefined;
  } catch {
    return undefined;
  }
}

export interface T3QuotaWindow {
  id: string;
  kind: "session" | "weekly" | "monthly" | "other";
  label: string;
  usedPercent: number;
  resetsAt?: string;
}

export interface T3QuotaResponse {
  version: 1;
  accounts: Array<{ id: string; label: string; providerInstanceId?: string; windows: T3QuotaWindow[] }>;
}

const clampPercent = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
const iso = (ms: number | undefined) => (ms && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

// T3 Code draws an HTTP quota source as a list: the label on the left, "N% left ·
// resets in" on the right. Labels stay short enough for one line on a phone,
// ranked by what a coding session spends first.
const T3_POOL_LABELS: Record<string, string> = {
  model_shared_usage: "Model requests",
  daily_credits: "Daily credits",
  image_generation: "Images",
  video_generation: "Video credits",
  task_assistant: "Agent & Deep Research",
  gemini_5h: "5-hour window",
  gemini_weekly: "This week",
  chatgpt_5h: "5-hour window",
  chatgpt_weekly: "This week",
  claude_5h: "5-hour window",
  claude_weekly: "This week",
  claude_opus: "Opus this week",
  claude_sonnet: "Sonnet this week",
  claude_credits: "Extra usage",
};
/** T3 window kinds of pools that have a fixed rhythm. */
const T3_POOL_KINDS: Record<string, T3QuotaWindow["kind"]> = {
  gemini_5h: "session",
  gemini_weekly: "weekly",
  chatgpt_5h: "session",
  chatgpt_weekly: "weekly",
  claude_5h: "session",
  claude_weekly: "weekly",
  claude_opus: "weekly",
  claude_sonnet: "weekly",
};
const T3_POOL_ORDER = [
  "gemini_5h",
  "gemini_weekly",
  "chatgpt_5h",
  "chatgpt_weekly",
  "claude_5h",
  "claude_weekly",
  "claude_opus",
  "claude_sonnet",
  "claude_credits",
  "model_shared_usage",
  "daily_credits",
  "image_generation",
  "task_assistant",
  "video_generation",
];
const shortCount = (n: number) =>
  n >= 100_000 ? `${Math.round(n / 1000)}k` : n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n);

/** Qwen Web limits in the shape of T3 Code's HTTP quota source response. */
export function toT3Quota(limits: QwenUsageLimits, opts: {
  providerInstanceId?: string;
  /** Account name shown before the plan, unless "default". */
  account?: string;
  /** Model display names by id (e.g. qwen4-max: Qwen4-Max). */
  modelNames?: ReadonlyMap<string, string>;
  /** The service, for the account's id and the fallback label (default Qwen Web). */
  service?: { id: string; name: string };
  now?: number;
} = {}): T3QuotaResponse {
  const now = opts.now ?? Date.now();
  const rank = (code: string) => {
    const i = T3_POOL_ORDER.indexOf(code);
    return i < 0 ? T3_POOL_ORDER.length : i;
  };
  const pools = [...limits.pools].sort((a, b) => rank(a.code) - rank(b.code));
  const windows: T3QuotaWindow[] = [];
  const push = (w: T3QuotaWindow) => {
    windows.push(w.resetsAt ? w : { id: w.id, kind: w.kind, label: w.label, usedPercent: w.usedPercent });
  };
  let agentPool = false;
  for (const pool of pools) {
    if (pool.total > 0) {
      if (pool.code === "task_assistant") agentPool = true;
      // A window that renewed after it was read (the cache of a Chrome since closed) is unused again.
      const renewed = Boolean(pool.resetAt && pool.resetAt <= now);
      const balance = renewed ? pool.total : pool.balance;
      // ChatGPT's first window is not always 5 hours long (30 days on the Free plan): its own label says how long.
      const otherLength = pool.code === "chatgpt_5h" && pool.label !== "5-hour usage";
      const ownKind = pool.label === "30-day usage" ? "monthly" : pool.label === "Weekly usage" ? "weekly" : "other";
      push({
        id: `pool:${pool.code}`,
        // T3 has no daily kind: pools that renew within two days count as "other".
        kind: (otherLength ? ownKind : T3_POOL_KINDS[pool.code]) ?? (pool.resetAt && pool.resetAt - now > 2 * 86_400_000 ? "monthly" : "other"),
        // ChatGPT and Claude percentage windows are pools of 100 and show no count.
        label: otherLength
          ? pool.label
          : pool.code.startsWith("chatgpt_") || (pool.code.startsWith("claude_") && pool.total === 100)
          ? T3_POOL_LABELS[pool.code] ?? pool.label
          : `${T3_POOL_LABELS[pool.code] ?? pool.label} ${shortCount(balance)}/${shortCount(pool.total)}`,
        usedPercent: clampPercent(((pool.total - balance) / pool.total) * 100),
        resetsAt: renewed ? undefined : iso(pool.resetAt),
      });
    }
    // A model's own limit matters once it is in use; untouched ones would only repeat "100% left".
    for (const m of pool.perModel) {
      const active = m.refreshAt ? m.refreshAt > now : m.usedPercent > 0;
      if (!active) continue;
      const weekly = m.scope.toUpperCase() === "WEEKLY";
      const name = opts.modelNames?.get(m.model) ?? m.model;
      push({
        id: `model:${pool.code}:${m.model}`,
        kind: weekly ? "weekly" : "other",
        label: `${name} ${weekly ? "this week" : "today"}`,
        usedPercent: clampPercent(m.usedPercent),
        resetsAt: m.refreshAt && m.refreshAt > now ? iso(m.refreshAt) : undefined,
      });
    }
  }
  // The agent status repeats the credit pool when Qwen reports both.
  if (limits.agent && !agentPool) {
    push({
      id: "agent",
      kind: "other",
      label: T3_POOL_LABELS.task_assistant,
      usedPercent: clampPercent(100 - limits.agent.remainingPercent),
      resetsAt: iso(limits.agent.resetAt),
    });
  }
  const service = opts.service ?? { id: "qwen-web", name: "Qwen Web" };
  const plan = limits.plan ? `${limits.plan.name}${/plan$/i.test(limits.plan.name) ? "" : " plan"}` : service.name;
  const named = opts.account && opts.account !== "default" ? opts.account : undefined;
  return {
    version: 1,
    accounts: [{
      id: named ? `${service.id}-${named}` : service.id,
      label: named ? `${named} · ${plan}` : plan,
      ...(opts.providerInstanceId ? { providerInstanceId: opts.providerInstanceId } : {}),
      windows,
    }],
  };
}
