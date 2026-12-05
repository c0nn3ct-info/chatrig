#!/usr/bin/env node
import { startQuotaServer } from "./qwen/quota-server.js";
import { quotaPort } from "./browser/daemon.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { Command } from "commander";
import pc from "picocolors";
import { runAcpServer } from "./acp/server.js";
import { McpTools, readMcpConfig } from "./acp/mcp.js";
import { AgentSession, type PermissionDecision } from "./agent/session.js";
import {
  currentAccount,
  currentProvider,
  DEFAULT_ACCOUNT,
  DEFAULT_PERMISSION_MODE,
  envValue,
  getDefaultModelId,
  listAccounts,
  setEnv,
  validateAccountName,
  getHarnessPaths,
  isMockBackendEnabled,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
  normalizePermissionMode,
} from "./config.js";
import { AuthRequiredError, VerificationRequiredError } from "./errors.js";
import { OpenAiProxyServer } from "./openai/server.js";
import { BrowserQwenBackend, readCachedModelsSync } from "./qwen/browser-backend.js";
import { cliName, createBrowserBackend, serviceName } from "./backends.js";
import { GeminiBackend } from "./gemini/backend.js";
import { IMAGE_MODELS, MockQwenBackend, type QwenBackend, type QwenChatSummary } from "./qwen/protocol.js";
import { VIDEO_MODELS, WEB_MODES, parseVideoModel, parseWebMode, type WebMode } from "./qwen/web-modes.js";
import { listProjects } from "./qwen/workspace-api.js";
import { formatLimits, readLimitsCache } from "./qwen/limits.js";
import { AccountPool, accountFailoverEnabled, signedInAccounts } from "./qwen/accounts.js";
import { getBrokerDiagnostics, probeCdpEndpoint, readSavedBrowserState } from "./browser/broker.js";
import { formatUsageReport } from "./qwen/usage-ledger.js";
import { expandUserCommand } from "./agent/extensions.js";
import { parseSandboxMode } from "./agent/sandbox.js";

function createBackend(opts?: { cdp?: string; headless?: boolean }): QwenBackend {
  if (isMockBackendEnabled()) {
    return new MockQwenBackend();
  }
  return createBrowserBackend({
    cdpUrl: opts?.cdp,
    // Without --headless, CHATRIG_HEADLESS decides.
    headless: opts?.headless || undefined,
  });
}

/** The other accounts a session may continue on when this one runs out of limits. */
function createAccountPool(backend: QwenBackend, headless?: boolean): AccountPool {
  return new AccountPool(backend, backend.kind === "browser"
    ? { create: (account) => createBrowserBackend({ account, headless }) }
    : {});
}

/**
 * Takes `--account <name>` and `--no-account-failover` out of the arguments,
 * wherever they appear (T3 Code passes them after `acp`), and applies them to
 * this process and every chatrig process it starts.
 */
function applyAccountArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--account" || arg.startsWith("--account=")) {
      const value = arg === "--account" ? argv[++i] : arg.slice("--account=".length);
      if (!value) throw new Error("--account needs a name, e.g. --account work.");
      setEnv("CHATRIG_ACCOUNT", validateAccountName(value));
      continue;
    }
    if (arg === "--provider" || arg.startsWith("--provider=")) {
      const value = arg === "--provider" ? argv[++i] : arg.slice("--provider=".length);
      if (!value) throw new Error("--provider needs a name: qwen or gemini.");
      setEnv("CHATRIG_PROVIDER", value.trim().toLowerCase());
      currentProvider();
      continue;
    }
    if (arg === "--no-account-failover") {
      setEnv("CHATRIG_ACCOUNT_FAILOVER", "0");
      continue;
    }
    out.push(arg);
  }
  return out;
}

function formatModelsTable(models: QwenModelInfo[]): string {
  const idW = Math.max(12, ...models.map((m) => m.id.length));
  const nameW = Math.max(12, ...models.map((m) => m.name.length));
  const lines = [
    `${"ID".padEnd(idW)}  ${"NAME".padEnd(nameW)}  THINK  VISION  CONTEXT`,
    `${"-".repeat(idW)}  ${"-".repeat(nameW)}  -----  ------  -------`,
  ];
  for (const m of models) {
    lines.push(
      `${m.id.padEnd(idW)}  ${m.name.padEnd(nameW)}  ${(m.supportsThinking ? "yes" : "no").padEnd(5)}  ${(m.supportsVision ? "yes" : "no").padEnd(6)}  ${m.contextWindow ? String(m.contextWindow) : "-"}`,
    );
  }
  lines.push("", "Image models (generate_image / image chats):");
  for (const m of IMAGE_MODELS) {
    lines.push(`  ${m.id.padEnd(idW)}  ${m.name.padEnd(nameW)}  sizes: ${m.sizes.join(", ")} (default ${m.defaultSize})`);
  }
  lines.push("", `Video models: ${Object.keys(VIDEO_MODELS).join(", ")}`);
  return lines.join("\n");
}

