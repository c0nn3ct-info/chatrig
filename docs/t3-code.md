# T3 Code

`qwen-web acp` is an [Agent Client Protocol](https://agentclientprotocol.com/) server, so [T3 Code](https://t3.codes) can use it as a local provider.

## Setup

1. Run `qwen-web login` once and sign in.
2. In T3 Code open **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Fill in:
   - **Display Name**: `Qwen Web`
   - **Executable path/name**: the full path printed by `which qwen-web`
   - **Arguments**: `acp`
4. Choose **Qwen Web**, a model and, if you like, a project, a chat, the thinking mode, search, the sandbox and the permission mode.

The same provider can also be added by editing `~/.t3/userdata/settings.json`:

```json
{
  "providerInstances": {
    "qwen_web": {
      "driver": "acpRegistry",
      "displayName": "Qwen Web",
      "enabled": true,
      "config": { "source": "local", "commandPath": "/full/path/to/qwen-web", "commandArgs": ["acp"] }
    }
  }
}
```

## Sessions

- **Settings → Providers → Qwen Web → List sessions** lists your Qwen Web chats page by page (`session/list`). Importing one loads its last 10 messages, including image links.
- The **Chat** option and `/resume` load another web chat into the current thread; T3 then shows its last 10 messages as one message.
- T3 restarts the ACP process before turns and reconnects with `session/load`; the harness restores the saved branch, so the conversation continues in the same web chat.
- **Deleting a thread deletes its web chats.** T3 closes the ACP session the same way as on every restart, so the harness reads the thread's `deleted_at` from T3's state database (`~/.t3/userdata/statev2.sqlite`, read-only; `QWEN_WEB_T3_STATE_DB` to override). It then deletes the chats the thread created, including subagent chats; an existing chat that the thread only attached to is kept. The helper daemon checks once a minute for deletions it missed. Needs Node.js with `node:sqlite` (22.13 or newer).
- Deleting a native session from the session list uses `session/delete`, which deletes that web chat.

See [Sessions and chats](./sessions.md) for turn controls.

## Usage bars

T3 Code polls "HTTP quota sources" and draws their limits as usage bars next to the provider. The harness serves one from its helper daemon (`qwen-web quota-server` on `127.0.0.1:8788`), which `qwen-web acp` starts automatically. Add the source to `~/.t3/userdata/settings.json`:

```json
{
  "usageLimitSources": {
    "qwen_web": {
      "kind": "http",
      "label": "Qwen Web",
      "url": "http://127.0.0.1:8788/t3/quota?instance=qwen_web",
      "enabled": true
    }
  }
}
```

`instance` must match the key of the provider in `providerInstances`. For another Qwen account, add `account=<name>` to the URL and one source per account ([Several accounts](./accounts.md#t3-code)). The list shows, in this order: model requests from the shared pool, the daily limit of each model used today, daily credits, images, Agent & Deep Research and video credits, each with what is left and when it resets. Models not used today are left out. The daemon never starts Chrome: it reads limits with the saved session and otherwise serves the last cached reading. Change the port with `QWEN_WEB_QUOTA_PORT` (`0` disables the daemon).

Check it with:

```bash
curl http://127.0.0.1:8788/t3/quota?instance=qwen_web
```

## Gemini Web

Add a second Local ACP provider for Gemini Web: executable `bin/gemini-web` (or `qwen-web` with the arguments `--provider gemini acp`), arguments `acp`, display name `Gemini Web`. Its usage bars come from the Gemini helper daemon: add an HTTP usage source with the URL `http://127.0.0.1:8789/t3/quota?instance=<provider id>`. The 5-hour window shows as a session bar and the weekly cap as a weekly bar. See [Gemini Web](./gemini.md).

## Tools from T3

MCP servers that T3 passes to the session are connected when it is created. The agent can use the tools T3 gives the thread, for example `mcp__t3-code__orchestrator_capabilities` to see available agents and `mcp__t3-code__delegate_task` to delegate a task; T3 checks permissions on every call.

ACP attachments (images, audio, binary resources) are uploaded to Qwen. In an image chat, an attached image switches to editing at the original size.

## Diagnostics

The harness records incoming ACP requests (method, option and value) in `~/.qwen-browser-harness/logs/acp-trace.ndjson`. Prompt text is included only with `QWEN_WEB_TRACE_PROMPTS=1`.

Context usage shown by T3 comes from Qwen's token counts.
