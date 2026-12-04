import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ThinkingSetting = "enabled" | "auto" | "disabled";
export type AgentPermissionMode = "full-access" | "auto-accept-edits" | "approval-required" | "plan";
export const DEFAULT_PERMISSION_MODE: AgentPermissionMode = "approval-required";

const PERMISSION_MODE_ALIASES: Record<string, AgentPermissionMode> = {
  "full-access": "full-access",
  yolo: "full-access",
  full: "full-access",
  "auto-accept-edits": "auto-accept-edits",
  "auto-edit": "auto-accept-edits",
  auto: "auto-accept-edits",
  "approval-required": "approval-required",
  ask: "approval-required",
  default: "approval-required",
  plan: "plan",
};

/** Accepts canonical mode ids and the short names other agents use (ask, yolo, auto-edit). */
export function normalizePermissionMode(raw: string): AgentPermissionMode | undefined {
  return PERMISSION_MODE_ALIASES[raw.trim().toLowerCase()];
}

export interface QwenModelInfo {
  id: string;
  name: string;
  description?: string;
  contextWindow?: number;
  supportsThinking: boolean;
  supportsVision: boolean;
  supportsSearch: boolean;
  chatTypes?: string[];
}

export const DEFAULT_QWEN_ORIGIN = "https://chat.qwen.ai";

export const DEFAULT_FALLBACK_MODELS: QwenModelInfo[] = [
  {
    id: "qwen3.7-plus",
    name: "Qwen3.7-Plus",
    description: "Default Qwen Web flagship model with thinking & search",
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
    chatTypes: ["t2t"],
  },
  {
    id: "qwen3.8-max",
    name: "Qwen3.8-Max",
    description: "Qwen3.8 Max flagship reasoning & coding model",
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
    chatTypes: ["t2t"],
  },
  {
    id: "qwen4-max",
    name: "Qwen4-Max",
    description: "Qwen4 Max reasoning & coding model",
    contextWindow: 262144,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
    chatTypes: ["t2t"],
  },
  {
    id: "qwen3.8-flash",
    name: "Qwen3.8-Flash",
    description: "Fast lightweight Qwen3.8 Flash model",
    contextWindow: 131072,
    supportsThinking: true,
    supportsVision: true,
    supportsSearch: true,
    chatTypes: ["t2t"],
  },
  {
    id: "qwen3-coder-plus",
    name: "Qwen3-Coder-Plus",
    description: "Qwen3 Coder specialized coding model",
    contextWindow: 262144,
    supportsThinking: true,
    supportsVision: false,
    supportsSearch: true,
    chatTypes: ["t2t"],
  },
];

export interface HarnessPaths {
  home: string;
  chromeProfileDir: string;
  browserStatePath: string;
  modelsCachePath: string;
  logsDir: string;
}

export function getHarnessPaths(): HarnessPaths {
  const home = process.env.QWEN_HARNESS_HOME?.trim() || path.join(os.homedir(), ".qwen-browser-harness");
  return {
    home,
    chromeProfileDir: path.join(home, "chrome-profile"),
    browserStatePath: path.join(home, "browser.json"),
    modelsCachePath: path.join(home, "models-cache.json"),
    logsDir: path.join(home, "logs"),
  };
}

export function ensureHarnessDirs(): HarnessPaths {
  const paths = getHarnessPaths();
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(paths.home, 0o700);
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes
  }
  fs.mkdirSync(paths.chromeProfileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  return paths;
}

export function getCdpUrlOverride(): string | undefined {
  return process.env.QWEN_CDP_URL?.trim() || undefined;
}

export function getChromePathOverride(): string | undefined {
  return process.env.QWEN_CHROME_PATH?.trim() || undefined;
}

export function getDefaultModelId(): string {
  return process.env.QWEN_DEFAULT_MODEL?.trim() || "qwen3.7-plus";
}

export function isHeadlessMode(): boolean {
  const v = process.env.QWEN_HEADLESS?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function isMockBackendEnabled(): boolean {
  const v = process.env.QWEN_MOCK_BACKEND?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}
