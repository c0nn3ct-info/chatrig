#!/usr/bin/env node
import { startQuotaServer } from "./qwen/quota-server.js";
import { quotaPort } from "./browser/daemon.js";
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
  defaultModelFor,
  inService,
  SERVICES,
  serviceOfChat,
  serviceOfModel,
  type HarnessProvider,
  DEFAULT_ACCOUNT,
  DEFAULT_PERMISSION_MODE,
  envValue,
  getDefaultModelId,
  listAccounts,
  setEnv,
  validateAccountName,
  getCdpUrlOverride,
  getHarnessPaths,
  isHeadlessMode,
  isMockBackendEnabled,
  showsWindow,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
  normalizePermissionMode,
} from "./config.js";
import { AuthRequiredError, VerificationRequiredError } from "./errors.js";
import { OpenAiProxyServer } from "./openai/server.js";
import { BrowserQwenBackend, readCachedModelsSync } from "./qwen/browser-backend.js";
import { cliCommand, cliName, createBrowserBackend, serviceName } from "./backends.js";
import { ChatGptBackend } from "./chatgpt/backend.js";
import { ClaudeBackend } from "./claude/backend.js";
import { GeminiBackend } from "./gemini/backend.js";
import { IMAGE_MODELS, MockQwenBackend, type QwenBackend, type QwenChatSummary } from "./qwen/protocol.js";
import { VIDEO_MODELS, WEB_MODES, parseVideoModel, parseWebMode, type WebMode } from "./qwen/web-modes.js";
import { listProjects } from "./qwen/workspace-api.js";
import { formatLimits, readLimitsCache } from "./qwen/limits.js";
import { AccountPool, accountFailoverEnabled, signedInAccounts, signedInAccountsOf, startingModel } from "./qwen/accounts.js";
import { getBrokerDiagnostics, probeCdpEndpoint, readSavedBrowserState, stopWindowedBrowser } from "./browser/broker.js";
import { formatUsageReport } from "./qwen/usage-ledger.js";
import { expandUserCommand } from "./agent/extensions.js";
import { parseSandboxMode } from "./agent/sandbox.js";

function createBackend(opts?: { service?: HarnessProvider; cdp?: string; headless?: boolean }): QwenBackend {
  if (isMockBackendEnabled()) {
    return new MockQwenBackend();
  }
  return createBrowserBackend({
    service: opts?.service,
    cdpUrl: opts?.cdp,
    // Without --headless, CHATRIG_HEADLESS decides.
    headless: opts?.headless || undefined,
  });
}

/** The other accounts and another service a session may continue on, or call tools and sub-agents on. */
function createAccountPool(backend: QwenBackend, headless?: boolean): AccountPool {
  return new AccountPool(backend, backend.kind === "browser"
    ? { create: (account, service) => createBrowserBackend({ service, account, headless }) }
    : {});
}

/** A web chat named on the command line: qwen, gemini, chatgpt or claude ("Qwen Web", "gemini-web", "openai" and "anthropic" work too). */
function parseService(raw: string): HarnessProvider {
  const v = raw.trim().toLowerCase().replace(/[-_ ]?web$/, "");
  if (v === "qwen" || v === "gemini" || v === "chatgpt" || v === "claude") return v;
  if (v === "openai" || v === "gpt") return "chatgpt";
  if (v === "anthropic" || v === "claude.ai") return "claude";
  throw new Error(`Unknown web chat "${raw}": qwen, gemini, chatgpt or claude.`);
}

/** The services a listing covers: the one named, else those with a signed-in account (Qwen Web when none is). */
function servicesFor(raw?: string): HarnessProvider[] {
  if (raw) return [parseService(raw)];
  const signed = SERVICES.filter((service) => signedInAccountsOf(service).length > 0);
  return signed.length ? signed : ["qwen"];
}

/**
 * Runs a listing for each service in its own scope and prints it under the service's name when there are several.
 * With `json`, one service gives its value as it is and several give `{ qwen, gemini, chatgpt }`.
 */
async function eachService<T>(services: HarnessProvider[], json: boolean, run: (service: HarnessProvider) => Promise<T>, print: (value: T, service: HarnessProvider) => void): Promise<void> {
  const values: Partial<Record<HarnessProvider, T>> = {};
  for (const [i, service] of services.entries()) {
    try {
      const value = await inService(service, () => run(service));
      values[service] = value;
      if (json) continue;
      if (services.length > 1) console.log(`${i ? "\n" : ""}${pc.bold(serviceName(service))}`);
      print(value, service);
    } catch (err) {
      if (services.length === 1) throw err;
      console.error(pc.yellow(`${serviceName(service)}: ${(err as Error).message}`));
    }
  }
  if (json) console.log(JSON.stringify(services.length === 1 ? values[services[0]] : values, null, 2));
}

