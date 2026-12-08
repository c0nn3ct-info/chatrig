<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Several accounts

chatrig can work with several chat.qwen.ai accounts at once. Each account has its own Chrome profile, its own saved session and caches, and its own Chrome process, started when that account is first used and closed when it has been idle. The account named `default` is the one chatrig has always used; nothing needs to move.

## Adding an account

```bash
chatrig --account work login      # opens a separate Chrome profile; sign in there
chatrig accounts                  # lists accounts, sign-in, running Chrome and cached limits
```

Account names are 1 to 32 characters: lowercase letters, digits, `-` or `_`, starting with a letter or a digit. `--account` can be given anywhere on the command line, or set with `CHATRIG_ACCOUNT`; every command then works in that account:

```bash
chatrig --account work acp                   # ACP agent in that account
chatrig --account work -p "Explain this repo"
chatrig --account work serve --port 8790     # one OpenAI-compatible proxy per account
chatrig --account work limits
```

## T3 Code

Add one provider per account (**Settings → Providers → Add provider → Local ACP command**): for example `chatrig` with the arguments `acp` and `chatrig (work)` with `acp --account work`. Each provider lists only its own sessions and chats, and works with the account of that name on every provider.

Usage bars come from the same helper daemon for every account of a web chat (8788 for Qwen Web, 8789 for Gemini Web, 8790 for ChatGPT, 8791 for Claude); add one source per account and point `account` at it and `instance` at that provider:

```json
{
  "usageLimitSources": {
    "chatrig": { "kind": "http", "label": "Qwen Web", "url": "http://127.0.0.1:8788/t3/quota?instance=chatrig", "enabled": true },
    "chatrig_work": { "kind": "http", "label": "Qwen Web (work)", "url": "http://127.0.0.1:8788/t3/quota?account=work&instance=chatrig_work", "enabled": true }
  }
}
```

## Account failover

When the account a session works in reports that its provider's limit is used up, the session continues on the next signed-in account of that provider that still has limits, and after the last one on another provider with its default model: it opens a new chat there with a text summary of the conversation (like `/compact`), says so in the reply, and stays on that account afterwards, also after T3 Code restarts it. Files attached to the interrupted prompt stay behind: they were uploaded to the first account. Accounts are tried in the order `chatrig accounts` prints, the same provider's first; one whose cached limits show the model's daily limit or a shared pool used up is skipped. When no account of any provider can take over, the limit error is shown as before. [Providers](./providers.md#how-the-agent-picks-a-provider) shows the order in a picture.

Failover is on by default. Turn it off with `--no-account-failover` or `CHATRIG_ACCOUNT_FAILOVER=0`. The OpenAI-compatible proxy does not fail over; run one per account.

Automatic switching between accounts may be restricted by the chat.qwen.ai terms of service; check them before you rely on it.

## What is shared

| Per account (`~/.chatrig/accounts/<name>/`, the home itself for `default`) | Shared |
| --- | --- |
| Chrome profile and process, `session.json`, limits and model caches, ACP sessions, test browser tabs, media jobs | Logs, background jobs, file checkpoints, the usage log (each record names its account), pending chat deletions, the helper daemon |

`chatrig usage` counts the current account's requests; `/usage` in a session that switched accounts also shows the session's totals from before the switch. Deleting a session or `/clear` deletes the session's chats in every account it used; a chat of an account whose Chrome is closed is deleted later by the helper daemon.
