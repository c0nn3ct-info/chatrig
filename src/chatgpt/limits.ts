// ChatGPT usage limits, as the web app's Usage panel reads them
// (GET /backend-api/wham/usage): a 5-hour window and a weekly window, each with
// the share used and when it resets, plus a credit balance on paid plans.

import type { LimitPool, UsageLimits } from "../backend/types.js";

export const CHATGPT_USAGE_PATH = "/backend-api/wham/usage";

export const CHATGPT_POOL_CODES = { primary: "chatgpt_5h", secondary: "chatgpt_weekly" } as const;

const POOL_LABELS: Record<string, string> = {
  chatgpt_5h: "5-hour usage",
  chatgpt_weekly: "Weekly usage",
  chatgpt_credits: "Credits",
};

/** Plan names with the service's name: Qwen Web has a Plus plan too, and T3 Code shows the bars side by side. */
const PLAN_NAMES: Record<string, string> = {
  free: "ChatGPT Free",
  go: "ChatGPT Go",
  plus: "ChatGPT Plus",
  pro: "ChatGPT Pro",
  team: "ChatGPT Business",
  business: "ChatGPT Business",
  enterprise: "ChatGPT Enterprise",
  edu: "ChatGPT Edu",
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

/** One rate-limit window as a pool of 100 (the share left). */
function windowPool(code: string, raw: unknown, now: number): LimitPool | undefined {
  const w = obj(raw);
  const used = num(w.used_percent);
  if (used === undefined) return undefined;
  const resetAt = num(w.reset_at) !== undefined
    ? num(w.reset_at)! * 1000
    : num(w.reset_after_seconds) !== undefined ? now + num(w.reset_after_seconds)! * 1000 : undefined;
  // Named by its length when the response says it: the Free plan's one window is 30 days long, not 5 hours.
  const length = num(w.limit_window_seconds);
  const label = !length ? POOL_LABELS[code] ?? code
    : length >= 28 * 86_400 ? "30-day usage" : length >= 6 * 86_400 ? "Weekly usage" : `${Math.round(length / 3_600)}-hour usage`;
  return {
    code,
    label,
    balance: Math.max(0, Math.round(100 - Math.min(100, used))),
    total: 100,
    resetAt,
    perModel: [],
  };
}

/** The limits in a /backend-api/wham/usage response. */
export function parseChatGptUsage(response: unknown, now = Date.now()): UsageLimits {
  const root = obj(response);
  const rate = obj(root.rate_limit);
  const pools: LimitPool[] = [];
  const primary = windowPool(CHATGPT_POOL_CODES.primary, rate.primary_window, now);
  const secondary = windowPool(CHATGPT_POOL_CODES.secondary, rate.secondary_window, now);
  if (primary) pools.push(primary);
  if (secondary) pools.push(secondary);
  // A window used up per the flags, whatever the share says.
  if (rate.limit_reached === true || rate.allowed === false) {
    const type = String(root.rate_limit_reached_type ?? "");
    // Which window the flags mean is not always said: a window that already reads as used up is that one.
    const named = /week|secondary/i.test(type) ? secondary : /primary|hour/i.test(type) ? primary : undefined;
    const target = named ?? (pools.some((p) => p.balance <= 0) ? undefined : primary ?? secondary);
    if (target) target.balance = 0;
  }
  const credits = obj(root.credits);
  const balance = num(credits.balance);
  if (credits.has_credits === true && balance !== undefined) {
    pools.push({ code: "chatgpt_credits", label: POOL_LABELS.chatgpt_credits, balance, total: 0, perModel: [] });
  }
  const planType = typeof root.plan_type === "string" ? root.plan_type : undefined;
  const errors = pools.length ? [] : ["usage: ChatGPT returned no usage windows"];
  return {
    ...(planType ? { plan: { name: PLAN_NAMES[planType] ?? `ChatGPT ${planType}`, type: planType } } : {}),
    pools,
    errors,
  };
}

/** Why the account cannot send more now, when a usage window is used up. */
export function chatgptLimitReached(limits: UsageLimits, now = Date.now()): string | undefined {
  for (const pool of limits.pools) {
    if (!pool.code.startsWith("chatgpt_") || pool.total <= 0 || pool.balance > 0) continue;
    if (pool.resetAt && pool.resetAt <= now) continue;
    const when = pool.resetAt ? `; it resets at ${new Date(pool.resetAt).toLocaleString()}` : "";
    return `ChatGPT ${pool.label.toLowerCase()} is used up${when}.`;
  }
  return undefined;
}
