import fs from "node:fs";
import path from "node:path";
import { GeminiBackend } from "../gemini/backend.js";
import { formatLimits } from "../qwen/limits.js";
import { SCHEDULE_DAYS } from "../gemini/rpc.js";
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
      "Sources (files, websites and text Gemini refers to in the notebook's chats): sources (list), add_source (urls, local file paths, or text with a title), remove_source (source id or title). A Google Drive file is added by uploading a downloaded copy, or its link as a website when it is shared publicly. Use notebook_id \"current\" for the session's notebook.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "list_chats", "create", "update", "delete", "sources", "add_source", "remove_source"] },
        notebook_id: { type: "string" },
        name: { type: "string" },
        instructions: { type: "string", description: "Custom instructions for every chat in the notebook." },
        urls: { type: "array", items: { type: "string" }, description: "add_source: websites (or YouTube videos) to add." },
        paths: { type: "array", items: { type: "string" }, description: "add_source: local files to upload (documents, data, code)." },
        text: { type: "string", description: "add_source: text to add as a source." },
        title: { type: "string", description: "add_source: the title of the text source." },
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
      "personal_intelligence (whether answers may draw on the user's Gmail, Photos and other Google data), scheduled (routines Gemini runs for the account), " +
      "connectors (connected apps and plugins, and the ones that can be connected in the web app), daily_brief (today's Daily brief).",
    parameters: {
      type: "object",
      properties: { action: { enum: ["limits", "models", "personal_intelligence", "scheduled", "connectors", "daily_brief"] } },
      required: ["action"],
    },
  },
  {
    name: "gemini_skills",
    kind: "execute",
    description:
      "Manage the Gemini Web account's skills (Gemini's Agent Skills, which replaced Gems): instructions Gemini applies on its own when a request matches a skill's description, in every chat. " +
      "Read actions: list, get (a skill's SKILL.md). Changes: create (name, description, instructions; or path to a local skill folder or SKILL.md; the folder's other text files are added to the instructions), add (one of Google's ready-made skills by name, e.g. \"Generate fresh ideas\"), enable, disable, delete. Change skills only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "get", "create", "add", "enable", "disable", "delete"] },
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
      "Manage the Gemini Web account's scheduled tasks (routines Gemini runs on its own, posting each run to the task's chat). Read: list. Changes: pause, resume, run (now), delete, and update (name, plan, hour, days), by id or name. " +
      "To create one, use gemini_web with tool \"task\" and a prompt such as \"Set up a schedule that every weekday at 8:00 AM ...\"; answer the task's questions until it reports the schedule as created. Change or create schedules only when the user asks.",
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["list", "pause", "resume", "run", "delete", "update"] },
        schedule: { type: "string", description: "The scheduled task's id or name." },
        name: { type: "string", description: "update: a new name." },
        plan: { type: "string", description: "update: the new instructions Gemini follows on each run." },
        hour: { type: "integer", minimum: 0, maximum: 23, description: "update: the hour of the day it runs (in the schedule's time zone; on the hour)." },
        days: { type: "array", items: { enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }, description: "update: weekdays for a weekly schedule; an empty list makes it daily." },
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
  // Replies and tool results name chats by link, so a link stands for its id.
  const given = raw.match(/^(?:https?:\/\/)?gemini\.google\.com\/(?:u\/\d+\/)?app\/([A-Za-z0-9_]+)/)?.[1] ?? raw;
  const current = given === "current" || !given;
  const id = current ? context?.chatId ?? "" : given;
  if (!id) throw new Error("chat_id is required.");
  // Anything else (a chat not started yet or of another service, a title, a public link) would pass for some other id.
  if (current && !/^c_[A-Za-z0-9_]+$/.test(id)) throw new Error("This conversation has no Gemini chat (yet): give chat_id (see action list).");
  if (!/^[A-Za-z0-9_]+$/.test(id)) throw new Error(`"${id}" is not a Gemini chat id: give an id from action list, or the chat's gemini.google.com/app link.`);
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
      if (args.action === "daily_brief") return { ok: true, output: await backend.dailyBrief() };
      if (args.action === "connectors") {
        const all = await backend.listConnectors(signal);
        const on = all.filter((c) => c.connected);
        return {
          ok: true,
          output: `Connected: ${on.map((c) => c.name).join(", ") || "none"}.\n` +
            `Can be connected in the web app (Customize > Connectors; each asks for the account owner's sign-in and consent): ${all.filter((c) => !c.connected).map((c) => c.name).join(", ")}.`,
        };
      }
      if (args.action === "personal_intelligence") {
        return { ok: true, output: `Personal Intelligence is ${(await backend.personalIntelligence()) ? "on" : "off"}.` };
      }
      if (args.action === "models") {
        const models = await backend.listModels();
        return { ok: true, output: models.map((m) => `${m.id}: ${m.name}${m.description ? ` (${m.description})` : ""}`).join("\n") };
      }
      if (args.action && args.action !== "limits") {
        return { ok: false, output: "action must be limits, models, personal_intelligence, scheduled, connectors or daily_brief." };
      }
      return { ok: true, output: formatLimits(await backend.getUsageLimits(signal)) };
    }
    const action = String(args.action ?? "");
    if (action === "list") {
      const page = Math.max(1, Math.floor(Number(args.page) || 1));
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
      const limit = Math.floor(Number(args.limit) || 10);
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
      let failed = 0;
      // Originals first (video, music); images are only in the preview links.
      for (const list of [media, previews]) {
        for (const url of list) {
          const buf = await backend.downloadImage(url, signal).catch(() => undefined);
          signal?.throwIfAborted();
          if (!buf) failed++;
          const ext = buf && mediaType(buf);
          if (!buf || !ext) continue;
          fs.mkdirSync(dir, { recursive: true });
          // An earlier download of this chat (the video made before a new one) is kept.
          let file = "";
          for (let n = 1; !file || (fs.existsSync(file) && !fs.readFileSync(file).equals(buf)); n++) file = path.join(dir, `${chatId}-${n}${ext}`);
          fs.writeFileSync(file, buf);
          if (!saved.includes(file)) saved.push(file);
        }
        if (saved.length) break;
      }
      const missed = failed ? `\n${failed} ${failed === 1 ? "file" : "files"} could not be downloaded.` : "";
      return { ok: true, output: saved.length ? `Saved:\n${saved.join("\n")}${missed}` : "The media could not be downloaded." };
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
    // A single one given as text is a list of one.
    const list = (v: unknown) => (Array.isArray(v) ? v : [v]).map(text).filter(Boolean);
    const urls = list(args.urls);
    const wrong = urls.filter((u) => !/^https?:\/\//i.test(u));
    if (wrong.length) return { ok: false, output: `Not web addresses (they start with http:// or https://): ${wrong.join(", ")}` };
    const paths = list(args.paths).map((p) => path.resolve(cwd, p));
    const pasted = text(args.text);
    if (!urls.length && !paths.length && !pasted) return { ok: false, output: "add_source needs urls, paths or text." };
    const missing = paths.filter((p) => !fs.existsSync(p) || !fs.statSync(p).isFile());
    if (missing.length) return { ok: false, output: `Not files: ${missing.join(", ")}` };
    const added: string[] = [];
    try {
      // Files first: the upload tells its new sources by what was listed before it.
      if (paths.length) {
        const uploaded = await backend.addNotebookFileSources(target, paths, signal);
        added.push(...uploaded.map((s) => s.title));
        if (uploaded.length < paths.length) throw new Error(`Gemini added ${uploaded.length} of ${paths.length} files (it may not take their type or size).`);
      }
      for (const url of urls) {
        await backend.addNotebookWebSources(target, [url], signal);
        added.push(url);
      }
      if (pasted) await backend.addNotebookTextSource(target, text(args.title) || "Text", pasted, signal);
    } catch (err) {
      // What went in stays in: adding it all again would double it.
      throw new Error(`${(err as Error).message}${added.length ? ` Already added: ${added.join(", ")}.` : ""}`);
    }
    return { ok: true, output: `Sources of the notebook now:\n${sourceLines(await backend.notebookSources(target, signal))}` };
  }
  if (action === "remove_source") {
    const target = id();
    const key = text(args.source);
    if (!key) return { ok: false, output: "source (id or title) is required." };
    const sources = await backend.notebookSources(target, signal);
    const titled = sources.filter((s) => s.title === key);
    const byId = sources.find((s) => s.id === key || s.ref === key);
    if (!byId && titled.length > 1) return { ok: false, output: `${titled.length} sources are titled "${key}"; name one by id:\n${sourceLines(titled)}` };
    const found = byId ?? titled[0];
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
    if (!text(args.name) && typeof args.instructions !== "string") return { ok: false, output: "update needs name or instructions." };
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
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WAVE") return ".wav";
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
    const byId = skills.find((s) => s.id === key);
    const named = skills.filter((s) => s.name === key);
    if (!byId && named.length > 1) throw new Error(`${named.length} skills are named "${key}"; name one by id: ${named.map((s) => s.id).join(", ")}.`);
    const found = byId ?? named[0];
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
  if (action === "enable" || action === "disable") {
    const skill = await find();
    await backend.setSkillEnabled(skill.id, action === "enable", signal);
    return { ok: true, output: `${action === "enable" ? "Turned on" : "Turned off"} the skill ${skill.name}.` };
  }
  if (action === "add") {
    const key = [args.skill, args.name].map((v) => (typeof v === "string" ? v.trim() : "")).find(Boolean);
    if (!key) return { ok: false, output: "add needs skill: the name of one of Google's skills." };
    const skill = await backend.addSkill(key, signal);
    return skill ? { ok: true, output: `Added the skill ${skill.name} [${skill.id}].` } : { ok: false, output: `Gemini did not add a skill named "${key}".` };
  }
  if (action === "create") {
    let name = typeof args.name === "string" ? args.name.trim() : "";
    let description = typeof args.description === "string" ? args.description.trim() : "";
    let instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
    let files: string[] = [];
    if (typeof args.path === "string" && args.path.trim()) {
      let file = path.resolve(cwd, args.path.trim());
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        files = fs.readdirSync(file).filter((f) => !f.startsWith(".") && f !== "SKILL.md")
          .map((f) => path.join(file, f)).filter((f) => fs.statSync(f).isFile());
        file = path.join(file, "SKILL.md");
      }
      const { meta, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
      name ||= meta.name ?? path.basename(path.dirname(file));
      description ||= meta.description ?? "";
      instructions ||= body.trim();
    }
    if (!name || !description || !instructions) return { ok: false, output: "create needs name, description and instructions (or a path to a SKILL.md)." };
    // The web app's skill editor takes text; the folder's other text files (references,
    // checklists, templates) become sections of the instructions.
    const inlined: string[] = [];
    const skipped: string[] = [];
    let budget = 60_000;
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (buf.includes(0) || buf.length > budget) { skipped.push(path.basename(f)); continue; }
      instructions += `\n\n## File: ${path.basename(f)}\n\n${buf.toString("utf8").trim()}`;
      budget -= buf.length;
      inlined.push(path.basename(f));
    }
    const skill = await backend.createSkill({ name, description, instructions }, signal);
    return {
      ok: true,
      output: `Created the skill ${skill.name} [${skill.id}].` +
        (inlined.length ? ` Added to its instructions: ${inlined.join(", ")}.` : "") +
        (skipped.length ? ` Not added (binary or too large): ${skipped.join(", ")}.` : ""),
    };
  }
  return { ok: false, output: "action must be list, get, create, add, enable, disable or delete." };
}

