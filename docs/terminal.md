# Terminal and CLI

`qwen-web` has two terminal front ends: the interactive [Toad](https://github.com/batrachianai/toad) UI and one-shot runs for scripts.

## Interactive: Toad

```bash
uv tool install --python 3.14 batrachian-toad   # once
qwen-web                                         # same as: qwen-web chat
qwen-web chat --continue                         # open the most recent Qwen Web chat
qwen-web chat --resume <chatId>                  # open a specific chat
```

Global options such as `--cwd`, `--model`, `--mode`, `--web-mode`, `--project` and `--sandbox` go before the command: `qwen-web --model qwen4-max --mode plan chat`.

When a chat opens, Toad shows its last 10 messages. Use `/older` for earlier ones.

## One-shot runs

```bash
qwen-web -p "Explain the structure of this repository" -m qwen3.7-plus
qwen-web run "Fix the bug in parser.ts" --model qwen4-max --mode auto-accept-edits
qwen-web -p "continue" --continue
```

In an interactive terminal, actions that need approval ask you first. Without a terminal (for example in CI) they are refused; for trusted automation pass `--mode full-access` explicitly.

### Output for scripts

| Option | Output |
| --- | --- |
| `--output-format text` | The final answer (default) |
| `--output-format json` | One JSON object with the result |
| `--output-format stream-json` | NDJSON stream of events |

Custom commands (see [Tools and permissions](./tools-and-permissions.md#commands-and-skills)) also work in one-shot mode: `qwen-web -p "/fix-lint src/"`.

## Slash commands

Available in Toad and T3 Code.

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

Custom commands from `.qwen-web/commands/` and `.claude/commands/` appear in the same list.

## Permission modes

| Mode | Short name | Behavior |
| --- | --- | --- |
| `approval-required` | `ask` | Default. Reading and searching inside the working directory run freely; writes, commands, paths outside the directory, MCP calls and Qwen Web tools ask first. |
| `auto-accept-edits` | `auto-edit` | Also allows edits inside the working directory. |
| `plan` | `plan` | Reading, searching and plan updates only; everything else is refused. |
| `full-access` | `yolo` | Runs every tool without asking. Approved shell commands run with the permissions of the process or the ACP client. |

Switch modes with `Ctrl+O` or `/mode` in Toad, the **Mode** option or `/mode` in T3 Code, and `--mode` on the command line. Saved allow and deny rules are described in [Tools and permissions](./tools-and-permissions.md#saved-rules).
