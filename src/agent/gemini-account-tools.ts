import fs from "node:fs";
import path from "node:path";
import { GeminiBackend } from "../gemini/backend.js";
import { formatLimits } from "../qwen/limits.js";
import * as api from "../qwen/workspace-api.js";
import type { ToolExecutionContext, ToolExecutionResult, ToolSpec } from "./tools.js";

// Agent tools for the user's Gemini Web account: chats and limits.

export const GEMINI_ACCOUNT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "gemini_notebooks",
    kind: "execute",
    description:
      "Manage Gemini notebooks: spaces that group chats and give them shared custom instructions. Read actions: list, get (instructions and chats), list_chats. " +
      "Changes: create, update (name/instructions), delete (removes the notebook with its chats, also from Gemini Notebook). Use notebook_id \"current\" for the session's notebook.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete"] },
        notebook_id: { type: "string" },
        name: { type: "string" },
        instructions: { type: "string", description: "Custom instructions for every chat in the notebook." },
      },
      required: ["action"],
    },
  },
  {
    name: "gemini_chats",
    kind: "execute",
    description:
      "Manage the Gemini Web chat list. Read actions: list (optionally filtered by query in titles; paginate with page), read (latest turns of a chat), " +
      "media (download the video, music or images of a chat's latest reply into gemini-media/, e.g. a video that finished after the agent stopped). " +
      "Changes: rename, pin, unpin, delete, share (creates a public link anyone can open), unshare (deletes that link). Use chat_id \"current\" for this chat.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "read", "media", "rename", "pin", "unpin", "delete", "share", "unshare"] },
        chat_id: { type: "string" },
        query: { type: "string", description: "Text to look for in chat titles (list)." },
        title: { type: "string", description: "New title for rename." },
        page: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Turns to return for read (default 10)." },
      },
      required: ["action"],
    },
  },
  {
    name: "gemini_account",
    kind: "read",
    description:
      "Read the Gemini Web account: limits (plan and the 5-hour and weekly usage windows; check before long or expensive work such as Deep Research or video), models (the models this harness can pick), " +
      "personal_intelligence (whether answers may draw on the user's Gmail, Photos and other Google data), scheduled (routines Gemini runs for the account).",
    parameters: {
      type: "object",
      properties: { action: { enum: ["limits", "models", "personal_intelligence", "scheduled"] } },
      required: ["action"],
    },
  },
  {
    name: "gemini_settings",
    kind: "execute",
    description:
      "Change Gemini Web account settings. personal_intelligence: on lets answers draw on the user's Gmail, Photos and other Google data, off keeps them out. Change it only when the user asks.",
    parameters: {
      type: "object",
      properties: { personal_intelligence: { enum: ["on", "off"] } },
      required: ["personal_intelligence"],
    },
  },
];

function chatIdArg(args: Record<string, unknown>, context?: ToolExecutionContext): string {
  const raw = typeof args.chat_id === "string" ? args.chat_id.trim() : "";
  const id = raw === "current" || !raw ? context?.chatId ?? "" : raw;
  if (!id) throw new Error("chat_id is required.");
  return id.startsWith("c_") ? id : `c_${id}`;
}

