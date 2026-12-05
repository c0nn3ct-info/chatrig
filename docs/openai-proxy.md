# OpenAI-compatible proxy

`qwen-web serve` exposes Qwen Web as a minimal OpenAI Chat Completions API on your machine, for tools such as [Qwen Code](https://github.com/QwenLM/qwen-code) that speak that protocol.

```bash
qwen-web serve                     # http://127.0.0.1:8787/v1
qwen-web serve --port 9000 -m qwen4-max
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--port` | `8787` | TCP port |
| `--host` | `127.0.0.1` | Bind address; keep it on loopback |
| `-m, --model` | `qwen3.7-plus` | Model used when a request names none |
| `--cdp`, `--headless` | | Same as the global browser options |

## Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /v1/models` (`/models`) | Qwen Web models |
| `POST /v1/chat/completions` (`/chat/completions`) | Chat completions, streaming (`"stream": true`) or not |
| `GET /health` | Liveness check |

Supported request fields: `model`, `messages`, `stream`, `tools`, and `reasoning_effort` or `thinking` (`none`/`off` disables thinking, `auto` lets Qwen decide, anything else enables it). Other fields are ignored. Responses include token `usage` when Qwen reports it.

Tool calling works both ways: `tools` are described to the model, and its calls come back as standard `tool_calls` with `finish_reason: "tool_calls"`. Send results back as `role: "tool"` messages.

Each request starts a new Qwen Web chat that contains the whole message list, so the client stays in charge of the conversation history.

## Client setup

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=qwen-web        # any value; the proxy does not check it
export OPENAI_MODEL=qwen3.7-plus
```

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"qwen3.7-plus","messages":[{"role":"user","content":"Hello"}]}'
```

The proxy has no authentication. Anyone who can reach the port can use your Qwen account, so do not bind it to a public interface.
