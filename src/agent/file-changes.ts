import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// File edit previews (shown as diffs before approval) and per-turn originals
// that let /rewind restore the workspace, not only the conversation.

export interface FileChange {
  path: string;
  /** null when the file does not exist yet. */
  oldText: string | null;
  newText: string;
}

/** Files above this size are edited but not shown as diffs or restored. */
const MAX_TRACKED_BYTES = 2 * 1024 * 1024;

export type EditOutcome =
  | { ok: true; updated: string; count: number; firstIndex: number }
  | { ok: false; error: "not_found" | "ambiguous"; count: number };

export function computeEdit(content: string, oldString: string, newString: string, replaceAll: boolean): EditOutcome {
  // read_file shows lines without their CR, so the model writes plain line breaks for a CRLF file too.
  const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
  if (content.includes("\r\n") && (!/(^|[^\r])\n/.test(content) || (!content.includes(oldString) && content.includes(crlf(oldString))))) {
    oldString = crlf(oldString);
    newString = crlf(newString);
  }
  let count = 0;
  let idx = content.indexOf(oldString);
  const firstIndex = idx;
  while (idx !== -1) {
    count += 1;
    idx = content.indexOf(oldString, idx + oldString.length);
  }
  if (count === 0) return { ok: false, error: "not_found", count };
  if (count > 1 && !replaceAll) return { ok: false, error: "ambiguous", count };
  const updated = replaceAll
    ? content.split(oldString).join(newString)
    : content.slice(0, firstIndex) + newString + content.slice(firstIndex + oldString.length);
  return { ok: true, updated, count, firstIndex };
}

function readTracked(absPath: string): string | null | undefined {
  const stat = fs.statSync(absPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_TRACKED_BYTES) return undefined;
  const buf = fs.readFileSync(absPath);
  // Text in another encoding would not survive being stored and written back as UTF-8.
  if (buf.subarray(0, 8192).includes(0) || !isUtf8(buf)) return undefined;
  return buf.toString("utf8");
}

/** The change write_file or edit_file would make, or undefined when it cannot be previewed. */
export function previewFileChange(name: string, args: Record<string, unknown>, absPath: string | undefined): FileChange | undefined {
  if (!absPath) return undefined;
  try {
    const current = readTracked(absPath);
    if (current === undefined) return undefined;
    if (name === "write_file" && typeof args.content === "string") {
      if (Buffer.byteLength(args.content) > MAX_TRACKED_BYTES) return undefined;
      return { path: absPath, oldText: current, newText: args.content };
    }
    if (name === "edit_file" && current !== null && typeof args.old_string === "string" &&
      typeof args.new_string === "string" && args.old_string) {
      const edit = computeEdit(current, args.old_string, args.new_string, args.replace_all === true);
      return edit.ok ? { path: absPath, oldText: current, newText: edit.updated } : undefined;
    }
  } catch {
    // Previews are best effort; the tool reports real errors.
  }
  return undefined;
}

interface TurnRecord {
  turn: number;
  /** Original content before the turn first touched the file; null = did not exist. */
  files: Record<string, string | null>;
  /** Files that could not be tracked (too large, binary or not UTF-8). */
  untracked: string[];
}

/**
 * Remembers each file's content before the first change in a turn. Records
 * live on disk when a directory is given, so they survive process restarts.
 */
export class FileCheckpointStore {
  private readonly memory = new Map<number, TurnRecord>();

  constructor(private readonly directory?: string) {}

  capture(turn: number, absPath: string): void {
    const record = this.load(turn) ?? { turn, files: {}, untracked: [] };
    if (absPath in record.files || record.untracked.includes(absPath)) return;
    let current: string | null | undefined;
    try {
      current = readTracked(absPath);
    } catch {
      // A path that cannot be read; the tool itself reports what is wrong with it.
    }
    if (current === undefined) record.untracked.push(absPath);
    else record.files[absPath] = current;
    this.store(record);
  }

  /**
   * Restores files to their state before `turn`, newest turns first, and
   * forgets those records. Returns restored paths and paths it could not restore.
   */
  restore(turn: number): { restored: string[]; skipped: string[] } {
    const turns = this.turns().filter((t) => t >= turn).sort((a, b) => b - a);
    const restored = new Set<string>();
    const skipped = new Set<string>();
    for (const t of turns) {
      const record = this.load(t);
      if (!record) continue;
      for (const [file, original] of Object.entries(record.files)) {
        try {
          if (original === null) fs.rmSync(file, { force: true });
          else {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, original, "utf8");
          }
          restored.add(file);
        } catch {
          skipped.add(file);
        }
      }
      record.untracked.forEach((file) => skipped.add(file));
      this.remove(t);
    }
    return { restored: [...restored].sort(), skipped: [...skipped].sort() };
  }

  /** Forgets records for `turn` and later without touching files (conversation-only rewind). */
  discard(turn: number): void {
    for (const t of this.turns()) if (t >= turn) this.remove(t);
  }

  /** Turns that changed files, for /history. */
  changedTurns(): Map<number, number> {
    return new Map(this.turns().map((t) => [t, Object.keys(this.load(t)?.files ?? {}).length]));
  }

  private file(turn: number): string | undefined {
    return this.directory ? path.join(this.directory, `turn-${turn}.json`) : undefined;
  }

  private turns(): number[] {
    if (!this.directory) return [...this.memory.keys()];
    try {
      return fs.readdirSync(this.directory)
        .map((name) => /^turn-(\d+)\.json$/.exec(name)?.[1])
        .filter((n): n is string => Boolean(n))
        .map(Number);
    } catch {
      return [];
    }
  }

  private load(turn: number): TurnRecord | undefined {
    const file = this.file(turn);
    if (!file) return this.memory.get(turn);
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as TurnRecord;
    } catch {
      return undefined;
    }
  }

  private store(record: TurnRecord): void {
    const file = this.file(record.turn);
    if (!file) {
      this.memory.set(record.turn, record);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  }

  private remove(turn: number): void {
    const file = this.file(turn);
    if (file) fs.rmSync(file, { force: true });
    else this.memory.delete(turn);
  }
}

/** Stable directory name for a session's checkpoints. */
export function checkpointDirName(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}