/**
 * The model a one-shot run starts on: the one asked for, else the default; a resumed chat runs on its own service,
 * and with only another service signed in, that one's default.
 */
function runModel(requested: string | undefined, resume?: string): string {
  if (requested) return requested;
  const preferred = getDefaultModelId();
  if (resume) {
    const service = serviceOfChat(resume);
    return serviceOfModel(preferred) === service ? preferred : defaultModelFor(service);
  }
  return startingModel(preferred);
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
      throw new Error("--provider is gone: chatrig works with Qwen Web, Gemini Web, ChatGPT and Claude together and takes the service from the model (-m gemini-4-hydrogen, -m gpt-6.2, -m claude-sonnet-5-5). Leave the flag out.");
    }
    if (arg === "--no-account-failover") {
      setEnv("CHATRIG_ACCOUNT_FAILOVER", "0");
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** A service's chat models; Qwen Web's list also names its image and video models. */
function formatModelsTable(models: QwenModelInfo[], service: HarnessProvider = "qwen"): string {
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
  if (service !== "qwen") return lines.join("\n");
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
      throw new Error(`No existing chats found on ${serviceName(backend.provider ?? "qwen")}.`);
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

/** A thinking setting, or undefined to let the service's default apply. */
function parseThinking(raw?: string): ThinkingSetting | undefined {
  if (!raw) return undefined;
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
  session.contextWindow = inService(session.service, () => readCachedModelsSync()).models.find((m) => m.id === session.model)?.contextWindow;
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

/**
 * After a sign-in in a window. A web chat whose Chrome runs headless gets that
 * Chrome stopped, so the next request starts it without a window instead of
 * reusing the sign-in window; the others keep it minimized. Returns the line
 * that says which.
 */
async function afterSignInWindow(cdp?: string): Promise<string> {
  const headless = !cdp && !getCdpUrlOverride() && !showsWindow() && isHeadlessMode();
  if (headless && (await stopWindowedBrowser())) return "Chrome is closed; the next request starts it without a window.";
  return "The Chrome window is minimized again.";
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
      // The code file is read when Google asks for it, so a code written there during the sign-in is still valid.
      await backend.signInWithPassword({ email, password, code: cmdOpts.codeFile ? () => read(cmdOpts.codeFile) : undefined });
      console.log(pc.green("Signed in to Gemini Web."));
      return;
    }
    await backend.openLoginWindow();
    console.log("Sign in to your Google account in the Chrome window. It is a separate Chrome profile used only for Gemini Web.");
    if (await backend.waitForSignIn(Math.max(10, Number(cmdOpts.timeout) || 300) * 1000)) {
      await backend.close();
      console.log(pc.green(`Signed in to Gemini Web. ${await afterSignInWindow(cmdOpts.cdp)}`));
      return;
    }
    console.error(pc.red("Timed out waiting for the Google sign-in."));
    process.exitCode = 1;
  } finally {
    await backend.close();
  }
}

/** Opens ChatGPT's sign-in in the ChatGPT harness Chrome and waits until it is signed in. */
async function loginChatGpt(cmdOpts: { cdp?: string; timeout: string }): Promise<void> {
  const backend = new ChatGptBackend({ cdpUrl: cmdOpts.cdp, headless: false });
  try {
    await backend.openLoginWindow();
    console.log("Sign in to ChatGPT in the Chrome window. It is a separate Chrome profile used only for ChatGPT.");
    if (await backend.waitForSignIn(Math.max(10, Number(cmdOpts.timeout) || 300) * 1000)) {
      const limits = await backend.getUsageLimits().catch(() => undefined);
      await backend.close();
      console.log(pc.green(`Signed in to ChatGPT${limits?.plan ? ` (${limits.plan.name} plan)` : ""}. ${await afterSignInWindow(cmdOpts.cdp)}`));
      return;
    }
    console.error(pc.red("Timed out waiting for the ChatGPT sign-in."));
    process.exitCode = 1;
  } finally {
    await backend.close();
  }
}

/** Opens Claude's sign-in in the Claude harness Chrome and waits until it is signed in. */
async function loginClaude(cmdOpts: { cdp?: string; timeout: string }): Promise<void> {
  const backend = new ClaudeBackend({ cdpUrl: cmdOpts.cdp, headless: false });
  try {
    await backend.openLoginWindow();
    console.log("Sign in to Claude in the Chrome window. It is a separate Chrome profile used only for Claude.");
    if (await backend.waitForSignIn(Math.max(10, Number(cmdOpts.timeout) || 300) * 1000)) {
      const limits = await backend.getUsageLimits().catch(() => undefined);
      await backend.close();
      console.log(pc.green(`Signed in to Claude${limits?.plan ? ` (${limits.plan.name} plan)` : ""}. ${await afterSignInWindow(cmdOpts.cdp)}`));
      return;
    }
    console.error(pc.red("Timed out waiting for the Claude sign-in."));
    process.exitCode = 1;
  } finally {
    await backend.close();
  }
}

/** Opens chat.qwen.ai in the harness Chrome and waits until the session is signed in. */
async function loginQwen(cmdOpts: { cdp?: string; timeout: string }): Promise<void> {
  const backend = new BrowserQwenBackend({ cdpUrl: cmdOpts.cdp, headless: false });
  try {
    const opened = await backend.openLoginWindow();
    console.log(pc.cyan(`Chrome CDP ready at ${opened.cdpUrl} (${opened.url})`));
    console.log("Sign in to https://chat.qwen.ai manually in the Chrome window (including any verification prompt if shown).");
    const deadline = Date.now() + Math.max(10, Number(cmdOpts.timeout) || 300) * 1000;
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
}

async function main(): Promise<void> {
  const argv = applyAccountArgs(process.argv);
  const program = new Command();
  program
    .name(cliName())
    .description("chatrig: a coding agent on Qwen Web, Gemini Web, ChatGPT and Claude through your signed-in Chrome (CLI, T3 Code ACP provider, OpenAI proxy)")
    .version("0.2.1")
    .option("-p, --print <prompt>", "Run one-shot prompt non-interactively and exit")
    .option("-m, --model <model>", `Model id of any web chat; it picks the service (default ${getDefaultModelId()}; see \`chatrig models\`)`)
    .option("--thinking <mode>", "Thinking mode: enabled | auto | disabled (Gemini: High | the account's setting | Low; ChatGPT: High | Medium | Instant; Claude: High | Medium | Low; default enabled on Qwen Web, auto on the others)")
    .option("--search", "Enable Qwen Web auto_search", false)
    .option(
      "--mode <mode>",
      "Permission mode: full-access | auto-accept-edits | approval-required | plan",
      DEFAULT_PERMISSION_MODE,
    )
    .option("-w, --cwd <dir>", "Working directory", process.cwd())
    .option("--cdp <url>", "Connect to an existing Chrome CDP URL (e.g. http://127.0.0.1:9222)")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("--account <name>", `Account to work in, each with its own Chrome profiles (default: "default"); see \`${cliCommand("accounts")}\``)
    .option("--no-account-failover", "Do not continue on another account or the other web chat when this one runs out of limits")
    .option("--max-steps <n>", "Max tool-loop steps per turn", "40")
    .option("--mcp-config <file>", "MCP server list in ACP JSON format", envValue("CHATRIG_MCP_CONFIG"))
    .option("--web-mode <mode>", `Direct Qwen Web mode: ${Object.keys(WEB_MODES).join(" | ")}`)
    .option("--video-model <model>", `Video model: ${Object.keys(VIDEO_MODELS).join(" | ")}`)
    .option("--image-model <model>", `Image model: ${IMAGE_MODELS.map((model) => model.id).join(" | ")}`)
    .option("--resume <chatId>", "Continue an existing web chat by id (its service follows from the id)")
    .option("--continue", "Continue the most recent chat on the model's web chat", false)
    .option("--project <projectId>", `Create new chats inside a project (Gemini: a notebook; ChatGPT: g-p-...; Claude: a project UUID); see \`${cliCommand("projects")}\``)
    .option("--output-format <format>", "One-shot output: text | json | stream-json", "text")
    .option("--sandbox <mode>", "Shell sandbox: off | workspace | workspace-offline")
    .addHelpText(
      "after",
      `\nInteractive use: add \`${cliCommand("acp")}\` as an agent in an ACP client such as T3 Code, Zed, JetBrains IDEs or Neovim.\nOne prompt from the shell: ${cliCommand('-p "<prompt>"')} (add --continue to keep the conversation going).`,
    );

  program
    .command("login [service]")
    .description("Open chatrig's Chrome on Qwen Web, Gemini Web, ChatGPT and Claude in turn, and wait for you to sign in (name one to sign in to it alone)")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--timeout <sec>", "Wait timeout in seconds, per web chat", "300")
    .option("--email-file <file>", "Gemini: sign in with the Google email in this file (with --password-file)")
    .option("--password-file <file>", "Gemini: the Google password, in a file")
    .option("--code-file <file>", "Gemini: an authenticator code, in a file, when Google asks for one")
    .action(async (service: string | undefined, cmdOpts: { cdp?: string; timeout: string; emailFile?: string; passwordFile?: string; codeFile?: string }) => {
      // Credential files are Google's: with them, only Gemini Web.
      const services: HarnessProvider[] = service ? [parseService(service)] : cmdOpts.emailFile || cmdOpts.passwordFile ? ["gemini"] : [...SERVICES];
      for (const one of services) {
        if (services.length > 1) console.log(pc.bold(`\n${serviceName(one)}`));
        await inService(one, () =>
          one === "gemini"
            ? loginGemini(cmdOpts)
            : one === "chatgpt"
              ? loginChatGpt(cmdOpts)
              : one === "claude"
                ? loginClaude(cmdOpts)
                : loginQwen(cmdOpts),
        );
      }
    });

  program
    .command("status")
    .alias("doctor")
    .description("Check Chrome, the sign-in and the cached models of Qwen Web, Gemini Web, ChatGPT and Claude")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { cdp?: string }) => {
      for (const [i, service] of SERVICES.entries()) {
        await inService(service, async () => {
          const paths = getHarnessPaths();
          const diag = await getBrokerDiagnostics();
          let cached = readCachedModelsSync();
          let authLine = `run \`${cliCommand(`login ${service}`)}\` to sign in`;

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

          console.log(pc.bold(`${i ? "\n" : ""}${serviceName()}`));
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
          // Gemini Web, ChatGPT and Claude are driven through their pages: check the parts the harness uses.
          if (currentProvider() !== "qwen" && (diag.alive || cmdOpts.cdp)) {
            const backend = currentProvider() === "gemini"
              ? new GeminiBackend({ cdpUrl: cmdOpts.cdp })
              : currentProvider() === "claude"
                ? new ClaudeBackend({ cdpUrl: cmdOpts.cdp })
                : new ChatGptBackend({ cdpUrl: cmdOpts.cdp });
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
        });
      }
      console.log("");
      console.log(pc.bold("T3 Code Local ACP Provider Setup:"));
      console.log("  Settings -> Providers -> Add provider -> Show more -> Local ACP command");
      // dist/cli.js -> bin/chatrig, the launcher T3 should run; one provider serves every web chat.
      const launcher = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", cliName());
      console.log(`  Executable:   ${launcher}`);
      console.log(`  Arguments:    acp`);
      console.log(`  Display Name: chatrig`);
    });

  program
    .command("models")
    .description("List the models of Qwen Web, Gemini Web, ChatGPT and Claude; a model picks the web chat it runs on")
    .option("--refresh", "Reload the lists from the web chats through Chrome", false)
    .option("--offline", "Only show cached/default models without launching Chrome", false)
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { refresh: boolean; offline: boolean; json: boolean; cdp?: string }) => {
      // Without --refresh the lists come from the caches, so no Chrome starts.
      const list = async (service: HarnessProvider): Promise<QwenModelInfo[]> => {
        if (isMockBackendEnabled() || (cmdOpts.refresh && !cmdOpts.offline)) {
          const backend = createBackend({ service, cdp: cmdOpts.cdp });
          try {
            return await backend.listModels(cmdOpts.refresh);
          } finally {
            await backend.close?.();
          }
        }
        return readCachedModelsSync().models;
      };
      await eachService(isMockBackendEnabled() ? ["qwen"] : [...SERVICES], cmdOpts.json, list, (models, service) => console.log(formatModelsTable(models, service)));
    });
  program
    .command("chats [service]")
    .description("List the web chats for --resume (every signed-in web chat, or the one named)")
    .option("--page <n>", "Page number", "1")
    .option("--limit <n>", "Max chats to show", "20")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { page: string; limit: string; json: boolean; cdp?: string }) => {
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, cdp: cmdOpts.cdp });
        try {
          if (!backend.listChats) throw new Error("This backend does not support listing chats.");
          const chats = await backend.listChats({ page: Number(cmdOpts.page) || 1 });
          return chats.slice(0, Math.max(1, Number(cmdOpts.limit) || 20));
        } finally {
          await backend.close?.();
        }
      }, (chats) => console.log(formatChatsTable(chats)));
    });
  program
    .command("accounts")
    .description(`List accounts on Qwen Web, Gemini Web, ChatGPT and Claude: sign-in, Chrome and cached limits (add one with \`${cliCommand("--account <name> login")}\`)`)
    .option("--json", "Output JSON", false)
    .action(async (cmdOpts: { json: boolean }) => {
      const rowsOf = async () => {
        const signedIn = new Set(signedInAccounts());
        return Promise.all(listAccounts().map(async (account) => {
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
      };
      const print = (rows: Awaited<ReturnType<typeof rowsOf>>) => {
        const w = Math.max(8, ...rows.map((r) => r.account.length));
        const planW = Math.max(10, ...rows.map((r) => (r.plan ?? "-").length));
        // Gemini's, ChatGPT's and Claude's first pool is the 5-hour window; Qwen's is the shared model pool.
        const poolTitle = currentProvider() === "qwen" ? "SHARED POOL" : "5-HOUR WINDOW";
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
      };
      const values: Record<string, unknown> = {};
      for (const [i, service] of SERVICES.entries()) {
        const rows = await inService(service, rowsOf);
        values[service] = rows;
        if (cmdOpts.json) continue;
        console.log(pc.bold(`${i ? "\n" : ""}${serviceName(service)}`));
        inService(service, () => print(rows));
      }
      if (cmdOpts.json) {
        console.log(JSON.stringify({ failover: accountFailoverEnabled(), ...values }, null, 2));
        return;
      }
      console.log("");
      console.log(`Failover to another account or web chat: ${accountFailoverEnabled() ? "on" : "off"} (CHATRIG_ACCOUNT_FAILOVER, --no-account-failover)`);
      console.log(pc.dim(`Add an account: ${cliCommand("--account <name> login")}`));
    });
  program
    .command("limits [service]")
    .description("Show the plan and usage limits (every signed-in web chat, or the one named)")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { json: boolean; cdp?: string }) => {
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, cdp: cmdOpts.cdp });
        try {
          if (!backend.getUsageLimits) throw new Error(`This backend cannot read ${serviceName(one)} limits.`);
          return await backend.getUsageLimits();
        } finally {
          await backend.close?.();
        }
      }, (limits) => console.log(formatLimits(limits)));
    });
  program
    .command("usage [service]")
    .description("Show request and token statistics, plan cost per request and credit history (every signed-in web chat, or the one named)")
    .option("--days <n>", "Days to summarize", "7")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { days: string; json: boolean; cdp?: string }) => {
      const days = Math.min(365, Math.max(1, Number(cmdOpts.days) || 7));
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, cdp: cmdOpts.cdp });
        try {
          const records = backend.readUsage?.(Date.now() - days * 86_400_000) ?? [];
          const billing = await backend.getBilling?.().catch((err: Error) => ({ creditHistory: [], errors: [err.message] }));
          return { days, records, all: backend.readUsage?.() ?? [], billing };
        } finally {
          await backend.close?.();
        }
      }, ({ all, billing }) => console.log(formatUsageReport({ records: all, days, billing })));
    });
  program
    .command("projects [service]")
    .description("List Qwen Web projects, Gemini notebooks, ChatGPT projects and Claude projects for --project (every web chat, or the one named)")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { json: boolean; cdp?: string }) => {
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, cdp: cmdOpts.cdp });
        try {
          return await listProjects(backend);
        } finally {
          await backend.close?.();
        }
      }, (projects) => {
        if (projects.length === 0) console.log("No projects.");
        for (const project of projects) {
          const instruction = project.instruction.replace(/\s+/g, " ").slice(0, 60);
          console.log(`${project.id}  ${project.name}${instruction ? `  — ${instruction}` : ""}`);
        }
      });
    });
  program
    .command("run <prompt...>")
    .description("Run a one-shot coding agent prompt")
    .option("-m, --model <model>", "Model id of either web chat; it picks the service")
    .option("--thinking <mode>", "Thinking mode: enabled | auto | disabled")
    .option("--search", "Enable Qwen Web auto_search")
    .option("--mode <mode>", "Permission mode")
    .option("-w, --cwd <dir>", "Working directory")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Headless Chrome")
    .option("--max-steps <n>", "Max tool-loop steps")
    .option("--resume <chatId>", "Continue an existing web chat by id")
    .option("--continue", "Continue the most recent chat on the model's web chat", false)
    .option("--project <projectId>", "Create new chats inside a project (Gemini: a notebook; ChatGPT/Claude: a project)")
    .option("--output-format <format>", "Output: text | json | stream-json")
    .action(async (promptParts: string[], cmdOpts) => {
      const rootOpts = program.opts();
      const cwd = cmdOpts.cwd ?? rootOpts.cwd;
      const model = runModel(cmdOpts.model ?? rootOpts.model, cmdOpts.resume ?? rootOpts.resume);
      const backend = createBackend({
        service: serviceOfModel(model),
        cdp: cmdOpts.cdp ?? rootOpts.cdp,
        headless: cmdOpts.headless ?? rootOpts.headless,
      });
      const mcp = new McpTools();
      try {
        const session = new AgentSession({
          cwd,
          backend,
          model,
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
    .command("acp")
    .description("Run Agent Client Protocol (ACP) stdio server for T3 Code")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("-m, --model <model>", "Model new sessions start on, of either web chat")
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
    .description("Helper daemon of one web chat (CHATRIG_PROVIDER): serves its limits to T3 Code and closes its Chrome when idle (started automatically)")
    .option("--port <port>", "TCP port", String(quotaPort()))
    .action(async (cmdOpts: { port: string }) => {
      const port = Number(cmdOpts.port);
      const { url } = await startQuotaServer({ port: Number.isInteger(port) ? port : quotaPort(), reapIdleBrowser: true });
      console.log(`${serviceName()} quota source for T3 Code: ${url}?instance=chatrig`);
    });

  program
    .command("serve")
    .description("Start local OpenAI-compatible HTTP proxy on 127.0.0.1")
    .option("--port <port>", "TCP port", "8787")
    .option("--host <host>", "Bind address", "127.0.0.1")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("-m, --model <model>", "Default model")
    .option("--keep-chats", "Keep Qwen Web's chats of the requests (Qwen Web has no temporary chats; they are deleted otherwise)", false)
    .action(
      async (cmdOpts: {
        port: string;
        host: string;
        cdp?: string;
        headless: boolean;
        model?: string;
        keepChats: boolean;
      }) => {
        // `-m` before or after `serve` (the root command has an option of the same name).
        const model = runModel(cmdOpts.model ?? program.opts().model);
        const backend = createBackend({
          service: serviceOfModel(model),
          cdp: cmdOpts.cdp,
          headless: cmdOpts.headless,
        });
        // A request's model picks the web chat; the other one's backend starts on first use.
        const pool = createAccountPool(backend, cmdOpts.headless);
        const server = new OpenAiProxyServer({
          backend,
          backendFor: (service) => (pool.canCreate ? pool.get(currentAccount(), service) : undefined),
          host: cmdOpts.host,
          port: Number(cmdOpts.port) || 8787,
          defaultModel: model,
          keepChats: cmdOpts.keepChats,
        });
        const info = await server.start();
        console.log(pc.green(`OpenAI-compatible proxy listening at ${info.baseUrl}`));
        console.log(
          pc.dim(
            `Client example: export OPENAI_BASE_URL=${info.baseUrl} OPENAI_API_KEY=chatrig OPENAI_MODEL=${model}`,
          ),
        );

        const shutdown = async () => {
          await server.stop();
          await pool.close();
          await backend.close?.();
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
      },
    );

  program.action(async (opts) => {
    if (typeof opts.print === "string" && opts.print.trim()) {
      const model = runModel(opts.model, opts.resume);
      const backend = createBackend({ service: serviceOfModel(model), cdp: opts.cdp, headless: opts.headless });
      const mcp = new McpTools();
      try {
        const session = new AgentSession({
          cwd: opts.cwd,
          backend,
          model,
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

    program.outputHelp();
  });

  await program.parseAsync(argv);
}

main().catch((err) => {
  process.stderr.write(`${pc.red(`Fatal error: ${(err as Error).message}`)}\n`);
  process.exit(1);
});
