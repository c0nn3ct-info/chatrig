#!/usr/bin/env node
import readline from "node:readline/promises";
import { Command } from "commander";
import pc from "picocolors";
import { runAcpServer } from "./acp/server.js";
import { AgentSession, type PermissionDecision } from "./agent/session.js";
import { getBrokerDiagnostics } from "./browser/broker.js";
import {
  getDefaultModelId,
  getHarnessPaths,
  isMockBackendEnabled,
  type AgentPermissionMode,
  type QwenModelInfo,
  type ThinkingSetting,
} from "./config.js";
import { AuthRequiredError, VerificationRequiredError } from "./errors.js";
import { OpenAiProxyServer } from "./openai/server.js";
import { BrowserQwenBackend, readCachedModelsSync } from "./qwen/browser-backend.js";
import { IMAGE_MODELS, MockQwenBackend, type QwenBackend, type QwenChatSummary } from "./qwen/protocol.js";

function createBackend(opts?: { cdp?: string; headless?: boolean }): QwenBackend {
  if (isMockBackendEnabled()) {
    return new MockQwenBackend();
  }
  return new BrowserQwenBackend({
    cdpUrl: opts?.cdp,
    headless: opts?.headless,
  });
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
      throw new Error("No existing chats found on chat.qwen.ai.");
    }
    return chats[0].id;
  }
  return undefined;
}

