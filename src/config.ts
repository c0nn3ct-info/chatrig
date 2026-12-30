import { AsyncLocalStorage } from "node:async_hooks";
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
  const name = raw.trim().toLowerCase();
  // Not a property every object has, such as "constructor".
  return Object.hasOwn(PERMISSION_MODE_ALIASES, name) ? PERMISSION_MODE_ALIASES[name] : undefined;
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

// Accounts. Each Qwen account has its own Chrome profile, saved session,
// caches and Chrome process, under accounts/<name>/ in the harness home; the
// account named "default" lives in the home itself, where a single-account
// install always kept it. Sessions, statistics, jobs, logs and the helper
// daemon are shared by all accounts.

export const DEFAULT_ACCOUNT = "default";
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The web chat service the harness drives. */
export type HarnessProvider = "qwen" | "gemini" | "chatgpt" | "claude";

/** The harness's environment variables. */
export type EnvName =
  | "CHATRIG_HOME"
  | "CHATRIG_PROVIDER"
  | "CHATRIG_ACCOUNT"
  | "CHATRIG_ACCOUNT_FAILOVER"
  | "CHATRIG_DEFAULT_MODEL"
  | "CHATRIG_CDP_URL"
  | "CHATRIG_CHROME_PATH"
  | "CHATRIG_HEADLESS"
  | "CHATRIG_MOCK_BACKEND"
  | "CHATRIG_MCP_CONFIG"
  | "CHATRIG_PROXY_HOSTS"
  | "CHATRIG_QUOTA_PORT"
  | "CHATRIG_BROWSER_IDLE_MINUTES"
  | "CHATRIG_T3_STATE_DB"
  | "CHATRIG_TRACE_PROMPTS"
  | "CHATRIG_PROJECT_DIR";

/** An environment variable's trimmed value; undefined when unset or empty. */
export function envValue(name: EnvName): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/** Sets an environment variable for this process and the processes it starts. */
export function setEnv(name: EnvName, value: string): void {
  process.env[name] = value;
}

function envFlag(name: EnvName): boolean {
  return /^(1|true|yes)$/i.test(envValue(name) ?? "");
}

// One agent works over all services: a backend, the work it does and the files it keeps belong to one service, and
// the code that runs for it reads that service from the scope it runs in (inService). Outside any scope the service
// is the one a helper daemon was started for (CHATRIG_PROVIDER, set by the process that starts it), else Qwen Web.
const serviceScope = new AsyncLocalStorage<HarnessProvider>();

/** All web chat services, in the order chatrig offers them. */
export const SERVICES: readonly HarnessProvider[] = ["qwen", "gemini", "chatgpt", "claude"];

/** The service of the work in hand. */
export function currentProvider(): HarnessProvider {
  const scoped = serviceScope.getStore();
  if (scoped) return scoped;
  const v = envValue("CHATRIG_PROVIDER")?.toLowerCase();
  if (!v || v === "qwen") return "qwen";
  if (v === "gemini") return "gemini";
  if (v === "chatgpt") return "chatgpt";
  if (v === "claude") return "claude";
  throw new Error(`Unknown service "${v}": qwen, gemini, chatgpt or claude.`);
}

/** Runs `fn`, and everything it awaits, as work of `service`. */
export function inService<T>(service: HarnessProvider, fn: () => T): T {
  return serviceScope.run(service, fn);
}

/** The service a model belongs to: Gemini Web's ids start with "gemini-", ChatGPT's with "gpt-", Claude's with "claude-", every other one is Qwen Web's. */
export function serviceOfModel(model: string): HarnessProvider {
  const v = model.trim();
  if (/^gemini-/i.test(v)) return "gemini";
  if (/^(gpt-|chatgpt)/i.test(v)) return "chatgpt";
  if (/^claude-/i.test(v)) return "claude";
  return "qwen";
}

/**
 * The service a web chat id belongs to: Gemini Web's are "c_" and hex digits; ChatGPT's are UUIDs of version 8
 * (or a chatgpt.com link, or "chatgpt-new-" before the first reply); Claude's are "cl_<uuid>" (or a claude.ai/chat/
 * link, or "claude-new_" before the first reply); Qwen Web's are UUIDs of version 4.
 */
