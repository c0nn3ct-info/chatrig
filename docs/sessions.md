# Sessions and chats

Every `qwen-web` session is backed by a chat on chat.qwen.ai. You can start new chats, continue existing ones (including image chats) and move around in the conversation.

## Continue an existing chat

```bash
qwen-web chats --limit 20                    # id, type, date and title of recent chats
qwen-web run "What did we decide last time?" --resume <chatId>
qwen-web chat --resume <chatId>              # in Toad
qwen-web -p "continue" --continue            # the most recent chat
```

The server-side history is kept: the next turn is sent with the right parent message, and the chat's model is picked up automatically. Image (`t2i`) chats keep image generation mode.

Only the latest turns are loaded, the way the web client does it, so long chats open quickly. `/older` shows earlier messages, 10 turns at a time.

Inside a session, the **Chat** option and `/resume` load another web chat. `/new` (or **Chat → New chat**) starts a clean chat on the next prompt.

## Deleting chats

A session remembers the web chats it created: its own chats (also after `/new`, `/compact` and `/fork`), subagent chats, `ask_qwen` chats and image chats. Chats it only attached to with `/resume` or the **Chat** option are never deleted.

- `/clear` deletes the session's own web chats and starts a fresh conversation.
- Deleting a session in an ACP client (`session/delete`) deletes its own chats and its saved state. Deleting an entry of the session list that is a plain web chat deletes that chat.
- Deleting a thread in T3 Code does the same; see [T3 Code](./t3-code.md#sessions).

When a chat cannot be deleted right away (Chrome closed, a captcha), it is queued in `~/.qwen-browser-harness/pending-chat-deletions.json`, and the helper daemon retries while the harness Chrome is running.

The harness keeps each session's working state (history, rewind points, the active branch) in `~/.qwen-browser-harness/sessions/` and restores it when a client reconnects. For T3 Code session import, see [T3 Code](./t3-code.md#sessions).

## Turn controls

| Command | Action |
| --- | --- |
| `/history` | List user turns as rewind points, with the number of files each turn changed. |
| `/older` | Show earlier messages of the current web chat. |
| `/rewind [n]` | Return to the moment before turn `n` (default: the last turn) and restore files the agent changed with `write_file` and `edit_file` since then. |
| `/rewind [n] chat` | Rewind only the conversation and leave files as they are. |
| `/compact` | Ask Qwen for a summary of the task, decisions and next steps, then continue in a new web chat with that summary. |
| `/fork [n]` | Carry recent text context into a new web chat on the next prompt; with `n`, use the history before turn `n`. |
| `/steer <text>` | Stop the current turn and start a new one with the original task plus your new instruction. |

Notes:

- Rewind does not undo changes made by shell commands or anything outside the working directory.
- Compaction also runs automatically before a prompt once more than 80% of the model's context is used.
- Sending a new prompt while a turn is running works like `/steer`. Clients that send one prompt at a time can press **Stop** first and then send the new instruction.

## Reliability

- A reply is saved as soon as Qwen starts streaming it. After a crash or restart the next prompt continues the same web chat instead of sending the previous prompt again.
- Changing the model continues the current chat.
- Qwen Web errors are shown in the reply and never end the session.
- `quota_limit` ("high demand") usually means the model is briefly overloaded. The harness resends the same request after 3, 6, 12, 20, 30 and 30 seconds and tells you it is waiting. Before the first retry it checks your limits: if the model's daily cap or the shared pool is really used up, it stops and names the reset time. If all retries fail, the conversation continues from the last reply, so you can simply send the prompt again.
