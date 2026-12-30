import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Browser } from "playwright-core";
import {
  DEFAULT_QWEN_ORIGIN,
  currentAccount,
  DEFAULT_ACCOUNT,
  ensureHarnessDirs,
  getCdpUrlOverride,
  getChromePathOverride,
  getHarnessPaths,
  isHeadlessMode,
} from "../config.js";
import { BrowserUnavailableError } from "../errors.js";
import { loginDisplay } from "./login-display.js";

export interface BrowserState {
  cdpUrl: string;
  port: number;
  pid?: number;
  headless?: boolean;
  userDataDir: string;
  createdAt: string;
}

export interface AcquiredBrowser {
  browser: Browser;
  cdpUrl: string;
  launchedNew: boolean;
  /** Whether the harness launched this Chrome without a window. */
  headless?: boolean;
  close(): Promise<void>;
}

/** Installed browsers in their usual places, before Playwright's Chromium. */
export const CHROME_CANDIDATES: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  // Google's and Brave's packages put the browser under /opt; distributions put Chromium on the PATH.
  linux: [
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/opt/brave.com/brave/brave",
  ],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Keep help and cached commands independent of Playwright's startup cost.
const requireFromHere = createRequire(import.meta.url);
function loadChromium(): typeof import("playwright-core").chromium {
  return requireFromHere("playwright-core").chromium;
}

