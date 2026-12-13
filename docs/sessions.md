<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Sessions and chats

The model determines which [service](./providers.md) holds the conversation. You can reopen a web chat from the terminal or an ACP client, including Qwen image chats.

## Continue an existing chat

Find the chat ID in the account you used for the original request. For example, `chatrig chats claude --limit 20` lists recent Claude chats. Substitute the ID for `<chatId>` in either command.

```bash
chatrig chat --resume <chatId>
chatrig run "What did we decide last time?" --resume <chatId>
```

The first command opens an [interactive chat](./terminal.md#terminal-chat). The second sends one follow-up and exits. If you used `--account work` for the original task, include it when listing and resuming chats. A [comparison](./terminal.md#compare-models) can return a different `chat_id` for each model. Use the ID of the answer you want to discuss.

`chatrig -p "Continue" --continue` selects the first chat in the account's list, which could be a conversation from another client. When resuming, chatrig loads the most recent messages and continues from the appropriate parent message. Qwen image chats (`t2i`) keep their image generation mode.

In an ACP client, use the **Chat** option or `/resume` to switch chats. `/older` loads ten earlier turns at a time. Both ACP and the terminal support `/new` to start a fresh chat on the next prompt.

## Deleting chats

Leaving `chatrig chat` with `/exit` keeps the web chat in your history. The deletion commands below apply to ACP sessions.

A session remembers the web chats it created: its own chats (also after `/new`, `/compact` and `/fork`), subagent chats, `ask_qwen` chats and image chats. Chats it only attached to with `/resume` or the **Chat** option are never deleted.

- `/clear` deletes the session's own web chats and starts a fresh conversation.
- Deleting a session in an ACP client (`session/delete`) deletes its own chats and its saved state. Deleting an entry of the session list that is a plain web chat deletes that chat.
- Deleting a thread in T3 Code does the same, as long as chatrig can read T3's state database; see [T3 Code](./t3-code.md#sessions).

When a chat cannot be deleted right away (Chrome closed, a captcha), it is queued in `~/.chatrig/pending-chat-deletions.json`, and the helper daemon retries while chatrig's Chrome is running.

Each session's working state (history, rewind points, the active branch) is kept in `~/.chatrig/sessions/` and restored when a client reconnects. For T3 Code session import, see [T3 Code](./t3-code.md#sessions).

## Turn controls

These commands are for ACP sessions. For terminal controls, type `/help` in `chatrig chat`.

| Command | Action |
| --- | --- |
| `/history` | List user turns as rewind points, with the number of files each turn changed. |
| `/older` | Show earlier messages of the current web chat. |
| `/rewind [n]` | Return to the moment before turn `n` (default: the last turn) and restore files the agent changed with `write_file` and `edit_file` since then. |
| `/rewind [n] chat` | Rewind only the conversation and leave files as they are. |
| `/compact` | Ask the model for a summary of the task, decisions and next steps, then continue in a new web chat with that summary. |
| `/fork [n]` | Carry recent text context into a new web chat on the next prompt; with `n`, use the history before turn `n`. |
| `/steer <text>` | Stop the current turn and start a new one with the original task plus your new instruction. |

Notes:

- Rewind restores what `write_file` and `edit_file` changed, wherever the file is, and reports files it could not restore (too large, binary or no longer writable). Changes made by shell commands are not tracked.
- Compaction also runs automatically before a prompt once more than 80% of the model's context is used.
- Sending a new prompt while a turn is running works like `/steer`. Clients that send one prompt at a time can press **Stop** first and then send the new instruction.

## Reliability

- Each reply's id is recorded as soon as the web chat starts streaming it. After a crash or restart the next prompt continues the same web chat instead of sending the previous prompt again.
- Changing to another model of the same provider continues the current chat; a model of another provider continues in a new chat there, opened with a summary.
- Web chat errors are shown in the reply and never end the session.
- On Qwen Web, `quota_limit` ("high demand") usually means the model is briefly overloaded. In that case chatrig resends the same request after 3, 6, 12, 20, 30 and 30 seconds and tells you it is waiting. Before the first retry it checks your limits: if the model's daily cap or the shared pool is used up, it stops and names the reset time. If all retries fail, the conversation continues from the last reply, so you can send the prompt again.
