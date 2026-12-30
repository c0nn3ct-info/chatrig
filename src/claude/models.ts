import type { ModelInfo } from "../backend/types.js";
import type { ThinkingSetting } from "../config.js";

// Claude's model picker (claude.ai, December 2026): primary models in the
// dropdown (Sonnet 5.5, Opus 5.5, Fable 5.2, Haiku 5.5), older versions under
// "More models", and an "Effort" submenu (Low, Medium, High, Extra, Max).
// Free accounts can select Sonnet and Haiku; Pro, Max and Ultra unlock Opus
// and Fable.

export const CLAUDE_DEFAULT_MODEL = "claude-sonnet-5-5";

export interface ClaudeModel extends ModelInfo {
  /** Short label shown in the picker button ("Sonnet 5.5"). */
  label: string;
  /** Listed under the picker's "More models" submenu. */
  overflow?: boolean;
  /** Requires a paid plan (Pro, Max, Ultra, Team or Enterprise). */
  paidOnly?: boolean;
}

export const CLAUDE_MODELS: ClaudeModel[] = [
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    label: "Sonnet 5.5",
    description: "Claude Sonnet 5.5, balanced speed and coding intelligence",
    contextWindow: 950_000,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    label: "Opus 5.5",
    description: "Claude Opus 5.5 for complex work (Pro, Max, Ultra)",
    contextWindow: 950_000,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
    paidOnly: true,
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    label: "Fable 5.2",
    description: "Claude Fable 5.2 for the toughest reasoning tasks (Max, Ultra, Pro credits)",
    contextWindow: 950_000,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
    paidOnly: true,
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    label: "Haiku 5.5",
    description: "Claude Haiku 5.5, fastest for quick answers",
    contextWindow: 950_000,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
  },
];

/** The picker's effort levels (`data-effort-id`). */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Maps the harness thinking setting to Claude's Effort submenu. */
export function effortFor(thinking: ThinkingSetting | undefined): EffortLevel {
  return thinking === "disabled" ? "low" : thinking === "enabled" ? "high" : "medium";
}

function isPaidTierModel(id: string): boolean {
  return /^claude-(?:opus|fable|3-opus)\b/i.test(id);
}

function shortLabel(nameOrId: string): string {
  return nameOrId
    .trim()
    .replace(/^claude\s+/i, "")
    .replace(/^claude-/i, "")
    .replace(/^(\w+)-(\d+)-(\d+)$/, (_, fam: string, maj: string, min: string) => `${fam[0].toUpperCase()}${fam.slice(1)} ${maj}.${min}`)
    .replace(/^(\w+)-(\d+)$/, (_, fam: string, maj: string) => `${fam[0].toUpperCase()}${fam.slice(1)} ${maj}`);
}

/**
 * Normalizes a web model id or a picker label ("claude-sonnet-5-5",
 * "claude-sonnet-5.5", "Sonnet 5.5", "Model: Opus 5.5 High") to a harness id.
 */
export function claudeModelId(slugOrName: string): string {
  const cleaned = slugOrName
    .trim()
    .replace(/^model:\s*/i, "")
    .replace(/\s+(?:low|medium|high|extra|xhigh|max|extended|thinking)\s*$/i, "")
    .trim();
  const lower = cleaned.toLowerCase();
  const exact = CLAUDE_MODELS.find((m) => m.id === lower);
  if (exact) return exact.id;

  const dotted = lower.replace(/^claude-([a-z]+)-(\d+)\.(\d+)$/, "claude-$1-$2-$3");
  const knownDotted = CLAUDE_MODELS.find((m) => m.id === dotted);
  if (knownDotted) return knownDotted.id;
  if (/^claude-[a-z0-9-]+$/.test(dotted)) return dotted;

  const byLabel = CLAUDE_MODELS.find(
    (m) => m.label.toLowerCase() === lower || m.name.toLowerCase() === lower,
  );
  if (byLabel) return byLabel.id;

  const familyMatch = /^(?:claude\s+)?(sonnet|opus|haiku|fable)\s+(\d+)(?:\.(\d+))?$/i.exec(cleaned);
  if (familyMatch) {
    const fam = familyMatch[1].toLowerCase();
    const ver = familyMatch[3] ? `${familyMatch[2]}-${familyMatch[3]}` : familyMatch[2];
    if (fam === "opus" && ver === "3") return "claude-3-opus-20240229";
    return `claude-${fam}-${ver}`;
  }

  return CLAUDE_DEFAULT_MODEL;
}

