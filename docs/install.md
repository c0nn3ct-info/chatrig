<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->

# Install

## Requirements

- macOS or Linux with Node.js 22.13 or newer and npm. A build from source also needs Git.
- Google Chrome, Chromium or Brave. If chatrig cannot find the browser, set `CHATRIG_CHROME_PATH` to its executable.
- An account on at least one supported web chat: chat.qwen.ai, a Google account for [Gemini Web](./gemini.md), a [ChatGPT](./chatgpt.md) account or a [Claude](./claude-web.md) account.

## Install

```bash
npm install -g https://github.com/c0nn3ct-info/chatrig/releases/latest/download/chatrig.tgz
```

npm downloads the latest [release](https://github.com/c0nn3ct-info/chatrig/releases) and puts `chatrig` on your PATH. CI builds and tests each release; its `SHA256SUMS` file lists the archives' checksums.

## Build from source

Build from source to run changes that are not released yet, or to work on chatrig itself:

```bash
git clone https://github.com/c0nn3ct-info/chatrig.git
cd chatrig
npm install
npm run build
npm link            # puts `chatrig` on your PATH
```

If you'd rather not use `npm link`, symlink the launcher yourself: `ln -s "$PWD/bin/chatrig" ~/.local/bin/chatrig`.

## Sign in

```bash
chatrig login              # opens chatrig's Chrome on each provider's sign-in in turn
chatrig status             # checks Chrome, the sign-ins and the model lists
```

Sign-ins live in chatrig's own Chrome profile, separate from your everyday browser. You sign in once; the session stays in that profile.

`chatrig login` opens each provider's sign-in in turn; sign in to the ones you use and close the others. `chatrig login qwen` or `chatrig login gemini` signs in to one.

## Run a first task

Go to the project you want to work on and ask for a plan. Plan mode only reads, so nothing changes yet:

```bash
cd ~/code/your-project
chatrig --mode plan -p "Explain how this project is organized and where to start reading"
```

The answer arrives in the terminal, and the same chat appears in your chat.qwen.ai history. To run it on Gemini Web, add `-m gemini-4-hydrogen`; on ChatGPT, `-m gpt-6.2`; on Claude, `-m claude-sonnet-5-5`.

## Connect a client

### T3 Code

Run `which chatrig` and copy the path it prints. In T3 Code open **Settings → Providers → Add provider → Show more → Local ACP command** and fill in **Display Name** `chatrig`, **Executable path/name** the path you copied, and **Arguments** `acp`. Save, then choose chatrig and a model of any provider in a new thread. [T3 Code](./t3-code.md) covers usage bars and session import.

### Other ACP clients

Zed, JetBrains IDEs and Neovim (through an ACP plugin) can run a custom ACP agent: give them the full path of `chatrig` as the command and `acp` as its argument. We test chatrig with T3 Code; other clients should work through the same protocol but are not tested yet.

### Terminal

`chatrig -p "<prompt>"` runs one prompt and exits. Add `--continue` to keep going in the same chat, or `--resume <chatId>` to pick one. See [Terminal and CLI](./terminal.md).

### OpenAI-compatible

Start the proxy, then check it from a second terminal:

```bash
chatrig serve --port 8787
curl http://127.0.0.1:8787/v1/models
```

Point your client at `http://127.0.0.1:8787/v1` with any API key, for example `chatrig`. The proxy has no authentication, so keep it on `127.0.0.1`. See [OpenAI-compatible proxy](./openai-proxy.md).

## Update

To update an install from a release, run the install command again: it always fetches the latest release. A build from source updates with:

```bash
git pull && npm install && npm run build
```

Restart your ACP client or the proxy afterwards: they run the built files. Sessions, the Chrome profile and settings live outside the package and the repository, so an update keeps them. `chatrig status` confirms everything still works.

## Uninstall

1. Quit the clients that run chatrig, then run `npm uninstall -g chatrig`. For a build from source, run `npm unlink -g chatrig` (or delete your `~/.local/bin/chatrig` link) and delete the cloned folder.
2. If you also want to remove local data, delete the data directory (`~/.chatrig/`, or the path in `CHATRIG_HOME`) and the configuration directory (`~/.config/chatrig/`, or under `XDG_CONFIG_HOME`).

Web chats that chatrig created stay in each web chat's history until you delete them there.