function formatChatsTable(chats: QwenChatSummary[]): string {
  const lines = [
    `${"#".padStart(3)}  ${"ID".padEnd(36)}  ${"TYPE".padEnd(10)}  ${"UPDATED".padEnd(16)}  TITLE`,
    `${"-".repeat(3)}  ${"-".repeat(36)}  ${"-".repeat(10)}  ${"-".repeat(16)}  -----`,
  ];
  chats.forEach((c, i) => {
    const updated = c.updatedAt ? new Date(c.updatedAt * 1000).toISOString().slice(0, 16).replace("T", " ") : "-";
    const title = c.title.length > 60 ? `${c.title.slice(0, 57)}...` : c.title;
    lines.push(
      `${String(i + 1).padStart(3)}  ${c.id.padEnd(36)}  ${c.chatType.padEnd(10)}  ${updated.padEnd(16)}  ${title}`,
    );
  });
  return lines.join("\n");
}

async function resolveResumeTarget(
  backend: QwenBackend,
  opts: { resume?: string; continueLatest?: boolean },
): Promise<string | undefined> {
  if (opts.resume && opts.resume.trim()) {
    return opts.resume.trim();
  }
  if (opts.continueLatest) {
    if (!backend.listChats) {
      throw new Error("This backend does not support listing chats.");
    }
    const chats = await backend.listChats();
    if (chats.length === 0) {
      throw new Error(`No existing chats found on ${serviceName()}.`);
    }
    return chats[0].id;
  }
  return undefined;
}

async function attachAndReport(session: AgentSession, chatId: string, webMode?: WebMode): Promise<void> {
  const history = await session.attachChat(chatId, webMode);
  process.stderr.write(
    pc.cyan(
      `Resumed chat ${history.chatId} ("${history.title}", type=${history.chatType}, model=${session.model}, ${history.hasMoreOlder ? "latest " : ""}${history.messages.length} messages)\n`,
    ),
  );
}

function parseThinking(raw?: string): ThinkingSetting {
  if (!raw) return "enabled";
  const v = raw.trim().toLowerCase();
  if (v === "enabled" || v === "auto" || v === "disabled") return v;
  throw new Error(`Invalid thinking mode '${raw}'. Use enabled, auto, or disabled.`);
}

function parseMode(raw?: string): AgentPermissionMode {
  if (!raw) return DEFAULT_PERMISSION_MODE;
  const mode = normalizePermissionMode(raw);
  if (mode) return mode;
  throw new Error(
    `Invalid mode '${raw}'. Use plan, ask (approval-required), auto-edit (auto-accept-edits), or yolo (full-access).`,
  );
}

async function promptCliPermission(
  rl: readline.Interface | null,
  title: string,
  kind: string,
  args: Record<string, unknown>,
  cwd: string,
): Promise<PermissionDecision> {
  if (!rl || !process.stdin.isTTY) {
    return "reject_once";
  }
  process.stderr.write(pc.yellow(`\n[permission] ${kind}: ${title}\n`));
  process.stderr.write(`${JSON.stringify({ cwd, arguments: args }, null, 2)}\n`);
  const ans = (await rl.question(pc.yellow("Allow? [y]es / [a]lways / [n]o (default n): ")))
    .trim()
    .toLowerCase();
  if (ans === "a" || ans === "always") return "allow_always";
  if (ans === "y" || ans === "yes") return "allow_once";
  return "reject_once";
}

type OutputFormat = "text" | "json" | "stream-json";

function parseOutputFormat(raw?: string): OutputFormat {
  if (!raw || raw === "text") return "text";
  if (raw === "json" || raw === "stream-json") return raw;
  throw new Error(`Invalid output format '${raw}'. Use text, json or stream-json.`);
}

