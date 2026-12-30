import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { quoteArgv, shellInvocation, type SandboxMode } from "./sandbox.js";

// Background shell jobs (dev servers, watchers, long builds). Each job writes
// its output and exit code to files, so it can be inspected after chatrig
// restarts, which T3 does before every turn.

export interface BackgroundJob {
  id: string;
  pid: number;
  command: string;
  cwd: string;
  startedAt: string;
  logPath: string;
  exitPath: string;
  /** Bytes of the log already returned by bashOutput. */
  readOffset: number;
}

export type JobStatus = { state: "running" } | { state: "exited"; exitCode: number } | { state: "stopped" };

const MAX_OUTPUT_BYTES = 30 * 1024;
const JOB_VARIABLE = "CHATRIG_JOB";

/** The command line of a process, or undefined when the system does not tell. */
function commandLine(pid: number): string | undefined {
  try {
    if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return undefined;
  }
  const ps = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  return ps.status === 0 ? ps.stdout : undefined;
}

/** Whether the job's own shell still runs: after a restart of the machine its process id may be another program's. */
function alive(job: BackgroundJob): boolean {
  // 0, 1 and negative ids would signal whole groups of processes.
  if (!(job.pid > 1)) return false;
  try {
    process.kill(job.pid, 0);
  } catch {
    return false;
  }
  return commandLine(job.pid)?.includes(job.id) ?? true;
}

/**
 * Whether programs the job started are still in its process group after its shell has ended (`server &`). Only a
 * group that is surely the job's counts: its id may have been handed out again.
 */
function leftBehind(job: BackgroundJob): boolean {
  if (!(job.pid > 1)) return false;
  if (process.platform === "linux") {
    // A member carries the job's id in its environment.
    const marker = `\0${JOB_VARIABLE}=${job.id}\0`;
    return fs.readdirSync("/proc").some((entry) => {
      if (!/^\d+$/.test(entry)) return false;
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
        // After the name, which may hold spaces: state, parent, group.
        if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) !== job.pid) return false;
        return `\0${fs.readFileSync(`/proc/${entry}/environ`, "utf8")}`.includes(marker);
      } catch {
        return false;
      }
    });
  }
  // Elsewhere: once the group is empty its id can go to another program, and to chatrig itself. The job's shell held
  // the id until it had written the exit code, so only a member that started before then shows the group is the job's.
  let ended: number;
  try {
    ended = fs.statSync(job.exitPath).mtimeMs;
  } catch {
    return false;
  }
  const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid=,lstart="], {
    encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
  });
  if (ps.status !== 0) return false;
  let found = false;
  for (const line of ps.stdout.split("\n")) {
    const [, pid, group, started] = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line) ?? [];
    if (Number(group) !== job.pid) continue;
    // Never chatrig's own group.
    if (Number(pid) === process.pid) return false;
    found ||= Date.parse(`${started} UTC`) <= ended;
  }
  return found;
}

export function defaultJobsDir(): string {
  return path.join(os.tmpdir(), `chatrig-jobs-${process.getuid?.() ?? "user"}`);
}

export class JobStore {
  constructor(private readonly directory: string = defaultJobsDir()) {}

  /** Starts `command` in `cwd`; a sandbox lets it write `workspace`, which `cwd` does not widen. */
  start(command: string, cwd: string, sandbox: SandboxMode = "off", workspace: string = cwd): BackgroundJob {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const id = `job_${randomUUID().slice(0, 8)}`;
    const logPath = path.join(this.directory, `${id}.log`);
    const exitPath = path.join(this.directory, `${id}.exit`);
    if (!fs.statSync(cwd).isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
    const run = shellInvocation(command, workspace, sandbox);
    // A wrapper shell records the exit code after the command finishes.
    const script = `${quoteArgv([run.command, ...run.args])} >${quoteArgv([logPath])} 2>&1 </dev/null; echo $? >${quoteArgv([exitPath])}`;
    fs.writeFileSync(logPath, "", { mode: 0o600 });
    const env = { ...process.env, [JOB_VARIABLE]: id };
    const child = spawn("/bin/sh", ["-c", script], { cwd, env, detached: true, stdio: "ignore" });
    // A spawn that fails reports it later too; without a listener that would end the process.
    child.on("error", () => {});
    if (child.pid === undefined) throw new Error("the shell could not be started");
    child.unref();
    const job: BackgroundJob = {
      id, pid: child.pid, command, cwd, startedAt: new Date().toISOString(), logPath, exitPath, readOffset: 0,
    };
    this.save(job);
    return job;
  }

  get(id: string): BackgroundJob | undefined {
    if (!/^job_[\w-]+$/.test(id)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.directory, `${id}.json`), "utf8")) as BackgroundJob;
    } catch {
      return undefined;
    }
  }

  list(): BackgroundJob[] {
    try {
      return fs.readdirSync(this.directory)
        .filter((name) => /^job_[\w-]+\.json$/.test(name))
        .flatMap((name) => this.get(name.replace(/\.json$/, "")) ?? [])
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    } catch {
      return [];
    }
  }

  status(job: BackgroundJob): JobStatus {
    const exited = (): JobStatus | undefined => {
      try {
        // The file is there a moment before the code is in it.
        const text = fs.readFileSync(job.exitPath, "utf8").trim();
        if (text && Number.isFinite(Number(text))) return { state: "exited", exitCode: Number(text) };
      } catch {
        // no exit file yet
      }
      return undefined;
    };
    // Read again when the shell is gone: it may have finished between the two looks.
    return exited() ?? (alive(job) ? { state: "running" } : exited() ?? { state: "stopped" });
  }

  /** Output written since the previous call (or the last `tailLines` lines). */
  output(job: BackgroundJob, tailLines?: number): string {
    let data: Buffer;
    try {
      data = fs.readFileSync(job.logPath);
    } catch {
      return "";
    }
    if (tailLines && tailLines > 0) {
      const lines = data.toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
      job.readOffset = data.byteLength;
      this.save(job);
      return lines.slice(-tailLines).join("\n").slice(-MAX_OUTPUT_BYTES);
    }
    const fresh = data.subarray(job.readOffset);
    job.readOffset = data.byteLength;
    this.save(job);
    const text = fresh.toString("utf8");
    return fresh.byteLength > MAX_OUTPUT_BYTES
      ? `[${fresh.byteLength - MAX_OUTPUT_BYTES} earlier bytes skipped]\n${text.slice(-MAX_OUTPUT_BYTES)}`
      : text;
  }

  /** Stops the job, or what it left running. */
  kill(job: BackgroundJob): boolean {
    // A finished job is judged by what it left alone: its process id may be another program's by now.
    if (this.status(job).state !== "running" && !leftBehind(job)) return false;
    for (const target of [-job.pid, job.pid]) {
      try {
        process.kill(target, "SIGTERM");
        return true;
      } catch {
        // try the next target
      }
    }
    return false;
  }

  private save(job: BackgroundJob): void {
    fs.writeFileSync(path.join(this.directory, `${job.id}.json`), JSON.stringify(job), { mode: 0o600 });
  }
}
