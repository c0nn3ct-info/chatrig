import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import pc from "picocolors";
import {
  currentAccount, defaultModelFor, inService, isHeadlessMode, isMockBackendEnabled,
  needsRemoteDisplay, serviceName, SERVICES, showsWindow, type HarnessProvider,
} from "../config.js";
import { findChromeExecutable, findFreeLoopbackPort, stopWindowedBrowser } from "../browser/broker.js";
import { viewerSocket, withRemoteDisplay, type RemoteDisplay } from "../browser/login-display.js";
import { backendInScope } from "../backends.js";
import { GeminiBackend } from "../gemini/backend.js";
import { BrowserQwenBackend } from "../qwen/browser-backend.js";
import { pasteFromTerminal } from "./login-paste.js";
import { askTerminal } from "./terminal.js";
import { readLimitsCache } from "../qwen/limits.js";

export interface LoginOptions {
  all?: boolean;
  remote?: boolean;
  local?: boolean;
  ssh?: string;
  cdp?: string;
  timeout: string;
  emailFile?: string;
  passwordFile?: string;
  codeFile?: string;
}

export function loginPlan(service: HarnessProvider | undefined, opts: LoginOptions) {
  const seconds = Number(opts.timeout);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error("--timeout must be 1 to 86400 seconds.");
  const files = !!(opts.emailFile || opts.passwordFile || opts.codeFile);
  if (files && (!opts.emailFile || !opts.passwordFile || (service && service !== "gemini"))) {
    throw new Error("Credential files require Gemini, --email-file and --password-file together.");
  }
  if (opts.all && (service || files)) throw new Error("Choose --all or a single service.");
  if (opts.local && (opts.remote || opts.ssh)) throw new Error("Choose either --local or remote login.");
  if ((opts.remote || opts.ssh) && (opts.cdp || files)) {
    throw new Error("Remote login uses its own Chrome. Omit --cdp, CHATRIG_CDP_URL and credential files.");
  }
  if (opts.ssh !== undefined && !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(opts.ssh)) {
    throw new Error("Use --ssh user@host or an SSH config alias. Set the port in your SSH config.");
  }
  const remote = opts.remote || !!opts.ssh || (!opts.local && !opts.cdp && !files && needsRemoteDisplay());
  return { seconds, files, remote, services: service ? [service] : files ? ["gemini" as const] : SERVICES };
}

const ready = "VNC viewer ready";

export function forwarding(port: number, socket: string): string {
  return `127.0.0.1:${port}:${socket}`;
}

/** Start an interactive remote login and keep the tunnel tied to its lifetime. */
async function overSsh(host: string, service: HarnessProvider | undefined, seconds: number, all?: boolean): Promise<void> {
  const port = await findFreeLoopbackPort();
  const id = randomBytes(16).toString("hex");
  const url = `vnc://127.0.0.1:${port}`;
  // The remote shell gets only generated values, a canonical service and a validated account.
  const command = `CHATRIG_LOGIN_TUNNEL=${id}:${port} chatrig login ${service ?? (all ? "--all" : "")} --remote --account ${currentAccount()} --timeout ${seconds}`;
  const ssh = spawn("ssh", [
    "-t", "-x", "-S", "none", "-o", "ExitOnForwardFailure=yes", "-L", forwarding(port, viewerSocket(id)), "--", host, command,
  ], { stdio: ["inherit", "pipe", "inherit"] });
  let opened = false;
  let tail = "";
  ssh.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    process.stderr.write(chunk);
    if (opened || process.platform !== "darwin") return;
    if ((tail + chunk).includes(ready)) {
      opened = true;
      const app = spawn("open", [url], { stdio: "ignore" });
      app.on("error", () => console.error(`Open ${url} in Screen Sharing.`));
    }
    tail = (tail + chunk).slice(-ready.length);
  });
  const [code] = await once(ssh, "close");
  if (code === 127) throw new Error("Install chatrig on the server and put it on the SSH command PATH.");
  process.exitCode = code ?? 1;
}

function showViewer(display: RemoteDisplay, forwardedPort?: number): void {
  const port = forwardedPort ?? 5901;
  if (!forwardedPort) {
    const [, , address, sshPort] = process.env.SSH_CONNECTION?.split(/\s+/) ?? [];
    const user = os.userInfo().username;
    const host = address && net.isIP(address) && /^[\w][\w.-]*$/.test(user) ? `${user}@${address}` : "user@host";
    const customPort = sshPort && /^\d+$/.test(sshPort) && sshPort !== "22" ? ` -p ${sshPort}` : "";
    console.error("On your computer, run this in another terminal (adjust the SSH destination if needed):");
    console.error(`  ssh -N -o ExitOnForwardFailure=yes${customPort} -L ${forwarding(port, display.socket)} -- ${host}`);
    console.error("Leave it running until sign-in finishes, then press Ctrl+C there.");
  }
  console.error(`${ready} at vnc://127.0.0.1:${port}  (macOS: open vnc://127.0.0.1:${port})`);
  // Remote login requires a terminal on both sides. Never pass this password in argv or a URL.
  process.stderr.write(`Temporary viewer password: ${display.password}\n`);
  console.error("Use this password only for the viewer. Complete sign-in and verification inside Chrome.");
}

async function waitForQwen(backend: BrowserQwenBackend, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await backend.checkAuthStatus({ createTabIfMissing: false })).authenticated) {
      await backend.listModels(true).catch(() => {});
      await backend.completePendingCheck(Math.max(end - Date.now(), 60_000), (text) => console.error(text))
        .catch((err: Error) => console.error(`Signed in, but a test message failed: ${err.message}`));
      return true;
    }
    await delay(Math.min(2000, end - Date.now()));
  }
  return false;
}

