[English](./README.md) · [Русский](./README.ru.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg">
    <img alt="" src="./docs/assets/logo-light.svg" width="128">
  </picture>
</p>

<h1 align="center">chatrig</h1>

<p align="center"><strong>A coding agent on your web chat subscription</strong></p>
<p align="center">Qwen Web by default, Gemini Web as an experimental provider</p>
<p align="center"><em>In the terminal, in T3 Code, or behind an OpenAI-compatible API.</em></p>

<p align="center">
  <a href="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml"><img src="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22+-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 22+"></a>
  <a href="https://agentclientprotocol.com/"><img src="https://img.shields.io/badge/ACP-agent-8A2BE2" alt="Agent Client Protocol"></a>
  <a href="#-install"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="macOS | Linux"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
</p>

<p align="center">
  <img alt="Demo: a Qwen4-Max orchestrator in the terminal runs two Qwen3.7-Plus subagents, one generating an image and one writing and running code; the same chats appear live in the chat.qwen.ai web app, and the run ends with the page they built" src="./docs/assets/demo.gif" width="900">
  <br>
  <sub>Real run, sped up where marked. Left: <code>chatrig</code> in Toad. Right: the same chats in the chat.qwen.ai web app. At the end: the page the agents built.</sub>
</p>

> [!IMPORTANT]
> chatrig is an unofficial project. It is not affiliated with, endorsed by or supported by Alibaba Cloud, the Qwen team or Google. It drives the private web apps of [chat.qwen.ai](https://chat.qwen.ai) and [gemini.google.com](https://gemini.google.com) through a Chrome window where **you** sign in, so it works with the plan you already have and needs no API key, and it can break whenever a site changes. Sign-in and every verification stay with you: the harness never touches captchas, and types a password only when you give it one in a file (`gemini-web login --password-file`). It collects no analytics or telemetry and talks over the network only to the chat service and to the services your tools call.

chatrig turns a web chat service into a coding agent: [chat.qwen.ai](https://chat.qwen.ai) by default, and [gemini.google.com](https://gemini.google.com) with `gemini-web` ([Providers](./docs/providers.md)). It runs an agent loop with local tools — files, shell, MCP, a test browser, subagents — on top of the service's chats, and serves it as an interactive terminal app, an [Agent Client Protocol](https://agentclientprotocol.com/) provider for [T3 Code](https://t3.codes) and other ACP clients, and a local OpenAI-compatible proxy.

## ✨ Features

- **Your subscription, your browser:** every Qwen request runs inside a dedicated Chrome profile signed in to chat.qwen.ai.
- **Three ways to use it:** an interactive terminal UI ([Toad](https://github.com/batrachianai/toad)) and one-shot runs; an ACP provider for T3 Code; an OpenAI-compatible API with streaming and tool calls.
- **A complete coding agent:** reading and editing files with diffs, shell with background jobs and an optional sandbox, `web_fetch`, a test browser tab, MCP servers, hooks, custom commands and skills, `AGENTS.md` instructions, permission modes with saved rules, rewind with file checkpoints, compaction and `/review`.
- **Subagents you configure:** the lead agent picks each subagent's model, tools and context — files, a digest of the conversation or a fork of the current chat — and can preview the exact first message.
- **Qwen Web built in:** continue existing chats, work inside Qwen projects, call web modes (search, deep research, web dev, artifacts, slides), generate and edit images, run video and podcast jobs, ask other Qwen models in parallel.
- **Several accounts at once:** each Qwen account gets its own Chrome profile and T3 provider, and a session moves to another account when one runs out of limits.
- **Gemini Web too (experimental):** `gemini-web` runs the same harness on gemini.google.com: models with thinking levels, notebooks as projects, Deep Research, image, video and music generation, chat management and the 5-hour and weekly usage bars. See [Gemini Web](./docs/gemini.md).
- **Clean up after itself:** `/clear`, deleting a session, or deleting a thread in T3 Code deletes the web chats that session created. Chats you only attached are kept.
- **Account visibility:** plan, shared usage pool, per-model daily limits and credits (usage bars in T3 Code), plus local token and cost statistics.
- **Resilient and light:** overloaded requests are retried, errors never end a session, limits and chat lists are read without the browser, and Chrome closes itself when idle.

## 🧩 How it works

<p align="center">
  <a href="./docs/assets/architecture.html">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
      <img alt="Architecture: clients talk to chatrig over ACP or HTTP; generation runs as fetch() inside a chat.qwen.ai tab in Chrome, where Qwen's script signs it; limits for T3 usage bars are read from the saved session without Chrome" src="./docs/assets/architecture-light.png" width="900">
    </picture>
  </a>
</p>

- Generation requests are sent with `window.fetch` from the harness's own chat.qwen.ai tab, so Qwen's web client adds the cookies and request signatures it expects.
- Account endpoints (limits, plan, billing) and read-only chat requests are tried from Node first with the saved session; if Qwen refuses, the harness falls back to the browser.
- A small helper daemon serves limits to T3 Code, retries pending chat deletions and closes Chrome after it has been idle. The next request starts Chrome again with the same profile.

This is the Qwen Web path. Gemini Web is driven through its page instead: the prompt is typed into the composer and the reply is read from the network ([Gemini Web](./docs/gemini.md)).

More detail: [Browser and session](./docs/browser.md).

## 📥 Install

### Before you start

- macOS or Linux, Node.js 22.13 or newer.
- Google Chrome (Chromium and Brave work too; set `CHATRIG_CHROME_PATH` for other locations).
- A chat.qwen.ai account.
- Optional: [Toad](https://github.com/batrachianai/toad) for the terminal UI (`uv tool install --python 3.14 batrachian-toad`) and [T3 Code](https://t3.codes) for the desktop UI.

### Install

```bash
git clone https://github.com/c0nn3ct-info/chatrig.git
cd chatrig
npm install
npm run build
npm link            # puts `chatrig` on your PATH
```

Instead of `npm link` you can link the launcher yourself: `ln -s "$PWD/bin/chatrig" ~/.local/bin/chatrig`.

### First run

```bash
chatrig login              # opens the harness Chrome; sign in to chat.qwen.ai
chatrig status             # checks Chrome, the session and the model list
chatrig                    # opens the agent in Toad
```

### Updating

```bash
git pull && npm install && npm run build
```

Sessions, the Chrome profile and settings live outside the repository and survive the update.

### Uninstalling

1. `npm unlink -g chatrig` (or delete your `~/.local/bin/chatrig` link) and delete the cloned folder.
2. Delete the data directory `~/.chatrig/` (Chrome profile, saved session, sessions, logs) and, if you created it, `~/.config/chatrig/`.

## ⌨️ Using it

**Terminal.** `chatrig` opens the agent in Toad. `chatrig -p "Explain this repository"` runs one prompt and exits; add `--output-format json` or `stream-json` for scripts. Inside a session, `/model`, `/mode`, `/resume`, `/new`, `/clear`, `/compact`, `/rewind`, `/review` and the rest are listed in [Terminal and CLI](./docs/terminal.md).

**T3 Code.** Open **Settings → Providers → Add provider → Show more → Local ACP command**, set **Executable** to the full path of `chatrig` (`which chatrig`) and **Arguments** to `acp`, then pick **Qwen Web**, a model and, optionally, a Qwen project. Usage bars and session import are covered in [T3 Code](./docs/t3-code.md).

**OpenAI-compatible API.**

```bash
chatrig serve --port 8787
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1 OPENAI_API_KEY=chatrig OPENAI_MODEL=qwen3.7-plus
```

The proxy serves `/v1/models` and `/v1/chat/completions` with streaming and `tools`/`tool_calls`; see [OpenAI-compatible proxy](./docs/openai-proxy.md).

| Command | Description |
| --- | --- |
| `chatrig` / `chatrig chat` | Open the agent in Toad |
| `chatrig -p "<prompt>"` / `chatrig run "<prompt>"` | Run one prompt and exit |
| `chatrig login` / `chatrig status` | Sign in; check Chrome, sign-in and models |
| `chatrig models` | List Qwen Web models (`--refresh` to reload) |
| `chatrig chats` / `chatrig projects` | List chats for `--resume` and projects for `--project` |
| `chatrig limits` / `chatrig usage` | Plan, pools and per-model limits; request, token and cost statistics |
| `chatrig accounts` | Qwen accounts, sign-in and cached limits; `--account <name>` works in one |
| `chatrig acp` | ACP stdio server for T3 Code and other ACP clients |
| `chatrig serve` | OpenAI-compatible proxy on 127.0.0.1 |
| `gemini-web`, `qwen-web` | `chatrig` with the provider set: the same as `chatrig --provider gemini` or `--provider qwen` |

Run `chatrig --help` or `chatrig <command> --help` for all options.

## ⚙️ Configuration

Most behaviour is set with options and environment variables; the full list is in [Configuration](./docs/configuration.md).

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Default chat model |
| `CHATRIG_HEADLESS` | `0` (Gemini Web: `1`) | Run Chrome without a window |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web: `60`) | Close Chrome after this many idle minutes; `0` keeps it open |
| `CHATRIG_QUOTA_PORT` | `8788` | Port of the helper daemon; `0` disables it |
| `CHATRIG_HOME` | `~/.chatrig` | Where the Chrome profile, sessions and logs live (Gemini Web: in `providers/gemini`) |

Project instructions come from `AGENTS.md` (and `QWEN.md`); custom commands and skills from `.chatrig/` or `.agents/` in the project and in `~/.config/chatrig/` or `~/.agents/`. See [Tools and permissions](./docs/tools-and-permissions.md).

| Topic | What it covers |
| --- | --- |
| [Terminal and CLI](./docs/terminal.md) | Toad, one-shot runs, JSON output, slash commands, permission modes |
| [Sessions and chats](./docs/sessions.md) | Resuming chats, history, rewind, compaction, fork, deleting chats |
| [Tools and permissions](./docs/tools-and-permissions.md) | Local tools, sandbox, background jobs, browser, subagents, hooks, commands, skills, rules |
| [Qwen Web modes](./docs/web-modes.md) | Search, deep research, web dev, artifacts, images, video, podcasts, `ask_qwen` |
| [Projects and account](./docs/qwen-account.md) | Qwen projects, chat management, memories, limits, usage and cost |
| [T3 Code](./docs/t3-code.md) | Provider setup, session import, usage bars, MCP from T3, diagnostics |
| [OpenAI-compatible proxy](./docs/openai-proxy.md) | Endpoints, streaming, tool calls, client setup |
| [Several accounts](./docs/accounts.md) | Separate accounts, a T3 provider and usage bars per account, account failover |
| [Gemini Web (experimental)](./docs/gemini.md) | `gemini-web`: the same harness on gemini.google.com, models, notebooks, tools, sign-in |
| [Providers](./docs/providers.md) | How the Qwen and Gemini providers fit in, and how to add one |
| [Browser and session](./docs/browser.md) | Chrome lifecycle, idle shutdown, browserless requests, headless mode |

## ❓ FAQ

**Is this an official Qwen tool?**
No. It is an independent project that automates the chat.qwen.ai web app through your own browser session. Automated access may be restricted by the chat.qwen.ai terms of service; check them before use. You are responsible for your account.

**Do I need an API key or a paid plan?**
No API key. It uses whatever plan your chat.qwen.ai account has, and `chatrig limits` shows what is left.

**What happens when Qwen asks for a captcha?**
The harness stops and asks you to complete the check in the Chrome window (`chatrig login`). It never solves or bypasses verification.

**Does anything leave my machine besides Qwen requests?**
No analytics and no telemetry. Usage statistics stay in `~/.chatrig/`. Network traffic goes to Qwen Web, plus whatever your own tools reach (`web_fetch`, MCP servers, shell commands).

**Is it safe to leave running?**
Everything listens on `127.0.0.1`. The Chrome DevTools port has no authentication, so any local process can drive the harness Chrome profile, and `~/.chatrig/session.json` holds sign-in cookies (mode `0600`). Treat both like a password. Hooks and custom commands from a project run code from that project; enable them only in repositories you trust.

**Will Chrome stay open forever?**
No. After 10 idle minutes (60 for Gemini Web) the helper daemon closes it (`CHATRIG_BROWSER_IDLE_MINUTES`), and the next request starts it again with the same profile.

**Does it work on Windows?**
Not yet. macOS and Linux are supported.

**What if a request says the model is busy or the limit is reached?**
Temporary overloads are retried for about two minutes. When a limit is really used up, the message names the reset time.

## 🛠️ Development

```bash
npm install
npm run typecheck
npm run build      # build before testing: some tests run dist/cli.js
npm test
```

Tests never touch a real Chrome, network or Qwen account. Read [CONTRIBUTING.md](./CONTRIBUTING.md) for the layout and conventions, and [SECURITY.md](./SECURITY.md) to report a vulnerability. Questions and ideas: [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info).

## 🙏 Acknowledgments

- **[Qwen](https://chat.qwen.ai)** — the models and the web app this harness drives. "Qwen" and related names are trademarks of their respective owners.
- **[Playwright](https://playwright.dev/)** (Apache-2.0) — the CDP connection to Chrome.
- **[Agent Client Protocol](https://agentclientprotocol.com/)** and **[Model Context Protocol](https://modelcontextprotocol.io/)** SDKs (Apache-2.0, MIT) — the ACP server and MCP clients.
- **[Toad](https://github.com/batrachianai/toad)** and **[T3 Code](https://t3.codes)** — the terminal and desktop front ends.
- **[Commander.js](https://github.com/tj/commander.js)** and **[Zod](https://zod.dev/)** (MIT) — the CLI and data validation.

Licensed under the [Apache License 2.0](./LICENSE). The software is provided "as is", without warranty of any kind.
