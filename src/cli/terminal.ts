import { isUtf8 } from "node:buffer";
import readline from "node:readline";
import pc from "picocolors";
import type { AgentSession, PermissionDecision } from "../agent/session.js";
import { defaultModelFor, inService, isProvisionalChatId, normalizePermissionMode, serviceName, serviceOfModel, SERVICES } from "../config.js";
import { readCachedModelsSync } from "../qwen/browser-backend.js";

export async function readPrompt(parts: string[]): Promise<string> {
  const index = parts.indexOf("-");
  if (index >= 0) {
    if (parts.lastIndexOf("-") !== index) throw new Error("Use - only once for standard input.");
    if (process.stdin.isTTY) throw new Error('Pipe text into chatrig run - or pass a prompt, e.g. chatrig run "Explain this project".');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) throw new Error("Standard input exceeds 1 MiB. Select a smaller excerpt.");
      chunks.push(chunk);
    }
    const bytesIn = Buffer.concat(chunks);
    if (!isUtf8(bytesIn)) throw new Error("Standard input must be UTF-8 text.");
    const data = bytesIn.toString("utf8").replace(/\r?\n$/, "");
    if (!data.trim()) throw new Error("Standard input is empty. Pipe text into chatrig run -.");
    if (data.includes("\0")) throw new Error("Standard input must be text.");
    return [parts.slice(0, index).join(" "), data, parts.slice(index + 1).join(" ")].filter(Boolean).join("\n\n");
  }
  const text = parts.join(" ");
  if (!text.trim()) throw new Error('Provide a prompt, e.g. chatrig run "Explain this project".');
  return text;
}

const chatHelp = [
  "/model [id]   Show or switch models. Switching services carries a summary to the new chat.",
  "/mode [name]  Show or set plan, ask, auto-edit or full-access",
  "/review       Review changes in plan mode for this turn",
  "/compact      Summarize the conversation",
  "/new          Start fresh and keep the previous web chat",
  "/exit         Leave the terminal chat",
].join("\n");

// Use a single reader at a time. In particular a permission request must own stdin.
export function askTerminal(prompt: string, history: string[] = []): Promise<string | undefined> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, history });
    rl.once("SIGINT", () => rl.close());
    rl.once("close", () => resolve(undefined));
    rl.question(prompt, (answer) => {
      resolve(answer);
      rl.close();
    });
  });
}

// Parallel sub-agents ask at the same time; two readers on one stdin would both take the same answer.
let asking: Promise<unknown> = Promise.resolve();

/**
 * Asks on the terminal whether a tool call may run, one question at a time. Without a terminal, or once the turn is
 * cancelled, the answer is no.
 */
export function promptPermission(
  controller: AbortController,
  title: string,
  kind: string,
  args: Record<string, unknown>,
  cwd: string,
  /** A protected file: it is asked about every time, so "always" is not on offer. */
  guarded = false,
): Promise<PermissionDecision> {
  const answer = asking.then(() => askPermission(controller, title, kind, args, cwd, guarded));
  asking = answer.catch(() => {});
  return answer;
}

async function askPermission(
  controller: AbortController,
  title: string,
  kind: string,
  args: Record<string, unknown>,
  cwd: string,
  guarded: boolean,
): Promise<PermissionDecision> {
  if (!process.stdin.isTTY || controller.signal.aborted) {
    return "reject_once";
  }
  process.stderr.write(pc.yellow(`\n[permission] ${kind}: ${title}\n`));
  process.stderr.write(`${JSON.stringify({ cwd, arguments: args }, null, 2)}\n`);
  const reply = await askTerminal(pc.yellow(`Allow? [y]es / ${guarded ? "" : "[a]lways / "}[n]o (default n): `));
  if (reply === undefined) controller.abort();
  const ans = reply?.trim().toLowerCase();
  if (ans === "a" || ans === "always") return "allow_always";
  if (ans === "y" || ans === "yes") return "allow_once";
  return "reject_once";
}

async function* lines(session: AgentSession) {
  if (!process.stdin.isTTY) {
    const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    try {
      yield* input;
    } finally {
      input.close();
    }
    return;
  }
  const history: string[] = [];
  while (true) {
    const line = await askTerminal(pc.cyan(`\n${session.model} · ${session.mode} > `), history);
    if (line === undefined) return;
    yield line;
  }
}

