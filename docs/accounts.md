# Several accounts

The harness can work with several chat.qwen.ai accounts at once. Each account has its own Chrome profile, its own saved session and caches, and its own Chrome process, started when that account is first used and closed when it has been idle. The account named `default` is the one the harness has always used; nothing needs to move.

## Adding an account

```bash
qwen-web --account work login      # opens a separate Chrome profile; sign in there
qwen-web accounts                  # lists accounts, sign-in, running Chrome and cached limits
```

Account names are 1 to 32 lowercase letters, digits, `-` or `_`. `--account` can be given anywhere on the command line, or set with `QWEN_WEB_ACCOUNT`; every command then works in that account:

```bash
qwen-web --account work                       # Toad, titled "Qwen Web (work)"
qwen-web --account work -p "Explain this repo"
qwen-web --account work serve --port 8790     # one OpenAI-compatible proxy per account
qwen-web --account work limits
```

## T3 Code

Add one provider per account (**Settings → Providers → Add provider → Local ACP command**): for example `Qwen Web` with the arguments `acp` and `Qwen Web (work)` with `acp --account work`. Each provider lists only its own sessions and chats.

Usage bars come from the same helper daemon for every account; add one source per account and point `account` at it and `instance` at that provider:

```json
{
  "usageLimitSources": {
    "qwen_web": { "kind": "http", "label": "Qwen Web", "url": "http://127.0.0.1:8788/t3/quota?instance=qwen_web", "enabled": true },
    "qwen_web_work": { "kind": "http", "label": "Qwen Web (work)", "url": "http://127.0.0.1:8788/t3/quota?account=work&instance=qwen_web_work", "enabled": true }
  }
}
```

## Account failover

When the account a session works in reports that a Qwen Web limit is used up, the session continues on the next signed-in account that still has limits: it opens a new chat there with a summary of the conversation (like `/compact`), says so in the reply, and stays on that account afterwards, also after T3 Code restarts it. Accounts are tried in the order `qwen-web accounts` prints; one whose cached limits show the model's daily limit or a shared pool used up is skipped. When no account can take over, the limit error is shown as before.

Failover is on by default. Turn it off with `--no-account-failover` or `QWEN_WEB_ACCOUNT_FAILOVER=0`. The OpenAI-compatible proxy does not fail over; run one per account.

Automatic switching between accounts may be restricted by the chat.qwen.ai terms of service; check them before you rely on it.

## What is shared

| Per account (`~/.qwen-browser-harness/accounts/<name>/`, the home itself for `default`) | Shared |
| --- | --- |
| Chrome profile and process, `session.json`, limits and model caches, ACP sessions, test browser tabs, media jobs | Logs, background jobs, file checkpoints, the usage log (each record names its account), pending chat deletions, the helper daemon |

`/usage` and `qwen-web usage` count only the current account's requests. Deleting a session or `/clear` deletes the session's chats in every account it used; a chat of an account whose Chrome is closed is deleted later by the helper daemon.
