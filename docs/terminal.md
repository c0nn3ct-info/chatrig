<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Terminal and CLI

In the terminal, `chatrig` runs one prompt at a time, which suits scripts and quick questions. For an interactive session, add `chatrig acp` to [T3 Code](./t3-code.md) or another ACP client.

## One-shot runs

```bash
chatrig -p "Explain the structure of this repository" -m qwen3.7-plus
chatrig run "Fix the bug in parser.ts" --model qwen4-max --mode auto-accept-edits
chatrig -p "continue" --continue                     # the first chat in the account's list
chatrig -p "What did we decide?" --resume <chatId>   # a specific chat
```

Global options such as `--cwd`, `--model`, `--mode`, `--web-mode`, `--project` and `--sandbox` go before the command: `chatrig --model qwen4-max --mode plan run "Review the parser"`.

`--continue` and `--resume` keep working in the same web chat, so a series of `-p` runs makes a conversation. `--continue` takes the first chat in the account's chat list, which may be a chat from another tool or, on Qwen Web, leave out project chats; for scripts and project work, pass `--resume <chatId>`. Run without arguments, `chatrig` prints its help.

In an interactive terminal, actions that need approval ask you first. Without a terminal (for example in CI) they are refused; for trusted automation pass `--mode full-access` explicitly.

### Output for scripts

| Option | Output |
| --- | --- |
| `--output-format text` | The final answer (default) |
| `--output-format json` | One JSON object with the result |
| `--output-format stream-json` | NDJSON stream of events |

Custom commands (see [Tools and permissions](./tools-and-permissions.md#commands-and-skills)) also work in one-shot mode: `chatrig -p "/fix-lint src/"`.

## Commands

| Command | What it does |
| --- | --- |
| `chatrig -p "<prompt>"`, `chatrig run "<prompt>"` | Runs one prompt and exits |
| `chatrig login [qwen\|gemini]` | Opens chatrig's Chrome on each provider's sign-in in turn (or the one named) and waits for you to sign in |
| `chatrig status` (also `doctor`) | Checks Chrome, the sign-ins and the model lists of every provider |
| `chatrig models` | Lists every provider's models (`--refresh` reloads the lists) |
| `chatrig chats`, `chatrig projects` | Lists chats for `--resume` and projects for `--project`; name a provider (`qwen`, `gemini`) for one |
| `chatrig limits`, `chatrig usage` | Shows the plan and limits, and request, token and cost statistics; name a provider (`qwen`, `gemini`) for one |
| `chatrig accounts` | Lists accounts, their sign-in state and cached limits |
| `chatrig acp` | Runs the ACP server over stdio, for T3 Code and other ACP clients |
| `chatrig serve` | Runs the [OpenAI-compatible proxy](./openai-proxy.md) on 127.0.0.1 |
| `chatrig quota-server` | The helper daemon; chatrig starts it on its own |

`chatrig --help` and `chatrig <command> --help` list every option.

### Global options

Global options go before the command and apply to the agent and the proxy alike.

| Option | Meaning |
| --- | --- |
| `-m, --model <model>` | Chat model of any provider; it picks the provider |
| `--mode <mode>` | Permission mode (see below) |
| `--thinking <mode>` | `enabled`, `auto` or `disabled` |
| `-w, --cwd <dir>` | Working directory |
| `--resume <chatId>`, `--continue` | Continue a web chat |
| `--project <projectId>` | Create new chats in a Qwen project, Gemini notebook or ChatGPT project |
| `--web-mode <mode>` | A [Qwen Web mode](./web-modes.md) for direct requests |
| `--sandbox <mode>` | Shell sandbox: `off`, `workspace` or `workspace-offline` |
| `--mcp-config <file>` | MCP servers ([Configuration](./configuration.md#mcp-servers)) |
| `--account <name>`, `--no-account-failover` | [Several accounts](./accounts.md) |
| `--cdp <url>`, `--headless` | [Browser and session](./browser.md) |
| `--output-format <format>` | `text`, `json` or `stream-json` for one-shot runs |

## Slash commands

Available in ACP clients that show agent commands, such as T3 Code.

| Command | Action |
| --- | --- |
| `/models`, `/model <id>` | List models, choose the chat model |
| `/image-model <id>`, `/video-model <id>` | Choose the image or video model |
| `/web-mode [mode]` | Choose a [Qwen Web mode](./web-modes.md) |
| `/mode <mode>` | Set the permission mode |
| `/thinking <enabled\|auto\|disabled>` | Set the thinking mode |
| `/search <on\|off>` | Toggle Qwen web search |
| `/sandbox <off\|workspace\|workspace-offline>` | Set the shell sandbox |
| `/chats`, `/resume <id or number>`, `/new` | List, resume or start Qwen Web chats |
| `/clear` | Delete the web chats this session created and start fresh ([Sessions](./sessions.md#deleting-chats)) |
| `/projects`, `/project <id\|number\|none>`, `/project-new <name>` | Work inside [Qwen projects](./qwen-account.md#projects) |
| `/history`, `/older`, `/rewind [n] [chat]` | Navigate and rewind the conversation ([Sessions](./sessions.md)) |
| `/compact`, `/fork [n]`, `/steer <text>` | Manage context ([Sessions](./sessions.md)) |
| `/review [branch]` | Read-only review of uncommitted changes or a branch diff |
| `/limits`, `/usage [days]` | [Limits, usage and cost](./qwen-account.md#limits) |

Custom commands from `.chatrig/commands/` and `.agents/commands/` appear in the same list.

## Permission modes

| Mode | Short name | Behavior |
| --- | --- | --- |
| `approval-required` | `ask` | Default. Reading and searching inside the working directory run freely; writes, commands, paths outside the directory, MCP calls and Qwen Web tools ask first. |
| `auto-accept-edits` | `auto-edit` | Also allows edits inside the working directory. |
| `plan` | `plan` | Reading, searching and plan updates inside the working directory. `web_fetch` still asks; edits, commands, MCP calls and Qwen Web tools are refused. |
| `full-access` | `yolo` | Runs every tool without asking. Approved shell commands run with the permissions of the process or the ACP client. |

The table describes the agent's own tool calls. Saved rules change it ([Tools and permissions](./tools-and-permissions.md#saved-rules)), project hooks run whenever they are configured, in every mode, and files you attach in an ACP client are uploaded with the prompt.

Switch modes with the **Mode** option or `/mode` in an ACP client, and with `--mode` on the command line. Saved allow and deny rules are described in [Tools and permissions](./tools-and-permissions.md#saved-rules).