export function serviceOfChat(chatId: string): HarnessProvider {
  const v = chatId.trim();
  if (/^c_[0-9a-f]+$/i.test(v)) return "gemini";
  if (/^chatgpt-new-/i.test(v) || /chatgpt\.com\//i.test(v) || /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return "chatgpt";
  if (/^claude-new_/i.test(v) || /claude\.ai\/chat\//i.test(v) || /^cl_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return "claude";
  return "qwen";
}

/** Whether a chat id is a provisional one, handed out before the service created the chat (or the branch). */
export function isProvisionalChatId(chatId: string): boolean {
  return /^(new:|chatgpt-new-|claude-new_)/i.test(chatId.trim());
}

/** The one command people type. */
export function cliName(): string {
  return "chatrig";
}

/** A command line people can run: `chatrig <args>`. */
export function cliCommand(args: string): string {
  return `chatrig ${args}`;
}

/** A web chat service's name as people know it (the service in hand by default). */
export function serviceName(service: HarnessProvider = currentProvider()): string {
  return service === "gemini" ? "Gemini Web" : service === "chatgpt" ? "ChatGPT" : service === "claude" ? "Claude" : "Qwen Web";
}

function configHome(): string {
  return process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
}

/** The user's config folder: ~/.config/chatrig (global settings, permissions, commands, skills, AGENTS.md). */
export function userConfigDir(): string {
  return path.join(configHome(), "chatrig");
}

/** A project's config folder: <project>/.chatrig. */
export function projectConfigDir(cwd: string): string {
  return path.join(cwd, ".chatrig");
}

/** The provider's home: CHATRIG_HOME (default ~/.chatrig) for Qwen Web, providers/<name> inside it for the others. */
export function harnessRoot(): string {
  const base = envValue("CHATRIG_HOME") ?? path.join(os.homedir(), ".chatrig");
  // Each provider keeps its own Chrome profiles, sessions and logs.
  return currentProvider() === "qwen" ? base : path.join(base, "providers", currentProvider());
}

export function validateAccountName(name: string): string {
  const n = name.trim().toLowerCase();
  if (!ACCOUNT_NAME.test(n)) {
    throw new Error(`Invalid account name "${name}": use 1-32 lowercase letters, digits, "-" or "_".`);
  }
  return n;
}

/** The account this process works in: --account / CHATRIG_ACCOUNT, or "default". */
export function currentAccount(): string {
  const raw = envValue("CHATRIG_ACCOUNT");
  return raw ? validateAccountName(raw) : DEFAULT_ACCOUNT;
}

export function accountHome(account: string = currentAccount()): string {
  return account === DEFAULT_ACCOUNT ? harnessRoot() : path.join(harnessRoot(), "accounts", account);
}

/** Accounts that exist on disk: "default", then accounts/<name>/ in name order. */
export function listAccounts(): string[] {
  let named: string[] = [];
  try {
    named = fs.readdirSync(path.join(harnessRoot(), "accounts"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && ACCOUNT_NAME.test(e.name) && e.name !== DEFAULT_ACCOUNT)
      .map((e) => e.name)
      .sort();
  } catch {
    // no named accounts yet
  }
  return [DEFAULT_ACCOUNT, ...named];
}

export interface HarnessPaths {
  /** Shared by all accounts: sessions, statistics, jobs, logs. */
  home: string;
  account: string;
  /** This account's own directory: Chrome profile, saved session, caches. */
  accountHome: string;
  chromeProfileDir: string;
  browserStatePath: string;
  modelsCachePath: string;
  logsDir: string;
}

export function getHarnessPaths(account: string = currentAccount()): HarnessPaths {
  const home = harnessRoot();
  const own = accountHome(account);
  return {
    home,
    account,
    accountHome: own,
    chromeProfileDir: path.join(own, "chrome-profile"),
    browserStatePath: path.join(own, "browser.json"),
    modelsCachePath: path.join(own, "models-cache.json"),
    logsDir: path.join(home, "logs"),
  };
}

export function ensureHarnessDirs(account: string = currentAccount()): HarnessPaths {
  const paths = getHarnessPaths(account);
  for (const dir of [paths.home, paths.accountHome]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes
    }
  }
  fs.mkdirSync(paths.chromeProfileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  return paths;
}

export function getCdpUrlOverride(): string | undefined {
  return envValue("CHATRIG_CDP_URL");
}

export function getChromePathOverride(): string | undefined {
  return envValue("CHATRIG_CHROME_PATH");
}

/** The model a new session starts on: CHATRIG_DEFAULT_MODEL, else Qwen Web's default. */
export function getDefaultModelId(): string {
  return envValue("CHATRIG_DEFAULT_MODEL") || "qwen3.7-plus";
}

/** A service's own default model, for work that moves to it (a sub-agent, a tool, failover). */
export function defaultModelFor(service: HarnessProvider, account?: string): string {
  const configured = envValue("CHATRIG_DEFAULT_MODEL");
  if (configured && serviceOfModel(configured) === service) return configured;
  if (service === "gemini") return inService("gemini", () => geminiDefaultModel(account));
  if (service === "claude") return "claude-sonnet-5-5";
  return service === "chatgpt" ? "gpt-6.2" : "qwen3.7-plus";
}

/**
 * Gemini's default model: Auto on a free account, where it is the only one;
 * 4 Hydrogen with Google AI Pro or Ultra, since Auto may answer a tool turn
 * with a light model that ignores the tools. The plan comes from the account's
 * last limits reading.
 */
function geminiDefaultModel(account?: string): string {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(accountHome(account), "limits-cache.json"), "utf8")) as { limits?: { plan?: { type?: string } } };
    if (/^TIER[12]$/.test(cache.limits?.plan?.type ?? "")) return "gemini-4-hydrogen";
  } catch {
    // no reading yet: Auto works on every plan
  }
  return "gemini-auto";
}

/** Linux without a graphical session, including SSH without X11 forwarding. */
export function needsRemoteDisplay(): boolean {
  return process.platform === "linux" && !process.env.DISPLAY?.trim() && !process.env.WAYLAND_DISPLAY?.trim();
}

/** Sign-in requests a window explicitly, even when normal turns run headless. */
export function isHeadlessMode(): boolean {
  const v = envValue("CHATRIG_HEADLESS");
  if (v !== undefined) return /^(1|true|yes)$/i.test(v);
  return currentProvider() !== "qwen" || needsRemoteDisplay();
}

/**
 * `GEMINI_SHOW_WINDOW`, `CHATGPT_SHOW_WINDOW` or `CLAUDE_SHOW_WINDOW` set to 1 keeps
 * that web chat's Chrome window on screen. Qwen Web has no such setting.
 */
export function showsWindow(service: HarnessProvider = currentProvider()): boolean {
  if (service === "qwen") return false;
  return /^(1|true|yes)$/i.test(process.env[`${service.toUpperCase()}_SHOW_WINDOW`]?.trim() ?? "");
}

export function isMockBackendEnabled(): boolean {
  return envFlag("CHATRIG_MOCK_BACKEND");
}
