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
  <a href="#install"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="macOS | Linux"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
</p>

<p align="center">
  <img alt="Demo: a Qwen4-Max orchestrator in the terminal runs two Qwen3.7-Plus subagents, one generating an image and one writing and running code; the same chats appear live in the chat.qwen.ai web app, and the run ends with the page they built" src="./docs/assets/demo.gif" width="900">
  <br>
  <sub>A real run, sped up where marked. Left: <code>chatrig</code> in Toad. Right: the same chats in the chat.qwen.ai web app. At the end, the page the agents built.</sub>
</p>

> [!IMPORTANT]
> chatrig is an unofficial project. It is not affiliated with, endorsed by or supported by Alibaba Cloud, the Qwen team or Google. It automates the [chat.qwen.ai](https://chat.qwen.ai) and [gemini.google.com](https://gemini.google.com) web apps in a Chrome profile you sign in to yourself, so it uses the plan you already have and needs no API key. It depends on how those sites work today and can break when they change.
>
> You complete sign-in and every verification step yourself. chatrig never solves or bypasses captchas, and it enters a password only when you hand it one in a file (`gemini-web login --password-file`). It collects no analytics or telemetry and connects only to the chat service and to whatever your tools call.

chatrig runs a coding agent on top of a web chat: [chat.qwen.ai](https://chat.qwen.ai) by default, or [gemini.google.com](https://gemini.google.com) with `gemini-web` (see [Providers](./docs/providers.md)). The agent works with your files, the shell, MCP servers, a test browser and subagents, and each model turn goes through the service's own chats. You can use it as a terminal app, as an [Agent Client Protocol](https://agentclientprotocol.com/) provider for [T3 Code](https://t3.codes) and other ACP clients, or as a local OpenAI-compatible proxy.

## Features

- Every Qwen request runs in a dedicated Chrome profile signed in to your chat.qwen.ai account.
- chatrig has three front ends: the [Toad](https://github.com/batrachianai/toad) terminal UI with one-shot runs for scripts, an ACP provider for T3 Code, and an OpenAI-compatible API with streaming and tool calls.
- The agent reads and edits files with diffs, runs shell commands (with background jobs and an optional sandbox), fetches web pages, drives a test browser tab and calls MCP servers. It supports hooks, custom commands and skills, `AGENTS.md` instructions, permission modes with saved rules, rewind with file checkpoints, compaction and `/review`.
- The lead agent configures each subagent: its model, its tools and its context (files, a digest of the conversation or a fork of the current chat). It can show you a subagent's exact first message before running it.
- The agent can use Qwen Web itself: continue existing chats, work inside Qwen projects, call web modes (search, deep research, web dev, artifacts, slides), generate and edit images, run video and podcast jobs, and ask other Qwen models in parallel.
- Several Qwen accounts can work at once, each with its own Chrome profile and T3 provider. When one account runs out of limits, the session moves to the next.
- `gemini-web` (experimental) runs the same agent on gemini.google.com with thinking levels, notebooks as projects, Deep Research, image, video and music generation, chat management and the 5-hour and weekly usage bars. See [Gemini Web](./docs/gemini.md).
- `/clear`, deleting a session and deleting a thread in T3 Code all delete the web chats that session created. Chats you only attached stay where they are.
- `chatrig limits` shows your plan, the shared usage pool, per-model daily limits and credits, and T3 Code draws them as usage bars. Token and cost statistics stay on your machine.
- chatrig retries overloaded requests, and errors never end a session. It reads limits and chat lists without the browser and closes Chrome when it sits idle.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
    <img alt="Architecture: T3 Code, Zed, JetBrains IDEs and Neovim (over ACP) and OpenAI SDK clients (over HTTP) talk to chatrig, which runs the agent loop and local tools and drives a Chrome profile you sign in to over CDP. In the Qwen tab it sends fetch() requests that Qwen's own script signs; in the Gemini tab it types the prompt and reads the reply stream. A helper daemon reads limits for T3 usage bars with the saved session, without Chrome." src="./docs/assets/architecture-light.png" width="900">
  </picture>
</p>

- chatrig sends generation requests with `window.fetch` from its own chat.qwen.ai tab, so Qwen's web client adds the cookies and request signatures the server expects.
- Account requests (limits, plan, billing) and read-only chat requests go out from Node with the saved session first. If Qwen refuses them, chatrig sends them through the browser.
- A small helper daemon serves limits to T3 Code, retries pending chat deletions and closes Chrome once it has been idle. The next request starts Chrome again with the same profile.

Gemini Web works differently: chatrig types the prompt into the page's composer and reads the reply from the network ([Gemini Web](./docs/gemini.md)). For Chrome, the saved session and headless mode, see [Browser and session](./docs/browser.md).

## Install

### Requirements

- macOS or Linux with Node.js 22.13 or newer.
- Google Chrome. Chromium and Brave work too; if your browser lives somewhere unusual, set `CHATRIG_CHROME_PATH`.
- A chat.qwen.ai account.
- Optional: [Toad](https://github.com/batrachianai/toad) for the terminal UI (`uv tool install --python 3.14 batrachian-toad`) and [T3 Code](https://t3.codes) as a desktop app.

### Build

```bash
git clone https://github.com/c0nn3ct-info/chatrig.git
cd chatrig
npm install
npm run build
npm link            # puts `chatrig` on your PATH
```

If you'd rather not use `npm link`, symlink the launcher yourself: `ln -s "$PWD/bin/chatrig" ~/.local/bin/chatrig`.

### First run

```bash
chatrig login              # opens chatrig's Chrome; sign in to chat.qwen.ai
chatrig status             # checks Chrome, the session and the model list
chatrig                    # opens the agent in Toad
```

### Update

```bash
git pull && npm install && npm run build
```

Sessions, the Chrome profile and settings live outside the repository, so an update keeps them.

### Uninstall

1. Run `npm unlink -g chatrig` (or delete your `~/.local/bin/chatrig` link) and delete the cloned folder.
2. Delete the data directory `~/.chatrig/` (Chrome profile, saved session, sessions, logs) and `~/.config/chatrig/` if you created it.

## Usage

### Terminal

`chatrig` opens the agent in Toad. `chatrig -p "Explain this repository"` runs one prompt and exits; add `--output-format json` or `stream-json` for scripts. [Terminal and CLI](./docs/terminal.md) lists the slash commands you can use in a session: `/model`, `/mode`, `/resume`, `/new`, `/clear`, `/compact`, `/rewind`, `/review` and others.

### T3 Code

Open **Settings → Providers → Add provider → Show more → Local ACP command**. Set **Executable** to the full path of `chatrig` (run `which chatrig`) and **Arguments** to `acp`, then pick **Qwen Web**, a model and, if you want, a Qwen project. Usage bars and session import are covered in [T3 Code](./docs/t3-code.md).

### OpenAI-compatible API

```bash
chatrig serve --port 8787
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1 OPENAI_API_KEY=chatrig OPENAI_MODEL=qwen3.7-plus
```

The proxy serves `/v1/models` and `/v1/chat/completions` with streaming and `tools`/`tool_calls`. See [OpenAI-compatible proxy](./docs/openai-proxy.md).

### Commands

| Command | Description |
| --- | --- |
| `chatrig` / `chatrig chat` | Open the agent in Toad |
| `chatrig -p "<prompt>"` / `chatrig run "<prompt>"` | Run one prompt and exit |
| `chatrig login` / `chatrig status` | Sign in; check Chrome, sign-in and models |
| `chatrig models` | List Qwen Web models (`--refresh` reloads the list) |
| `chatrig chats` / `chatrig projects` | List chats for `--resume` and projects for `--project` |
| `chatrig limits` / `chatrig usage` | Plan, pools and per-model limits; request, token and cost statistics |
| `chatrig accounts` | Qwen accounts, their sign-in state and cached limits; `--account <name>` runs any command in that account |
| `chatrig acp` | ACP server over stdio for T3 Code and other ACP clients |
| `chatrig serve` | OpenAI-compatible proxy on 127.0.0.1 |
| `gemini-web`, `qwen-web` | `chatrig` with the provider preset, the same as `chatrig --provider gemini` or `--provider qwen` |

`chatrig --help` and `chatrig <command> --help` list every option.

## Configuration

Command-line options and environment variables control most of chatrig's behavior. [Configuration](./docs/configuration.md) has the full list; these are the ones you are most likely to change:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Default chat model |
| `CHATRIG_HEADLESS` | `0` (Gemini Web: `1`) | Run Chrome without a window |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web: `60`) | Close Chrome after this many idle minutes; `0` keeps it open |
| `CHATRIG_QUOTA_PORT` | `8788` | Helper daemon port; `0` turns the daemon off |
| `CHATRIG_HOME` | `~/.chatrig` | Where the Chrome profile, sessions and logs live (Gemini Web uses `providers/gemini` inside it) |

chatrig reads project instructions from `AGENTS.md` (and `QWEN.md`). It looks for custom commands and skills in `.chatrig/` or `.agents/` in the project and in `~/.config/chatrig/` or `~/.agents/`. See [Tools and permissions](./docs/tools-and-permissions.md).

## Documentation

| Topic | What it covers |
| --- | --- |
| [Terminal and CLI](./docs/terminal.md) | Toad, one-shot runs, JSON output, slash commands, permission modes |
| [Sessions and chats](./docs/sessions.md) | Resuming chats, history, rewind, compaction, fork, deleting chats |
| [Tools and permissions](./docs/tools-and-permissions.md) | Local tools, sandbox, background jobs, browser, subagents, hooks, commands, skills, rules |
| [Qwen Web modes](./docs/web-modes.md) | Search, deep research, web dev, artifacts, images, video, podcasts, `ask_qwen` |
| [Projects and account](./docs/qwen-account.md) | Qwen projects, chat management, memories, limits, usage and cost |
| [T3 Code](./docs/t3-code.md) | Provider setup, session import, usage bars, MCP from T3, diagnostics |
| [OpenAI-compatible proxy](./docs/openai-proxy.md) | Endpoints, streaming, tool calls, client setup |
| [Several accounts](./docs/accounts.md) | Separate accounts, one T3 provider and usage bars per account, account failover |
| [Gemini Web (experimental)](./docs/gemini.md) | `gemini-web` on gemini.google.com: models, notebooks, tools, sign-in |
| [Providers](./docs/providers.md) | How the Qwen and Gemini providers fit in, and how to add one |
| [Browser and session](./docs/browser.md) | Chrome lifecycle, idle shutdown, browserless requests, headless mode |

## FAQ

**Is this an official Qwen tool?**
No. It is an independent project that automates the chat.qwen.ai web app through your own browser session. The chat.qwen.ai terms of service may restrict automated access, so read them before you use it. You are responsible for your account.

**Do I need an API key or a paid plan?**
You don't need an API key. chatrig uses whatever plan your chat.qwen.ai account has, and `chatrig limits` shows what is left.

**What happens when Qwen asks for a captcha?**
chatrig stops and asks you to complete the check in the Chrome window (`chatrig login`). It never solves or bypasses verification.

**Does anything leave my machine besides Qwen requests?**
There are no analytics and no telemetry, and usage statistics stay in `~/.chatrig/`. Network traffic goes to Qwen Web and to whatever your own tools contact (`web_fetch`, MCP servers, shell commands).

**Is it safe to leave running?**
All servers listen on `127.0.0.1` only. The Chrome DevTools port has no authentication, so any local process can control chatrig's Chrome profile, and `~/.chatrig/session.json` holds your sign-in cookies (mode `0600`). Protect both as you would a password. Project hooks and custom commands run code from the project, so enable them only in repositories you trust.

**Will Chrome stay open all the time?**
No. After 10 idle minutes (60 for Gemini Web) the helper daemon closes it (`CHATRIG_BROWSER_IDLE_MINUTES`), and the next request starts it again with the same profile.

**Does it work on Windows?**
Not yet. chatrig supports macOS and Linux.

**What if a request says the model is busy or the limit is reached?**
chatrig retries a temporary overload for about two minutes. When a limit is used up, the message tells you when it resets.

## Development

```bash
npm install
npm run typecheck
npm run build      # build before testing: some tests run dist/cli.js
npm test
```

Tests never touch a real Chrome, the network or a Qwen account. [CONTRIBUTING.md](./CONTRIBUTING.md) describes the layout and conventions, and [SECURITY.md](./SECURITY.md) explains how to report a vulnerability. Send questions and ideas to [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info).

## Acknowledgments

- [Qwen](https://chat.qwen.ai) for the models and the web app chatrig drives. "Qwen" and related names are trademarks of their respective owners.
- [Playwright](https://playwright.dev/) (Apache-2.0) for the CDP connection to Chrome.
- The [Agent Client Protocol](https://agentclientprotocol.com/) and [Model Context Protocol](https://modelcontextprotocol.io/) SDKs (Apache-2.0, MIT) for the ACP server and the MCP clients.
- [Toad](https://github.com/batrachianai/toad) and [T3 Code](https://t3.codes), the terminal and desktop front ends.
- [Commander.js](https://github.com/tj/commander.js) and [Zod](https://zod.dev/) (MIT) for the CLI and data validation.

chatrig is licensed under the [Apache License 2.0](./LICENSE). The software is provided "as is", without warranty of any kind.
