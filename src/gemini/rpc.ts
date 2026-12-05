// Gemini Web's batchexecute RPCs (the app's own read and housekeeping calls).
// Request and response shapes were read from the web app's traffic; the
// field positions are not documented by Google.

import { QwenApiError } from "../errors.js";
import type { QwenChatHistory, QwenChatMessage, QwenChatSummary } from "../qwen/protocol.js";

export const RPC = {
  listNotebooks: "CNgdBe",
  readNotebook: "HcT8bb",
  createNotebook: "oMH3Zd",
  updateNotebook: "kHv0Vd",
  deleteNotebook: "Nwkn9",
  listChats: "MaZiqc",
  readChat: "hNvQHb",
  deleteChat: "GzXR5e",
  /** Sent by the web app right after deleteChat (clears the chat's activity). */
  deleteChatActivity: "qWymEb",
  /** Updates a chat's title and/or pinned state (with a field mask). */
  updateChat: "MUAZcd",
} as const;

/** The `MUAZcd` payload that renames a chat and/or pins or unpins it. */
export function chatUpdateRequest(chatId: string, title: string, pinned?: boolean): unknown {
  return pinned === undefined
    ? [null, [["title"]], [chatId, title]]
    : [null, [["title", "pinned"]], [chatId, title, pinned ? 1 : 0]];
}

/** The `f.req` form value for one RPC call. */
export function batchRequestBody(rpcId: string, payload: unknown): string {
  return JSON.stringify([[[rpcId, JSON.stringify(payload), null, "generic"]]]);
}

/**
 * The payload of `rpcId` in a batchexecute response:
 *
 *   )]}'
 *   <length>
 *   [["wrb.fr","<rpcId>","<payload json>",null,null,null,"generic"],...]
 */
export function parseBatchResponse(text: string, rpcId: string): unknown {
  for (const line of text.split("\n")) {
    if (!line.startsWith("[")) continue;
    let rows: unknown;
    try {
      rows = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      if (row[0] === "wrb.fr" && row[1] === rpcId) {
        if (typeof row[2] !== "string") {
          // A failed call carries an error code instead of a payload.
          throw new QwenApiError(`Gemini Web ${rpcId} failed${row[5] ? `: ${JSON.stringify(row[5])}` : ""}.`);
        }
        return JSON.parse(row[2]);
      }
      if (row[0] === "er") throw new QwenApiError(`Gemini Web ${rpcId} failed: ${JSON.stringify(row).slice(0, 200)}`);
    }
  }
  throw new QwenApiError(`Gemini Web ${rpcId} returned no result.`);
}

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Unix seconds (the harness's chat timestamps) from a [seconds, nanos] pair. */
function seconds(v: unknown): number | undefined {
  const ts = arr(v);
  return typeof ts[0] === "number" ? ts[0] : undefined;
}

/** One page of the chat list and the cursor of the next page. */
export function parseChatList(payload: unknown): { chats: QwenChatSummary[]; next?: string } {
  const root = arr(payload);
  const chats: QwenChatSummary[] = [];
  for (const row of arr(root[2])) {
    const r = arr(row);
    const id = str(r[0]);
    if (!id?.startsWith("c_")) continue;
    chats.push({
      id,
      title: str(r[1]) ?? "",
      chatType: "t2t",
      updatedAt: seconds(r[5]),
      pinned: r[2] === true || undefined,
    });
  }
  return { chats, next: str(root[1]) || undefined };
}

/** The `MaZiqc` payload for a page of the chat list. */
export function chatListRequest(pageSize: number, cursor?: string): unknown {
  return [pageSize, cursor ?? null, [null, null, 1, null, null, null, null, null, null, 1]];
}

/** The `hNvQHb` payload that reads the last `turns` turns of a chat. */
export function chatReadRequest(chatId: string, turns: number, cursor?: string): unknown {
  return [chatId, turns, cursor ?? null, 1, [1], [4, 12], null, 1];
}

interface ChatTurn {
  responseId: string;
  prompt: string;
  answer: string;
  model?: string;
  timestamp?: number;
}

function parseTurn(row: unknown): ChatTurn | undefined {
  const t = arr(row);
  const ids = arr(t[0]);
  const responseId = str(ids[1]);
  if (!responseId) return undefined;
  const prompt = str(arr(arr(t[2])[0])[0]) ?? "";
  const reply = arr(t[3]);
  const candidate = arr(arr(reply[0])[0]);
  const answer = str(arr(candidate[1])[0]) ?? "";
  // The model's display name ("4 Hydrogen") sits near the end of the reply block.
  const model = reply.find((v): v is string => typeof v === "string" && /^\d+(\.\d+)?\s+\S/.test(v));
  return { responseId, prompt, answer, model, timestamp: seconds(t[4]) };
}

/**
 * A chat's turns as harness messages: each turn is a user message and the
 * reply to it, chained by parent ids (Gemini has no ids for user messages).
 */
export function parseChatHistory(chatId: string, payload: unknown, title = ""): QwenChatHistory & { olderCursor?: string } {
  const root = arr(payload);
  const turns = arr(root[0]).map(parseTurn).filter((t): t is ChatTurn => Boolean(t));
  // The newest turn comes first.
  turns.reverse();
  const messages: QwenChatMessage[] = [];
  let parent: string | null = null;
  for (const turn of turns) {
    const userId = `u_${turn.responseId}`;
    messages.push({ id: userId, role: "user", content: turn.prompt, parentId: parent, childrenIds: [turn.responseId], timestamp: turn.timestamp });
    messages.push({ id: turn.responseId, role: "assistant", content: turn.answer, parentId: userId, childrenIds: [], model: turn.model, timestamp: turn.timestamp });
    parent = turn.responseId;
  }
  const last = messages.at(-1)?.id ?? null;
  const cursor = str(root[1]) || undefined;
  return {
    chatId,
    title,
    chatType: "t2t",
    models: [...new Set(turns.map((t) => t.model).filter((m): m is string => Boolean(m)))],
    currentId: last,
    currentResponseIds: last ? [last] : [],
    messages,
    hasMoreOlder: Boolean(cursor),
    olderCursor: cursor,
  };
}

/**
 * The state of a Deep Research turn in a chat read (`hNvQHb`): the sources
 * found so far and, once the research is finished, the report (the longest
 * text of the turn that is not a link or the acknowledgement).
 */
export function researchState(payload: unknown, responseId: string, ack = ""): { found: boolean; sources: number; sourceList: Array<{ title: string; url: string }>; report?: string } {
  const turns = arr(arr(payload)[0]);
  const turn = turns.find((t) => arr(arr(t)[0])[1] === responseId);
  if (!turn) return { found: false, sources: 0, sourceList: [] };
  const reply = arr(arr(turn)[3]);
  const sources = arr(reply[4]).length;
  // Each source: [..., [..., [favicon, url, title]]].
  const sourceList = arr(reply[4]).map((s) => {
    const info = arr(arr(arr(s)[4])[2]);
    return { url: str(info[1]) ?? "", title: str(info[2]) ?? "" };
  }).filter((s) => /^https?:\/\//.test(s.url));
  let best = "";
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string") {
      if (v.length > best.length && !/^https?:\/\//.test(v) && v.trim() !== ack.trim() && !v.startsWith(ack.slice(0, 40) || "\u0000")) best = v;
    } else if (Array.isArray(v) && depth < 40) {
      for (const x of v) walk(x, depth + 1);
    }
  };
  walk(reply, 0);
  return { found: true, sources, sourceList, report: best.length >= 800 ? best : undefined };
}

/** Download links of generated media (video, audio) in a turn of a chat read, and its text. */
export function turnMedia(payload: unknown, responseId: string): { found: boolean; text: string; media: string[]; previews: string[] } {
  const turns = arr(arr(payload)[0]);
  const turn = turns.find((t) => arr(arr(t)[0])[1] === responseId);
  if (!turn) return { found: false, text: "", media: [], previews: [] };
  const reply = arr(arr(turn)[3]);
  const text = str(arr(arr(arr(reply[0])[0])[1])[0]) ?? "";
  const media: string[] = [];
  const previews: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string") {
      if (/^https:\/\/contribution\.usercontent\.google\.com\/download\?\S+$/.test(v) && !media.includes(v)) media.push(v);
      if (/^https:\/\/lh3\.googleusercontent\.com\/gg(-dl)?\/[A-Za-z0-9_\-=]+$/.test(v) && !previews.includes(v)) previews.push(v);
    } else if (Array.isArray(v) && depth < 40) {
      for (const x of v) walk(x, depth + 1);
    }
  };
  walk(reply, 0);
  return { found: true, text, media, previews };
}

