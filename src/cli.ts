#!/usr/bin/env node
import { startQuotaServer } from "./qwen/quota-server.js";
import { quotaPort } from "./browser/daemon.js";
import { login, type LoginOptions } from "./cli/login.js";
import fs from "node:fs";
import path from "node:path";
import { chat, compare, comparisonModels, promptPermission, readPrompt } from "./cli/terminal.js";
import { status } from "./cli/status.js";
import { Command } from "commander";
import pc from "picocolors";
import { resumeChat, runAcpServer } from "./acp/server.js";
import { McpTools, readMcpConfig } from "./acp/mcp.js";
import { AgentSession, type AgentTurnResult } from "./agent/session.js";
import {
  currentAccount,
  currentProvider,
  defaultModelFor,
  inService,
  SERVICES,
  serviceOfChat,
  serviceOfModel,
  type HarnessProvider,
  DEFAULT_PERMISSION_MODE,
  envValue,
  getDefaultModelId,
  listAccounts,
  setEnv,
  validateAccountName,
  getCdpUrlOverride,
  getHarnessPaths,
  isMockBackendEnabled,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
  normalizePermissionMode,
} from "./config.js";
import { OpenAiProxyServer } from "./openai/server.js";
import { readCachedModelsSync } from "./qwen/browser-backend.js";
import { cliCommand, cliName, createBrowserBackend, serviceName } from "./backends.js";
import { IMAGE_MODELS, MockQwenBackend, type QwenBackend, type QwenChatSummary } from "./qwen/protocol.js";
import { VIDEO_MODELS, WEB_MODES, parseVideoModel, parseWebMode, type WebMode } from "./qwen/web-modes.js";
import { listProjectChats, listProjects } from "./qwen/workspace-api.js";
import { formatLimits, readLimitsCache } from "./qwen/limits.js";
import { AccountPool, accountFailoverEnabled, signedInAccounts, signedInAccountsOf, startingModel } from "./qwen/accounts.js";
import { probeCdpEndpoint, readSavedBrowserState } from "./browser/broker.js";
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
function createAccountPool(backend: QwenBackend, headless?: boolean, cdp?: string): AccountPool {
  return new AccountPool(backend, backend.kind === "browser"
    ? {
        // --cdp names the Chrome of the account in use; another account has its own.
        create: (account, service) => createBrowserBackend({ service, account, headless, cdpUrl: account === currentAccount() ? cdp : undefined }),
      }
    : {});
}

/** A flag that counts something: a value that does not is refused, not quietly replaced. */
function parseCount(flag: string, raw: string | undefined, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw.trim()) ? Number(raw) : Number.NaN;
  if (value >= min && value <= max) return value;
  const range = max < Number.MAX_SAFE_INTEGER ? `from ${min} to ${max}` : `of ${min} or more`;
  throw new Error(`Invalid ${flag} '${raw}': use a whole number ${range}.`);
}