async function runSingleTurnCli(
  session: AgentSession,
  rawPrompt: string,
  format: OutputFormat = "text",
): Promise<void> {
  // /review and custom commands from .chatrig/commands or .agents/commands.
  const expanded = expandUserCommand(session.cwd, rawPrompt);
  if (expanded?.kind === "error") {
    process.stderr.write(`${pc.red(expanded.message)}\n`);
    process.exitCode = 1;
    return;
  }
  const prompt = expanded?.prompt ?? rawPrompt;
  if (expanded?.readOnly) session.mode = "plan";
  session.contextWindow = readCachedModelsSync().models.find((m) => m.id === session.model)?.contextWindow;
  if (format !== "text") return runSingleTurnJson(session, prompt, format);
  const ac = new AbortController();
  const onSigInt = () => {
    ac.abort();
    process.stderr.write(pc.yellow("\n[cancelling turn...]\n"));
  };
  process.on("SIGINT", onSigInt);

  let wroteThoughtHeader = false;
  let wroteAnswerHeader = false;
  let rl: readline.Interface | null = null;

  try {
    const result = await session.runTurn(
      prompt,
      {
        onNotice: (text) => process.stderr.write(pc.yellow(`\n[${text}]\n`)),
        onThoughtDelta: (delta) => {
          if (!wroteThoughtHeader) {
            process.stderr.write(pc.dim("\n[thinking] "));
            wroteThoughtHeader = true;
          }
          process.stderr.write(pc.dim(delta));
        },
        onToolStart: (ev) => {
          if (wroteThoughtHeader) {
            process.stderr.write("\n");
            wroteThoughtHeader = false;
          }
          process.stderr.write(pc.cyan(`\n[tool:${ev.kind}] ${ev.title}\n`));
        },
        onToolUpdate: (ev) => {
          if (ev.status === "completed" || ev.status === "failed") {
            const snippet = (ev.output ?? "").split(/\r?\n/).slice(0, 6).join("\n");
            const color = ev.status === "completed" ? pc.green : pc.red;
            process.stderr.write(color(`[${ev.status}] ${snippet}\n`));
          }
        },
        onTextDelta: (delta) => {
          if (wroteThoughtHeader && !wroteAnswerHeader) {
            process.stderr.write("\n");
            wroteThoughtHeader = false;
          }
          if (!wroteAnswerHeader) {
            wroteAnswerHeader = true;
          }
          process.stdout.write(delta);
        },
        requestPermission: (ev) => {
          if (!rl && process.stdin.isTTY) {
            rl = readline.createInterface({ input: process.stdin, output: process.stderr });
          }
          return promptCliPermission(rl, ev.title, ev.kind, ev.rawInput, session.cwd);
        },
      },
      ac.signal,
    );

    if (wroteAnswerHeader && !result.text.endsWith("\n")) {
      process.stdout.write("\n");
    }
    if (result.images && result.images.length > 0) {
      for (const url of result.images) {
        process.stdout.write(`[image] ${url}\n`);
      }
    }
    if (result.stopReason === "cancelled") {
      process.stderr.write(pc.yellow("[turn cancelled]\n"));
    } else if (result.stopReason === "max_steps") {
      process.stderr.write(pc.yellow("[stopped: reached max tool steps]\n"));
    }

    if (session.backend.kind === "browser" && !readCachedModelsSync().fresh) {
      await session.backend.listModels(false).catch(() => {});
    }
  } finally {
    (rl as readline.Interface | null)?.close();
    process.off("SIGINT", onSigInt);
  }
}

