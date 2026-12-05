import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { conversationState, type ConversationState } from "../agent/history.js";
import { accountHome } from "../config.js";

const SESSION_ID = /^[a-zA-Z0-9_-]{1,80}$/;

/** Where an account keeps its ACP sessions; each account (each T3 provider) lists only its own. */
export function sessionsDir(account?: string): string {
  return path.join(accountHome(account), "sessions");
}
const savedSession = z.object({
  version: z.literal(1),
  cwd: z.string(),
  updatedAt: z.string(),
  state: conversationState,
});
export type SavedSession = z.infer<typeof savedSession>;

export class SessionStore {
  private readonly records = new Map<string, SavedSession>();

  constructor(private readonly directory?: string) {}

  save(id: string, cwd: string, state: ConversationState): void {
    if (!SESSION_ID.test(id)) throw new Error("Invalid local session ID.");
    const entry: SavedSession = { version: 1, cwd, updatedAt: new Date().toISOString(), state };
    if (this.directory) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const file = path.join(this.directory, `${id}.json`);
      const temp = path.join(this.directory, `.${id}.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temp, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    } else {
      this.records.set(id, entry);
    }
  }

  remove(id: string): void {
    if (!SESSION_ID.test(id)) return;
    if (!this.directory) {
      this.records.delete(id);
      return;
    }
    fs.rmSync(path.join(this.directory, `${id}.json`), { force: true });
  }

  read(id: string): SavedSession | undefined {
    if (!SESSION_ID.test(id)) return undefined;
    if (!this.directory) return this.records.get(id);
    try {
      const entry = savedSession.safeParse(JSON.parse(fs.readFileSync(path.join(this.directory, `${id}.json`), "utf8")));
      return entry.success ? entry.data : undefined;
    } catch {
      return undefined;
    }
  }

  list(): Array<{ id: string; entry: SavedSession }> {
    if (!this.directory) return [...this.records].map(([id, entry]) => ({ id, entry }));
    let names: string[];
    try {
      names = fs.readdirSync(this.directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
      const id = name.slice(0, -5);
      const entry = this.read(id);
      return entry ? [{ id, entry }] : [];
    });
  }
}
