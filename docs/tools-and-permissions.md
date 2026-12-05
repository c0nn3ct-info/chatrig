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

Qwen Web tools (`qwen_web`, `generate_image`, `ask_qwen`) are described in [Qwen Web modes](./web-modes.md), and project, chat and account tools (`qwen_projects`, `qwen_chats`, `qwen_account`) in [Projects and account](./qwen-account.md). MCP tools from T3 Code or `--mcp-config` are available too ([Configuration](./configuration.md#mcp-servers)).

When the ACP client provides a terminal, shell commands run in it.

### Images and documents

`read_file` also opens images (png, jpg, webp, gif, bmp) and documents (pdf, docx, xlsx, pptx). The file is uploaded to Qwen Web and attached to the next model message, so the model sees it directly. Uploading asks for approval ("Upload … to Qwen Web") and is refused in `plan` mode. Other binary files are not read.

### Project instructions

The harness reads `AGENTS.md` and `QWEN.md` from the repository root down to the working directory, plus the shared `~/.config/qwen-web/AGENTS.md`. Deeper files come later and take precedence.

### Background jobs

`bash` with `background: true` starts a server, watcher or long build and returns an id right away. `bash_output` returns new output and the status; `bash_kill` stops the job. Jobs survive restarts of the harness.

### Shell sandbox

`--sandbox workspace`, the **Sandbox** option or `/sandbox workspace` let commands write only to the project, temporary directories and tool caches. `workspace-offline` also blocks network access except localhost. macOS uses Seatbelt (`sandbox-exec`), Linux uses bubblewrap (`bwrap`).

### `web_fetch`

Reads a URL as text or JSON. Pages built with JavaScript are rendered in a separate Chrome tab. Each domain needs approval once.

### `browser`

Controls a separate test tab: open a URL, list interactive elements with numbers, click, type, press keys, wait, go back and take screenshots the model can see. Snapshots include console errors, which makes it useful for checking a local dev server. The tab uses the harness Chrome profile, so actions need approval.

### Subagents

`agent` runs up to six subtasks in separate web chats, three at a time, and returns only their reports. Subagents are read-only by default; `access: "full"` gives them the permissions of the current mode.

The lead agent decides exactly what each subagent sees. The harness adds the tool-call protocol and the list of tools the subagent may call, and nothing else unless the task asks for it: no `AGENTS.md`, no skills, none of the conversation. A task is either a string (the whole message) or an object:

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

## Commands and skills

- **Commands.** Markdown templates in `.qwen-web/commands/` or `.agents/commands/` become slash commands. `$ARGUMENTS` is replaced with everything after the command and `$1`, `$2`… with single arguments.
- **Skills.** `.qwen-web/skills/<name>/SKILL.md` or `.agents/skills/<name>/SKILL.md`. The agent sees the list of skills and loads one with the `skill` tool when needed.
- The same layouts are also read from `~/.config/qwen-web/` and `~/.agents/`.
- `/review [branch]` reviews `git diff` of uncommitted changes, or of changes against a branch, in read-only mode.

## Hooks

Hooks use the common matcher-based agent format and are read from `~/.config/qwen-web/settings.json` and the project's `.qwen-web/settings.json`:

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
- The hook receives the event as JSON on stdin. Exit code 2 blocks the action and its stderr is passed to the agent. JSON on stdout can carry a decision: `{"decision": "block", "reason": "..."}`.
- Matchers accept harness tool names and the common aliases used by other agents (`Bash`, `Edit`, `Write`, `Read`, …).

Project hooks run commands from the repository. Enable them only in projects you trust.

## Permission modes

See [Terminal and CLI](./terminal.md#permission-modes) for `approval-required`, `auto-accept-edits`, `plan` and `full-access`.

## Saved rules

**Always allow** writes a rule to the project's `.qwen-web/permissions.json`, so later sessions do not ask again. You can also write rules by hand there or in the shared `~/.config/qwen-web/permissions.json`:

```json
{ "allow": ["bash(npm test*)", "web_fetch(docs.python.org)"], "deny": ["bash(rm -rf*)"] }
```

A rule is a tool name, optionally with a pattern: the command for `bash`, the path for file tools, the domain for `web_fetch`. Deny rules apply in every mode, including `full-access`, and win over allow rules.
