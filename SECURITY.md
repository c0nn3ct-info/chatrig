# Security policy

## Supported versions

Only the latest commit on `main` is supported. Please check that an issue still exists there before reporting it.

## Reporting a vulnerability

Please do **not** open a public issue, discussion or pull request for security problems.

Report them privately through [GitHub private vulnerability reporting](https://github.com/c0nn3ct-info/chatrig/security/advisories/new) ("Report a vulnerability" on the Security tab) or by email to [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info). Include:

- what an attacker can do and under which conditions;
- steps to reproduce or a proof of concept;
- the affected commit and your environment.

Never include your own cookies, tokens, `session.json` or chat content.

You should get a reply within a week. Fixes are released as soon as possible and credited unless you prefer otherwise.

## Scope

In scope: the code in this repository, for example

- exposure of the local CDP port, the OpenAI-compatible proxy or the helper daemon beyond `127.0.0.1`;
- leaks of the saved Qwen session (`~/.chatrig/session.json`), the Chrome profiles that hold the sign-ins (under `~/.chatrig`) or prompts;
- bypasses of permission modes, saved deny rules, the shell sandbox or approval prompts;
- prompt injection paths that let content from files, web pages or model replies run tools without the approval the current mode requires.

Out of scope: chat.qwen.ai, gemini.google.com, chatgpt.com, claude.ai and the services behind them (report those to Alibaba, Google, OpenAI or Anthropic), and risks that follow from settings you chose, such as `full-access` mode, project hooks you enabled or binding the proxy to a public address.

## Security model in short

- All local servers bind to `127.0.0.1`. The Chrome DevTools port has no authentication, so any local process running as your user can drive chatrig's Chrome profiles.
- `session.json` stores Qwen sign-in cookies in plain text with mode `0600` inside the `0700` data directory. The sign-ins to Gemini Web, ChatGPT and Claude stay in their Chrome profiles.
- In the default `approval-required` mode, writes, shell commands, MCP calls and network tools ask for approval; deny rules apply in every mode.
