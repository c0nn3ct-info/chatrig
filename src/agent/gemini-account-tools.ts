import fs from "node:fs";
import path from "node:path";
import { GeminiBackend } from "../gemini/backend.js";
import { formatLimits } from "../qwen/limits.js";
import * as api from "../qwen/workspace-api.js";
import { parseFrontmatter } from "./extensions.js";
import type { ToolExecutionContext, ToolExecutionResult, ToolSpec } from "./tools.js";

// Agent tools for the user's Gemini Web account: chats and limits.

export const GEMINI_ACCOUNT_TOOL_SPECS: ToolSpec[] = [
  {
    name: "gemini_notebooks",
    kind: "execute",
    description:
      "Manage Gemini notebooks: spaces that group chats and give them shared custom instructions. Read actions: list, get (instructions and chats), list_chats. " +
      "Changes: create, update (name/instructions), delete (removes the notebook with its chats, also from Gemini Notebook). " +
      "Sources (files and websites Gemini refers to in the notebook's chats): sources (list), add_source (urls, or local file paths), remove_source (source id or title). Use notebook_id \"current\" for the session's notebook.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete", "sources", "add_source", "remove_source"] },
        notebook_id: { type: "string" },
        name: { type: "string" },
        instructions: { type: "string", description: "Custom instructions for every chat in the notebook." },
        urls: { type: "array", items: { type: "string" }, description: "add_source: websites (or YouTube videos) to add." },
        paths: { type: "array", items: { type: "string" }, description: "add_source: local files to upload (documents, data, code)." },
        source: { type: "string", description: "remove_source: the source's id or title." },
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
    name: "gemini_skills",
    kind: "execute",
    description:
      "Manage the Gemini Web account's skills (Gemini's Agent Skills, which replaced Gems): instructions Gemini applies on its own when a request matches a skill's description, in every chat. " +
      "Read actions: list, get (a skill's SKILL.md). Changes: create (name, description, instructions; or path to a local skill folder or SKILL.md), delete. Create or delete skills only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "create", "delete"] },
        skill: { type: "string", description: "Skill id or name (get, delete)." },
        name: { type: "string", description: "Lowercase words joined by hyphens, e.g. meeting-notes-summarizer." },
        description: { type: "string", description: "What the skill does and when Gemini should use it." },
        instructions: { type: "string" },
        path: { type: "string", description: "A local skill folder or SKILL.md to create the skill from (its frontmatter gives name and description)." },
      },
      required: ["action"],
    },
  },
  {
    name: "gemini_scheduled",
    kind: "execute",
    description:
      "Manage the Gemini Web account's scheduled tasks (routines Gemini runs on its own, posting each run to the task's chat). Read: list. Changes: pause, resume, run (now), delete, by id or name. " +
      "To create one, use gemini_web with tool \"task\" and a prompt such as \"Set up a schedule that every weekday at 8:00 AM ...\"; answer the task's questions until it reports the schedule as created. Change or create schedules only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "pause", "resume", "run", "delete"] },
        schedule: { type: "string", description: "The scheduled task's id or name." },
      },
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
    if (name === "gemini_notebooks") return await notebooksTool(args, backend, context, cwd, signal);
    if (name === "gemini_skills") return await skillsTool(args, backend, cwd, signal);
    if (name === "gemini_scheduled") return await scheduledTool(args, backend, signal);
    if (name === "gemini_settings") {
      const want = args.personal_intelligence === "on" ? true : args.personal_intelligence === "off" ? false : undefined;
      if (want === undefined) return { ok: false, output: "personal_intelligence must be on or off." };
      return { ok: true, output: `Personal Intelligence is ${(await backend.personalIntelligence(want)) ? "on" : "off"}.` };
    }
    if (name === "gemini_account") {
      if (args.action === "scheduled") return { ok: true, output: formatSchedules(await backend.listSchedules(signal)) };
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
  cwd: string,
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
  const sourceLines = (sources: Array<{ id: string; title: string; ready: boolean }>) =>
    sources.map((s) => `${s.id}  ${s.title}${s.ready ? "" : " (processing)"}`).join("\n") || "No sources in this notebook.";
  if (action === "sources") return { ok: true, output: sourceLines(await backend.notebookSources(id(), signal)) };
  if (action === "add_source") {
    const target = id();
    const urls = Array.isArray(args.urls) ? args.urls.filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u.trim())).map((u) => u.trim()) : [];
    const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => path.resolve(cwd, p.trim())) : [];
    if (!urls.length && !paths.length) return { ok: false, output: "add_source needs urls or paths." };
    const missing = paths.filter((p) => !fs.existsSync(p) || !fs.statSync(p).isFile());
    if (missing.length) return { ok: false, output: `Not files: ${missing.join(", ")}` };
    if (urls.length) await backend.addNotebookWebSources(target, urls, signal);
    if (paths.length) await backend.addNotebookFileSources(target, paths, signal);
    return { ok: true, output: `Sources of the notebook now:\n${sourceLines(await backend.notebookSources(target, signal))}` };
  }
  if (action === "remove_source") {
    const target = id();
    const key = text(args.source);
    if (!key) return { ok: false, output: "source (id or title) is required." };
    const sources = await backend.notebookSources(target, signal);
    const found = sources.find((s) => s.id === key || s.ref === key || s.title === key);
    if (!found) return { ok: false, output: `No source "${key}". Sources:\n${sourceLines(sources)}` };
    await backend.removeNotebookSource(found.ref, signal);
    return { ok: true, output: `Removed the source ${found.title}.` };
  }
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