/** A Gemini notebook (the web app's project-like space). */
export interface GeminiNotebook {
  id: string;
  name: string;
  instruction: string;
}

const NOTEBOOK_TYPE = [2, null, null, null, 1];

function parseNotebookRecord(rec: unknown): GeminiNotebook | undefined {
  const r = arr(rec);
  const ref = str(r[0]);
  if (!ref?.startsWith("notebooks/")) return undefined;
  const body = arr(r[1]);
  return { id: ref.slice("notebooks/".length), name: str(body[0]) ?? "", instruction: str(body[2]) ?? "" };
}

/** The `CNgdBe` payload that lists notebooks. */
export function notebookListRequest(lang = "en"): unknown {
  return [2, [lang], 0, null, [2]];
}

export function parseNotebookList(payload: unknown): GeminiNotebook[] {
  return arr(arr(payload)[2]).map(parseNotebookRecord).filter((n): n is GeminiNotebook => Boolean(n));
}

export function parseNotebook(payload: unknown): GeminiNotebook | undefined {
  return parseNotebookRecord(arr(payload)[0]);
}

/** The `oMH3Zd` payload that creates a notebook. */
export function notebookCreateRequest(name: string, instruction?: string): unknown {
  return [[name, "", instruction || null, null, null, null, null, null, 0, null, 1, null, null, null, null, null, NOTEBOOK_TYPE]];
}

/** The `kHv0Vd` payload that sets a notebook's name and instruction. */
export function notebookUpdateRequest(id: string, name: string, instruction: string): unknown {
  return [`notebooks/${id}`, [name, "", instruction, null, null, null, null, null, 0, 0, 1, null, [null, null, 0, 1, 0], null, null, 0, NOTEBOOK_TYPE, null, [null, null, null, null, null, null, 1]]];
}

/** The `MaZiqc` payload for a page of the chats in a notebook. */
export function notebookChatsRequest(id: string, pageSize: number, cursor?: string): unknown {
  return [pageSize, cursor ?? null, [null, null, 1, `notebooks/${id}`, 1]];
}
