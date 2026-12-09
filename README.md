[English](./README.md) · [Русский](./README.ru.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg">
    <img alt="" src="./docs/assets/logo-light.svg" width="128">
  </picture>
</p>

<h1 align="center">chatrig</h1>

<p align="center"><strong>A coding agent that works through your AI web chats</strong></p>
<p align="center">One agent over the AI web chats you already use</p>
<p align="center"><em>In T3 Code and other ACP clients, in the terminal, or behind an OpenAI-compatible API.</em></p>
<p align="center"><a href="https://chatrig.c0nn3ct.info">chatrig.c0nn3ct.info</a> · <a href="https://chatrig.c0nn3ct.info/docs">Documentation</a></p>

<p align="center">
  <a href="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml"><img src="https://github.com/c0nn3ct-info/chatrig/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22+-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 22+"></a>
  <a href="https://agentclientprotocol.com/"><img src="https://img.shields.io/badge/ACP-agent-8A2BE2" alt="Agent Client Protocol"></a>
  <a href="#install"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="macOS | Linux"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
</p>

> [!IMPORTANT]
> This is an unofficial project. It is not affiliated with, endorsed by or supported by the companies behind the web chats it works with. It automates web chat apps, such as [chat.qwen.ai](https://chat.qwen.ai), [gemini.google.com](https://gemini.google.com), [chatgpt.com](https://chatgpt.com) and [claude.ai](https://claude.ai), in a Chrome profile you sign in to yourself, so it uses the plan you already have and needs no API key. It depends on how those sites work today and can break when they change. Their terms may restrict automated use, so read them first.
>
> You complete sign-in and every verification step yourself, and chatrig never solves or bypasses captchas. It types credentials only for Gemini Web, and only from files you pass to `chatrig login gemini --email-file … --password-file …`. The chat service receives what a chat would: your prompts, project instructions and the output of the agent's tools, including the files it reads. No analytics or telemetry is added.

With chatrig, a coding agent runs on your machine and sends each model request through the AI web chats you already use, picking the one a task needs. Each web chat plugs in as a provider: Qwen Web, Gemini Web, ChatGPT and Claude today (see [Providers](./docs/providers.md)). The agent works with your files, the shell, MCP servers, a test browser and subagents. You can use it from [T3 Code](https://t3.codes) or another [Agent Client Protocol](https://agentclientprotocol.com/) client, run one-shot prompts in the terminal, or put it behind a local OpenAI-compatible proxy.

## Features

- Every request goes through the service's own page, in a dedicated Chrome profile signed in to your account.
- As an ACP agent, chatrig works in T3 Code, where it is tested, and in other ACP clients such as Zed, JetBrains IDEs and Neovim, which should work but are not tested yet. It also runs one-shot prompts for scripts and serves an OpenAI-compatible API with streaming and tool calls.
- The agent reads and edits files, showing each edit that needs approval as a diff. It runs shell commands (with background jobs and an optional sandbox), fetches web pages, drives a test browser tab and calls MCP servers. It supports hooks, custom commands and skills, `AGENTS.md` instructions, permission modes with saved rules, rewind with file checkpoints, compaction and `/review`.
- The lead agent configures each subagent: its model, its tools and its context (files, a digest of the conversation or a fork of the current chat). It can show you a subagent's exact first message before running it.
- Several web chats work as one agent, each as a provider. The model picks where the conversation runs, and the agent calls another provider when a task needs it: its deep research, search or image generation, a second opinion from its models, or a subagent on one of them. When one runs out of limits, the conversation continues on another.
- The agent can use each web chat's own features: continue existing chats, work inside Qwen projects, Gemini notebooks and ChatGPT projects, call web modes (search, Deep Research, Web Dev, artifacts, slides, Canvas), generate and edit images, run video, music and podcast jobs, and ask other models in parallel.
- Several accounts can work at once, each with its own Chrome profiles and T3 provider. When one account runs out of limits, the session moves to the next.
- A new web chat plugs in through one interface, with generation still on its own page. Providers today are Qwen Web, Gemini Web (experimental), ChatGPT (experimental) and Claude (experimental).
- `/clear`, deleting a session and deleting a thread in T3 Code all delete the web chats that session created. Chats you only attached stay where they are.
- `chatrig limits` shows your plan, the shared usage pool, per-model daily limits and credits, and T3 Code draws them as usage bars. Token and cost statistics stay on your machine.
- Overloaded requests are retried, and errors never end a session. Limits and chat lists are read without the browser, and Chrome closes when it sits idle.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
    <img alt="Architecture: T3 Code, Zed, JetBrains IDEs and Neovim (over ACP) and opencode or OpenAI SDK clients (over HTTP) talk to chatrig, which runs the agent loop and local tools and drives a Chrome profile you sign in to over CDP. In the Qwen tab it sends fetch() requests that Qwen's own script signs; in the Gemini, ChatGPT and Claude tabs it puts the prompt into the composer and reads the reply from the network. A dashed row shows where another AI web chat plugs in as a new provider." src="./docs/assets/architecture-light.png" width="900">
  </picture>
</p>

- Generation requests go out with `window.fetch` from chatrig's own chat.qwen.ai tab, so Qwen's web client adds the cookies and request signatures the server expects.
- Account requests (limits, plan, billing) and read-only chat requests go out from Node with the saved session first. If Qwen refuses them, chatrig sends them through the browser.
- A small helper daemon serves limits to T3 Code, retries pending chat deletions and closes Chrome once it has been idle. The next request starts Chrome again with the same profile.

Gemini Web, ChatGPT and Claude work differently: chatrig puts the prompt into the page's composer, sends it from the page and reads the reply from the network, so the page builds each request itself ([Gemini Web](./docs/gemini.md), [ChatGPT](./docs/chatgpt.md), [Claude](./docs/claude-web.md)). For Chrome, the saved session and headless mode, see [Browser and session](./docs/browser.md).

## Install

### Requirements

- macOS or Linux with Node.js 22.13 or newer and npm. A build from source also needs Git.
- Google Chrome, Chromium or Brave. If chatrig cannot find the browser, set `CHATRIG_CHROME_PATH` to its executable.
- A chat.qwen.ai account, a Google account for Gemini Web, a ChatGPT account or a Claude account.
- Optional: [T3 Code](https://t3.codes) or another ACP client for interactive work.

### Install

```bash
npm install -g https://github.com/c0nn3ct-info/chatrig/releases/latest/download/chatrig.tgz
```

npm downloads the latest [release](https://github.com/c0nn3ct-info/chatrig/releases) and puts `chatrig` on your PATH. Run the same command to update.

### Build from source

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
chatrig login              # opens chatrig's Chrome on each provider's sign-in in turn
chatrig status             # checks Chrome, the sign-ins and the model lists
cd ~/code/your-project
chatrig --mode plan -p "Explain how this project is organized"
```

Plan mode only reads, so the first task changes nothing. `chatrig login` opens each provider's sign-in in turn; `-m` picks the model, and with it the provider, for a task. [Install](./docs/install.md) covers updating and uninstalling.

## Usage

### T3 Code

Run `which chatrig` and copy the path. In T3 Code open **Settings → Providers → Add provider → Show more → Local ACP command** and fill in **Display Name** `chatrig`, **Executable path/name** the path you copied, and **Arguments** `acp`. Then choose chatrig and a model of any provider in a new thread. Usage bars and session import are covered in [T3 Code](./docs/t3-code.md).

Slash commands such as `/model`, `/mode`, `/resume`, `/new`, `/clear`, `/compact`, `/rewind` and `/review` work in the chat. [Terminal and CLI](./docs/terminal.md#slash-commands) lists them all.

### Other ACP clients

Zed, JetBrains IDEs and Neovim (through an ACP plugin) can run a custom ACP agent: give them the full path of `chatrig` as the command and `acp` as its argument. These clients are not tested yet.

### Terminal

`chatrig -p "Explain this repository"` runs one prompt and exits. `--continue` carries on in the first chat of the account's list and `--resume <chatId>` in a specific one, so you can hold a conversation from the shell. Add `--output-format json` or `stream-json` for scripts. Run without arguments, `chatrig` prints its help.

### OpenAI-compatible API

```bash
chatrig serve --port 8787

# in a second terminal
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1 OPENAI_API_KEY=chatrig OPENAI_MODEL=qwen3.7-plus
curl $OPENAI_BASE_URL/models
```

The proxy serves `/v1/models` and `/v1/chat/completions` with streaming and `tools`/`tool_calls`. Any API key works: the proxy has no authentication, so keep it on `127.0.0.1`. See [OpenAI-compatible proxy](./docs/openai-proxy.md).

### Commands

| Command | Description |
| --- | --- |
| `chatrig -p "<prompt>"` / `chatrig run "<prompt>"` | Run one prompt and exit |
| `chatrig login` / `chatrig status` | Sign in; check Chrome, sign-in and models |
| `chatrig models` | List Qwen Web models (`--refresh` reloads the list) |
| `chatrig chats` / `chatrig projects` | List chats for `--resume` and projects for `--project` |
| `chatrig limits` / `chatrig usage` | Plan, pools and per-model limits; request, token and cost statistics |
| `chatrig accounts` | Qwen accounts, their sign-in state and cached limits; `--account <name>` runs any command in that account |
| `chatrig acp` | ACP server over stdio for T3 Code and other ACP clients |
| `chatrig serve` | OpenAI-compatible proxy on 127.0.0.1 |

`chatrig --help` and `chatrig <command> --help` list every option.

## Configuration

Command-line options and environment variables control most of chatrig's behavior. [Configuration](./docs/configuration.md) has the full list; these are the ones you are most likely to change:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Model new sessions start on; its web chat is where they run |
| `CHATRIG_HEADLESS` | `0` (Gemini Web and ChatGPT: `1`) | Run Chrome without a window |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web and ChatGPT: `60`) | Close Chrome after this many idle minutes; `0` keeps it open |
| `CHATRIG_QUOTA_PORT` | `8788` (Gemini Web: `8789`, ChatGPT: `8790`) | Helper daemon port; `0` turns the daemon off |
| `CHATRIG_HOME` | `~/.chatrig` | Where the Chrome profiles, sessions and logs live (Gemini Web and ChatGPT keep their own in `providers/gemini` and `providers/chatgpt` inside it) |

Project instructions come from `AGENTS.md` (and `QWEN.md`). Custom commands and skills are looked up in `.chatrig/` or `.agents/` in the project and in `~/.config/chatrig/` or `~/.agents/`. See [Tools and permissions](./docs/tools-and-permissions.md).

## Documentation

| Topic | What it covers |
| --- | --- |
| [Install](./docs/install.md) | Requirements, install from a release or from source, sign-in, first task, connecting a client, update and uninstall |
| [T3 Code](./docs/t3-code.md) | Provider setup, session import, usage bars, other web chats, MCP from T3, diagnostics |
| [Terminal and CLI](./docs/terminal.md) | One-shot runs, JSON output, commands, slash commands |
| [OpenAI-compatible proxy](./docs/openai-proxy.md) | Endpoints, streaming, tool calls, client setup |
| [Tools and permissions](./docs/tools-and-permissions.md) | Local tools, sandbox, background jobs, browser, subagents, permission modes, rules, hooks, commands, skills |
| [Sessions and chats](./docs/sessions.md) | Resuming chats, history, rewind, compaction, fork, deleting chats |
| [Several accounts](./docs/accounts.md) | Separate accounts, one T3 provider and usage bars per account, account failover |
| [How providers work](./docs/providers.md) | How web chats plug in as providers, how the agent moves between them, and how to add one |
| [Qwen Web](./docs/qwen.md) | Modes, images, `ask_qwen`, projects, chat and account tools, limits, usage and cost |
| [Gemini Web (experimental)](./docs/gemini.md) | gemini.google.com: models, notebooks, tools, sign-in, limits |
| [ChatGPT (experimental)](./docs/chatgpt.md) | chatgpt.com: models and power, projects, tools, sign-in, limits |
| [Claude (experimental)](./docs/claude-web.md) | claude.ai: models and effort, projects, tools, sign-in, limits |
| [Configuration](./docs/configuration.md) | Environment variables, configuration files, MCP servers, data directory |
| [Browser and session](./docs/browser.md) | Chrome lifecycle, idle shutdown, browserless requests, headless mode, your own Chrome |
| [Troubleshooting](./docs/troubleshooting.md) | Common errors and how to get past them |
| [Security and privacy](./docs/security.md) | What chatrig stores, what it sends where, what listens on your machine |

The same pages are on the website, [chatrig.c0nn3ct.info/docs](https://chatrig.c0nn3ct.info/docs). The pages in `docs/` are generated from its sources in `site/content/docs`.

## FAQ

**Is this an official Qwen, Google or OpenAI tool?**
No. It is an independent project that automates the chat.qwen.ai, gemini.google.com, chatgpt.com and claude.ai web apps through your own browser session. Their terms may restrict automated access, so read them before you use it. You are responsible for your account.

**Do I need an API key or a paid plan?**
You don't need an API key. Requests run on whatever plan your account has, and `chatrig limits` shows what is left.

**What happens when the service asks for a captcha?**
The agent stops and asks you to complete the check in its Chrome window (`chatrig login`). It never solves or bypasses verification.

**What does the chat service see, and does anything else leave my machine?**
The service sees what a chat would: your prompts, project instructions and the output of the agent's tools, including the files it reads. No analytics or telemetry is added, and usage statistics stay in `~/.chatrig/`. Other traffic goes only where your own tools send it (`web_fetch`, MCP servers, shell commands).

**Is it safe to leave running?**
All of chatrig's servers listen on `127.0.0.1`; only the proxy can be moved with `--host`, and it should not be. The Chrome DevTools port has no authentication, so any local process can control chatrig's Chrome profile, and `~/.chatrig/session.json` holds your sign-in cookies (mode `0600`). Protect both as you would a password. Project hooks and custom commands run code from the project, so enable them only in repositories you trust. See [Security and privacy](./docs/security.md).

**Will Chrome stay open all the time?**
No. The helper daemon closes it after 10 idle minutes (60 for Gemini Web and ChatGPT), and waits three times as long while a client is still connected to it. The next request starts Chrome again with the same profile. `CHATRIG_BROWSER_IDLE_MINUTES` changes the idle time.

**Does it work on Windows?**
Not yet. Only macOS and Linux are supported.

**What if a request says the model is busy or the limit is reached?**
A temporary overload is retried for about two minutes. When a limit is used up, the message tells you when it resets, and with several accounts the session moves to the next one. See [Troubleshooting](./docs/troubleshooting.md).

## Development

```bash
npm install
npm run typecheck
npm run build      # build before testing: some tests run dist/cli.js
npm test
```

Tests never touch a real Chrome, the network or a Qwen account. [CONTRIBUTING.md](./CONTRIBUTING.md) describes the layout and conventions, and [SECURITY.md](./SECURITY.md) explains how to report a vulnerability. Send questions and ideas to [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info).

## Acknowledgments

- [Qwen](https://chat.qwen.ai), [Gemini](https://gemini.google.com), [ChatGPT](https://chatgpt.com) and [Claude](https://claude.ai) for the models and the web apps chatrig drives. "Qwen", "Gemini", "ChatGPT", "Claude" and related names are trademarks of their respective owners.
- [Playwright](https://playwright.dev/) (Apache-2.0) for the CDP connection to Chrome.
- The [Agent Client Protocol](https://agentclientprotocol.com/) and [Model Context Protocol](https://modelcontextprotocol.io/) SDKs (Apache-2.0, MIT) for the ACP server and the MCP clients.
- [T3 Code](https://t3.codes), the main ACP client chatrig is tested with.
- [Commander.js](https://github.com/tj/commander.js) and [Zod](https://zod.dev/) (MIT) for the CLI and data validation.

The project is licensed under the [Apache License 2.0](./LICENSE). The software is provided "as is", without warranty of any kind.
