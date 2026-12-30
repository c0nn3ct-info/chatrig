import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { projectConfigDir, userConfigDir } from "../config.js";
import { afterExit, killTree } from "./processes.js";
import { defaultShell } from "./sandbox.js";

// Hooks in the common agent settings format, read from
//   ~/.config/chatrig/settings.json and <project>/.chatrig/settings.json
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
  return [path.join(userConfigDir(), "settings.json"), path.join(projectConfigDir(cwd), "settings.json")];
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
    // Not detached: a hook keeps the terminal (a bell writes to /dev/tty). The mark tells its processes apart.
    const id = randomUUID();
    const child = spawn(defaultShell(), ["-lc", command.command], {
      cwd,
      env: { ...process.env, CHATRIG_PROJECT_DIR: cwd, CHATRIG_HOOK: id },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let stopped = false;
    const stop = () => {
      stopped = true;
      const found = killTree(child, "SIGTERM", `CHATRIG_HOOK=${id}`);
      setTimeout(() => killTree(child, "SIGKILL", `CHATRIG_HOOK=${id}`, found), 1500).unref();
    };
    const timer = setTimeout(stop, Math.max(1, Number(command.timeout) || 60) * 1000);
    child.on("exit", () => clearTimeout(timer));
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
    const done = (exitCode: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      // A hook that was stopped did not give its answer, whatever code it left with.
      resolve({ exitCode: stopped ? null : exitCode, stdout: Buffer.concat(out).toString("utf8").trim(), stderr: Buffer.concat(err).toString("utf8").trim() });
    };
    child.on("error", (e) => {
      err.push(Buffer.from(e.message));
      done(null);
    });
    afterExit(child, done);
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
  /** PreToolUse: a hook wants the user asked, whatever the mode and the saved rules say. */
  ask?: boolean;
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
      .filter((m) => Boolean(m) && matches(m.matcher, toolName))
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
      if (decision === "ask") outcome.ask = true;
      if (event === "UserPromptSubmit" && result.exitCode === 0) {
        const extra = typeof specific.additionalContext === "string" ? specific.additionalContext : json ? "" : result.stdout;
        if (extra) contexts.push(extra);
      }
    }
    if (contexts.length) outcome.context = contexts.join("\n\n");
    return outcome;
  }
}
