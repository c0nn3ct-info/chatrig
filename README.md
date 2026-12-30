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
> chatrig is an independent project. The companies behind [Qwen Web](https://chat.qwen.ai), [Gemini Web](https://gemini.google.com), [ChatGPT](https://chatgpt.com) and [Claude](https://claude.ai) have no affiliation with it and do not endorse or support it. It uses your existing plan without an API key. Site changes can break the integration. Check each service's terms before automating it.
>
> Complete sign-in and verification yourself. chatrig never solves or bypasses captchas. Only Gemini Web can fill in credentials from files you explicitly pass to `chatrig login gemini --email-file … --password-file …`. Each service you use receives the prompt, project instructions and tool results, including files the agent reads. chatrig collects no analytics or telemetry.

chatrig runs a coding agent on your computer or Linux server. Choose a model from [Qwen Web, Gemini Web, ChatGPT or Claude](./docs/providers.md) and the agent uses that service through a dedicated Chrome profile. It can work with files, run shell commands and use MCP servers, a test browser and subagents.

Start a [terminal chat](./docs/terminal.md), compare several models on the same task or send one prompt from a script. You can also use [T3 Code](https://t3.codes), another [Agent Client Protocol](https://agentclientprotocol.com/) client or the local OpenAI-compatible proxy.

## Features

- Model requests go through the service's own page in a dedicated Chrome profile signed in to your account.
- The terminal supports interactive sessions and JSON output for scripts. The OpenAI-compatible API supports streaming and tool calls. We test ACP integration with T3 Code. Other clients such as Zed, JetBrains IDEs and Neovim use the same protocol but are untested.
- The agent reads and edits files, showing each edit that needs approval as a diff. It runs shell commands (with background jobs and an optional sandbox), fetches web pages, drives a test browser tab and calls MCP servers. It supports hooks, custom commands and skills, `AGENTS.md` instructions, permission modes with saved rules, rewind with file checkpoints, compaction and `/review`.
- The lead agent configures each subagent: its model, its tools and its context (files, a digest of the conversation or a fork of the current chat). It can show you a subagent's exact first message before running it.
- Several web chats work as one agent, each as a provider. The model picks where the conversation runs, and the agent calls another provider when a task needs it: its deep research, search or image generation, a second opinion from its models, or a subagent on one of them. When one runs out of limits, the conversation continues on another.
- The agent can use each web chat's own features: continue existing chats, work inside Qwen projects, Gemini notebooks and ChatGPT projects, call web modes (search, Deep Research, Web Dev, artifacts, slides, Canvas), generate and edit images, run video, music and podcast jobs, and ask other models in parallel.
- Several accounts can work at once, each with its own Chrome profiles and T3 provider. When one account runs out of limits, the session moves to the next.
- A new web chat plugs in through one interface, with generation still on its own page. Providers today are Qwen Web, Gemini Web (experimental), ChatGPT (experimental) and Claude (experimental).
- `/clear`, deleting a session and deleting a thread in T3 Code all delete the web chats that session created. Chats you only attached stay where they are.
- `chatrig limits` shows your plan, the shared usage pool, per-model daily limits and credits, and T3 Code draws them as usage bars. Token and cost statistics stay on your machine.
- Overloaded requests are retried, and errors never end a session. Qwen Web limits and chat lists are read without the browser when possible, and Chrome closes when it sits idle.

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

Gemini Web can use either `processSession` or `executeGraphqlStream` for replies, depending on the account. Chatrig detects the stream automatically.

## Install

### Requirements

- macOS or Linux with Node.js 22.13 or newer and npm. A build from source also needs Git.
- Google Chrome, Chromium or Brave. If chatrig cannot find the browser, set `CHATRIG_CHROME_PATH` to its executable.
- A chat.qwen.ai account, a Google account for Gemini Web, a ChatGPT account or a Claude account.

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
chatrig login              # choose services by name or number
chatrig status             # check profiles, Chrome and available models
cd ~/code/your-project
chatrig --mode plan -p "Explain how this project is organized"
```

In the login menu, enter service names or numbers, such as `1,3` for Qwen and ChatGPT. Use `chatrig login chatgpt` for one service or `chatrig login --all` for all four. Plan mode lets the agent read and search the project without editing files. Pass `-m` with a model ID to choose a specific service. See [Install](./docs/install.md) for updates and removal.

### Sign in on a server without a desktop

Install Chrome, chatrig, Xvfb and x11vnc on the Linux server. With chatrig also installed on your computer, run this command **on your computer**.

```bash
chatrig login claude --ssh user@host
```

On macOS, Screen Sharing opens automatically. Elsewhere, open the printed address in a VNC viewer. Use the temporary password from the terminal to connect, then sign in to Claude in Chrome. The profile stays on the server. Run `chatrig status claude --check` there to verify it.

If you already have an SSH session open, run `chatrig login claude` on the server and copy the tunnel command to a second terminal on your computer. [Sign in over SSH](./docs/browser.md#sign-in-over-ssh) covers both workflows.

## Usage

### T3 Code

Run `which chatrig` and copy the path. In T3 Code open **Settings → Providers → Add provider → Show more → Local ACP command** and fill in **Display Name** `chatrig`, **Executable path/name** the path you copied, and **Arguments** `acp`. Then choose chatrig and a model of any provider in a new thread. Usage bars and session import are covered in [T3 Code](./docs/t3-code.md).

Slash commands such as `/model`, `/mode`, `/resume`, `/new`, `/clear`, `/compact`, `/rewind` and `/review` work in the chat. [Terminal and CLI](./docs/terminal.md#slash-commands) lists them all.

### Other ACP clients

Zed, JetBrains IDEs and Neovim (through an ACP plugin) can run a custom ACP agent: give them the full path of `chatrig` as the command and `acp` as its argument. These clients are not tested yet.

### Terminal

Run `chatrig chat --mode plan` in a project and ask a question. Follow up in the same conversation, type `/help` for commands or `/exit` to leave. Resume a chat by ID with `chatrig chat --resume <chatId>`.

```bash
chatrig -p "Where are the integration tests?"
git diff --cached | chatrig run --mode plan "Review this patch" -
chatrig compare -m qwen,claude "/review" --json
```

The `-` argument inserts the diff into one prompt. The last command asks Qwen and Claude for independent reviews in plan mode. Each service receives the task and the project context its agent reads. [Terminal and CLI](./docs/terminal.md) covers model selection, JSON output and exit codes.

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
| `chatrig chat` / `chatrig compare -m qwen,claude "<prompt>"` | Have a conversation or get independent answers |
| `chatrig login [service]` / `chatrig status [service]` | Sign in and check setup. Use `status --check` for a live sign-in check |
| `chatrig models [service]` | List available models, with `--refresh` to reload |
| `chatrig chats` / `chatrig projects` | List chats for `--resume` and projects for `--project` |
| `chatrig limits` / `chatrig usage` | Plan, pools and per-model limits; request, token and cost statistics |
| `chatrig accounts` | Accounts, sign-in status and cached limits. Select a profile with `--account <name>`. |
| `chatrig acp` | ACP server over stdio for T3 Code and other ACP clients |
| `chatrig serve` | OpenAI-compatible proxy on 127.0.0.1 |

`chatrig --help` and `chatrig <command> --help` list every option.

## Configuration

See [Configuration](./docs/configuration.md) for the full list of environment variables and settings.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Preferred model for new sessions |
| `CHATRIG_HEADLESS` | `0` for Qwen on a desktop, `1` otherwise | Set to `1` to run tasks without a Chrome window. Interactive sign-in still needs a screen. |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` for Qwen, `60` otherwise | Minutes before idle Chrome closes. Set to `0` to keep Chrome open. |
| `CHATRIG_QUOTA_PORT` | `8788` for Qwen, `8789` for Gemini, `8790` for ChatGPT, `8791` for Claude | First helper daemon port: Qwen takes it, Gemini, ChatGPT and Claude the next three. Set to `0` to disable the daemons. |
| `CHATRIG_HOME` | `~/.chatrig` | Data directory for profiles, sessions and logs. Gemini, ChatGPT and Claude store their profiles under `providers/`. |

Project instructions come from `AGENTS.md`, plus `QWEN.md`, `GEMINI.md` or `CLAUDE.md` when the conversation runs on that web chat. Custom commands and skills are looked up in `.chatrig/` or `.agents/` in the project and in `~/.config/chatrig/` or `~/.agents/`. See [Tools and permissions](./docs/tools-and-permissions.md).

## Documentation

| Topic | What it covers |
| --- | --- |
| [Install](./docs/install.md) | Requirements, install from a release or from source, sign-in, first task, connecting a client, update and uninstall |
| [T3 Code](./docs/t3-code.md) | Provider setup, session import, usage bars, other web chats, MCP from T3, diagnostics |
| [Terminal and CLI](./docs/terminal.md) | Terminal chat, model comparisons, scripts and ACP commands |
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
| [Browser and session](./docs/browser.md) | Sign in over SSH, find profiles and configure Chrome |
| [Troubleshooting](./docs/troubleshooting.md) | Common errors and how to get past them |
| [Security and privacy](./docs/security.md) | What chatrig stores, what it sends where, what listens on your machine |

The same pages are on the website, [chatrig.c0nn3ct.info/docs](https://chatrig.c0nn3ct.info/docs). The pages in `docs/` are generated from its sources in `site/content/docs`.

## FAQ

**Is this an official Qwen, Google, OpenAI or Anthropic tool?**
No. It is an independent project that automates the chat.qwen.ai, gemini.google.com, chatgpt.com and claude.ai web apps through your own browser session. Their terms may restrict automated access, so read them before you use it. You are responsible for your account.

**Do I need an API key or a paid plan?**
You don't need an API key. Requests run on whatever plan your account has, and `chatrig limits` shows what is left.

**What happens when the service asks for a captcha?**
On Qwen Web with the Chrome window on screen, the running task waits while you complete the check there. Otherwise, run `chatrig login` for the affected service on the machine that runs the agent and complete the check in Chrome. For a server, see [Sign in over SSH](./docs/browser.md#sign-in-over-ssh). chatrig never solves or bypasses captchas.

**What does the chat service see, and does anything else leave my machine?**
The service sees what a chat would: your prompts, project instructions and the output of the agent's tools, including the files it reads. No analytics or telemetry is added, and usage statistics stay in `~/.chatrig/`. Other traffic goes only where your own tools send it (`web_fetch`, MCP servers, shell commands).

**Is it safe to leave running?**
All of chatrig's servers listen on `127.0.0.1`; only the proxy can be moved with `--host`, and it should not be. The Chrome DevTools port has no authentication, so any local process can control chatrig's Chrome profile, and `~/.chatrig/session.json` holds your sign-in cookies (mode `0600`). Protect both as you would a password. Project hooks and custom commands run code from the project, so enable them only in repositories you trust. See [Security and privacy](./docs/security.md).

**Will Chrome stay open all the time?**
No. The helper daemon closes it after 10 idle minutes (60 for Gemini Web, ChatGPT and Claude), and waits three times as long while a client is still connected to it. The next request starts Chrome again with the same profile. `CHATRIG_BROWSER_IDLE_MINUTES` changes the idle time.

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
