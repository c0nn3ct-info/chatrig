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
  return lines.join("\n") || "Qwen Web returned no limit information.";
}

// ---- Limits cache and T3 Code quota source ----
// T3 Code polls "HTTP quota sources" (settings.usageLimitSources, kind "http")
// and draws their windows as usage bars next to the provider. qwen-web serves
// one from `qwen-web quota-server`; every limits read also refreshes a cache so
// the bars stay current without extra Qwen requests.

export interface LimitsCache {
  fetchedAt: number;
  limits: QwenUsageLimits;
}

export function limitsCachePath(account?: string): string {
  return path.join(accountHome(account), "limits-cache.json");
}

export function saveLimitsCache(limits: QwenUsageLimits, now = Date.now(), account?: string): void {
  try {
    const file = limitsCachePath(account);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ fetchedAt: now, limits } satisfies LimitsCache), { mode: 0o600 });
  } catch {
    // the cache is best effort
  }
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

/** Qwen Web limits in the shape of T3 Code's HTTP quota source response. */
export function toT3Quota(limits: QwenUsageLimits, providerInstanceId?: string, now = Date.now()): T3QuotaResponse {
  const windows: T3QuotaWindow[] = [];
  const push = (w: T3QuotaWindow) => {
    const resetsAt = w.resetsAt;
    windows.push(resetsAt ? w : { id: w.id, kind: w.kind, label: w.label, usedPercent: w.usedPercent });
  };
  for (const pool of limits.pools) {
    if (pool.total > 0) {
      push({
        id: `pool:${pool.code}`,
        // T3 has no daily kind: pools that renew within two days count as "other".
        kind: pool.resetAt && pool.resetAt - now > 2 * 86_400_000 ? "monthly" : "other",
        label: `${pool.label} (${pool.balance}/${pool.total} left)`,
        usedPercent: clampPercent(((pool.total - pool.balance) / pool.total) * 100),
        resetsAt: iso(pool.resetAt),
      });
    }
    for (const m of pool.perModel) {
      push({
        id: `model:${pool.code}:${m.model}`,
        kind: m.scope.toUpperCase() === "WEEKLY" ? "weekly" : "other",
        label: `${m.model} ${m.scope.toLowerCase() || "daily"} limit`,
        usedPercent: clampPercent(m.usedPercent),
        resetsAt: m.refreshAt && m.refreshAt > now ? iso(m.refreshAt) : undefined,
      });
    }
  }
  if (limits.agent) {
    push({
      id: "agent",
      kind: "other",
      label: "Agent mode / Deep Research",
      usedPercent: clampPercent(100 - limits.agent.remainingPercent),
      resetsAt: iso(limits.agent.resetAt),
    });
  }
  return {
    version: 1,
    accounts: [{
      id: "qwen-web",
      label: limits.plan ? `Qwen Web · ${limits.plan.name}` : "Qwen Web",
      ...(providerInstanceId ? { providerInstanceId } : {}),
      windows,
    }],
  };
}
