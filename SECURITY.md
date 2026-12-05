# Security policy

## Supported versions

Only the latest commit on `main` is supported. Please check that an issue still exists there before reporting it.

## Reporting a vulnerability

Please do **not** open a public issue, discussion or pull request for security problems.

Report them privately through GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) ("Report a vulnerability" on the repository's Security tab). Include:

- what an attacker can do and under which conditions;
- steps to reproduce or a proof of concept;
- the affected commit and your environment.

Never include your own cookies, tokens, `session.json` or chat content.

You should get a reply within a week. Fixes are released as soon as possible and credited unless you prefer otherwise.

## Scope

In scope: the code in this repository, for example

- exposure of the local CDP port, the OpenAI-compatible proxy or the helper daemon beyond `127.0.0.1`;
- leaks of the saved Qwen session (`~/.qwen-browser-harness/session.json`), the Chrome profile or prompts;
- bypasses of permission modes, saved deny rules, the shell sandbox or approval prompts;
- prompt injection paths that let content from files, web pages or Qwen replies run tools without the approval the current mode requires.

Out of scope: chat.qwen.ai and other Alibaba services themselves (report those to Alibaba), and risks that follow from settings you chose, such as `full-access` mode, project hooks you enabled or binding the proxy to a public address.

## Security model in short

- All local servers bind to `127.0.0.1`. The Chrome DevTools port has no authentication, so any local process running as your user can drive the harness Chrome profile.
- `session.json` stores Qwen sign-in cookies in plain text with mode `0600` inside the `0700` harness directory.
- In the default `approval-required` mode, writes, shell commands, MCP calls and network tools ask for approval; deny rules apply in every mode.
