import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultShell } from "./sandbox.js";

// Hooks in the common agent settings format, read from
//   ~/.config/qwen-web/settings.json and <project>/.qwen-web/settings.json
// { "hooks": { "PreToolUse": [{ "matcher": "Bash|edit_file", "hooks": [{ "type": "command", "command": "..." }] }] } }
// A hook receives the event as JSON on stdin. Exit code 2 blocks (its stderr is
// the reason); JSON on stdout may carry a decision ({"decision": "block", "reason": "..."}).

export type HookEvent = "PreToolUse" | "PostToolUse" | "UserPromptSubmit" | "Stop";

interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
}

interface HookMatcher {
  matcher?: string;
  hooks: HookCommand[];
}

type HookConfig = Partial<Record<HookEvent, HookMatcher[]>>;

/** Common names of the same tools in other agents, so existing hook matchers keep working. */
const TOOL_NAME_ALIASES: Record<string, string> = {
  bash: "Bash", edit_file: "Edit", write_file: "Write", read_file: "Read", glob: "Glob", grep: "Grep",
  list_dir: "LS", web_fetch: "WebFetch", agent: "Task", update_plan: "TodoWrite",
};

export function hookSettingsFiles(cwd: string): string[] {
  const base = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return [path.join(base, "qwen-web", "settings.json"), path.join(cwd, ".qwen-web", "settings.json")];
}

function loadHooks(cwd: string): HookConfig {
  const merged: HookConfig = {};
  for (const file of hookSettingsFiles(cwd)) {
    try {
      const hooks = (JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: HookConfig }).hooks ?? {};
      for (const [event, matchers] of Object.entries(hooks) as Array<[HookEvent, HookMatcher[]]>) {
        if (Array.isArray(matchers)) merged[event] = [...(merged[event] ?? []), ...matchers];
      }
    } catch {
      // missing or invalid settings files are ignored
    }
  }
  return merged;
}

function matches(matcher: string | undefined, toolName: string | undefined): boolean {
  if (!matcher || matcher === "*" || toolName === undefined) return true;
  try {
    const re = new RegExp(`^(?:${matcher})$`);
    return re.test(toolName) || re.test(TOOL_NAME_ALIASES[toolName] ?? "");
  } catch {
    return matcher === toolName;
  }
}

interface HookRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runHookCommand(command: HookCommand, input: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<HookRun> {
  return new Promise((resolve) => {
    const child = spawn(defaultShell(), ["-lc", command.command], {
      cwd,
      env: { ...process.env, QWEN_WEB_PROJECT_DIR: cwd },
      stdio: ["pipe", "pipe", "pipe"],
      signal,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGTERM"), Math.max(1, command.timeout ?? 60) * 1000);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
    const done = (exitCode: number | null) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout: Buffer.concat(out).toString("utf8").trim(), stderr: Buffer.concat(err).toString("utf8").trim() });
    };
    child.on("error", (e) => {
      err.push(Buffer.from(e.message));
      done(null);
    });
    child.on("close", done);
  });
}

function parseJson(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export interface HookOutcome {
  /** A hook blocked the action; `reason` explains why. */
  block: boolean;
  /** PreToolUse: a hook pre-approved the tool call. */
  allow: boolean;
  reason?: string;
  /** Extra context from UserPromptSubmit hooks (stdout on success). */
  context?: string;
}

export class HookRunner {
  constructor(private readonly cwd: string, private readonly sessionId: string) {}

  has(event: HookEvent): boolean {
    return (loadHooks(this.cwd)[event]?.length ?? 0) > 0;
  }

  async run(event: HookEvent, payload: Record<string, unknown>, toolName?: string, signal?: AbortSignal): Promise<HookOutcome> {
    const outcome: HookOutcome = { block: false, allow: false };
    const commands = (loadHooks(this.cwd)[event] ?? [])
      .filter((m) => matches(m.matcher, toolName))
      .flatMap((m) => (Array.isArray(m.hooks) ? m.hooks : []))
      .filter((h) => h?.type === "command" && typeof h.command === "string");
    const contexts: string[] = [];
    for (const command of commands) {
      const input = { hook_event_name: event, session_id: this.sessionId, cwd: this.cwd, ...payload };
      const result = await runHookCommand(command, input, this.cwd, signal);
      const json = parseJson(result.stdout);
      const specific = (json?.hookSpecificOutput ?? {}) as Record<string, unknown>;
      const decision = json?.decision ?? specific.permissionDecision;
      const reason = String(json?.reason ?? specific.permissionDecisionReason ?? result.stderr ?? "").trim();
      if (result.exitCode === 2 || decision === "block" || decision === "deny") {
        return { block: true, allow: false, reason: reason || `Blocked by ${event} hook: ${command.command}` };
      }
      if (decision === "approve" || decision === "allow") outcome.allow = true;
      if (event === "UserPromptSubmit" && result.exitCode === 0) {
        const extra = typeof specific.additionalContext === "string" ? specific.additionalContext : json ? "" : result.stdout;
        if (extra) contexts.push(extra);
      }
    }
    if (contexts.length) outcome.context = contexts.join("\n\n");
    return outcome;
  }
}