export async function executeGeminiAccountTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const backend = context?.backend;
  if (!(backend instanceof GeminiBackend)) return { ok: false, output: `${name} requires the Gemini Web backend.` };
  try {
    if (name === "gemini_notebooks") return await notebooksTool(args, backend, context, signal);
    if (name === "gemini_settings") {
      const want = args.personal_intelligence === "on" ? true : args.personal_intelligence === "off" ? false : undefined;
      if (want === undefined) return { ok: false, output: "personal_intelligence must be on or off." };
      return { ok: true, output: `Personal Intelligence is ${(await backend.personalIntelligence(want)) ? "on" : "off"}.` };
    }
    if (name === "gemini_account") {
      if (args.action === "scheduled") return { ok: true, output: await backend.scheduledActions() };
      if (args.action === "personal_intelligence") {
        return { ok: true, output: `Personal Intelligence is ${(await backend.personalIntelligence()) ? "on" : "off"}.` };
      }
      if (args.action === "models") {
        const models = await backend.listModels();
        return { ok: true, output: models.map((m) => `${m.id}: ${m.name}${m.description ? ` (${m.description})` : ""}`).join("\n") };
      }
      return { ok: true, output: formatLimits(await backend.getUsageLimits(signal)) };
    }
    const action = String(args.action ?? "");
    if (action === "list") {
      const page = typeof args.page === "number" ? args.page : 1;
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const chats = (await backend.listChats({ page, signal })).filter((c) => !query || c.title.toLowerCase().includes(query));
      if (chats.length === 0) return { ok: true, output: query ? `No chats on page ${page} match "${query}".` : `No chats on page ${page}.` };
      return {
        ok: true,
        output: chats.map((c) => `${c.id}  ${c.pinned ? "[pinned] " : ""}${c.title}${c.updatedAt ? `  (${new Date(c.updatedAt * 1000).toISOString().slice(0, 16).replace("T", " ")})` : ""}`).join("\n"),
      };
    }
    const chatId = chatIdArg(args, context);
    if (action === "read") {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const history = await backend.getChatHistory(chatId, { turns: limit });
      const body = history.messages.map((m) => `## ${m.role === "user" ? "User" : `Gemini${m.model ? ` (${m.model})` : ""}`}\n${m.content}`).join("\n\n");
      return { ok: true, output: `${history.title || chatId} (${backend.chatUrl(chatId)})\n\n${body}` };
    }
    if (action === "rename") {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) return { ok: false, output: "title is required for rename." };
      await backend.updateChat(chatId, { title }, signal);
      return { ok: true, output: `Renamed ${chatId} to "${title}".` };
    }
    if (action === "pin" || action === "unpin") {
      await backend.updateChat(chatId, { pinned: action === "pin" }, signal);
      return { ok: true, output: `${action === "pin" ? "Pinned" : "Unpinned"} ${chatId}.` };
    }
    if (action === "media") {
      const { text: reply, media, previews } = await backend.chatMedia(chatId, signal);
      if (media.length === 0 && previews.length === 0) return { ok: true, output: `No media in the latest replies yet.${reply ? `\nReply: ${reply.slice(0, 300)}` : ""}` };
      const dir = path.join(cwd, "gemini-media");
      const saved: string[] = [];
      // Originals first (video, music); images are only in the preview links.
      for (const list of [media, previews]) {
        for (const [i, url] of list.entries()) {
          const buf = await backend.downloadImage(url).catch(() => undefined);
          const ext = buf && mediaType(buf);
          if (!buf || !ext) continue;
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${chatId}-${saved.length + 1}${ext}`);
          fs.writeFileSync(file, buf);
          saved.push(file);
          void i;
        }
        if (saved.length) break;
      }
      return { ok: true, output: saved.length ? `Saved:\n${saved.join("\n")}` : "The media could not be downloaded." };
    }
    if (action === "share") {
      return { ok: true, output: `Public link (anyone with it can read the chat): ${await backend.shareChat(chatId, signal)}` };
    }
    if (action === "unshare") {
      return { ok: true, output: (await backend.unshareChat(chatId, signal)) ? "Deleted the public link." : "This chat has no public link." };
    }
    if (action === "delete") {
      if (chatId === context?.chatId) return { ok: false, output: "Refusing to delete the chat this session is using." };
      await backend.deleteChat(chatId, signal);
      return { ok: true, output: `Deleted ${chatId}.` };
    }
    return { ok: false, output: `Unknown action "${action}".` };
  } catch (err) {
    return { ok: false, output: `${name} failed: ${(err as Error).message}` };
  }
}

async function notebooksTool(
  args: Record<string, unknown>,
  backend: GeminiBackend,
  context: ToolExecutionContext | undefined,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "");
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const id = () => {
    const raw = text(args.notebook_id);
    const value = raw === "current" || !raw ? context?.projectId ?? "" : raw;
    if (!value) throw new Error("notebook_id is required.");
    return value.replace(/^notebooks\//, "");
  };
  const chatLines = (chats: Array<{ id: string; title: string }>) => chats.map((c) => `${c.id}  ${c.title}`).join("\n") || "No chats in this notebook.";
  if (action === "list") {
    const list = await api.listProjects(backend, signal);
    return { ok: true, output: list.map((n) => `${n.id}  ${n.name}${n.instruction ? `  (instructions: ${n.instruction.slice(0, 60)})` : ""}`).join("\n") || "No notebooks." };
  }
  if (action === "get") {
    const n = await api.getProject(backend, id(), signal);
    const chats = await api.listProjectChats(backend, n.id, 1, signal);
    return { ok: true, output: `${n.name} [${n.id}]\nInstructions: ${n.instruction || "(none)"}\nOpen: https://gemini.google.com/notebook/${n.id}\n\nChats:\n${chatLines(chats)}` };
  }
  if (action === "list_chats") return { ok: true, output: chatLines(await api.listProjectChats(backend, id(), 1, signal)) };
  if (action === "create") {
    if (!text(args.name)) return { ok: false, output: "name is required for create." };
    const created = await api.createProject(backend, { name: text(args.name), instruction: text(args.instructions) }, signal);
    return { ok: true, output: `Created notebook ${text(args.name)} [${created}]: https://gemini.google.com/notebook/${created}` };
  }
  if (action === "update") {
    await api.updateProject(backend, id(), {
      ...(text(args.name) ? { name: text(args.name) } : {}),
      ...(typeof args.instructions === "string" ? { instruction: args.instructions } : {}),
    }, signal);
    return { ok: true, output: "Updated the notebook." };
  }
  if (action === "delete") {
    const target = id();
    if (target === context?.projectId) return { ok: false, output: "Refusing to delete the notebook this session works in." };
    await api.deleteProject(backend, target, signal);
    return { ok: true, output: `Deleted notebook ${target} with its chats.` };
  }
  return { ok: false, output: `Unknown action "${action}".` };
}

/** The extension of a downloaded media file, or undefined for anything else. */
function mediaType(buf: Buffer): string | undefined {
  const head = buf.subarray(0, 12);
  if (head[0] === 0x89 && head.toString("latin1", 1, 4) === "PNG") return ".png";
  if (head[0] === 0xff && head[1] === 0xd8) return ".jpg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return ".webp";
  if (head.toString("latin1", 4, 8) === "ftyp") return ".mp4";
  if (head.toString("latin1", 0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return ".mp3";
  return undefined;
}
