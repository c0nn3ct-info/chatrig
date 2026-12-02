# qwen-browser-harness (`qwen-web`)

Браузерный агентный харнес для **Qwen Web (`https://chat.qwen.ai`)** с поддержкой всех доступных веб-моделей, локальным выполнением инструментов (`read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `bash`), тремя интерфейсами:

1. **CLI агент** (`qwen-web` / `qwen-web run "..."` / `qwen-web -p "..."`)
2. **Локальный ACP-провайдер для T3 Code** (`qwen-web acp`)
3. **Локальный OpenAI-совместимый прокси** (`qwen-web serve`)

## Как это работает

- Используется настоящий браузер Google Chrome с выделенным профилем `~/.qwen-browser-harness/chrome-profile` и CDP-брокером на `127.0.0.1` (`~/.qwen-browser-harness/browser.json`, права `0600`).
- Все запросы к `/api/v2/chats/new`, `/api/v2/chat/completions`, `/api/models` выполняются через `window.fetch(..., { credentials: "include" })` внутри открытой вкладки `https://chat.qwen.ai` — браузер и загруженный веб-клиент Qwen сами обрабатывают сессионные куки и заголовки.
- Авторизация и любые проверки выполняются **только вручную пользователем** в открытом окне Chrome (`qwen-web login`). При `401`/`403`/HTML-challenge харнес сразу останавливается и просит пройти вход/проверку в браузере.

## Быстрый старт

```bash
# 1. Сборка и проверка
npm run build

# 2. Открыть Chrome и войти в https://chat.qwen.ai
qwen-web login

# 3. Проверить статус и список моделей
qwen-web status
qwen-web models --refresh
```

## Использование как CLI-агент

```bash
# Интерактивный REPL в текущем каталоге
qwen-web

# Одноразовый запуск (non-interactive)
qwen-web -p "Изучи структуру проекта и добавь тесты" -m qwen3.7-plus
qwen-web run "Исправь баг в parser.ts" --model qwen4-max --mode auto-accept-edits
```

Slash-команды в интерактивном режиме: `/models`, `/model <id>`, `/thinking <enabled|auto|disabled>`, `/search <on|off>`, `/mode <full-access|auto-accept-edits|approval-required|plan>`, `/new`, `/exit`.

## Подключение как провайдер в локальный T3 Code

1. Убедитесь, что `qwen-web login` выполнен хотя бы один раз.
2. В **T3 Code** откройте **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Укажите параметры:
   - **Display Name**: `Qwen Web`
   - **Executable path/name**: `~/.local/bin/qwen-web`
   - **Arguments**: `acp` (одна строка)
4. После добавления в новом треде выберите провайдера **Qwen Web**, любую модель из списка (`Model`) и настройки `Thinking`, `Web Search`, `Mode`.

## Использование как OpenAI-совместимый прокси (например, для Qwen Code)

```bash
qwen-web serve --port 8787
```

Прокси поднимается строго на `http://127.0.0.1:8787/v1` (`/v1/models`, `/v1/chat/completions`, поддержка стриминга и двусторонней трансляции `tools`/`tool_calls`):

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=qwen-web
export OPENAI_MODEL=qwen3.7-plus
```