async function skillsTool(args: Record<string, unknown>, backend: GeminiBackend, cwd: string, signal?: AbortSignal): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "");
  const find = async () => {
    const key = typeof args.skill === "string" ? args.skill.trim() : "";
    if (!key) throw new Error("skill (id or name) is required.");
    const skills = await backend.listSkills(signal);
    const found = skills.find((s) => s.id === key || s.name === key);
    if (!found) throw new Error(`No skill "${key}". Skills: ${skills.map((s) => s.name).join(", ") || "none"}.`);
    return found;
  };
  if (action === "list") {
    const skills = await backend.listSkills(signal);
    if (!skills.length) return { ok: true, output: "No skills of your own on this Gemini account." };
    return { ok: true, output: skills.map((s) => `${s.name}${s.enabled ? "" : " (off)"}  [${s.id}]\n  ${s.description}`).join("\n") };
  }
  if (action === "get") {
    const skill = await find();
    return { ok: true, output: `${skill.name} [${skill.id}]\n\n${skill.skillMd || `${skill.description}\n\n${skill.instructions}`}` };
  }
  if (action === "delete") {
    const skill = await find();
    await backend.deleteSkill(skill.id, signal);
    return { ok: true, output: `Deleted the skill ${skill.name}.` };
  }
  if (action === "create") {
    let name = typeof args.name === "string" ? args.name.trim() : "";
    let description = typeof args.description === "string" ? args.description.trim() : "";
    let instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
    if (typeof args.path === "string" && args.path.trim()) {
      let file = path.resolve(cwd, args.path.trim());
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "SKILL.md");
      const { meta, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
      name ||= meta.name ?? path.basename(path.dirname(file));
      description ||= meta.description ?? "";
      instructions ||= body.trim();
    }
    if (!name || !description || !instructions) return { ok: false, output: "create needs name, description and instructions (or a path to a SKILL.md)." };
    const skill = await backend.createSkill({ name, description, instructions }, signal);
    return { ok: true, output: `Created the skill ${skill.name} [${skill.id}].` };
  }
  return { ok: false, output: "action must be list, get, create or delete." };
}

function formatSchedules(schedules: Awaited<ReturnType<GeminiBackend["listSchedules"]>>): string {
  if (!schedules.length) return "No scheduled tasks on this Gemini account.";
  return schedules.map((s) => [
    `${s.name}  [${s.id}]  ${s.active ? "active" : "paused"}, ${s.when}${s.timeZone ? ` (${s.timeZone})` : ""}`,
    ...(s.chatId ? [`  chat: https://gemini.google.com/app/${s.chatId.replace(/^c_/, "")}`] : []),
    `  plan: ${s.plan.replace(/\s+/g, " ").slice(0, 300)}`,
  ].join("\n")).join("\n");
}

async function scheduledTool(args: Record<string, unknown>, backend: GeminiBackend, signal?: AbortSignal): Promise<ToolExecutionResult> {
  const action = String(args.action ?? "");
  if (action === "list") return { ok: true, output: formatSchedules(await backend.listSchedules(signal)) };
  const key = typeof args.schedule === "string" ? args.schedule.trim() : "";
  if (!key) return { ok: false, output: "schedule (id or name) is required." };
  if (action === "pause" || action === "resume") {
    const s = await backend.setScheduleActive(key, action === "resume", signal);
    return { ok: true, output: `${action === "pause" ? "Paused" : "Resumed"} ${s.name}.` };
  }
  if (action === "run") {
    const s = await backend.runSchedule(key, signal);
    return { ok: true, output: `Started ${s.name}; its result is posted to https://gemini.google.com/app/${(s.chatId ?? "").replace(/^c_/, "")}.` };
  }
  if (action === "delete") {
    const s = await backend.deleteSchedule(key, signal);
    return { ok: true, output: `Deleted the scheduled task ${s.name}.` };
  }
  return { ok: false, output: "action must be list, pause, resume, run or delete." };
}