/** Machine-readable one-shot run: a single JSON result, or NDJSON events ending with the result. */
async function runSingleTurnJson(session: AgentSession, prompt: string, format: "json" | "stream-json"): Promise<void> {
  const ac = new AbortController();
  const onSigInt = () => ac.abort();
  process.on("SIGINT", onSigInt);
  const emit = (event: Record<string, unknown>) => {
    if (format === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
  };
  let usage: unknown;
  let rl: readline.Interface | null = null;
  try {
    const result = await session.runTurn(prompt, {
      onThoughtDelta: (delta) => emit({ type: "thought", delta }),
      onTextDelta: (delta) => emit({ type: "text", delta }),
      onToolStart: (ev) => emit({ type: "tool_start", id: ev.toolCallId, name: ev.name, title: ev.title, kind: ev.kind, input: ev.rawInput }),
      onToolUpdate: (ev) => {
        if (ev.status !== "in_progress") emit({ type: "tool_result", id: ev.toolCallId, status: ev.status, output: ev.output });
      },
      onPlan: (entries) => emit({ type: "plan", entries }),
      onNotice: (text) => emit({ type: "notice", text }),
      onUsage: (u) => {
        usage = u;
        emit({ type: "usage", usage: u });
      },
      requestPermission: (ev) => {
        if (!rl && process.stdin.isTTY) {
          rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        }
        return promptCliPermission(rl, ev.title, ev.kind, ev.rawInput, session.cwd);
      },
    }, ac.signal);
    const final = {
      type: "result",
      stop_reason: result.stopReason,
      text: result.text,
      images: result.images ?? [],
      steps: result.steps,
      chat_id: result.chatId,
      response_id: result.responseId,
      chat_url: result.chatId ? session.chatLink(result.chatId) : undefined,
      usage,
    };
    process.stdout.write(`${JSON.stringify(final, null, format === "json" ? 2 : undefined)}\n`);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ type: "error", message: (err as Error).message })}\n`);
    process.exitCode = 1;
  } finally {
    (rl as readline.Interface | null)?.close();
    process.off("SIGINT", onSigInt);
  }
}

async function openToad(opts: {
  cwd: string;
  model?: string;
  thinking?: string;
  mode?: string;
  search?: boolean;
  cdp?: string;
  headless?: boolean;
  maxSteps?: string;
  resume?: string;
  continueLatest?: boolean;
  mcpConfig?: string;
  webMode?: string;
  videoModel?: string;
  imageModel?: string;
  project?: string;
  sandbox?: string;
}): Promise<void> {
  const cwd = path.resolve(opts.cwd);
  const agentArgs = [process.execPath, path.resolve(process.argv[1])];
  const settings: Array<[string, string | undefined]> = [
    ["--model", opts.model],
    ["--thinking", opts.thinking],
    ["--mode", parseMode(opts.mode)],
    ["--cdp", opts.cdp],
    ["--max-steps", opts.maxSteps],
    ["--resume", opts.resume],
    ["--mcp-config", opts.mcpConfig && path.resolve(opts.mcpConfig)],
    ["--web-mode", opts.webMode],
    ["--video-model", opts.videoModel],
    ["--image-model", opts.imageModel],
    ["--project", opts.project],
    ["--sandbox", opts.sandbox],
  ];
  for (const [flag, value] of settings) {
    if (value) agentArgs.push(flag, value);
  }
  if (currentProvider() !== "qwen") agentArgs.push("--provider", currentProvider());
  if (currentAccount() !== DEFAULT_ACCOUNT) agentArgs.push("--account", currentAccount());
  if (!accountFailoverEnabled()) agentArgs.push("--no-account-failover");
  if (opts.search) agentArgs.push("--search");
  if (opts.headless) agentArgs.push("--headless");
  if (opts.continueLatest) agentArgs.push("--continue");
  agentArgs.push("acp");
  const command = agentArgs.map((value) => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(" ");
  const title = currentAccount() === DEFAULT_ACCOUNT ? serviceName() : `${serviceName()} (${currentAccount()})`;
  const args = ["acp", "--title", title, "--project-dir", cwd, command];
  const status = await new Promise<number>((resolve, reject) => {
    const child = spawn("toad", args, { cwd, stdio: "inherit" });
    child.once("error", (err: NodeJS.ErrnoException) => {
      reject(err.code === "ENOENT"
        ? new Error("Toad is required for interactive chat. Install it with: uv tool install --python 3.14 batrachian-toad")
        : err);
    });
    child.once("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)));
  });
  process.exitCode = status;
}

/** Opens Google's sign-in in the Gemini harness Chrome and waits until Gemini is signed in. */
async function loginGemini(cmdOpts: { cdp?: string; timeout: string; emailFile?: string; passwordFile?: string; codeFile?: string }): Promise<void> {
  const backend = new GeminiBackend({ cdpUrl: cmdOpts.cdp });
  try {
    if (cmdOpts.emailFile || cmdOpts.passwordFile) {
      // Secrets come from files so they stay out of the command line and shell history.
      const read = (file?: string) => (file ? fs.readFileSync(file, "utf8").trim() : undefined);
      const email = read(cmdOpts.emailFile);
      const password = read(cmdOpts.passwordFile);
      if (!email || !password) throw new Error("--email-file and --password-file are both needed.");
      await backend.signInWithPassword({ email, password, code: read(cmdOpts.codeFile) });
      console.log(pc.green("Signed in to Gemini Web."));
      return;
    }
    await backend.openLoginWindow();
    console.log("Sign in to your Google account in the Chrome window. It is a separate Chrome profile used only by gemini-web.");
    if (await backend.waitForSignIn(Math.max(10, Number(cmdOpts.timeout) || 300) * 1000)) {
      console.log(pc.green("Signed in to Gemini Web. The Chrome window is minimized again."));
      return;
    }
    console.error(pc.red("Timed out waiting for the Google sign-in."));
    process.exitCode = 1;
  } finally {
    await backend.close();
  }
}

async function main(): Promise<void> {
  const argv = applyAccountArgs(process.argv);
  const program = new Command();
  program
    .name(cliName())
    .description(`chatrig: a coding agent on ${serviceName()} through your signed-in Chrome (CLI, T3 Code ACP provider, OpenAI proxy)`)
    .version("0.1.0")
    .option("-p, --print <prompt>", "Run one-shot prompt non-interactively and exit")
    .option("-m, --model <model>", `${serviceName()} model id`, getDefaultModelId())
    .option("--thinking <mode>", "Thinking mode: enabled | auto | disabled (Gemini: High | the account's setting | Low)", currentProvider() === "gemini" ? "auto" : "enabled")
    .option("--search", "Enable Qwen Web auto_search", false)
    .option(
      "--mode <mode>",
      "Permission mode: full-access | auto-accept-edits | approval-required | plan",
      DEFAULT_PERMISSION_MODE,
    )
    .option("-w, --cwd <dir>", "Working directory", process.cwd())
    .option("--cdp <url>", "Connect to an existing Chrome CDP URL (e.g. http://127.0.0.1:9222)")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("--account <name>", `${serviceName()} account to work in, each with its own Chrome profile (default: "default"); see \`${cliName()} accounts\``)
    .option("--no-account-failover", `Do not continue on another account when this one runs out of ${serviceName()} limits`)
    .option("--max-steps <n>", "Max tool-loop steps per turn", "40")
    .option("--mcp-config <file>", "MCP server list in ACP JSON format", envValue("CHATRIG_MCP_CONFIG"))
    .option("--web-mode <mode>", `Direct Qwen Web mode: ${Object.keys(WEB_MODES).join(" | ")}`)
    .option("--video-model <model>", `Video model: ${Object.keys(VIDEO_MODELS).join(" | ")}`)
    .option("--image-model <model>", `Image model: ${IMAGE_MODELS.map((model) => model.id).join(" | ")}`)
    .option("--resume <chatId>", `Continue an existing ${serviceName()} chat by id`)
    .option("--continue", `Continue the most recent ${serviceName()} chat`, false)
    .option("--project <projectId>", `Create new chats inside a project (Gemini: a notebook); see \`${cliName()} projects\``)
    .option("--output-format <format>", "One-shot output: text | json | stream-json", "text")
    .option("--sandbox <mode>", "Shell sandbox: off | workspace | workspace-offline");

  program
    .command("login")
    .description(`Open the dedicated Chrome profile on ${serviceName()} and wait for manual sign-in`)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--timeout <sec>", "Wait timeout in seconds", "300")
    .option("--email-file <file>", "Gemini: sign in with the Google email in this file (with --password-file)")
    .option("--password-file <file>", "Gemini: the Google password, in a file")
    .option("--code-file <file>", "Gemini: an authenticator code, in a file, when Google asks for one")
    .action(async (cmdOpts: { cdp?: string; timeout: string; emailFile?: string; passwordFile?: string; codeFile?: string }) => {
      if (currentProvider() === "gemini") {
        await loginGemini(cmdOpts);
        return;
      }
      const backend = new BrowserQwenBackend({ cdpUrl: cmdOpts.cdp, headless: false });
      try {
        const opened = await backend.openLoginWindow();
        console.log(pc.cyan(`Chrome CDP ready at ${opened.cdpUrl} (${opened.url})`));
        console.log(
          "Sign in to https://chat.qwen.ai manually in the Chrome window (including any verification prompt if shown).",
        );

        const timeoutMs = Math.max(10, Number(cmdOpts.timeout) || 300) * 1000;
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
          const status = await backend.checkAuthStatus({ createTabIfMissing: false });
          if (status.authenticated) {
            console.log(pc.green("Authenticated on chat.qwen.ai!"));
            const models = await backend.listModels(true);
            console.log(`\nCached ${models.length} models:\n${formatModelsTable(models)}`);
            return;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
        console.error(pc.red("Timed out waiting for chat.qwen.ai login."));
        process.exitCode = 1;
      } finally {
        await backend.close();
      }
    });

  program
    .command("status")
    .alias("doctor")
    .description(`Check Chrome binary, CDP broker, ${serviceName()} sign-in, and cached models`)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { cdp?: string }) => {
      const paths = getHarnessPaths();
      const diag = await getBrokerDiagnostics();
      let cached = readCachedModelsSync();
      let authLine = `run \`${cliName()} login\` to verify/sign in`;

      if (isMockBackendEnabled()) {
        authLine = pc.green("mock backend active");
      } else if (diag.alive || cmdOpts.cdp) {
        const backend = createBrowserBackend({ cdpUrl: cmdOpts.cdp });
        try {
          const auth = await backend.checkAuthStatus();
          if (auth.authenticated && !cached.fresh) {
            await backend.listModels(true).catch(() => {});
            cached = readCachedModelsSync();
          }
          authLine = auth.authenticated
            ? pc.green(auth.reason ? `usable (${auth.reason})` : "authenticated")
            : pc.yellow(`not authenticated (${auth.reason ?? "unknown"})`);
        } finally {
          await backend.close?.();
        }
      }

      console.log(pc.bold(`chatrig status (${serviceName()})`));
      console.log(`Account:        ${paths.account}${listAccounts().length > 1 ? `  (of ${listAccounts().join(", ")}; failover ${accountFailoverEnabled() ? "on" : "off"})` : ""}`);
      console.log(`Harness home:   ${paths.home}`);
      console.log(`Chrome profile: ${paths.chromeProfileDir}`);
      console.log(
        `Chrome binary:  ${diag.chromeExecutable ?? pc.red(diag.chromeError ?? "not found")}`,
      );
      console.log(
        `CDP broker:     ${diag.alive ? pc.green(`alive (${cmdOpts.cdp ?? diag.state?.cdpUrl})`) : pc.yellow("not running (will start on demand)")}`,
      );
      console.log(
        `Cached models:  ${cached.models.length} (${cached.fresh ? "fresh" : "fallback/stale"})`,
      );
      console.log(`Auth status:    ${authLine}`);
      // Gemini Web is driven through its page: check the parts the harness uses.
      if (currentProvider() === "gemini" && (diag.alive || cmdOpts.cdp)) {
        const backend = new GeminiBackend({ cdpUrl: cmdOpts.cdp });
        try {
          const checks = await backend.checkUi();
          const missing = checks.filter((c) => !c.ok).map((c) => c.name);
          console.log(`Web app:        ${missing.length ? pc.yellow(`missing: ${missing.join(", ")}`) : pc.green(`all ${checks.length} parts found`)}`);
        } catch (err) {
          console.log(`Web app:        ${pc.yellow(`not checked (${(err as Error).message})`)}`);
        } finally {
          await backend.close();
        }
      }

      console.log("");
      console.log(pc.bold("T3 Code Local ACP Provider Setup:"));
      console.log("  Settings -> Providers -> Add provider -> Show more -> Local ACP command");
      // dist/cli.js -> bin/chatrig (or bin/gemini-web), the launcher T3 should run.
      const launcher = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", cliName());
      console.log(`  Executable:   ${launcher}`);
      console.log(`  Arguments:    acp`);
      console.log(`  Display Name: ${serviceName()}`);
    });

  program
    .command("models")
    .description(`List available ${serviceName()} models`)
    .option("--refresh", `Force refresh models from ${serviceName()} via Chrome`, false)
    .option("--offline", "Only show cached/default models without launching Chrome", false)
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { refresh: boolean; offline: boolean; json: boolean; cdp?: string }) => {
      let models: QwenModelInfo[];
      if (cmdOpts.offline && !isMockBackendEnabled()) {
        models = readCachedModelsSync().models;
      } else {
        const backend = createBackend({ cdp: cmdOpts.cdp });
        try {
          models = await backend.listModels(cmdOpts.refresh);
        } finally {
          await backend.close?.();
        }
      }

      if (cmdOpts.json) {
        console.log(JSON.stringify(models, null, 2));
      } else {
        console.log(formatModelsTable(models));
      }
    });

  program
    .command("chats")
    .description(`List existing ${serviceName()} chats for --resume`)
    .option("--page <n>", "Page number", "1")
    .option("--limit <n>", "Max chats to show", "20")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { page: string; limit: string; json: boolean; cdp?: string }) => {
      const backend = createBackend({ cdp: cmdOpts.cdp });
      try {
        if (!backend.listChats) {
          throw new Error("This backend does not support listing chats.");
        }
        const chats = await backend.listChats({ page: Number(cmdOpts.page) || 1 });
        const limited = chats.slice(0, Math.max(1, Number(cmdOpts.limit) || 20));
        if (cmdOpts.json) {
          console.log(JSON.stringify(limited, null, 2));
        } else {
          console.log(formatChatsTable(limited));
        }
      } finally {
        await backend.close?.();
      }
    });

  program
    .command("accounts")
    .description(`List ${serviceName()} accounts: sign-in, Chrome and cached limits (add one with \`${cliName()} --account <name> login\`)`)
    .option("--json", "Output JSON", false)
    .action(async (cmdOpts: { json: boolean }) => {
      const signedIn = new Set(signedInAccounts());
      const rows = await Promise.all(listAccounts().map(async (account) => {
        const state = readSavedBrowserState(account);
        const chrome = Boolean(state && (await probeCdpEndpoint(state.cdpUrl, 800)));
        const cache = readLimitsCache(account);
        const shared = cache?.limits.pools.find((p) => p.total > 0);
        return {
          account,
          current: account === currentAccount(),
          signedIn: signedIn.has(account),
          chrome,
          plan: cache?.limits.plan?.name,
          sharedPoolLeft: shared ? Math.round((shared.balance / shared.total) * 100) : undefined,
          limitsAt: cache ? new Date(cache.fetchedAt).toISOString() : undefined,
        };
      }));
      if (cmdOpts.json) {
        console.log(JSON.stringify({ failover: accountFailoverEnabled(), accounts: rows }, null, 2));
        return;
      }
      const w = Math.max(8, ...rows.map((r) => r.account.length));
      const planW = Math.max(10, ...rows.map((r) => (r.plan ?? "-").length));
      // Gemini's first pool is the 5-hour window; Qwen's is the shared model pool.
      const poolTitle = currentProvider() === "gemini" ? "5-HOUR WINDOW" : "SHARED POOL";
      console.log(`  ${"ACCOUNT".padEnd(w)}  SIGNED IN  CHROME   ${"PLAN".padEnd(planW)}  ${poolTitle}`);
      for (const r of rows) {
        console.log([
          r.account.padEnd(w),
          (r.signedIn ? "yes" : "no").padEnd(9),
          (r.chrome ? "running" : "-").padEnd(7),
          (r.plan ?? "-").padEnd(planW),
          r.sharedPoolLeft === undefined ? "-" : `${r.sharedPoolLeft}% left`,
        ].join("  ").replace(/^/, r.current ? "* " : "  "));
      }
      console.log("");
      console.log(`Account failover: ${accountFailoverEnabled() ? "on" : "off"} (CHATRIG_ACCOUNT_FAILOVER, --no-account-failover)`);
      console.log(pc.dim(`Add an account: ${cliName()} --account <name> login`));
    });

  program
    .command("limits")
    .description(`Show ${serviceName()} plan and usage limits`)
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { json: boolean; cdp?: string }) => {
      const backend = createBackend({ cdp: cmdOpts.cdp });
      try {
        if (!backend.getUsageLimits) throw new Error(`This backend cannot read ${serviceName()} limits.`);
        const limits = await backend.getUsageLimits();
        console.log(cmdOpts.json ? JSON.stringify(limits, null, 2) : formatLimits(limits));
      } finally {
        await backend.close?.();
      }
    });

  program
    .command("usage")
    .description(`Show ${serviceName()} request and token statistics, plan cost per request and credit history`)
    .option("--days <n>", "Days to summarize", "7")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { days: string; json: boolean; cdp?: string }) => {
      const backend = createBackend({ cdp: cmdOpts.cdp });
      try {
        const days = Math.min(365, Math.max(1, Number(cmdOpts.days) || 7));
        const records = backend.readUsage?.(Date.now() - days * 86_400_000) ?? [];
        const billing = await backend.getBilling?.().catch((err: Error) => ({ creditHistory: [], errors: [err.message] }));
        console.log(cmdOpts.json
          ? JSON.stringify({ days, records, billing }, null, 2)
          : formatUsageReport({ records: backend.readUsage?.() ?? [], days, billing }));
      } finally {
        await backend.close?.();
      }
    });

  program
    .command("projects")
    .description(currentProvider() === "gemini" ? "List Gemini notebooks for --project" : "List chat.qwen.ai projects for --project")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { json: boolean; cdp?: string }) => {
      const backend = createBackend({ cdp: cmdOpts.cdp });
      try {
        const projects = await listProjects(backend);
        if (cmdOpts.json) {
          console.log(JSON.stringify(projects, null, 2));
        } else if (projects.length === 0) {
          console.log(`No projects on ${serviceName()}.`);
        } else {
          for (const project of projects) {
            const instruction = project.instruction.replace(/\s+/g, " ").slice(0, 60);
            console.log(`${project.id}  ${project.name}${instruction ? `  — ${instruction}` : ""}`);
          }
        }
      } finally {
        await backend.close?.();
      }
    });

  program
    .command("run <prompt...>")
    .description("Run a one-shot coding agent prompt")
    .option("-m, --model <model>", `${serviceName()} model id`)
    .option("--thinking <mode>", "Thinking mode: enabled | auto | disabled")
    .option("--search", "Enable Qwen Web auto_search")
    .option("--mode <mode>", "Permission mode")
    .option("-w, --cwd <dir>", "Working directory")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Headless Chrome")
    .option("--max-steps <n>", "Max tool-loop steps")
    .option("--resume <chatId>", `Continue an existing ${serviceName()} chat by id`)
    .option("--continue", `Continue the most recent ${serviceName()} chat`, false)
    .option("--project <projectId>", "Create new chats inside a project (Gemini: a notebook)")
    .option("--output-format <format>", "Output: text | json | stream-json")
    .action(async (promptParts: string[], cmdOpts) => {
      const rootOpts = program.opts();
      const cwd = cmdOpts.cwd ?? rootOpts.cwd;
      const backend = createBackend({
        cdp: cmdOpts.cdp ?? rootOpts.cdp,
        headless: cmdOpts.headless ?? rootOpts.headless,
      });
      const mcp = new McpTools();
      try {
        const session = new AgentSession({
          cwd,
          backend,
          model: cmdOpts.model ?? rootOpts.model,
          thinking: parseThinking(cmdOpts.thinking ?? rootOpts.thinking),
          autoSearch: Boolean(cmdOpts.search ?? rootOpts.search),
          mode: parseMode(cmdOpts.mode ?? rootOpts.mode),
          maxSteps: Number(cmdOpts.maxSteps ?? rootOpts.maxSteps) || 40,
          webMode: rootOpts.webMode && parseWebMode(rootOpts.webMode),
          videoModel: rootOpts.videoModel && parseVideoModel(rootOpts.videoModel),
          imageModel: rootOpts.imageModel,
          projectId: cmdOpts.project ?? rootOpts.project,
          sandbox: rootOpts.sandbox ? parseSandboxMode(rootOpts.sandbox) : undefined,
          jobsDir: path.join(getHarnessPaths().home, "jobs"),
          accounts: createAccountPool(backend, cmdOpts.headless ?? rootOpts.headless),
          tools: await mcp.discover(readMcpConfig(rootOpts.mcpConfig), cwd),
        });
        const resumeTarget = await resolveResumeTarget(backend, {
          resume: cmdOpts.resume ?? rootOpts.resume,
          continueLatest: Boolean(cmdOpts.continue ?? rootOpts.continue),
        });
        if (resumeTarget) {
          await attachAndReport(session, resumeTarget, rootOpts.webMode ? session.webMode : undefined);
        }
        await runSingleTurnCli(session, promptParts.join(" "), parseOutputFormat(cmdOpts.outputFormat ?? rootOpts.outputFormat));
      } finally {
        await mcp.close();
        await backend.close?.();
      }
    });

  program
    .command("chat")
    .description(`Open the ${serviceName()} ACP agent in the Toad terminal UI`)
    .option("--resume <chatId>", `Continue an existing ${serviceName()} chat by id`)
    .option("--continue", `Continue the most recent ${serviceName()} chat`)
    .action(async (cmdOpts: { resume?: string; continue?: boolean }) => {
      const root = program.opts();
      await openToad({
        ...root,
        cwd: root.cwd,
        resume: cmdOpts.resume ?? root.resume,
        continueLatest: cmdOpts.continue ?? root.continue,
      });
    });

  program
    .command("acp")
    .description("Run Agent Client Protocol (ACP) stdio server for T3 Code")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("-m, --model <model>", `Default ${serviceName()} model`)
    .action(async (cmdOpts: { cdp?: string; headless: boolean; model?: string }) => {
      const rootOpts = program.opts();
      await runAcpServer({
        cdpUrl: cmdOpts.cdp ?? rootOpts.cdp,
        headless: cmdOpts.headless || Boolean(rootOpts.headless),
        defaultModel: cmdOpts.model ?? rootOpts.model,
        mode: parseMode(rootOpts.mode),
        thinking: parseThinking(rootOpts.thinking),
        autoSearch: Boolean(rootOpts.search),
        maxSteps: Number(rootOpts.maxSteps) || 40,
        resume: rootOpts.resume,
        continueLatest: Boolean(rootOpts.continue),
        mcpServers: readMcpConfig(rootOpts.mcpConfig),
        webMode: rootOpts.webMode && parseWebMode(rootOpts.webMode),
        videoModel: rootOpts.videoModel && parseVideoModel(rootOpts.videoModel),
        imageModel: rootOpts.imageModel,
        projectId: rootOpts.project,
        sandbox: rootOpts.sandbox ? parseSandboxMode(rootOpts.sandbox) : undefined,
      });
    });

  program
    .command("quota-server")
    .description(`Helper daemon: serves ${serviceName()} limits to T3 Code and closes the harness Chrome when idle (started automatically)`)
    .option("--port <port>", "TCP port", String(quotaPort()))
    .action(async (cmdOpts: { port: string }) => {
      const port = Number(cmdOpts.port);
      const { url } = await startQuotaServer({ port: Number.isInteger(port) ? port : quotaPort(), reapIdleBrowser: true });
      console.log(`${serviceName()} quota source for T3 Code: ${url}?instance=${cliName().replace("-", "_")}`);
    });

  program
    .command("serve")
    .description("Start local OpenAI-compatible HTTP proxy on 127.0.0.1")
    .option("--port <port>", "TCP port", "8787")
    .option("--host <host>", "Bind address", "127.0.0.1")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("-m, --model <model>", "Default model")
    .action(
      async (cmdOpts: {
        port: string;
        host: string;
        cdp?: string;
        headless: boolean;
        model?: string;
      }) => {
        const backend = createBackend({
          cdp: cmdOpts.cdp,
          headless: cmdOpts.headless,
        });
        const server = new OpenAiProxyServer({
          backend,
          host: cmdOpts.host,
          port: Number(cmdOpts.port) || 8787,
          defaultModel: cmdOpts.model,
        });
        const info = await server.start();
        console.log(pc.green(`OpenAI-compatible proxy listening at ${info.baseUrl}`));
        console.log(
          pc.dim(
            `Client example: export OPENAI_BASE_URL=${info.baseUrl} OPENAI_API_KEY=${cliName()} OPENAI_MODEL=${cmdOpts.model ?? getDefaultModelId()}`,
          ),
        );

        const shutdown = async () => {
          await server.stop();
          await backend.close?.();
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
      },
    );

  program.action(async (opts) => {
    if (typeof opts.print === "string" && opts.print.trim()) {
      const backend = createBackend({ cdp: opts.cdp, headless: opts.headless });
      const mcp = new McpTools();
      try {
        const session = new AgentSession({
          cwd: opts.cwd,
          backend,
          model: opts.model,
          thinking: parseThinking(opts.thinking),
          autoSearch: Boolean(opts.search),
          mode: parseMode(opts.mode),
          maxSteps: Number(opts.maxSteps) || 40,
          webMode: opts.webMode && parseWebMode(opts.webMode),
          videoModel: opts.videoModel && parseVideoModel(opts.videoModel),
          imageModel: opts.imageModel,
          projectId: opts.project,
          sandbox: opts.sandbox ? parseSandboxMode(opts.sandbox) : undefined,
          jobsDir: path.join(getHarnessPaths().home, "jobs"),
          accounts: createAccountPool(backend, opts.headless),
          tools: await mcp.discover(readMcpConfig(opts.mcpConfig), opts.cwd),
        });
        const resumeTarget = await resolveResumeTarget(backend, {
          resume: opts.resume,
          continueLatest: Boolean(opts.continue),
        });
        if (resumeTarget) {
          await attachAndReport(session, resumeTarget, opts.webMode ? session.webMode : undefined);
        }
        await runSingleTurnCli(session, opts.print, parseOutputFormat(opts.outputFormat));
      } finally {
        await mcp.close();
        await backend.close?.();
      }
      return;
    }

    await openToad({ ...opts, cwd: opts.cwd, continueLatest: opts.continue });
  });

  await program.parseAsync(argv);
}

main().catch((err) => {
  process.stderr.write(`${pc.red(`Fatal error: ${(err as Error).message}`)}\n`);
  process.exit(1);
});
