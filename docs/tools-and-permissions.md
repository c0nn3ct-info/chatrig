<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Tools and permissions

## Local tools

| Tool | Purpose |
| --- | --- |
| `read_file`, `list_dir`, `glob`, `grep` | Read and search the project |
| `edit_file`, `write_file` | Targeted edits and whole-file writes; the proposed change is sent to the ACP client as a diff in the approval request |
| `bash`, `bash_output`, `bash_kill` | Shell commands, including background jobs |
| `update_plan` | Keep a visible task plan |
| `web_fetch` | Read a page or JSON by URL |
| `browser` | Drive a separate test tab in Chrome |
| `agent` | Run subtasks in separate web chats |
| `skill` | Load a skill on demand |

Each web chat's own tools are described on its page: [Qwen Web](./qwen.md), [Gemini Web](./gemini.md), [ChatGPT](./chatgpt.md) and [Claude](./claude-web.md). MCP tools from T3 Code or `--mcp-config` are available too ([Configuration](./configuration.md#mcp-servers)). `grep` searches hidden files, but skips `node_modules`, secret files such as `.env` and private keys, and paths that rules deny to `read_file`.

When the ACP client provides a terminal, foreground shell commands run in it; background jobs always run inside chatrig.

### Images and documents

`read_file` also opens images (png, jpg, webp, gif, bmp) and documents (pdf, docx, xlsx, pptx). The file is uploaded to the web chat the conversation runs on and attached to the next model message, so the model sees it directly. Uploading asks for approval ("Upload … to Qwen Web", with the name of that web chat) and is refused in `plan` mode. Other binary files are not read.

### Project instructions

Instructions come from `AGENTS.md` and the web chat's own file (`QWEN.md` on Qwen Web, `GEMINI.md` on Gemini Web, `CLAUDE.md` on Claude; ChatGPT has none) in every directory from the repository root down to the working directory, plus the shared `~/.config/chatrig/AGENTS.md`. Deeper files come later and take precedence.

### Background jobs

`bash` with `background: true` starts a server, watcher or long build and returns an id right away. A foreground command that leaves a program running returns as soon as the shell exits. `bash_output` returns new output and the status; `bash_kill` stops the job. Jobs survive restarts of chatrig.

### Shell sandbox

`--sandbox workspace`, the **Sandbox** option or `/sandbox workspace` let shell commands write only to the project, temporary directories and tool caches. `workspace-offline` also cuts shell commands off the network: on macOS (Seatbelt, `sandbox-exec`) loopback stays reachable, on Linux (bubblewrap, `bwrap`) the command gets a network namespace of its own. The sandbox covers the `bash` tool only, not hooks, MCP servers or the agent's other tools. The writable project is the one the session works in, wherever a command starts. Inside it, sandboxed commands cannot change `.chatrig/`, or the hooks and config of a repository that already exists, so `git remote add` or `git push -u` need the sandbox off. The same holds for the hooks and config of submodules. On Linux, programs a command leaves running are stopped when it returns, so start a server as a background job. The sandbox does not follow a symbolic link that a command could have made: a project reached through a link in a writable folder, such as a temporary one, is refused, so start the session at its real path. On Linux, if `.git`, `.chatrig`, `.git/hooks` or `.git/config` is itself a link inside the project, a command can still replace the link.

### `web_fetch`

Reads a URL as text or JSON. Pages built with JavaScript are rendered in a separate Chrome tab. Each fetch asks for approval unless a saved rule allows it; choosing **Always allow** saves a rule for that hostname. Deny rules also apply to every address a redirect leads to. Binary files are refused, and a download stops at 5 MB.

### `browser`

Controls a separate test tab: open a URL, list interactive elements with numbers, click, type, press keys, wait, go back and take screenshots the model can see. Snapshots include console errors, which makes it useful for checking a local dev server. The tab uses chatrig's Chrome profile, so actions need approval.

### Subagents

`agent` runs up to six subtasks in separate web chats, three at a time, and returns only their reports. Subagents are read-only by default; `access: "full"` gives them the permissions of the current mode.

The lead agent decides what each subagent sees. From chatrig itself the subagent gets the tool-call protocol and the list of tools it may call, and nothing else unless the task asks for it: no `AGENTS.md`, no skills, none of the conversation. A task is either a string (the whole message) or an object:

| Field | Meaning |
| --- | --- |
| `prompt` | The task (required) |
| `files` | Workspace files inlined verbatim: `"src/a.ts"` or `"src/a.ts:10-80"` |
| `conversation` | `none` (default), `summary` (a digest of the conversation), `recent` (the last `recent_entries` messages, default 6), `full` (the whole transcript as text) or `fork` (continues in a copy of the current web chat, so it sees everything, including tool results) |
| `instructions`, `skills` | `true` adds the project instruction files or the skills index |
| `tools` | Allowlist of tool names; other tool calls are refused at run time too |
| `system` | Extra instructions placed in the subagent's system section |
| `access`, `model`, `thinking` | Per-task overrides of the top-level defaults |