/** Picker metadata for a harness model id; unknown future versions are derived from the id. */
export function claudeModel(id: string): ClaudeModel | undefined {
  const normalized = claudeModelId(id);
  const known = CLAUDE_MODELS.find((m) => m.id === normalized);
  if (known) return known;
  if (!/^claude-[a-z0-9-]+$/i.test(id.trim())) return undefined;
  const label = shortLabel(normalized);
  const name = /^claude\b/i.test(label) ? label : `Claude ${label}`;
  return {
    id: normalized,
    name,
    label,
    description: name,
    contextWindow: 950_000,
    supportsThinking: !/^claude-3-/i.test(normalized),
    supportsVision: !/^claude-3-opus/i.test(normalized),
    supportsSearch: !/^claude-3-opus/i.test(normalized),
    overflow: true,
    paidOnly: isPaidTierModel(normalized),
  };
}

/** Fits a Claude model to an account's plan: Free accounts fall back from Opus/Fable to Sonnet 5.5. */
export function claudeModelForPlan(modelId: string, planType?: string): string {
  const normalized = claudeModelId(modelId);
  const free = planType === "free" || planType === "default_claude_ai";
  if (free && isPaidTierModel(normalized)) return CLAUDE_DEFAULT_MODEL;
  return normalized;
}

/** Models exposed by the harness, filtered by plan when known. */
export function claudeModelInfos(models: ClaudeModel[] = CLAUDE_MODELS, planType?: string): ModelInfo[] {
  const free = planType === "free" || planType === "default_claude_ai";
  const filtered = free ? models.filter((m) => !m.paidOnly) : models;
  const list = filtered.length > 0 ? filtered : CLAUDE_MODELS.filter((m) => !m.paidOnly);
  return list.map(({ label: _label, overflow: _overflow, paidOnly: _paidOnly, ...info }) => info);
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Parses `claude_ai_bootstrap_models_config` from `/api/bootstrap` (or an
 * organization object): of the account's organizations, the one in use (`orgId`)
 * when it lists any. Primary models come first, with Sonnet 5.5 leading when
 * present; inactive models are skipped.
 */
export function parseClaudeModels(response: unknown, orgId?: string): ClaudeModel[] {
  let rawList: unknown[] = [];
  if (Array.isArray(response)) {
    rawList = response;
  } else if (isObj(response)) {
    if (Array.isArray(response.claude_ai_bootstrap_models_config)) {
      rawList = response.claude_ai_bootstrap_models_config;
    } else if (isObj(response.account) && Array.isArray(response.account.memberships)) {
      const orgs = response.account.memberships.map((m) => (isObj(m) && isObj(m.organization) ? m.organization : undefined));
      for (const org of [...orgs.filter((o) => orgId && o?.uuid === orgId), ...orgs]) {
        if (org && Array.isArray(org.claude_ai_bootstrap_models_config)) {
          rawList = org.claude_ai_bootstrap_models_config;
          break;
        }
      }
    }
  }

  const out: ClaudeModel[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!isObj(item) || item.inactive === true) continue;
    const id = typeof item.model === "string" ? item.model.trim() : "";
    if (!id || !id.startsWith("claude-") || seen.has(id)) continue;
    seen.add(id);
    const known = CLAUDE_MODELS.find((m) => m.id === id);
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : known?.name ?? `Claude ${shortLabel(id)}`;
    const caps = isObj(item.capabilities) ? item.capabilities : undefined;
    const thinkingModes = Array.isArray(item.thinking_modes) ? item.thinking_modes : undefined;
    const overflow = item.overflow === true;
    const rawDesc = typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined;
    out.push({
      id,
      name,
      label: known?.label ?? shortLabel(name),
      description: rawDesc ? `${name}: ${rawDesc}` : known?.description ?? (overflow ? `${name} (More models)` : name),
      contextWindow: typeof item.hard_limit === "number" && item.hard_limit > 0 ? item.hard_limit : known?.contextWindow ?? 950_000,
      supportsThinking: thinkingModes ? thinkingModes.length > 0 : known?.supportsThinking ?? true,
      supportsVision: caps?.mm_images === false ? false : true,
      supportsSearch: caps?.web_search === false ? false : true,
      overflow,
      paidOnly: known?.paidOnly ?? isPaidTierModel(id),
    });
  }

  if (out.length === 0) return CLAUDE_MODELS;
  // Keep primary picker models ahead of overflow models, with Sonnet 5.5 first.
  return out.sort((a, b) => {
    const aPrimary = a.overflow ? 1 : 0;
    const bPrimary = b.overflow ? 1 : 0;
    if (aPrimary !== bPrimary) return aPrimary - bPrimary;
    if (a.id === CLAUDE_DEFAULT_MODEL) return -1;
    if (b.id === CLAUDE_DEFAULT_MODEL) return 1;
    return 0;
  });
}
