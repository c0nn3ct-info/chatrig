<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Several accounts

Each service keeps a separate Chrome profile, session and cache for each account name. For example, signing in to Claude as `work` leaves your `default` Claude profile untouched. You can use the same name for a Qwen account and sign in to it separately.

## Adding an account

```bash
chatrig login claude --account work
chatrig status claude --account work --check
chatrig accounts
```

`chatrig accounts` shows what was last read. A share read more than a day ago carries its date, such as `92% left (as of 2026-12-25)`. Once a service refuses a saved sign-in, the account shows `SIGNED IN no` and account failover skips it until you sign in again.

To sign in to a profile named `work` on a Linux server, run `chatrig login claude --ssh user@host --account work` on your computer. [Check the profile on the server](./browser.md#verify-the-server-profile). The two machines store their sessions independently.

Use 1 to 32 lowercase letters, digits, hyphens or underscores. Start with a letter or digit. Pass `--account` anywhere on the command line, or set `CHATRIG_ACCOUNT` in your environment.

```bash
chatrig --account work acp                   # ACP agent in that account
chatrig --account work -p "Explain this repo"
chatrig --account work serve --port 8980     # one OpenAI-compatible proxy per account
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

If your account reaches a limit, chatrig checks the remaining accounts in the order shown by `chatrig accounts`, starting with the same provider. It skips accounts with a recorded daily model limit or shared pool already exhausted. If necessary, it tries another [provider](./providers.md#how-the-agent-picks-a-provider) with that provider's default model. If no account can take over, you see the limit error.

After a switch, the agent opens a new chat with a summary of the conversation and tells you which account it used. The session keeps that account across T3 Code restarts. Attachments stay with the original account. Attach them again if you need them in the new chat.

Disable automatic switching with `--no-account-failover` or `CHATRIG_ACCOUNT_FAILOVER=0`. The OpenAI-compatible proxy stays on one account, so run a separate instance per account. [Model comparisons](./terminal.md#compare-models) also keep the selected account and service for each model.

Automatic switching between accounts may be restricted by the chat.qwen.ai terms of service; check them before you rely on it.

## What is shared

| Per account (`~/.chatrig/accounts/<name>/`, the home itself for `default`) | Shared |
| --- | --- |
| Chrome profile and process, `session.json`, limits and model caches, ACP sessions, test browser tabs, media jobs | Logs, background jobs, file checkpoints, the usage log (each record names its account), pending chat deletions, the helper daemon |

`chatrig usage` counts the current account's requests; `/usage` in a session that switched accounts also shows the session's totals from before the switch. Deleting a session or `/clear` deletes the session's chats in every account it used; a chat of an account whose Chrome is closed is deleted later by the helper daemon.