export function findChromeExecutable(): string {
  const override = getChromePathOverride();
  if (override) {
    if (fs.existsSync(override)) return override;
    throw new BrowserUnavailableError(
      `CHATRIG_CHROME_PATH points to non-existent binary: ${override}`,
    );
  }

  for (const candidate of CHROME_CANDIDATES[process.platform] ?? []) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const pwPath = loadChromium().executablePath();
    if (pwPath && fs.existsSync(pwPath)) {
      return pwPath;
    }
  } catch {
    // ignore
  }

  // Fallback check for cached Playwright Chromium binaries on macOS
  const pwCacheDir = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (fs.existsSync(pwCacheDir)) {
    const dirs = fs
      .readdirSync(pwCacheDir)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates = [
        path.join(
          pwCacheDir,
          dir,
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        path.join(
          pwCacheDir,
          dir,
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        ),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }

  throw new BrowserUnavailableError(
    "Could not find Google Chrome or Playwright Chromium. Install Google Chrome or set CHATRIG_CHROME_PATH.",
  );
}

export async function probeCdpEndpoint(cdpUrl: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const base = cdpUrl.replace(/\/+$/, "");
    const res = await fetch(`${base}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const json = (await res.json()) as Record<string, unknown>;
    return typeof json.webSocketDebuggerUrl === "string" || typeof json.Browser === "string";
  } catch {
    return false;
  }
}

export async function ensureCdpPageTarget(
  cdpUrl: string,
  targetUrl = `${DEFAULT_QWEN_ORIGIN}/`,
): Promise<void> {
  const base = cdpUrl.replace(/\/+$/, "");
  try {
    const listRes = await fetch(`${base}/json/list`, {
      signal: AbortSignal.timeout(2000),
    });
    if (listRes.ok) {
      const targets = (await listRes.json()) as Array<{ type?: string }>;
      if (Array.isArray(targets) && targets.some((t) => t?.type === "page")) {
        return;
      }
    }
  } catch {
    // Fall through and try creating a target anyway
  }

  const newTargetUrl = `${base}/json/new?${encodeURIComponent(targetUrl)}`;
  try {
    const putRes = await fetch(newTargetUrl, {
      method: "PUT",
      signal: AbortSignal.timeout(3000),
    });
    if (putRes.status === 405) {
      await fetch(newTargetUrl, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
    }
  } catch {
    // Ignore: connectOverCDP will surface any actual connection failure
  }
}

export function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate loopback port.")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/** Whether `pid` is the Chrome that the harness launched with its own profile. */
export function isHarnessChrome(pid: number, profileDir: string): boolean {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try {
    const arg = `--user-data-dir=${profileDir}`;
    if (process.platform === "linux") {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(arg);
    }
    const command = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
    return ` ${command.trim()} `.includes(` ${arg} `);
  } catch {
    return false;
  }
}

/**
 * Whether the browser answering at a saved endpoint runs on this profile. Chrome writes its port and browser id to
 * DevToolsActivePort; this covers a Chrome whose recorded pid was a launcher that has exited.
 */
async function answersForProfile(state: BrowserState, profileDir: string): Promise<boolean> {
  try {
    const [port, browserPath = ""] = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").split("\n");
    const res = await fetch(`${state.cdpUrl.replace(/\/+$/, "")}/json/version`, { signal: AbortSignal.timeout(1500) });
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
    return Number(port) === state.port && browserPath.trim() !== "" && Boolean(webSocketDebuggerUrl?.endsWith(browserPath.trim()));
  } catch {
    return false;
  }
}

/**
 * Waits for a Chrome that was told to stop: a launch on its profile would hand itself to the dying process and exit.
 * One that hangs is killed.
 */
async function waitForExit(pid: number, profileDir: string): Promise<void> {
  const killAt = Date.now() + 5_000;
  while (isHarnessChrome(pid, profileDir) && Date.now() < killAt + 2_000) {
    if (Date.now() >= killAt) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        return;
      }
    }
    await sleep(100);
  }
}

/**
 * Stops the harness Chrome of the current service when it runs with a window.
 * `chatrig login` calls it for a web chat that runs headless: otherwise later
 * requests would connect to the sign-in window and keep it until Chrome idles
 * out. A headless Chrome, a state file without the window flag and a pid that
 * is not this profile's Chrome are left alone.
 */
export async function stopWindowedBrowser(account?: string): Promise<boolean> {
  const state = readSavedBrowserState(account);
  if (!state?.pid || state.headless !== false) return false;
  if (!isHarnessChrome(state.pid, getHarnessPaths(account).chromeProfileDir)) return false;
  try {
    process.kill(state.pid, "SIGTERM");
  } catch {
    return false;
  }
  // Chrome saves the profile (cookies included) on SIGTERM; wait until it stops listening.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && (await probeCdpEndpoint(state.cdpUrl, 400))) await sleep(150);
  return true;
}

export function readSavedBrowserState(account?: string): BrowserState | null {
  const { browserStatePath } = getHarnessPaths(account);
  if (!fs.existsSync(browserStatePath)) return null;
  try {
    const raw = fs.readFileSync(browserStatePath, "utf8");
    const parsed = JSON.parse(raw) as BrowserState;
    if (parsed && typeof parsed.cdpUrl === "string" && typeof parsed.port === "number") {
      return parsed;
    }
  } catch {
    // ignore corrupt state
  }
  return null;
}

function writeSavedBrowserState(state: BrowserState, account?: string): void {
  const paths = ensureHarnessDirs(account);
  fs.writeFileSync(paths.browserStatePath, JSON.stringify(state, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(paths.browserStatePath, 0o600);
  } catch {
    // ignore
  }
}

// Longer than a launch takes (stopping a headless Chrome, 15 s for CDP, connecting).
const LOCK_WAIT_MS = 45_000;
// A lock that names no process was left while it was being written.
const LOCK_UNNAMED_MS = 10_000;
// No launch holds the lock this long: its pid now belongs to another program.
const LOCK_ABANDONED_MS = 5 * 60_000;

/** The pid a lock names, if any, and whether nothing will ever release it. */
function inspectLock(lockPath: string): { pid?: number; abandoned: boolean } {
  try {
    const age = Date.now() - fs.statSync(lockPath).mtimeMs;
    const pid = Number(fs.readFileSync(lockPath, "utf8").split("\n")[0]);
    if (!Number.isSafeInteger(pid) || pid < 1) return { abandoned: age > LOCK_UNNAMED_MS };
    if (age > LOCK_ABANDONED_MS) return { pid, abandoned: true };
    try {
      process.kill(pid, 0);
      return { pid, abandoned: false };
    } catch (err) {
      return { pid, abandoned: (err as NodeJS.ErrnoException).code === "ESRCH" };
    }
  } catch {
    return { abandoned: false }; // released meanwhile
  }
}

/** Removes an abandoned lock. One waiter at a time, so none removes the lock another has just taken. */
function removeAbandonedLock(lockPath: string): void {
  const guard = `${lockPath}.takeover`;
  try {
    fs.closeSync(fs.openSync(guard, "wx", 0o600));
  } catch {
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > LOCK_UNNAMED_MS) fs.unlinkSync(guard);
    } catch {
      // its owner removed it
    }
    return;
  }
  try {
    if (inspectLock(lockPath).abandoned) fs.rmSync(lockPath, { force: true });
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

async function withBrokerLock<T>(account: string, fn: () => Promise<T>): Promise<T> {
  const paths = ensureHarnessDirs(account);
  const lockPath = path.join(paths.accountHome, "browser.lock");
  const own = `${process.pid}\n${randomUUID()}\n`;
  const deadline = Date.now() + LOCK_WAIT_MS;

  while (true) {
    try {
      fs.writeFileSync(lockPath, own, { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = inspectLock(lockPath);
    if (held.abandoned) {
      removeAbandonedLock(lockPath);
      if (!fs.existsSync(lockPath)) continue;
    }
    if (Date.now() > deadline) {
      throw new BrowserUnavailableError(
        `Another chatrig process${held.pid ? ` (pid ${held.pid})` : ""} is still starting Chrome for this profile. ` +
          `Try again shortly; if no chatrig is running, delete ${lockPath}.`,
      );
    }
    await sleep(150);
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.readFileSync(lockPath, "utf8") === own) fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Stops a Chrome that never became usable: with no browser.json nothing would ever close it, and it keeps the
 * profile from the next launch. Spawned detached, it leads a group with its helpers (and, behind a wrapper
 * script, the browser itself), so the whole group is signalled.
 */
async function stopUnreadyChrome(child: ChildProcess | undefined): Promise<void> {
  const pid = child?.pid;
  if (!pid) return;
  const send = (signal: NodeJS.Signals | 0) => {
    try {
      process.kill(process.platform === "win32" ? pid : -pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  if (!send("SIGTERM")) return;
  const deadline = Date.now() + 2_000;
  while (send(0) && Date.now() < deadline) await sleep(50);
  send("SIGKILL");
}

export async function getBrokerDiagnostics(account?: string, cdpUrl?: string, offline = false): Promise<{
  chromeExecutable?: string;
  chromeError?: string;
  state: BrowserState | null;
  alive: boolean;
}> {
  let chromeExecutable: string | undefined;
  let chromeError: string | undefined;
  try {
    chromeExecutable = findChromeExecutable();
  } catch (err) {
    chromeError = (err as Error).message;
  }

  const cdpOverride = cdpUrl ?? getCdpUrlOverride();
  const state = readSavedBrowserState(account);
  const targetUrl = cdpOverride ?? state?.cdpUrl;
  const alive = !offline && targetUrl && !/^wss?:/i.test(targetUrl) ? await probeCdpEndpoint(targetUrl) : false;
  return { chromeExecutable, chromeError, state, alive };
}

export async function acquireBrowser(opts?: {
  cdpUrl?: string;
  headless?: boolean;
  initialUrl?: string;
  /** Qwen account whose Chrome profile to use (default: this process's account). */
  account?: string;
}): Promise<AcquiredBrowser> {
  const account = opts?.account ?? currentAccount();
  const chromium = loadChromium();
  const display = loginDisplay.getStore();
  display?.signal.throwIfAborted();
  // CHATRIG_CDP_URL points at one Chrome, so it serves only this process's own account.
  const cdpOverride = opts?.cdpUrl?.trim() || (account === currentAccount() ? getCdpUrlOverride() : undefined);
  if (display && cdpOverride) throw new BrowserUnavailableError("Remote login requires chatrig's own Chrome.");
  if (cdpOverride && /^wss?:\/\//i.test(cdpOverride)) {
    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(cdpOverride, { noDefaults: true, timeout: 10_000 });
    } catch {
      // Browser WebSocket URLs can contain access tokens.
      throw new BrowserUnavailableError("Cannot connect to the browser CDP WebSocket.");
    }
    return { browser, cdpUrl: cdpOverride, launchedNew: false, close: () => browser.close().catch(() => {}) };
  }
  if (cdpOverride) {
    const alive = await probeCdpEndpoint(cdpOverride, 3000);
    if (!alive) {
      throw new BrowserUnavailableError(
        "Cannot reach the configured Chrome CDP endpoint. Check its address and --remote-debugging-port.",
      );
    }
    await ensureCdpPageTarget(cdpOverride, opts?.initialUrl ?? `${DEFAULT_QWEN_ORIGIN}/`);
    const browser = await chromium.connectOverCDP(cdpOverride);
    return {
      browser,
      cdpUrl: cdpOverride,
      launchedNew: false,
      close: async () => {
        await browser.close().catch(() => {});
      },
    };
  }

  return withBrokerLock(account, async () => {
    display?.signal.throwIfAborted();
    const existing = readSavedBrowserState(account);
    const wantsVisibleWindow = opts?.headless === false;
    const profileDir = getHarnessPaths(account).chromeProfileDir;
    const ours = Boolean(existing?.pid) && isHarnessChrome(existing!.pid!, profileDir);
    let alive = Boolean(existing) && (await probeCdpEndpoint(existing!.cdpUrl, 1500));
    // Slow is not dead: our own Chrome gets longer before it is stopped.
    if (!alive && ours) alive = await probeCdpEndpoint(existing!.cdpUrl, 5_000);
    // The port of a Chrome that is gone may now be another profile's, signed in as someone else.
    if (alive && existing!.pid && !ours && !(await answersForProfile(existing!, profileDir))) alive = false;
    if (existing && alive) {
      if (display && (!display.chrome || existing.pid !== display.chrome.pid) && (existing.headless !== true || !existing.pid)) {
        throw new BrowserUnavailableError("This profile already has a Chrome window. Close it before remote login or use --account <name>.");
      }
      if (wantsVisibleWindow && existing.headless === true && existing.pid) {
        if (!isHarnessChrome(existing.pid, getHarnessPaths(account).chromeProfileDir)) {
          throw new BrowserUnavailableError("Cannot confirm that the running Chrome belongs to this profile. Close it before signing in.");
        }
        display?.signal.throwIfAborted();
        try {
          process.kill(existing.pid, "SIGTERM");
        } catch {
          // ignore
        }
        const stopDeadline = Date.now() + 4000;
        while (await probeCdpEndpoint(existing.cdpUrl, 400)) {
          display?.signal.throwIfAborted();
          if (Date.now() >= stopDeadline) {
            throw new BrowserUnavailableError("The headless Chrome is still running. Wait for it to close, then retry login.");
          }
          await sleep(150);
        }
        await waitForExit(existing.pid, profileDir);
      } else {
        await ensureCdpPageTarget(existing.cdpUrl, opts?.initialUrl ?? `${DEFAULT_QWEN_ORIGIN}/`);
        const browser = await chromium.connectOverCDP(existing.cdpUrl);
        return {
          browser,
          cdpUrl: existing.cdpUrl,
          launchedNew: false,
          headless: existing.headless,
          close: async () => {
            await browser.close().catch(() => {});
          },
        };
      }
    } else if (ours) {
      // Running but not answering: hung, or still shutting down.
      display?.signal.throwIfAborted();
      try {
        process.kill(existing!.pid!, "SIGTERM");
      } catch {
        // gone meanwhile
      }
      await waitForExit(existing!.pid!, profileDir);
    }

    const paths = ensureHarnessDirs(account);
    const executablePath = findChromeExecutable();
    const port = await findFreeLoopbackPort();
    const cdpUrl = `http://127.0.0.1:${port}`;
    const headless = opts?.headless ?? isHeadlessMode();

    const args = [
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${paths.chromeProfileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      ...(display ? ["--ozone-platform=x11", "--window-position=0,0", "--window-size=1280,820"] : []),
      ...(headless ? ["--headless=new", ...headlessDisguise(executablePath)] : []),
      opts?.initialUrl ?? `${DEFAULT_QWEN_ORIGIN}/`,
    ];

    fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
    const chromeLog = path.join(paths.logsDir, account === DEFAULT_ACCOUNT ? "chrome.log" : `chrome-${account}.log`);
    display?.signal.throwIfAborted();
    const logFd = fs.openSync(chromeLog, "a", 0o600);
    let launched: ChildProcess | undefined;
    let spawnFailed = false;
    try {
      const child = spawn(executablePath, args, {
        env: display?.env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      child.once("error", () => { spawnFailed = true; });
      launched = child;
      if (display) display.chrome = child;
      else child.unref();
    } finally {
      fs.closeSync(logFd);
    }

    // Recorded before Chrome is ready: an interrupted launch (Ctrl+C) leaves a detached Chrome that the next one
    // must know of.
    if (launched?.pid) {
      writeSavedBrowserState({
        cdpUrl,
        port,
        pid: launched.pid,
        headless,
        userDataDir: paths.chromeProfileDir,
        createdAt: new Date().toISOString(),
      }, account);
    }

    try {
      const deadline = Date.now() + 15_000;
      let ready = false;
      while (Date.now() < deadline) {
        display?.signal.throwIfAborted();
        if (spawnFailed) throw new BrowserUnavailableError("Could not start Chrome. Check CHATRIG_CHROME_PATH and its permissions.");
        if (await probeCdpEndpoint(cdpUrl, 1000)) {
          ready = true;
          break;
        }
        await sleep(250);
      }

      if (!ready) {
        throw new BrowserUnavailableError(
          `Launched Chrome (${executablePath}) on port ${port}, but CDP did not become ready within 15s. Check ${chromeLog}.`,
        );
      }
    } catch (err) {
      await stopUnreadyChrome(launched);
      fs.rmSync(paths.browserStatePath, { force: true });
      throw err;
    }

    await ensureCdpPageTarget(cdpUrl, opts?.initialUrl ?? `${DEFAULT_QWEN_ORIGIN}/`);
    const browser = await chromium.connectOverCDP(cdpUrl);
    return {
      browser,
      cdpUrl,
      launchedNew: true,
      headless,
      close: async () => {
        await browser.close().catch(() => {});
      },
    };
  });
}

/**
 * Flags that make headless Chrome look like the same Chrome with a window:
 * its own user agent names it "HeadlessChrome", and its screen defaults to
 * 800x600 at scale 1. The client hints, GPU and plugins already match.
 */
export function headlessDisguise(executablePath: string): string[] {
  let major = "";
  try {
    major = execFileSync(executablePath, ["--version"], { encoding: "utf8", timeout: 5_000 }).match(/(\d+)\.\d+\.\d+\.\d+/)?.[1] ?? "";
  } catch {
    // keep Chrome's own user agent
  }
  const platform = process.platform === "darwin"
    ? "Macintosh; Intel Mac OS X 10_15_7"
    : process.platform === "win32" ? "Windows NT 10.0; Win64; x64" : "X11; Linux x86_64";
  const screen = mainScreen();
  return [
    ...(major ? [`--user-agent=Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`] : []),
    `--window-size=${Math.min(1280, screen.width)},${Math.min(800, screen.height - 100)}`,
    // In device pixels.
    `--screen-info={${screen.width * screen.scale}x${screen.height * screen.scale} devicePixelRatio=${screen.scale}}`,
  ];
}

/** The main display (in CSS pixels and its scale), or a common laptop screen. */
function mainScreen(): { width: number; height: number; scale: number } {
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("osascript", ["-l", "JavaScript", "-e",
        'ObjC.import("AppKit"); const s = $.NSScreen.mainScreen; JSON.stringify([s.frame.size.width, s.frame.size.height, s.backingScaleFactor])'],
      { encoding: "utf8", timeout: 5_000 });
      const [width, height, scale] = JSON.parse(out) as number[];
      if (width > 0 && height > 0 && scale > 0) return { width: Math.round(width), height: Math.round(height), scale: Math.round(scale) };
    } catch {
      // fall back below
    }
    return { width: 1512, height: 982, scale: 2 };
  }
  return { width: 1920, height: 1080, scale: 1 };
}