function formatSchedules(schedules: Awaited<ReturnType<GeminiBackend["listSchedules"]>>): string {
  if (!schedules.length) return "No scheduled tasks on this Gemini account.";
  // A plan cut short says so: writing it back as shown would lose its end.
  const shown = (plan: string) => (plan.length > 2_000 ? `${plan.slice(0, 2_000)}... (cut; ${plan.length} characters in all)` : plan);
  return schedules.map((s) => [
    `${s.name}  [${s.id}]  ${s.active ? "active" : "paused"}, ${s.when}${s.timeZone ? ` (${s.timeZone})` : ""}`,
    ...(s.chatId ? [`  chat: https://gemini.google.com/app/${s.chatId.replace(/^c_/, "")}`] : []),
    `  plan: ${shown(s.plan.replace(/\s+/g, " "))}`,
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
  if (action === "update") {
    // A value left out quietly would change the schedule in another way: no valid day means "daily".
    if (args.days != null && !Array.isArray(args.days)) return { ok: false, output: `days must be a list, such as ["mon"].` };
    const unknown = Array.isArray(args.days) ? args.days.filter((d) => !(SCHEDULE_DAYS as readonly unknown[]).includes(d)) : [];
    if (unknown.length) return { ok: false, output: `days must be from ${SCHEDULE_DAYS.join(", ")}; not ${unknown.join(", ")}.` };
    if (args.hour != null && !(typeof args.hour === "number" && args.hour >= 0 && args.hour <= 23)) {
      return { ok: false, output: "hour must be a number from 0 to 23." };
    }
    const change = {
      ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
      ...(typeof args.plan === "string" && args.plan.trim() ? { plan: args.plan.trim() } : {}),
      ...(typeof args.hour === "number" ? { hour: Math.floor(args.hour) } : {}),
      ...(Array.isArray(args.days) ? { days: args.days as Array<(typeof SCHEDULE_DAYS)[number]> } : {}),
    };
    if (!Object.keys(change).length) return { ok: false, output: "update needs name, plan, hour or days." };
    const s = await backend.updateSchedule(key, change, signal);
    return { ok: true, output: `Updated:\n${formatSchedules([s])}` };
  }
  if (action === "delete") {
    const s = await backend.deleteSchedule(key, signal);
    return { ok: true, output: `Deleted the scheduled task ${s.name}.` };
  }
  return { ok: false, output: "action must be list, pause, resume, run, delete or update." };
}