function workspaceDir(raw: string): string {
  const dir = path.resolve(raw);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--cwd ${dir} is not a directory.`);
  return dir;
}

function checkResume(opts: { resume?: string; continue?: boolean }): void {
  if (opts.resume !== undefined && !opts.resume.trim()) throw new Error("--resume needs a chat ID (see chatrig chats).");
  if (opts.resume && opts.continue) throw new Error("Choose --resume or --continue.");
}

function checkWebMode(webMode: string | undefined, model: string): void {
  const service = serviceOfModel(model);
  if (webMode && parseWebMode(webMode) !== "chat" && service !== "qwen") {
    throw new Error(`--web-mode works on Qwen Web only, and ${model} is a ${serviceName(service)} model.`);
  }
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
  let failed = 0;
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
      failed += 1;
    }
  }
  // One service's failure leaves a listing of the others; with none there is nothing to show.
  if (failed === services.length) process.exitCode = 1;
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
    if (arg === "--") return [...out, ...argv.slice(i)];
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
  opts: { resume?: string; continueLatest?: boolean; projectId?: string },
): Promise<string | undefined> {
  if (opts.resume && opts.resume.trim()) {
    return opts.resume.trim();
  }
  if (opts.continueLatest) {
    if (!opts.projectId && !backend.listChats) {
      throw new Error("This backend does not support listing chats.");
    }
    // With --project, the latest chat of that project.
    const chats = opts.projectId ? await listProjectChats(backend, opts.projectId) : await backend.listChats!();
    if (chats.length === 0) {
      throw new Error(`No existing chats found on ${serviceName(backend.provider ?? "qwen")}${opts.projectId ? ` in project ${opts.projectId}` : ""}.`);
    }
    return chats[0].id;
  }
  return undefined;
}

async function attachAndReport(session: AgentSession, chatId: string, webMode?: WebMode, model?: string): Promise<void> {
  const history = await resumeChat(session, chatId, webMode, model);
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
): Promise<AgentTurnResult["stopReason"] | undefined> {
  // /review and custom commands from .chatrig/commands or .agents/commands.
  const expanded = expandUserCommand(session.cwd, rawPrompt);
  if (expanded?.kind === "error") throw new Error(expanded.message);
  const prompt = expanded?.prompt ?? rawPrompt;
  if (expanded?.readOnly) session.mode = "plan";
  session.contextWindow = inService(session.service, () => readCachedModelsSync(session.account)).models.find((m) => m.id === session.model)?.contextWindow;
  if (format !== "text") return runSingleTurnJson(session, prompt, format);
  const ac = new AbortController();
  const onSigInt = () => {
    ac.abort();
    process.stderr.write(pc.yellow("\n[cancelling turn...]\n"));
  };
  process.on("SIGINT", onSigInt);

  let wroteThoughtHeader = false;
  /** Whether standard output stands in the middle of a line. */
  let midLine = false;
  const endLine = () => {
    if (midLine) process.stdout.write("\n");
    midLine = false;
  };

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
          // The next step's text does not run on from this one's.
          endLine();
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
          if (wroteThoughtHeader) {
            process.stderr.write("\n");
            wroteThoughtHeader = false;
          }
          process.stdout.write(delta);
          if (delta) midLine = !delta.endsWith("\n");
        },
        requestPermission: (ev) => promptPermission(ac, ev.title, ev.kind, ev.rawInput, session.cwd, ev.protected),
      },
      ac.signal,
    );

    endLine();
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

    if (session.backend.kind === "browser" && !inService(session.service, () => readCachedModelsSync(session.account)).fresh) {
      await session.backend.listModels(false).catch(() => {});
    }
    return result.stopReason;
  } catch (err) {
    // Ctrl+C can surface as an error from the step it interrupted.
    if (!ac.signal.aborted) throw err;
    endLine();
    process.stderr.write(pc.yellow("[turn cancelled]\n"));
    return "cancelled";
  } finally {
    process.off("SIGINT", onSigInt);
  }
}

/** Machine-readable one-shot run: a single JSON result, or NDJSON events ending with the result. */
async function runSingleTurnJson(session: AgentSession, prompt: string, format: "json" | "stream-json"): Promise<AgentTurnResult["stopReason"] | undefined> {
  const ac = new AbortController();
  const onSigInt = () => ac.abort();
  process.on("SIGINT", onSigInt);
  const emit = (event: Record<string, unknown>) => {
    if (format === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
  };
  let usage: unknown;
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
      requestPermission: (ev) => promptPermission(ac, ev.title, ev.kind, ev.rawInput, session.cwd, ev.protected),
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
    return result.stopReason;
  } catch (err) {
    if (ac.signal.aborted) {
      const final = { type: "result", stop_reason: "cancelled", text: "", images: [], chat_id: session.chatId, usage };
      process.stdout.write(`${JSON.stringify(final, null, format === "json" ? 2 : undefined)}\n`);
      return "cancelled";
    }
    process.stdout.write(`${JSON.stringify({ type: "error", message: (err as Error).message })}\n`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSigInt);
  }
}

function quickStart(): string {
  const examples = [
    ["chatrig login claude", "Sign in to one service"],
    ["chatrig login claude --ssh user@host", "Sign in on a Linux server"],
    ["chatrig status", "Check this machine"],
    ["chatrig chat", "Start a conversation"],
    ['chatrig --mode plan -p "Explain this repo"', "Ask a read-only question"],
    ['git diff | chatrig run --mode plan "Review" -', "Review piped changes"],
    ['chatrig compare -m qwen,claude "/review"', "Get independent reviews"],
  ];
  const width = Math.max(...examples.map(([example]) => example.length));
  return [
    pc.bold("chatrig") + " · Qwen Web, Gemini Web, ChatGPT and Claude",
    "",
    ...examples.map(([example, description]) => `  ${example.padEnd(width)}  ${pc.dim(description)}`),
    "",
    "Use chatrig --help for all commands or chatrig <command> --help for examples.",
  ].join("\n");
}

interface TaskOptions {
  cwd: string;
  model?: string;
  resume?: string;
  continue?: boolean;
  cdp?: string;
  headless?: boolean;
  thinking?: string;
  search?: boolean;
  mode?: string;
  maxSteps?: string;
  webMode?: string;
  videoModel?: string;
  imageModel?: string;
  project?: string;
  sandbox?: string;
  mcpConfig?: string;
  outputFormat?: string;
}

async function runTask(opts: TaskOptions, prompt?: string): Promise<void> {
  const format = parseOutputFormat(opts.outputFormat);
  if (prompt === undefined && format !== "text") throw new Error("Use chatrig run for JSON output.");
  checkResume(opts);
  const model = runModel(opts.model, opts.resume);
  checkWebMode(opts.webMode, model);
  const maxSteps = parseCount("--max-steps", opts.maxSteps, 40);
  const cwd = workspaceDir(opts.cwd);
  const backend = createBackend({ service: serviceOfModel(model), cdp: opts.cdp, headless: opts.headless });
  const pool = createAccountPool(backend, opts.headless, opts.cdp);
  const mcp = new McpTools();
  try {
    const session = new AgentSession({
      cwd, backend, model, accounts: pool,
      thinking: parseThinking(opts.thinking),
      autoSearch: Boolean(opts.search),
      mode: parseMode(opts.mode),
      maxSteps,
      webMode: opts.webMode ? parseWebMode(opts.webMode) : undefined,
      videoModel: opts.videoModel ? parseVideoModel(opts.videoModel) : undefined,
      imageModel: opts.imageModel,
      projectId: opts.project,
      sandbox: opts.sandbox ? parseSandboxMode(opts.sandbox) : undefined,
      jobsDir: path.join(getHarnessPaths().home, "jobs"),
      tools: await mcp.discover(readMcpConfig(opts.mcpConfig), cwd),
    });
    const target = await resolveResumeTarget(backend, { resume: opts.resume, continueLatest: opts.continue, projectId: opts.project });
    if (target) await attachAndReport(session, target, opts.webMode ? session.webMode : undefined, opts.model);
    if (prompt === undefined) await chat(session, (text) => runSingleTurnCli(session, text));
    else if (await runSingleTurnCli(session, prompt, format) === "cancelled") process.exitCode = 130;
  } finally {
    await mcp.close();
    await pool.close();
    await backend.close?.();
  }
}

async function main(): Promise<void> {
  const argv = applyAccountArgs(process.argv);
  const program = new Command();
  program
    .name(cliName())
    .description("One coding agent for Qwen Web, Gemini Web, ChatGPT and Claude.")
    .showHelpAfterError("Run chatrig --help for commands and examples.")
    .helpCommand("help [command]", "Show help for a command")
    .optionsGroup("Run a task:")
    .version("0.2.2")
    .option("-p, --print <prompt>", "Run one prompt and exit. Use - to read stdin")
    .option("-m, --model <model>", `Model ID (default ${getDefaultModelId()}, see chatrig models)`)
    .option("--thinking <mode>", "Reasoning effort: enabled | auto | disabled")
    .option("--search", "Enable Qwen Web search")
    .option(
      "--mode <mode>",
      "Permission mode: full-access | auto-accept-edits | approval-required | plan",
      DEFAULT_PERMISSION_MODE,
    )
    .option("-w, --cwd <dir>", "Working directory", process.cwd())
    .optionsGroup("Browser and accounts:")
    .option("--cdp <url>", "Connect to an existing Chrome CDP URL (e.g. http://127.0.0.1:9222)")
    .option("--headless", "Run Chrome without a window")
    .option("--account <name>", "Select an account (see chatrig accounts)")
    .option("--no-account-failover", "Stay on the chosen account and service")
    .optionsGroup("Tools and media:")
    .option("--max-steps <n>", "Max tool-loop steps per turn", "40")
    .option("--sandbox <mode>", "Shell sandbox: off | workspace | workspace-offline")
    .option("--mcp-config <file>", "MCP server list in ACP JSON format", envValue("CHATRIG_MCP_CONFIG"))
    .option("--web-mode <mode>", `Direct Qwen Web mode: ${Object.keys(WEB_MODES).join(" | ")}`)
    .option("--video-model <model>", `Video model: ${Object.keys(VIDEO_MODELS).join(" | ")}`)
    .option("--image-model <model>", `Image model: ${IMAGE_MODELS.map((model) => model.id).join(" | ")}`)
    .optionsGroup("Conversation and output:")
    .option("--resume <chatId>", "Continue a specific web chat by ID")
    .option("--continue", "Continue the latest chat on this service")
    .option("--project <projectId>", "Create chats in a project or notebook (see chatrig projects)")
    .option("--output-format <format>", "One-shot output: text | json | stream-json", "text")
    .addHelpText("before", quickStart() + "\n")
    .commandsGroup("Sign in and check setup:");

  // The root command takes --cdp and --headless wherever they appear, so a command's own options may lack them.
  const browserOptions = (own: { cdp?: string; headless?: boolean }) => ({
    cdp: own.cdp ?? (program.opts().cdp as string | undefined),
    headless: Boolean(own.headless || program.opts().headless),
  });

  // A reader that closes early, as in `chatrig -p … | head -1`, ends the run quietly. ACP's client is its own matter.
  program.hook("preAction", (_program, command) => {
    if (command.name() === "acp") return;
    process.stdout.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") throw err;
      process.exit();
    });
  });

  program
    .command("login [service]")
    .description("Sign in to qwen, gemini, chatgpt or claude. Omit the name to choose")
    .option("--all", "Sign in to all four services in order without the menu")
    .option("--ssh <user@host>", "Start login on a Linux host over SSH and forward its temporary screen")
    .option("--remote", "Use a private screen on Linux (automatic without a display)")
    .option("--local", "Use the current desktop, including an X11-forwarded display")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--timeout <sec>", "Seconds per service (1 to 86400)", "300")
    .option("--email-file <file>", "Gemini: sign in with the Google email in this file (with --password-file)")
    .option("--password-file <file>", "Gemini: the Google password, in a file")
    .option("--code-file <file>", "Gemini: an authenticator code, in a file, when Google asks for one")
    .addHelpText("after", "\nExamples:\n  chatrig login chatgpt\n  chatrig login claude --ssh user@host\n  chatrig login qwen --remote --account work\n\nRemote Linux needs Chrome, Xvfb and x11vnc. Sign in yourself in the viewer.")
    .action(async (service: string | undefined, opts: LoginOptions) => {
      await login(service ? parseService(service) : undefined, {
        ...opts, cdp: opts.cdp ?? program.opts().cdp ?? (opts.ssh ? undefined : getCdpUrlOverride()),
      });
    });

  program
    .command("status [service]")
    .alias("doctor")
    .description("Check sign-in, Chrome and available models")
    .option("--json", "Print structured diagnostics")
    .option("--offline", "Only inspect local files, without contacting Chrome")
    .option("--check", "Start Chrome if needed and exit 1 unless signed in")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service, opts) => status(service ? parseService(service) : undefined, {
      ...opts, cdp: opts.cdp ?? program.opts().cdp ?? getCdpUrlOverride(), headless: program.opts().headless,
    }));

  program
    .command("models [service]")
    .description("List available models and their capabilities")
    .option("--refresh", "Reload the lists from the web chats through Chrome", false)
    .option("--offline", "Only show cached/default models without launching Chrome", false)
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (name: string | undefined, cmdOpts: { refresh: boolean; offline: boolean; json: boolean; cdp?: string }) => {
      if (cmdOpts.refresh && cmdOpts.offline) throw new Error("Choose --refresh or --offline, not both.");
      // Without --refresh the lists come from the caches, so no Chrome starts.
      const list = async (service: HarnessProvider): Promise<QwenModelInfo[]> => {
        if (cmdOpts.refresh) {
          const backend = createBackend({ service, ...browserOptions(cmdOpts) });
          try {
            return await backend.listModels(cmdOpts.refresh);
          } finally {
            await backend.close?.();
          }
        }
        return readCachedModelsSync().models;
      };
      await eachService(name ? [parseService(name)] : isMockBackendEnabled() ? ["qwen"] : [...SERVICES], cmdOpts.json, list, (models, service) => console.log(formatModelsTable(models, service)));
    });
  program
    .commandsGroup("Browse chats and usage:")
    .command("chats [service]")
    .description("List recent chats for --resume")
    .option("--page <n>", "Page number", "1")
    .option("--limit <n>", "Max chats to show", "20")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { page: string; limit: string; json: boolean; cdp?: string }) => {
      const page = parseCount("--page", cmdOpts.page, 1);
      const limit = parseCount("--limit", cmdOpts.limit, 20);
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, ...browserOptions(cmdOpts) });
        try {
          if (!backend.listChats) throw new Error("This backend does not support listing chats.");
          const chats = await backend.listChats({ page });
          return chats.slice(0, limit);
        } finally {
          await backend.close?.();
        }
      }, (chats) => console.log(formatChatsTable(chats)));
    });
  program
    .command("accounts")
    .description("List accounts, saved sign-ins and cached limits")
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
            // What was left when the account was last signed in says nothing about one that has signed out.
            sharedPoolLeft: shared && (signedIn.has(account) || !cache?.signedOutAt) ? Math.round((shared.balance / shared.total) * 100) : undefined,
            limitsAt: cache?.fetchedAt ? new Date(cache.fetchedAt).toISOString() : undefined,
            signedOutAt: cache?.signedOutAt ? new Date(cache.signedOutAt).toISOString() : undefined,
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
            // A reading older than a day says when it was taken: the plan and share may have changed since.
            (r.sharedPoolLeft === undefined ? "-" : `${r.sharedPoolLeft}% left`) +
              (r.limitsAt && Date.now() - Date.parse(r.limitsAt) > 86_400_000 ? ` (as of ${r.limitsAt.slice(0, 10)})` : ""),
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
    .description("Show plans and remaining limits")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { json: boolean; cdp?: string }) => {
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, ...browserOptions(cmdOpts) });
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
    .description("Show requests, tokens and credit history")
    .option("--days <n>", "Days to summarize", "7")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { days: string; json: boolean; cdp?: string }) => {
      const days = Math.min(365, parseCount("--days", cmdOpts.days, 7));
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, ...browserOptions(cmdOpts) });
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
    .description("List projects and notebooks for --project")
    .option("--json", "Output JSON", false)
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (service: string | undefined, cmdOpts: { json: boolean; cdp?: string }) => {
      await eachService(servicesFor(service), cmdOpts.json, async (one) => {
        const backend = createBackend({ service: one, ...browserOptions(cmdOpts) });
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
  program.commandsGroup("Work in the terminal:");
  const taskOptions = (command: Command) => command
    .option("-m, --model <id>", "Model ID, see chatrig models")
    .option("--thinking <mode>", "Reasoning effort: enabled | auto | disabled")
    .option("--search", "Enable Qwen Web search")
    .option("--mode <mode>", "Permission mode: plan | ask | auto-edit | full-access")
    .option("-w, --cwd <dir>", "Working directory")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Headless Chrome")
    .option("--max-steps <n>", "Maximum tool steps per turn")
    .option("--resume <chatId>", "Continue a specific web chat by ID")
    .option("--continue", "Continue the most recent web chat")
    .option("--project <id>", "Create new chats in a project or notebook");

  taskOptions(program.command("run <prompt...>").description("Run one prompt. Use - to insert text from stdin"))
    .option("--output-format <format>", "Output: text | json | stream-json")
    .addHelpText("after", '\n  git diff | chatrig run --mode plan "Review this diff" -')
    .action(async (parts: string[], opts) => runTask({ ...program.opts(), ...opts }, await readPrompt(parts)));

  taskOptions(program.command("chat").description("Have a conversation. Type /help for chat commands"))
    .addHelpText("after", "\n  chatrig chat --mode plan\n  chatrig chat --resume <chatId>")
    .action(async (opts) => runTask({ ...program.opts(), ...opts }));

  program
    .command("compare <prompt...>")
    .description("Ask several models in plan mode, in separate chats with no failover")
    .option("-m, --model <list>", "Comma-separated services or model IDs, e.g. qwen,claude")
    .option("--json", "Print a JSON array in the requested order")
    .addHelpText("after", '\n  chatrig compare -m qwen,claude "/review"\n  git diff | chatrig compare -m gpt-6.2,gemini-auto "Review this diff" -')
    .action(async (parts: string[], opts) => {
      const root = program.opts();
      const models = comparisonModels(opts.model ?? root.model);
      if (root.resume || root.continue || root.project || root.webMode || root.print !== undefined) {
        throw new Error("compare starts independent chats. Omit --resume, --continue, --project, --web-mode and --print.");
      }
      const format = parseOutputFormat(root.outputFormat);
      if (format === "stream-json") throw new Error("compare supports text and JSON. Use --json for scripts.");
      if (program.getOptionValueSource("mode") === "cli" && parseMode(root.mode) !== "plan") {
        throw new Error("compare always runs in plan mode. Omit --mode.");
      }
      const maxSteps = parseCount("--max-steps", root.maxSteps, 40);
      const thinking = parseThinking(root.thinking);
      const cwd = workspaceDir(root.cwd);
      const raw = await readPrompt(parts);
      const expanded = expandUserCommand(cwd, raw);
      if (expanded?.kind === "error") throw new Error(expanded.message);
      await compare(models, expanded?.prompt ?? raw, opts.json || format === "json", (model) => new AgentSession({
        model, cwd, mode: "plan", maxSteps, thinking, autoSearch: Boolean(root.search),
        backend: createBackend({ service: serviceOfModel(model), cdp: root.cdp, headless: root.headless }),
      }));
    });

  program.commandsGroup("Connect a client:");
  program
    .command("acp")
    .description("Run Agent Client Protocol (ACP) stdio server for T3 Code")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("-m, --model <model>", "Model new sessions start on, of either web chat")
    .action(async (cmdOpts: { cdp?: string; headless: boolean; model?: string }) => {
      const rootOpts = program.opts();
      checkResume(rootOpts);
      const model = cmdOpts.model ?? rootOpts.model;
      if (model) checkWebMode(rootOpts.webMode, model);
      await runAcpServer({
        cdpUrl: cmdOpts.cdp ?? rootOpts.cdp,
        headless: cmdOpts.headless || Boolean(rootOpts.headless),
        defaultModel: model,
        mode: parseMode(rootOpts.mode),
        thinking: parseThinking(rootOpts.thinking),
        autoSearch: Boolean(rootOpts.search),
        maxSteps: parseCount("--max-steps", rootOpts.maxSteps, 40),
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
    .description("Serve local limits and close idle Chrome (automatic)")
    .option("--port <port>", "TCP port", String(quotaPort()))
    .action(async (cmdOpts: { port: string }) => {
      const port = parseCount("--port", cmdOpts.port, quotaPort(), 0, 65535);
      const { url } = await startQuotaServer({ port, reapIdleBrowser: true });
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
        const browser = browserOptions(cmdOpts);
        const port = parseCount("--port", cmdOpts.port, 8787, 0, 65535);
        const backend = createBackend({ service: serviceOfModel(model), ...browser });
        // A request's model picks the web chat; the other one's backend starts on first use.
        const pool = createAccountPool(backend, browser.headless, browser.cdp);
        const server = new OpenAiProxyServer({
          backend,
          backendFor: (service) => (pool.canCreate ? pool.get(currentAccount(), service) : undefined),
          host: cmdOpts.host,
          port,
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

  // Leave unknown commands to Commander's spelling suggestions.
  if (argv.length === 2) {
    console.log(quickStart());
    return;
  }
  program.on("option:print", () => {
    program.action(async (opts) => runTask(opts, await readPrompt([opts.print])));
  });

  await program.parseAsync(argv);
}

main().catch((err) => {
  process.stderr.write(`${pc.red(`Error: ${(err as Error).message}`)}\n`);
  process.exit(1);
});