async function attachAndReport(session: AgentSession, chatId: string): Promise<void> {
  const history = await session.attachChat(chatId);
  process.stderr.write(
    pc.cyan(
      `Resumed chat ${history.chatId} ("${history.title}", type=${history.chatType}, model=${session.model}, ${history.messages.length} messages)\n`,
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
  if (!raw) return "full-access";
  const v = raw.trim().toLowerCase();
  if (
    v === "full-access" ||
    v === "auto-accept-edits" ||
    v === "approval-required" ||
    v === "plan"
  ) {
    return v;
  }
  throw new Error(
    `Invalid mode '${raw}'. Use full-access, auto-accept-edits, approval-required, or plan.`,
  );
}

async function promptCliPermission(
  rl: readline.Interface | null,
  title: string,
  kind: string,
): Promise<PermissionDecision> {
  if (!rl || !process.stdin.isTTY) {
    return "reject_once";
  }
  process.stderr.write(pc.yellow(`\n[permission] ${kind}: ${title}\n`));
  const ans = (await rl.question(pc.yellow("Allow? [y]es / [a]lways / [n]o (default n): ")))
    .trim()
    .toLowerCase();
  if (ans === "a" || ans === "always") return "allow_always";
  if (ans === "y" || ans === "yes") return "allow_once";
  return "reject_once";
}

async function runSingleTurnCli(
  session: AgentSession,
  prompt: string,
  rl: readline.Interface | null = null,
): Promise<void> {
  const ac = new AbortController();
  const onSigInt = () => {
    ac.abort();
    process.stderr.write(pc.yellow("\n[cancelling turn...]\n"));
  };
  process.on("SIGINT", onSigInt);

  let wroteThoughtHeader = false;
  let wroteAnswerHeader = false;

  try {
    const result = await session.runTurn(
      prompt,
      {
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
        requestPermission: (ev) => promptCliPermission(rl, ev.title, ev.kind),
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
    process.off("SIGINT", onSigInt);
  }
}

async function runInteractiveChat(opts: {
  model: string;
  thinking: ThinkingSetting;
  search: boolean;
  mode: AgentPermissionMode;
  cwd: string;
  cdp?: string;
  headless?: boolean;
  maxSteps: number;
  resume?: string;
  continueLatest?: boolean;
}): Promise<void> {
  const backend = createBackend({ cdp: opts.cdp, headless: opts.headless });
  const session = new AgentSession({
    cwd: opts.cwd,
    backend,
    model: opts.model,
    thinking: opts.thinking,
    autoSearch: opts.search,
    mode: opts.mode,
    maxSteps: opts.maxSteps,
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });

  process.stderr.write(
    pc.bold(`Qwen Web Agent REPL`) +
      pc.dim(
        ` (model=${session.model}, thinking=${session.thinking}, mode=${session.mode}, cwd=${session.cwd})\n`,
      ) +
      pc.dim("Type /help for commands, /exit to quit.\n\n"),
  );

  let lastChatList: QwenChatSummary[] = [];

  try {
    const resumeTarget = await resolveResumeTarget(backend, opts);
    if (resumeTarget) {
      await attachAndReport(session, resumeTarget);
    }

    while (true) {
      let line: string;
      try {
        line = await rl.question(pc.green("qwen> "));
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === "/exit" || trimmed === "/quit") {
        break;
      }
      if (trimmed === "/help") {
        process.stderr.write(
          [
            "/models                List available Qwen Web models",
            "/model <id>            Switch active model",
            "/thinking <mode>       Set thinking: enabled | auto | disabled",
            "/search <on|off>       Toggle Qwen web auto_search",
            "/mode <mode>           Set mode: full-access | auto-accept-edits | approval-required | plan",
            "/chats                 List existing chat.qwen.ai chats",
            "/resume <id|#>         Continue an existing chat (id or number from /chats)",
            "/new                   Start a fresh chat.qwen.ai conversation",
            "/exit                  Quit",
          ].join("\n") + "\n",
        );
        continue;
      }
      if (trimmed === "/models") {
        const models = await backend.listModels(true);
        process.stderr.write(`${formatModelsTable(models)}\n`);
        continue;
      }
      if (trimmed.startsWith("/model ")) {
        const next = trimmed.slice(7).trim();
        if (next) {
          session.model = next;
          process.stderr.write(pc.cyan(`Model set to ${session.model}\n`));
        }
        continue;
      }
      if (trimmed.startsWith("/thinking ")) {
        try {
          session.thinking = parseThinking(trimmed.slice(10));
          process.stderr.write(pc.cyan(`Thinking set to ${session.thinking}\n`));
        } catch (err) {
          process.stderr.write(pc.red(`${(err as Error).message}\n`));
        }
        continue;
      }
      if (trimmed.startsWith("/search ")) {
        const arg = trimmed.slice(8).trim().toLowerCase();
        if (arg === "on" || arg === "off") {
          session.autoSearch = arg === "on";
          process.stderr.write(pc.cyan(`Web search set to ${arg}\n`));
        } else {
          process.stderr.write(pc.red("Use /search on or /search off\n"));
        }
        continue;
      }
      if (trimmed.startsWith("/mode ")) {
        try {
          session.mode = parseMode(trimmed.slice(6));
          process.stderr.write(pc.cyan(`Mode set to ${session.mode}\n`));
        } catch (err) {
          process.stderr.write(pc.red(`${(err as Error).message}\n`));
        }
        continue;
      }
      if (trimmed === "/new") {
        session.resetConversation();
        process.stderr.write(pc.cyan("Started fresh chat session.\n"));
        continue;
      }
      if (trimmed === "/chats" || trimmed.startsWith("/chats ")) {
        if (!backend.listChats) {
          process.stderr.write(pc.red("This backend does not support listing chats.\n"));
          continue;
        }
        try {
          lastChatList = await backend.listChats();
          process.stderr.write(`${formatChatsTable(lastChatList.slice(0, 30))}\n`);
        } catch (err) {
          process.stderr.write(pc.red(`Failed to list chats: ${(err as Error).message}\n`));
        }
        continue;
      }
      if (trimmed.startsWith("/resume ")) {
        const arg = trimmed.slice(8).trim();
        if (!arg) {
          process.stderr.write(pc.red("Usage: /resume <chatId|#>\n"));
          continue;
        }
        let targetId = arg;
        if (/^\d+$/.test(arg)) {
          const idx = Number(arg) - 1;
          if (idx < 0 || idx >= lastChatList.length) {
            process.stderr.write(pc.red("Invalid chat number. Run /chats first.\n"));
            continue;
          }
          targetId = lastChatList[idx].id;
        }
        try {
          await attachAndReport(session, targetId);
        } catch (err) {
          process.stderr.write(pc.red(`Failed to resume chat: ${(err as Error).message}\n`));
        }
        continue;
      }

      try {
        await runSingleTurnCli(session, trimmed, rl);
      } catch (err) {
        if (err instanceof AuthRequiredError || err instanceof VerificationRequiredError) {
          process.stderr.write(pc.yellow(`\n${err.message}\n`));
        } else {
          process.stderr.write(pc.red(`\nError: ${(err as Error).message}\n`));
        }
      }
    }
  } finally {
    rl.close();
    await backend.close?.();
  }
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("qwen-web")
    .description("Qwen Web browser-backed coding agent harness (CLI, T3 Code ACP provider, OpenAI proxy)")
    .version("0.1.0")
    .option("-p, --print <prompt>", "Run one-shot prompt non-interactively and exit")
    .option("-m, --model <model>", "Qwen Web model id", getDefaultModelId())
    .option("--thinking <mode>", "Thinking mode: enabled | auto | disabled", "enabled")
    .option("--search", "Enable Qwen Web auto_search", false)
    .option(
      "--mode <mode>",
      "Permission mode: full-access | auto-accept-edits | approval-required | plan",
      "full-access",
    )
    .option("-w, --cwd <dir>", "Working directory", process.cwd())
    .option("--cdp <url>", "Connect to an existing Chrome CDP URL (e.g. http://127.0.0.1:9222)")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("--max-steps <n>", "Max tool-loop steps per turn", "40")
    .option("--resume <chatId>", "Continue an existing chat.qwen.ai chat by id")
    .option("--continue", "Continue the most recent chat.qwen.ai chat", false);

  program
    .command("login")
    .description("Open the dedicated Chrome profile on chat.qwen.ai and wait for manual sign-in")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--timeout <sec>", "Wait timeout in seconds", "300")
    .action(async (cmdOpts: { cdp?: string; timeout: string }) => {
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
    .description("Check Chrome binary, CDP broker, chat.qwen.ai auth status, and cached models")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .action(async (cmdOpts: { cdp?: string }) => {
      const paths = getHarnessPaths();
      const diag = await getBrokerDiagnostics();
      let cached = readCachedModelsSync();
      let authLine = "run `qwen-web login` to verify/sign in";

      if (isMockBackendEnabled()) {
        authLine = pc.green("mock backend active");
      } else if (diag.alive || cmdOpts.cdp) {
        const backend = new BrowserQwenBackend({ cdpUrl: cmdOpts.cdp });
        try {
          const auth = await backend.checkAuthStatus();
          if (auth.authenticated && !cached.fresh) {
            await backend.listModels(true).catch(() => {});
            cached = readCachedModelsSync();
          }
          authLine = auth.authenticated
            ? pc.green("authenticated")
            : pc.yellow(`not authenticated (${auth.reason ?? "unknown"})`);
        } finally {
          await backend.close();
        }
      }

      console.log(pc.bold("Qwen Browser Harness Status"));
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

      console.log("");
      console.log(pc.bold("T3 Code Local ACP Provider Setup:"));
      console.log("  Settings -> Providers -> Add provider -> Show more -> Local ACP command");
      console.log(`  Executable:   ~/.local/bin/qwen-web`);
      console.log(`  Arguments:    acp`);
      console.log(`  Display Name: Qwen Web`);
    });

  program
    .command("models")
    .description("List available Qwen Web models")
    .option("--refresh", "Force refresh models from chat.qwen.ai via Chrome", false)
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
    .description("List existing chat.qwen.ai chats (for --resume / /resume)")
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
    .command("run <prompt...>")
    .description("Run a one-shot coding agent prompt")
    .option("-m, --model <model>", "Qwen Web model id")
    .option("--thinking <mode>", "Thinking mode: enabled | auto | disabled")
    .option("--search", "Enable Qwen Web auto_search")
    .option("--mode <mode>", "Permission mode")
    .option("-w, --cwd <dir>", "Working directory")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Headless Chrome")
    .option("--max-steps <n>", "Max tool-loop steps")
    .option("--resume <chatId>", "Continue an existing chat.qwen.ai chat by id")
    .option("--continue", "Continue the most recent chat.qwen.ai chat", false)
    .action(async (promptParts: string[], cmdOpts) => {
      const rootOpts = program.opts();
      const backend = createBackend({
        cdp: cmdOpts.cdp ?? rootOpts.cdp,
        headless: cmdOpts.headless ?? rootOpts.headless,
      });
      const session = new AgentSession({
        cwd: cmdOpts.cwd ?? rootOpts.cwd,
        backend,
        model: cmdOpts.model ?? rootOpts.model,
        thinking: parseThinking(cmdOpts.thinking ?? rootOpts.thinking),
        autoSearch: Boolean(cmdOpts.search ?? rootOpts.search),
        mode: parseMode(cmdOpts.mode ?? rootOpts.mode),
        maxSteps: Number(cmdOpts.maxSteps ?? rootOpts.maxSteps) || 40,
      });

      try {
        const resumeTarget = await resolveResumeTarget(backend, {
          resume: cmdOpts.resume ?? rootOpts.resume,
          continueLatest: Boolean(cmdOpts.continue ?? rootOpts.continue),
        });
        if (resumeTarget) {
          await attachAndReport(session, resumeTarget);
        }
        await runSingleTurnCli(session, promptParts.join(" "));
      } finally {
        await backend.close?.();
      }
    });

  program
    .command("chat")
    .description("Start interactive Qwen Web coding agent REPL")
    .option("--resume <chatId>", "Continue an existing chat.qwen.ai chat by id")
    .option("--continue", "Continue the most recent chat.qwen.ai chat", false)
    .action(async (cmdOpts: { resume?: string; continue?: boolean }) => {
      const rootOpts = program.opts();
      await runInteractiveChat({
        model: rootOpts.model,
        thinking: parseThinking(rootOpts.thinking),
        search: Boolean(rootOpts.search),
        mode: parseMode(rootOpts.mode),
        cwd: rootOpts.cwd,
        cdp: rootOpts.cdp,
        headless: Boolean(rootOpts.headless),
        maxSteps: Number(rootOpts.maxSteps) || 40,
        resume: cmdOpts.resume ?? rootOpts.resume,
        continueLatest: Boolean(cmdOpts.continue ?? rootOpts.continue),
      });
    });

  program
    .command("acp")
    .description("Run Agent Client Protocol (ACP) stdio server for T3 Code")
    .option("--cdp <url>", "Existing Chrome CDP URL")
    .option("--headless", "Launch Chrome in headless mode", false)
    .option("-m, --model <model>", "Default Qwen Web model")
    .action(async (cmdOpts: { cdp?: string; headless: boolean; model?: string }) => {
      const rootOpts = program.opts();
      await runAcpServer({
        cdpUrl: cmdOpts.cdp ?? rootOpts.cdp,
        headless: cmdOpts.headless || Boolean(rootOpts.headless),
        defaultModel: cmdOpts.model ?? rootOpts.model,
      });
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
            `Qwen Code example: export OPENAI_BASE_URL=${info.baseUrl} OPENAI_API_KEY=qwen-web OPENAI_MODEL=${cmdOpts.model ?? getDefaultModelId()}`,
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
      const session = new AgentSession({
        cwd: opts.cwd,
        backend,
        model: opts.model,
        thinking: parseThinking(opts.thinking),
        autoSearch: Boolean(opts.search),
        mode: parseMode(opts.mode),
        maxSteps: Number(opts.maxSteps) || 40,
      });
      try {
        const resumeTarget = await resolveResumeTarget(backend, {
          resume: opts.resume,
          continueLatest: Boolean(opts.continue),
        });
        if (resumeTarget) {
          await attachAndReport(session, resumeTarget);
        }
        await runSingleTurnCli(session, opts.print);
      } finally {
        await backend.close?.();
      }
      return;
    }

    await runInteractiveChat({
      model: opts.model,
      thinking: parseThinking(opts.thinking),
      search: Boolean(opts.search),
      mode: parseMode(opts.mode),
      cwd: opts.cwd,
      cdp: opts.cdp,
      headless: Boolean(opts.headless),
      maxSteps: Number(opts.maxSteps) || 40,
      resume: opts.resume,
      continueLatest: Boolean(opts.continue),
    });
  });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  process.stderr.write(`${pc.red(`Fatal error: ${(err as Error).message}`)}\n`);
  process.exit(1);
});
