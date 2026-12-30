import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pressKeys } from "./vnc-keys.js";

interface LoginDisplay {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  chrome?: ChildProcess;
}

// Only the Chrome launched for this sign-in gets the temporary display.
// In particular the detached helper daemon must never inherit it.
export const loginDisplay = new AsyncLocalStorage<LoginDisplay>();

/** Enough for a viewer that signs in on a second connection, and for a reconnect. */
const MAX_VIEWERS = 4;

export function viewerSocket(id: string): string {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid remote login ID.");
  return `/tmp/chatrig-login-${id}/viewer`;
}

export function missingDisplayTools(): string[] {
  return ["Xvfb", "x11vnc"].filter((tool) => !(process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, tool), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }));
}

async function stop(child?: ChildProcess): Promise<void> {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, "exit").catch(() => {});
  child.kill("SIGTERM");
  await Promise.race([done, delay(3000, undefined, { ref: false })]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function displayNumber(x: ChildProcess, signal: AbortSignal): Promise<string> {
  // Xvfb chooses a free display atomically and writes its number to -displayfd.
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const [data] = await once(x.stdout!, "data", { signal: timeout });
  const number = String(data).trim();
  if (!/^\d+$/.test(number)) throw new Error("Xvfb did not report a display number.");
  return `:${number}`;
}

export interface RemoteDisplay {
  socket: string;
  password: string;
  /** Presses X keysyms on the private screen, as if typed in the viewer. */
  press(keys: number[]): Promise<void>;
  run<T>(fn: () => Promise<T>, timeoutMs: number): Promise<T>;
}

/** One private Linux display per login, with no network listener for X or VNC. */
export async function withRemoteDisplay(
  id: string,
  fn: (display: RemoteDisplay) => Promise<void>,
): Promise<void> {
  if (process.platform !== "linux") throw new Error("Remote login needs a Linux server. From this computer use chatrig login --ssh user@host.");
  const missing = missingDisplayTools();
  if (missing.length) throw new Error(`Missing ${missing.join(", ")}. On Debian or Ubuntu run: sudo apt install xvfb x11vnc`);
  const socket = viewerSocket(id);
  const dir = path.dirname(socket);
  const auth = path.join(dir, "Xauthority");
  const passwordFile = path.join(dir, "password");
  const keyboard = path.join(dir, "keyboard");
  const password = randomBytes(6).toString("base64url"); // VNC uses exactly eight bytes.
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Remote login cancelled."));
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let x: ChildProcess | undefined;
  const viewers = new Set<ChildProcess>();
  const servers: net.Server[] = [];
  // Exclusive creation: never follow, reuse or remove a pre-existing path.
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const signal of signals) process.on(signal, cancel);
  try {
    // Xauthority FamilyWild, empty address and display number (assigned by Xvfb),
    // followed by the length-prefixed protocol name and a fresh 16-byte cookie.
    fs.writeFileSync(auth, Buffer.concat([
      Buffer.from([255, 255, 0, 0, 0, 0, 0, 18]), Buffer.from("MIT-MAGIC-COOKIE-1"),
      Buffer.from([0, 16]), randomBytes(16),
    ]), { mode: 0o600 });
    fs.writeFileSync(passwordFile, password + "\n", { mode: 0o600 });
    x = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1280x820x24", "-nolisten", "tcp", "-noreset", "-auth", auth],
      { stdio: ["ignore", "pipe", "ignore"] });
    const failed = () => controller.abort(new Error("Xvfb stopped. Check your xvfb installation and permissions on /tmp."));
    x.once("error", failed).once("exit", failed);
    const DISPLAY = await displayNumber(x, controller.signal);
    const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY, XAUTHORITY: auth, XDG_SESSION_TYPE: "x11" };
    delete env.WAYLAND_DISPLAY;

    // inetd hands x11vnc only the accepted SSH stream. No public VNC port,
    // no clipboard or file transfer. macOS Screen Sharing asks for the password on one
    // connection and signs in on another, so every connection gets its own x11vnc.
    const serve = async (address: string, access: string[]) => {
      // Counted per socket, so that open viewers never leave the keyboard without a connection.
      let open = 0;
      const listener = net.createServer({ pauseOnConnect: true }, (client) => {
        if (open < MAX_VIEWERS && !controller.signal.aborted) {
          const child = spawn("x11vnc", [
            "-norc", "-inetd", "-q", "-display", DISPLAY, ...access,
            "-nosel", "-noremote", "-nolookup", "-noipv6", "-desktop", "chatrig login",
          ], { env, stdio: [client, client, "ignore"] });
          viewers.add(child);
          open += 1;
          child.once("error", () => controller.abort(new Error("Could not start x11vnc.")));
          child.once("close", () => { open -= 1; viewers.delete(child); });
        }
        client.destroy();
      });
      servers.push(listener);
      listener.on("error", () => controller.abort(new Error("The private viewer socket failed.")));
      listener.listen(address);
      await once(listener, "listening", { signal: controller.signal });
      fs.chmodSync(address, 0o600);
    };
    await serve(socket, ["-passwdfile", passwordFile]);
    // For press() only. The directory is private to this user and SSH does not forward this socket.
    await serve(keyboard, ["-nopw"]);
    await fn({
      socket, password,
      press: (keys) => pressKeys(net.connect(keyboard), keys),
      async run(task, timeoutMs) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
        const scope: LoginDisplay = { env, signal };
        signal.throwIfAborted();
        const aborted = new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        try {
          return await Promise.race([loginDisplay.run(scope, task), aborted]);
        } finally {
          // Let this Chrome save its profile before closing its X server.
          await stop(scope.chrome);
        }
      },
    });
  } catch (err) {
    throw controller.signal.reason ?? err;
  } finally {
    controller.abort();
    for (const server of servers) server.close();
    await Promise.all([...viewers].map(stop));
    await stop(x);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const signal of signals) process.off(signal, cancel);
  }
}