async function signIn(opts: LoginOptions, timeoutMs: number): Promise<boolean> {
  const backend = backendInScope({ cdpUrl: opts.cdp, headless: opts.emailFile ? undefined : false });
  try {
    if (backend instanceof GeminiBackend && opts.emailFile && opts.passwordFile) {
      const read = (file: string) => fs.readFileSync(file, "utf8").trim();
      const email = read(opts.emailFile);
      const password = read(opts.passwordFile);
      if (!email || !password) throw new Error("The email and password files must both be non-empty.");
      const codeFile = opts.codeFile;
      await backend.signInWithPassword({ email, password, code: codeFile ? () => read(codeFile) : undefined });
      await backend.getUsageLimits().catch(() => {});
      return true;
    }
    await backend.openLoginWindow();
    const signedIn = backend instanceof BrowserQwenBackend
      ? await waitForQwen(backend, timeoutMs) : await backend.waitForSignIn(timeoutMs);
    // A fresh limits reading records the account as signed in (again); Qwen Web's saved session does that itself.
    if (signedIn && !(backend instanceof BrowserQwenBackend)) await backend.getUsageLimits?.().catch(() => {});
    return signedIn;
  } finally {
    await backend.close();
  }
}

export function selectedServices(input: string): HarnessProvider[] {
  const choice = input.trim().toLowerCase();
  if (!choice || choice === "all") return [...SERVICES];
  const selected = choice.split(/[ ,]+/).map((part) => {
    const match = SERVICES.find((service, index) => part === service || part === String(index + 1));
    if (!match) throw new Error("Enter service names or numbers, e.g. 1,3.");
    return match;
  });
  return [...new Set(selected)];
}

async function chooseServices(): Promise<HarnessProvider[]> {
  console.error(pc.bold(`Sign in · account ${currentAccount()}`));
  for (const [i, service] of SERVICES.entries()) console.error(`  ${i + 1}  ${serviceName(service)}`);
  while (true) {
    const choice = await askTerminal("Choose services (e.g. 1,3), or Enter for all: ");
    if (choice === undefined) throw new Error("Sign-in cancelled.");
    try {
      return selectedServices(choice);
    } catch (error) {
      console.error(pc.yellow((error as Error).message));
    }
  }
}

export async function login(service: HarnessProvider | undefined, opts: LoginOptions): Promise<void> {
  const { seconds, remote, files, services: defaults } = loginPlan(service, opts);
  if (remote && (!process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error("Remote sign-in needs a terminal for the temporary viewer password. Use ssh -t or run chatrig login --ssh user@host from your terminal.");
  }
  if (isMockBackendEnabled()) throw new Error("Login is unavailable with CHATRIG_MOCK_BACKEND enabled.");
  if (opts.ssh) return overSsh(opts.ssh, service, seconds, opts.all);
  const services = !opts.all && !service && !files && process.stdin.isTTY && process.stderr.isTTY
    ? await chooseServices() : defaults;
  const run = async (display?: RemoteDisplay) => {
    /** Services whose sign-in ran out of time; the rest still get their turn. */
    const late: HarnessProvider[] = [];
    for (const [i, one] of services.entries()) {
      const name = serviceName(one);
      const account = currentAccount();
      const prefix = services.length > 1 ? `[${i + 1}/${services.length}] ` : "";
      console.error(pc.bold(`${prefix}${name} · account ${account}`));
      if (!files) console.error(`Complete sign-in in Chrome (${seconds}s, Ctrl+C to cancel).`);
      const task = () => inService(one, () => signIn(opts, seconds * 1000));
      let ok: boolean;
      try {
        ok = display ? await display.run(task, seconds * 1000) : await task();
      } catch (error) {
        if (!(error instanceof Error && error.name === "TimeoutError" && display)) throw error;
        ok = false;
      }
      if (!ok) {
        late.push(one);
        if (i < services.length - 1) console.error(pc.yellow(`Timed out waiting for ${name}; going on with the next.`));
        continue;
      }
      await inService(one, async () => {
        if (!display && !files && !opts.cdp && !showsWindow() && isHeadlessMode()) await stopWindowedBrowser();
        const plan = readLimitsCache()?.limits.plan?.name;
        console.log(pc.green(`Signed in to ${name}${plan ? ` (${plan})` : ""}.`));
        console.error(`Try: chatrig --account ${account} -m ${defaultModelFor(one)} --mode plan -p "Explain this project"`);
      });
    }
    if (late.length) {
      const account = currentAccount();
      const retries = late.map((one) => `chatrig login ${one} --account ${account} --timeout ${Math.min(86400, seconds * 2)}`);
      throw new Error(`Timed out waiting for ${late.map(serviceName).join(", ")}. Retry on this machine with ${retries.join(" and ")}.`);
    }
  };
  if (!remote) return run();
  findChromeExecutable();
  const tunnel = /^([0-9a-f]{32}):(\d{1,5})$/.exec(process.env.CHATRIG_LOGIN_TUNNEL ?? "");
  await withRemoteDisplay(tunnel?.[1] ?? randomBytes(16).toString("hex"), async (display) => {
    showViewer(display, tunnel ? Number(tunnel[2]) : undefined);
    const release = pasteFromTerminal(display.press);
    try {
      await run(display);
    } finally {
      release();
    }
  });
}
