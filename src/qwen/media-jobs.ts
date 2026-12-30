import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { QwenMediaJob } from "./protocol.js";

type AcceptedJob = Pick<QwenMediaJob, "taskId" | "chatId" | "responseId" | "chatType" | "subChatType">;
type JobOutcome = { status: "success"; answer: string } | { status: "failed"; error: string };

export class QwenMediaJobStore {
  private readonly directory: string;

  constructor(home: string) {
    this.directory = path.join(home, "media-jobs");
  }

  list(): QwenMediaJob[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
      .flatMap((name) => {
        // One damaged record must not hide the others.
        try {
          return this.read(path.join(this.directory, name)) ?? [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(taskId: string): QwenMediaJob | undefined {
    const job = this.read(this.filename(taskId));
    return job?.taskId === taskId ? job : undefined;
  }

  accept(accepted: AcceptedJob): QwenMediaJob {
    const now = new Date().toISOString();
    const job: QwenMediaJob = { ...accepted, status: "running", createdAt: now, updatedAt: now };
    this.write(job, false);
    return this.get(job.taskId) ?? job;
  }

  finish(job: QwenMediaJob, outcome: JobOutcome): QwenMediaJob {
    const latest = this.get(job.taskId) ?? job;
    if (latest.status !== "running") return latest;

    const completed = { ...latest, ...outcome, updatedAt: new Date().toISOString() };
    this.write(completed, true);
    return completed;
  }

  private filename(taskId: string): string {
    const key = createHash("sha256").update(taskId).digest("hex");
    return path.join(this.directory, `${key}.json`);
  }

  private read(filename: string): QwenMediaJob | undefined {
    try {
      return JSON.parse(fs.readFileSync(filename, "utf8")) as QwenMediaJob;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  private write(job: QwenMediaJob, replace: boolean): void {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const target = this.filename(job.taskId);
    const temporary = path.join(this.directory, `${randomUUID()}.tmp`);
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(job), "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (replace) {
        fs.renameSync(temporary, target);
      } else {
        // A repeated acceptance must preserve an existing terminal result.
        fs.linkSync(temporary, target);
      }
    } catch (err) {
      if (replace || (err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}
