<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# T3 Code

`chatrig acp` is an [Agent Client Protocol](https://agentclientprotocol.com/) server, so [T3 Code](https://t3.codes) can use it as a local provider.

## Setup

Sign in on the machine where T3 Code runs `chatrig acp`. If that machine is a Linux server without a desktop, use [sign-in over SSH](./browser.md#sign-in-over-ssh). For a named profile, pass the same `--account` value to `login`, `status` and `acp`.

1. Run `chatrig login` and choose the services you want to use. Verify each one with a command such as `chatrig status claude --check`.
2. In T3 Code open **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Set **Display Name** to `chatrig`. For **Executable path/name**, paste the full path from `which chatrig`. Set **Arguments** to `acp`.
4. Choose **chatrig** and a model in a new thread. You can also select a project, chat, thinking mode, search, sandbox and permission mode.

The same provider can also be added by editing `~/.t3/userdata/settings.json`:

```json
{
  "providerInstances": {
    "chatrig": {
      "driver": "acpRegistry",
      "displayName": "chatrig",
      "enabled": true,
      "config": { "source": "local", "commandPath": "/full/path/to/chatrig", "commandArgs": ["acp"] }
    }
  }
}
```

## Sessions

- **Settings → Providers → chatrig → List sessions** lists your local sessions and, page by page, the chats of the web chat new sessions start on (`session/list`). Importing one loads its last 10 messages, including image links.
- The **Chat** option and `/resume` load another web chat into the current thread; T3 then shows its last 10 messages as one message.
- T3 restarts the ACP process before turns and reconnects with `session/load`; chatrig restores the saved branch, so the conversation continues in the same web chat.
- Deleting a thread deletes its web chats. T3 closes the ACP session the same way as on every restart, so chatrig reads the thread's `deleted_at` from T3's state database (`~/.t3/userdata/statev2.sqlite`, read-only; `CHATRIG_T3_STATE_DB` to override). It then deletes the chats the thread created, including subagent chats; an existing chat that the thread only attached to is kept. The helper daemon checks once a minute for deletions it missed. This needs Node.js 22.13 or newer for `node:sqlite`.
- Deleting a native session from the session list uses `session/delete`, which deletes that web chat.

See [Sessions and chats](./sessions.md) for turn controls.

## Usage bars

T3 Code polls "HTTP quota sources" and draws their limits as usage bars next to the provider. For each web chat, chatrig serves one from its helper daemons (`chatrig quota-server`, Qwen Web on `127.0.0.1:8788`, Gemini Web on `127.0.0.1:8789`, ChatGPT on `127.0.0.1:8790`, Claude on `127.0.0.1:8791`), which `chatrig acp` starts automatically. Add a source for each web chat you use to `~/.t3/userdata/settings.json`:

```json
{
  "usageLimitSources": {
    "chatrig_qwen": {
      "kind": "http",
      "label": "Qwen Web",
      "url": "http://127.0.0.1:8788/t3/quota?instance=chatrig",
      "enabled": true
    },
    "chatrig_gemini": {
      "kind": "http",
      "label": "Gemini Web",
      "url": "http://127.0.0.1:8789/t3/quota?instance=chatrig",
      "enabled": true
    },
    "chatrig_chatgpt": {
      "kind": "http",
      "label": "ChatGPT",
      "url": "http://127.0.0.1:8790/t3/quota?instance=chatrig",
      "enabled": true
    },
    "chatrig_claude": {
      "kind": "http",
      "label": "Claude",
      "url": "http://127.0.0.1:8791/t3/quota?instance=chatrig",
      "enabled": true
    }
  }
}
```

`instance` must match the key of the provider in `providerInstances`. For another Qwen account, add `account=<name>` to the URL and one source per account ([Several accounts](./accounts.md#t3-code)). The list shows, in this order: model requests from the shared pool, the daily limit of each model used today, daily credits, images, Agent & Deep Research and video credits, each with what is left and when it resets. Models not used today are left out. The daemons never start Chrome: the Qwen Web one reads limits with the saved session, the others through a Chrome that is already running, and otherwise each serves the last cached reading. `CHATRIG_QUOTA_PORT` moves the first of the four ports (`0` disables the daemons).

Check it with:

```bash
curl "http://127.0.0.1:8788/t3/quota?instance=chatrig"
```

## Other web chats

### Gemini Web

Gemini models are in the same provider's Model list once you have signed in with `chatrig login gemini`; picking one moves the conversation to Gemini Web. Gemini's usage bars come from its own helper daemon: add a second HTTP usage source for the same provider, with the URL `http://127.0.0.1:8789/t3/quota?instance=<provider id>`. The 5-hour window shows as a session bar and the weekly cap as a weekly bar. See [Gemini Web](./gemini.md).

### ChatGPT

ChatGPT models are in the same Model list once you have signed in with `chatrig login chatgpt`; picking one moves the conversation to ChatGPT. The Thinking option there sets the picker's power (High, Medium, Instant). ChatGPT's usage bars come from port 8790: the 5-hour window as a session bar and the weekly window as a weekly bar. See [ChatGPT](./chatgpt.md).

### Claude

Claude models are in the same Model list once you have signed in with `chatrig login claude`; picking one moves the conversation to Claude. The Thinking option there sets Claude's effort (Low, Medium, High). Claude's usage bars come from port 8791 and show the windows Claude reports: the 5-hour window and the weekly ones. See [Claude](./claude-web.md).

## Tools from T3

MCP servers that T3 passes to the session are connected when it is created. The agent can use the tools T3 gives the thread, for example `mcp__t3-code__orchestrator_capabilities` to see available agents and `mcp__t3-code__delegate_task` to delegate a task; T3 checks permissions on every call.

ACP attachments (images, audio, binary resources) are uploaded to the web chat the thread is on. In a Qwen Web image chat, an attached image switches to editing at the original size.

## Diagnostics

Incoming ACP requests (method, option and value) are recorded in `~/.chatrig/logs/acp-trace.ndjson`. Prompt text is included only with `CHATRIG_TRACE_PROMPTS=1`.

Context usage shown by T3 comes from the token counts of the thread's web chat. Qwen Web reports them; for Gemini Web, ChatGPT and Claude chatrig estimates them from the text.