`dry_run: true` returns the exact first message of every subagent without running them. Subagent chats belong to the session and are deleted with it.

## Permission modes

| Mode | Short name | Behavior |
| --- | --- | --- |
| `approval-required` | `ask` | Default. Reading and searching inside the working directory run freely; writes, commands, paths outside the directory, MCP calls and the web chats' own tools ask first. |
| `auto-accept-edits` | `auto-edit` | Also allows edits inside the working directory. |
| `plan` | `plan` | Reading, searching and plan updates inside the working directory. `web_fetch` still asks; edits, commands, MCP calls and the web chats' own tools are refused. |
| `full-access` | `yolo` | Runs every tool without asking. Approved shell commands run with the permissions of the process or the ACP client. |

The table describes the agent's own tool calls. [Saved rules](#saved-rules) change it, project hooks run whenever they are configured, in every mode, and files you attach in an ACP client are uploaded with the prompt.

Set the initial mode with `--mode`, for example `chatrig chat --mode plan`. During a [terminal chat](./terminal.md#terminal-chat), type `/mode` to inspect the current setting or `/mode ask` to change it. ACP clients also offer a **Mode** option.

`/review` uses plan mode for one turn. [Model comparisons](./terminal.md#compare-models) always use plan mode. When standard input comes from a file or pipe, chatrig declines any action that would require an interactive approval.

## Saved rules

**Always allow** and **Always reject** write a rule to the project's `.chatrig/permissions.json`, so later sessions do not ask again. You can also write rules by hand there or in the shared `~/.config/chatrig/permissions.json`:

```json
{ "allow": ["bash(npm test*)", "web_fetch(docs.python.org)"], "deny": ["bash(rm -rf*)"] }
```

A rule is a tool name, optionally with a pattern: the command for `bash`, the path for file tools, the domain for `web_fetch`. Deny rules apply in every mode, including `full-access`, and win over allow rules. An allow rule with `*` does not cover a command that chains, redirects or substitutes (`;`, `&&`, `|`, `>`, `$(...)`); `2>&1` and `>/dev/null` are fine. **Always allow** saves exactly the command you approved. If a permissions file cannot be read, chatrig says so, applies none of its rules and leaves it unchanged.

Files that grant permissions or run commands are asked about before every write by the file tools, whatever the mode and the saved rules say: `.chatrig/`, `.claude/`, `.git/`, `.husky/`, `.vscode/tasks.json`, `.envrc`, `.mcp.json` and `~/.config/chatrig/`. The one exception is `full-access` with the sandbox off, where commands are unrestricted anyway. Such a prompt offers no **Always allow**.

## How a tool call is decided

The first step that settles a call decides it:

1. A `PreToolUse` [hook](#hooks) may block the call, or approve it. An approved call runs, unless a deny rule matches it or the mode is `plan`; then the steps below decide.
2. `agent` and `update_plan` run.
3. A matching deny rule refuses the call, in every mode.
4. In `plan`, reading and searching inside the project run, `web_fetch` goes on to the steps below, and everything else is refused.
5. In `full-access`, the call runs. A write to one of the files listed under [Saved rules](#saved-rules) skips this step and the next two while the sandbox is on, and the next two in every other mode.
6. Reading and searching inside the project run; so do edits inside the project in `auto-accept-edits`.
7. A matching allow rule runs the call.
8. Otherwise chatrig asks you. **Always allow** and **Always reject** also save the answer as a rule.

Once the tool has run, the `PostToolUse` hooks run.

## Hooks

Hooks use the common matcher-based agent format and are read from `~/.config/chatrig/settings.json` and the project's `.chatrig/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|edit_file", "hooks": [{ "type": "command", "command": "./scripts/check.sh" }] }
    ]
  }
}
```

- Events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`.
- The hook receives the event as JSON on stdin. Exit code 2 blocks the action and its stderr is passed to the agent. JSON on stdout can carry a decision: `{"decision": "block", "reason": "..."}` blocks it, `{"decision": "approve"}` lets it run without asking (see [How a tool call is decided](#how-a-tool-call-is-decided)), and `{"decision": "ask"}` makes chatrig ask you, in every mode.
- Matchers accept chatrig's tool names and the common aliases used by other agents (`Bash`, `Edit`, `Write`, `Read`, …).

Project hooks run commands from the repository, in every permission mode and outside the shell sandbox. Enable them only in projects you trust.

## Commands and skills

- Markdown templates in `.chatrig/commands/` or `.agents/commands/` become slash commands. `$ARGUMENTS` is replaced with everything after the command and `$1`, `$2`… with single arguments.
- Define skills in `.chatrig/skills/<name>/SKILL.md` or `.agents/skills/<name>/SKILL.md`. The agent sees the list of skills and loads one with the `skill` tool when needed.
- The same layouts are also read from `~/.config/chatrig/` and `~/.agents/`.
- `/review [branch]` reviews `git diff` of uncommitted changes, or of changes against a branch, in read-only mode.
