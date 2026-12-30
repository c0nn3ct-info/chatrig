import { spawn } from "node:child_process";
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
    const run = shellInvocation(command, workspace, sandbox);
    // A wrapper shell records the exit code after the command finishes.
    const script = `${quoteArgv([run.command, ...run.args])} >${quoteArgv([logPath])} 2>&1 </dev/null; echo $? >${quoteArgv([exitPath])}`;
    fs.writeFileSync(logPath, "", { mode: 0o600 });
    const child = spawn("/bin/sh", ["-c", script], { cwd, detached: true, stdio: "ignore" });
    child.unref();
    const job: BackgroundJob = {
      id, pid: child.pid ?? -1, command, cwd, startedAt: new Date().toISOString(), logPath, exitPath, readOffset: 0,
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
    try {
      const code = Number(fs.readFileSync(job.exitPath, "utf8").trim());
      if (Number.isFinite(code)) return { state: "exited", exitCode: code };
    } catch {
      // no exit file yet
    }
    try {
      process.kill(job.pid, 0);
      return { state: "running" };
    } catch {
      return { state: "stopped" };
    }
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
      const lines = data.toString("utf8").split(/\r?\n/);
      job.readOffset = data.byteLength;
      this.save(job);
      return lines.slice(-tailLines - 1).join("\n").slice(-MAX_OUTPUT_BYTES);
    }
    const fresh = data.subarray(job.readOffset);
    job.readOffset = data.byteLength;
    this.save(job);
    const text = fresh.toString("utf8");
    return fresh.byteLength > MAX_OUTPUT_BYTES
      ? `[${fresh.byteLength - MAX_OUTPUT_BYTES} earlier bytes skipped]\n${text.slice(-MAX_OUTPUT_BYTES)}`
      : text;
  }

  kill(job: BackgroundJob): boolean {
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