export async function chat(session: AgentSession, turn: (text: string) => Promise<unknown>): Promise<void> {
  const interactive = process.stdin.isTTY;
  if (interactive) console.error(`\n${pc.bold("chatrig")} · ${session.cwd}\n/help for commands, /exit to leave. Ctrl+C cancels a running turn.`);
  for await (const input of lines(session)) {
    const text = input.trim();
    if (!text) continue;
    const [command, ...args] = text.split(/\s+/);
    const value = args.join(" ");
    try {
      if (command === "/exit" || command === "/quit") break;
      if (command === "/help") console.error(chatHelp);
      else if (command === "/new") {
        session.resetConversation();
        console.error("Ready for a new chat.");
      } else if (command === "/model") {
        if (value) {
          const service = serviceOfModel(value);
          if (!inService(service, () => readCachedModelsSync(session.account)).models.some((model) => model.id === value)) {
            throw new Error(`Unknown model. Run chatrig models ${service} or refresh the model list.`);
          }
          session.setModel(value);
        }
        console.error(`Model: ${session.model}`);
      } else if (command === "/mode") {
        if (value) {
          const mode = normalizePermissionMode(value);
          if (!mode) throw new Error("Use /mode plan, ask, auto-edit or full-access.");
          session.mode = mode;
        }
        console.error(`Mode: ${session.mode}`);
      } else if (command === "/compact") {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        process.on("SIGINT", cancel);
        try {
          console.error(await session.compactNow(controller.signal));
        } catch (err) {
          if (!controller.signal.aborted) throw err;
          console.error(pc.yellow("[compaction cancelled]"));
          if (!interactive) {
            process.exitCode = 130;
            break;
          }
        } finally {
          process.off("SIGINT", cancel);
        }
      } else {
        const mode = session.mode;
        try {
          // Ctrl+C on piped input ends the chat: the next lines were written to follow this one.
          if (await turn(input) === "cancelled" && !interactive) {
            process.exitCode = 130;
            break;
          }
        } finally {
          session.mode = mode;
        }
      }
    } catch (err) {
      if (!interactive) throw err;
      console.error(pc.red((err as Error).message));
    }
  }
  // A provisional id is one the service has not heard of: there is nothing to resume by it.
  if (interactive && session.chatId && !isProvisionalChatId(session.chatId)) console.error(`Continue with chatrig chat --account ${session.account} --resume ${session.chatId}`);
}

export function comparisonModels(raw?: string): string[] {
  const models = (raw ?? "").split(",").map((part) => {
    const name = part.trim();
    const service = SERVICES.find((one) => one === name);
    if (service) return defaultModelFor(service);
    // Qwen's reasoning models are named QwQ and QVQ; other ids of its list count too.
    const qwen = () => /^q(wen|wq|vq)/i.test(name) || inService("qwen", () => readCachedModelsSync()).models.some((model) => model.id === name);
    if (!name || (serviceOfModel(name) === "qwen" && !qwen())) {
      throw new Error("Choose two or more services or model IDs, e.g. chatrig compare -m qwen,claude \"Review this project\".");
    }
    return name;
  });
  if (models.length < 2 || new Set(models).size !== models.length) throw new Error("Choose at least two distinct models with -m, e.g. -m qwen,claude.");
  return models;
}

/** Different services can run concurrently. Models on one service share a tab and run in order. */
export async function compare(
  models: string[], prompt: string, json: boolean, create: (model: string) => AgentSession,
): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  const results = new Map<string, { model: string; service: string; text?: string; chat_id?: string; chat_url?: string; error?: string }>();
  try {
    await Promise.all(SERVICES.map(async (service) => {
      for (const model of models.filter((name) => serviceOfModel(name) === service)) {
        if (controller.signal.aborted) {
          results.set(model, { model, service, error: "cancelled" });
          continue;
        }
        if (!json) console.error(pc.dim(`Asking ${model} on ${serviceName(service)} in plan mode...`));
        let session: AgentSession | undefined;
        try {
          session = create(model);
          const result = await session.runTurn(prompt, {}, controller.signal);
          results.set(model, {
            model, service, text: result.text, chat_id: result.chatId,
            chat_url: result.chatId ? session.chatLink(result.chatId) : undefined,
            error: result.stopReason === "end_turn" ? undefined : result.stopReason,
          });
        } catch (err) {
          results.set(model, { model, service, error: (err as Error).message });
        } finally {
          await session?.backend.close?.().catch(() => {});
        }
      }
    }));
  } finally {
    process.off("SIGINT", cancel);
  }
  const ordered = models.map((model) => results.get(model)!);
  if (ordered.some((result) => result.error)) process.exitCode = controller.signal.aborted ? 130 : 1;
  if (json) console.log(JSON.stringify(ordered, null, 2));
  else for (const result of ordered) {
    console.log(pc.bold(`\n${result.model}`));
    if (result.text) console.log(result.text);
    if (result.error) console.error(pc.red(`${result.model}: ${result.error}`));
    if (result.chat_url) console.log(pc.dim(result.chat_url));
  }
}
