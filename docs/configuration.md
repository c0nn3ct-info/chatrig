<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Configuration

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATRIG_HOME` | `~/.chatrig` | Data directory (Chrome profile, sessions, logs, caches); Gemini Web, ChatGPT and Claude keep their own in `providers/gemini`, `providers/chatgpt` and `providers/claude` inside it |
| `CHATRIG_ACCOUNT` | `default` | Qwen account to work in (same as `--account`); see [Several accounts](./accounts.md) |
| `CHATRIG_ACCOUNT_FAILOVER` | `1` | `0` stops sessions from continuing on another account when this one runs out of limits (same as `--no-account-failover`) |
| `CHATRIG_CHROME_PATH` | auto-detected | Chrome, Chromium or Brave executable |
| `CHATRIG_CDP_URL` | | Use an already running Chrome (same as `--cdp`); it is never closed by chatrig |
| `CHATRIG_HEADLESS` | `0` (Gemini Web, ChatGPT and Claude: `1`) | Run Chrome without a window (same as `--headless`); headless Chrome presents itself as the same Chrome with a window |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Default chat model (Gemini Web picks one by the account's plan; see [Gemini Web](./gemini.md#models-and-thinking)) |
| `CHATRIG_MCP_CONFIG` | | MCP server list (same as `--mcp-config`) |
| `CHATRIG_QUOTA_PORT` | `8788` (Gemini Web: `8789`, ChatGPT: `8790`, Claude: `8791`) | Port of the helper daemon; `0` disables it |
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
| `XDG_CONFIG_HOME` | `~/.config` | Location of the `chatrig/` configuration directory |

## Configuration files

User-wide files live in `~/.config/chatrig/`, project files in `.chatrig/` at the project root.

| File | Purpose |
| --- | --- |
| `AGENTS.md` (also `QWEN.md` in projects) | Instructions for the agent ([details](./tools-and-permissions.md#project-instructions)) |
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

Everything chatrig stores is in `~/.chatrig/` (mode `0700`):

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
| `accounts/<name>/` | Another Qwen account: its own `chrome-profile/`, `session.json`, caches and `sessions/` ([details](./accounts.md)) |
