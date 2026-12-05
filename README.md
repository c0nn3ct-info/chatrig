<div align="center">

# qwen-web

**Use your Qwen Web subscription as a coding agent: in the terminal, in T3 Code, or behind an OpenAI-compatible API.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg)](#requirements)
[![Agent Client Protocol](https://img.shields.io/badge/ACP-agent-8A2BE2.svg)](https://agentclientprotocol.com/)

English | [Русский](./README.ru.md)

</div>

<p align="center">
  <img src="./docs/assets/demo.gif" alt="qwen-web demo: on the left, a Qwen4-Max orchestrator in Toad runs two Qwen3.7-Plus subagents, one generating an image and one writing and running code, then builds index.html, shown at the end; on the right, the same work appears live in chat.qwen.ai: the orchestrator's chat and one chat per subagent" width="900">
  <br>
  <sub>Real run, sped up where marked. Left: <code>qwen-web</code> in Toad, a Qwen4-Max orchestrator with two Qwen3.7-Plus subagents (<code>generate_image</code> and code). Right: the same run in the chat.qwen.ai web app, all chats in one Qwen project. At the end: the page they built.</sub>
</p>

> [!IMPORTANT]
> `qwen-web` is an unofficial, community project. It is not affiliated with, endorsed by or supported by Alibaba Cloud or the Qwen team. It drives the private web API of [chat.qwen.ai](https://chat.qwen.ai) through your own signed-in browser, so it can break whenever the site changes. Read [Disclaimer](#disclaimer) before you use it.

`qwen-web` turns [chat.qwen.ai](https://chat.qwen.ai) into an agentic coding backend. It runs a coding agent loop with local tools (files, shell, MCP, a test browser) on top of Qwen Web chats. All Qwen requests go through a real Chrome tab where you are signed in, so it works with the plan you already have and needs no API key.

## Highlights

- **Your subscription, your browser.** Requests run inside a dedicated Chrome profile signed in to chat.qwen.ai. You sign in and pass any verification yourself; the harness never touches passwords or captchas.
- **Three ways to use it.** An interactive terminal UI ([Toad](https://github.com/batrachianai/toad)) and one-shot CLI; an [ACP](https://agentclientprotocol.com/) provider for [T3 Code](https://t3.codes) and other ACP clients; a local OpenAI-compatible proxy with streaming and tool calls.
- **A complete coding agent.** File reading and editing with diffs, shell with background jobs and an optional sandbox, `web_fetch`, a test browser tab, subagents with full control of their context, MCP servers, Claude Code-style hooks, custom commands and skills, `AGENTS.md`/`CLAUDE.md` instructions, permission modes with saved rules, rewind with file checkpoints, compaction and `/review`.
- **Qwen Web features built in.** Continue existing chats with their history, work inside Qwen projects, call web modes (search, deep research, web dev, artifacts, slides), generate and edit images, run video and podcast jobs and ask other Qwen models in parallel.
- **Account visibility.** Plan, shared usage pool, per-model daily limits and credits (shown as usage bars in T3 Code), plus local token and cost statistics.
- **Resilient and light.** Overloaded requests are retried automatically, errors never end a session, limits and chat lists are read without the browser, and Chrome closes itself when idle.

## How it works

<p align="center">
  <a href="./docs/assets/architecture.html">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
      <img alt="qwen-web architecture: clients talk to qwen-web over ACP or HTTP; generation runs as fetch() inside a chat.qwen.ai tab in Chrome where Qwen's script signs it; limits for T3 usage bars are read from the saved session without Chrome" src="./docs/assets/architecture-light.png" width="900">
    </picture>
  </a>
</p>

- Generation requests are sent with `window.fetch` from inside an open chat.qwen.ai tab, so Qwen's own web client scripts add the cookies and request signatures it expects.
- Account endpoints (limits, plan, billing) and read-only chat requests are tried from Node first with the saved session. If Qwen refuses, the harness falls back to the browser.
- A small helper daemon serves limits to T3 Code and closes Chrome after it has been idle; the next request starts it again with the same profile.

More detail: [Browser and session](./docs/browser.md).

## Requirements

- macOS or Linux
- Node.js 22 or newer
- Google Chrome (Chromium and Brave also work; set `QWEN_CHROME_PATH` for other locations)
- A chat.qwen.ai account
- Optional: [Toad](https://github.com/batrachianai/toad) for the terminal UI (`uv tool install --python 3.14 batrachian-toad`), [T3 Code](https://t3.codes) for the desktop UI

## Installation

The project is installed from source.

```bash
git clone <repository-url> qwen-browser-harness
cd qwen-browser-harness
npm install          # or: bun install
npm run build
npm link             # puts `qwen-web` on your PATH
```

Instead of `npm link`, you can link the launcher yourself: `ln -s "$PWD/bin/qwen-web" ~/.local/bin/qwen-web`.

## Quick start

```bash
# 1. Open the harness Chrome profile and sign in to chat.qwen.ai
qwen-web login

# 2. Check Chrome, the session and the model list
qwen-web status
qwen-web models --refresh

# 3. Work interactively in Toad
qwen-web

# ...or run one prompt
qwen-web -p "Explain the structure of this repository"
qwen-web run "Fix the failing test in parser.ts" --model qwen4-max --mode auto-accept-edits
```

### Use it in T3 Code

1. Open **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Set **Display Name** to `Qwen Web`, **Executable** to the full path of `qwen-web` (`which qwen-web`) and **Arguments** to `acp`.
3. Pick **Qwen Web**, a model and, optionally, a project or an existing chat.

To see Qwen Web limits as usage bars, add the quota source to T3 Code settings; see [T3 Code](./docs/t3-code.md).

### Use it as an OpenAI-compatible API

```bash
qwen-web serve --port 8787

export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=qwen-web
export OPENAI_MODEL=qwen3.7-plus
```

The proxy serves `/v1/models` and `/v1/chat/completions` with streaming and `tools`/`tool_calls`. See [OpenAI-compatible proxy](./docs/openai-proxy.md).

## Documentation

| Topic | What it covers |
| --- | --- |
| [Terminal and CLI](./docs/terminal.md) | Toad, one-shot runs, JSON output, slash commands, permission modes |
| [Sessions and chats](./docs/sessions.md) | Resuming chats, history, rewind, compaction, fork, steer |
| [Tools and permissions](./docs/tools-and-permissions.md) | Local tools, sandbox, background jobs, browser, subagents, hooks, commands, skills, rules |
| [Qwen Web modes](./docs/web-modes.md) | Search, deep research, web dev, artifacts, images, video, podcasts, `ask_qwen` |
| [Projects and account](./docs/qwen-account.md) | Qwen projects, chat management, memories, limits, usage and cost |
| [T3 Code](./docs/t3-code.md) | Provider setup, session import, usage bars, MCP from T3, diagnostics |
| [OpenAI-compatible proxy](./docs/openai-proxy.md) | Endpoints, streaming, tool calls, client setup |
| [Browser and session](./docs/browser.md) | Chrome lifecycle, idle shutdown, browserless requests, headless mode |
| [Configuration](./docs/configuration.md) | Environment variables, files, MCP configuration |

## Commands

| Command | Description |
| --- | --- |
| `qwen-web` / `qwen-web chat` | Open the agent in Toad |
| `qwen-web -p "<prompt>"` / `qwen-web run "<prompt>"` | Run one prompt and exit (`--output-format json\|stream-json`) |
| `qwen-web login` | Open Chrome on chat.qwen.ai and wait for you to sign in |
| `qwen-web status` | Check Chrome, the CDP broker, sign-in and cached models |
| `qwen-web models` | List Qwen Web models (`--refresh` to reload) |
| `qwen-web chats` / `qwen-web projects` | List chats for `--resume` and projects for `--project` |
| `qwen-web limits` / `qwen-web usage` | Plan, pools and per-model limits; request, token and cost statistics |
| `qwen-web acp` | ACP stdio server for T3 Code and other ACP clients |
| `qwen-web serve` | OpenAI-compatible proxy on 127.0.0.1 |
| `qwen-web quota-server` | Helper daemon for T3 usage bars and idle shutdown (started automatically) |

Run `qwen-web --help` or `qwen-web <command> --help` for all options.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `VERIFICATION_REQUIRED` or a captcha | Run `qwen-web login` and complete the check in the Chrome window. The harness stops and waits; it never solves captchas. |
| `AUTH_REQUIRED` | Run `qwen-web login` and sign in again. |
| `quota_limit` / "high demand" | Usually a temporary overload; the harness retries for about two minutes. If the limit is really used up, the message names the reset time. Check with `qwen-web limits`. |
| Chrome closes by itself | Idle shutdown after 10 minutes. Set `QWEN_WEB_BROWSER_IDLE_MINUTES=0` to keep it open. |
| No usage bars in T3 Code | Check `curl http://127.0.0.1:8788/t3/quota` and the `usageLimitSources` entry in T3 settings ([T3 Code](./docs/t3-code.md)). |

## Security and privacy

- Everything listens on `127.0.0.1` only. The Chrome DevTools port has no authentication, so any local process can drive the harness Chrome profile, which is signed in to your Qwen account.
- `~/.qwen-browser-harness/session.json` holds Qwen sign-in cookies in plain text (mode `0600`) so limits and chat lists can be read without Chrome. Treat it like a password.
- Prompts are not written to logs unless `QWEN_WEB_TRACE_PROMPTS=1` is set. Usage statistics stay on your machine.
- Hooks and custom commands from a project run code from that project. Enable them only in repositories you trust; `full-access` mode runs tools without asking.

Report vulnerabilities as described in [SECURITY.md](./SECURITY.md).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) for the development setup, tests and conventions.

## License

[Apache License 2.0](./LICENSE).

## Disclaimer

This project is not affiliated with, endorsed by or supported by Alibaba Cloud, Qwen or chat.qwen.ai. "Qwen" and related names are trademarks of their respective owners.

`qwen-web` automates a web application through its private, undocumented API. Automated access may be restricted by the [chat.qwen.ai](https://chat.qwen.ai) terms of service; check them before use. You are responsible for your account and for how you use this software. The harness does not bypass sign-in, captchas or other verification: these are always completed by you in the browser. The software is provided "as is", without warranty of any kind, as stated in the [license](./LICENSE).
