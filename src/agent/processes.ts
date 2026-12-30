import { spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type { Socket } from "node:net";

/** How long output may still arrive after a shell has exited. */
const DRAIN_MS = 1_000;

/** Signals a detached child and everything it started. */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Every process with its parent's id and its group. */
function processTable(): Array<{ pid: number; parent: number; group: number }> {
  if (process.platform === "linux") {
    return fs.readdirSync("/proc").flatMap((entry) => {
      if (!/^\d+$/.test(entry)) return [];
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
        // After the name, which may hold spaces: state, parent, group.
        const [, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return [{ pid: Number(entry), parent: Number(parent), group: Number(group) }];
      } catch {
        return [];
      }
    });
  }
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 5_000 });
  return (ps.stdout ?? "").split("\n").flatMap((line) => {
    const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
    return pid ? [{ pid, parent, group }] : [];
  });
}

/**
 * Signals a child that is not detached (it keeps the terminal, so it has no group of its own) and everything it
 * started, found by parent id. On Linux, `mark`, an entry of the child's environment, also finds what lost its parent
 * on the way. Returns the ids signalled; handed in as `found`, a second signal reaches those orphaned by the first.
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals, mark: string, found = new Set<number>()): Set<number> {
  const table = processTable();
  if (child.pid && child.exitCode === null && child.signalCode === null) found.add(child.pid);
  if (process.platform === "linux") {
    // Orphans stay in chatrig's group; a daemon that left it is not the hook's to take down.
    const own = table.find(({ pid }) => pid === process.pid)?.group;
    for (const { pid, group } of table) {
      if (group !== own || pid === process.pid) continue;
      try {
        if (`\0${fs.readFileSync(`/proc/${pid}/environ`, "utf8")}`.includes(`\0${mark}\0`)) found.add(pid);
      } catch {
        // gone, or not ours to read
      }
    }
  }
  // Until a pass adds none: a child may be listed before its parent.
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const { pid, parent } of table) if (found.has(parent)) found.add(pid);
  }
  for (const pid of found) {
    try {
      process.kill(pid, signal);
    } catch {
      // ended already
    }
  }
  return found;
}

/**
 * Calls `done` once the child has exited and its output is read. A program the command left running
 * (`server &`, a daemon) holds the pipes open, so they are not waited for longer than a moment.
 */
export function afterExit(child: ChildProcess, done: (code: number | null, left: boolean) => void): void {
  let finished = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = (code: number | null, left: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    done(code, left);
  };
  child.on("exit", (code) => {
    timer = setTimeout(() => {
      // What it still prints is read and dropped: closing the pipes would end it at its next line (SIGPIPE).
      for (const stream of [child.stdout, child.stderr] as Array<Socket | null>) {
        stream?.removeAllListeners("data");
        stream?.on("error", () => {});
        stream?.resume();
        stream?.unref();
      }
      finish(code, true);
    }, DRAIN_MS);
  });
  child.on("close", (code) => finish(code, false));
}
