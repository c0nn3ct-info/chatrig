<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Configuration

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATRIG_HOME` | `~/.chatrig` | Data directory (Chrome profile, sessions, logs, caches); Gemini Web, ChatGPT and Claude keep their own in `providers/gemini`, `providers/chatgpt` and `providers/claude` inside it |
| `CHATRIG_ACCOUNT` | `default` | Account name for the selected service. You can also pass [`--account`](./accounts.md). |
| `CHATRIG_ACCOUNT_FAILOVER` | `1` | `0` stops sessions from continuing on another account when this one runs out of limits (same as `--no-account-failover`) |
| `CHATRIG_CHROME_PATH` | auto-detected | Chrome, Chromium or Brave executable |
| `CHATRIG_CDP_URL` | | Address of an existing Chrome instance, equivalent to `--cdp`. Unset this variable on the server for [remote sign-in](./browser.md#sign-in-over-ssh). |
| `CHATRIG_HEADLESS` | `0` for Qwen on a desktop, `1` otherwise | Set to `1` to run tasks without a Chrome window. Interactive login still opens Chrome on a local or temporary display. |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Default chat model (Gemini Web picks one by the account's plan; see [Gemini Web](./gemini.md#models-and-thinking)) |
| `CHATRIG_MCP_CONFIG` | | MCP server list (same as `--mcp-config`) |
| `CHATRIG_QUOTA_PORT` | `8788` | First port of the helper daemons: Qwen Web takes it, Gemini Web, ChatGPT and Claude the next three; `0` disables them |
| `CHATRIG_PROXY_HOSTS` | none | Extra host names, comma-separated, that a proxy or a quota daemon on a loopback address accepts, for a reverse proxy that forwards its public name |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web, ChatGPT and Claude: `60`) | Close Chrome after this many idle minutes; `0` keeps it open |
| `CHATRIG_T3_STATE_DB` | `~/.t3/userdata/statev2.sqlite` | T3 Code state database, read to find deleted threads ([T3 Code](./t3-code.md#sessions)) |
| `CHATRIG_TRACE_PROMPTS` | `0` | Include prompt text in the ACP trace log |
| `CHATRIG_MOCK_BACKEND` | `0` | Use a scripted mock instead of Qwen Web (tests and development) |
| `GEMINI_MAX_TABS` | `3` | Gemini Web: tabs one process may use for turns at once |
| `GEMINI_SHOW_WINDOW` | `0` | Gemini Web: `1` keeps Chrome's window on screen, for debugging |
| `GEMINI_DEBUG_FRAMES` | | Gemini Web: a file that receives a summary of every reply frame (it contains reply text) |
| `CHATGPT_MAX_TABS` | `3` | ChatGPT: tabs one process may use for turns at once |
| `CHATGPT_SHOW_WINDOW` | `0` | ChatGPT: `1` keeps Chrome's window on screen, for debugging |
| `CHATGPT_DEBUG_STREAM` | | ChatGPT: a file that receives the raw reply stream (it contains prompts and replies) |
| `CLAUDE_MAX_TABS` | `3` | Claude: tabs one process may use for turns at once |
| `CLAUDE_SHOW_WINDOW` | `0` | Claude: `1` keeps Chrome's window on screen, for debugging |
| `XDG_CONFIG_HOME` | `~/.config` | Location of the `chatrig/` configuration directory |

## Configuration files

User-wide files live in `~/.config/chatrig/`, project files in `.chatrig/` at the project root.

| File | Purpose |
| --- | --- |
| `AGENTS.md` (in projects also `QWEN.md`, `GEMINI.md` or `CLAUDE.md`, by web chat) | Instructions for the agent ([details](./tools-and-permissions.md#project-instructions)) |
| `settings.json` | Hooks ([details](./tools-and-permissions.md#hooks)) |
| `permissions.json` | Saved allow and deny rules ([details](./tools-and-permissions.md#saved-rules)) |
| `commands/*.md`, `skills/<name>/SKILL.md` | Custom slash commands and skills; the shared `.agents/` layout works too |
| `mcp.json` | MCP servers when passed with `--mcp-config` |

## MCP servers

In T3 Code, MCP servers come from T3. Elsewhere, pass a file with `--mcp-config` or `CHATRIG_MCP_CONFIG`:

```bash
chatrig --mcp-config ~/.config/chatrig/mcp.json acp
```

The file is a JSON array of servers in the ACP format; stdio, Streamable HTTP and SSE are supported:

```json
[
  {
    "name": "workspace-tools",
    "command": "/path/to/mcp-server",
    "args": [],
    "env": []
  }
]
```

## Data directory

chatrig stores persistent data in `~/.chatrig/` (mode `0700`) unless you set `CHATRIG_HOME`. The paths below are relative to that directory. [Remote sign-in](./security.md#remote-sign-in) also uses a temporary directory under `/tmp` on the server.

| Path | Contents |
| --- | --- |
| `chrome-profile/` | The dedicated Chrome profile, signed in to chat.qwen.ai |
| `browser.json`, `browser-activity` | The running Chrome's CDP address and the time it was last used |
| `session.json` | Saved Qwen session for requests without the browser ([details](./browser.md#requests-without-the-browser)) |
| `sessions/` | Working state of ACP sessions: history, rewind points, active branch, web chats the session created |
| `pending-chat-deletions.json` | Web chats waiting to be deleted while Chrome is closed ([details](./sessions.md#deleting-chats)) |
| `checkpoints/` | File snapshots for `/rewind` |
| `jobs/` | Background shell jobs |
| `usage.ndjson` | Local request and token log for `/usage` |
| `limits-cache.json`, `models-cache.json` | Cached limits and model list |
| `browser-tabs.json` | Test browser tabs per session |
| `logs/` | `chrome.log` (`chrome-<account>.log` for other accounts) and `acp-trace.ndjson` |
| `accounts/<name>/` | Profiles, session data and caches for [named Qwen accounts](./accounts.md) |
| `providers/<service>/` | Profiles, caches and Chrome logs for `gemini`, `chatgpt` and `claude`. Named profiles use `accounts/<name>/` inside each service directory. |
