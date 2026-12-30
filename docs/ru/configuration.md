<!-- Создано из site/content/docs командой `npm run export-docs` в site/. Правьте исходный .mdx, а не этот файл. -->

# Настройки

## Переменные окружения

| Переменная | По умолчанию | Значение |
| --- | --- | --- |
| `CHATRIG_HOME` | `~/.chatrig` | Каталог данных (профиль Chrome, сессии, журналы, кеши). Свои данные Gemini Web, ChatGPT и Claude хранят в подкаталогах `providers/gemini`, `providers/chatgpt` и `providers/claude` |
| `CHATRIG_ACCOUNT` | `default` | Имя аккаунта в выбранном сервисе. Его также можно указать через [`--account`](./accounts.md). |
| `CHATRIG_ACCOUNT_FAILOVER` | `1` | `0` запрещает сессиям переходить в другой аккаунт, когда у текущего кончается лимит (то же, что `--no-account-failover`) |
| `CHATRIG_CHROME_PATH` | определяется автоматически | Исполняемый файл Chrome, Chromium или Brave |
| `CHATRIG_CDP_URL` | | Адрес запущенного Chrome, как в `--cdp`. Для [входа по SSH](./browser.md#вход-по-ssh) сбросьте эту переменную на сервере. |
| `CHATRIG_HEADLESS` | `0` для Qwen на рабочем столе, иначе `1` | При значении `1` задачи выполняются без окна Chrome. Для ручного входа окно откроется на рабочем столе или на временном экране. |
| `CHATRIG_DEFAULT_MODEL` | `qwen3.7-plus` | Модель чата по умолчанию (Gemini Web выбирает её по тарифу аккаунта, см. [Gemini Web](./gemini.md#модели-и-рассуждения)) |
| `CHATRIG_MCP_CONFIG` | | Список MCP-серверов (то же, что `--mcp-config`) |
| `CHATRIG_QUOTA_PORT` | `8788` | Первый порт вспомогательных демонов: его занимает Qwen Web, следующие три достаются Gemini Web, ChatGPT и Claude. `0` отключает демоны |
| `CHATRIG_PROXY_HOSTS` | нет | Дополнительные имена хоста через запятую, которые принимают прокси и демоны лимитов на loopback-адресе. Нужны для обратного прокси, передающего своё внешнее имя |
| `CHATRIG_BROWSER_IDLE_MINUTES` | `10` (Gemini Web, ChatGPT и Claude: `60`) | Через сколько минут простоя закрывать Chrome. `0` оставляет его открытым |
| `CHATRIG_T3_STATE_DB` | `~/.t3/userdata/statev2.sqlite` | База состояния T3 Code, из которой chatrig узнаёт об удалённых тредах ([T3 Code](./t3-code.md#сессии)) |
| `CHATRIG_TRACE_PROMPTS` | `0` | Записывать текст запросов в журнал ACP |
| `CHATRIG_MOCK_BACKEND` | `0` | Заменить Qwen Web заглушкой со сценарием (для тестов и разработки) |
| `GEMINI_MAX_TABS` | `3` | Gemini Web: сколько вкладок один процесс может одновременно использовать для запросов |
| `GEMINI_SHOW_WINDOW` | `0` | Gemini Web: `1` оставляет окно Chrome на экране, для отладки |
| `GEMINI_DEBUG_FRAMES` | | Gemini Web: файл, в который записывается сводка по каждому фрейму ответа (в ней есть текст ответа) |
| `CHATGPT_MAX_TABS` | `3` | ChatGPT: сколько вкладок один процесс может одновременно использовать для запросов |
| `CHATGPT_SHOW_WINDOW` | `0` | ChatGPT: `1` оставляет окно Chrome на экране, для отладки |
| `CHATGPT_DEBUG_STREAM` | | ChatGPT: файл, в который дописывается исходный поток ответа (в нём есть запросы и ответы) |
| `CLAUDE_MAX_TABS` | `3` | Claude: сколько вкладок один процесс может одновременно использовать для запросов |
| `CLAUDE_SHOW_WINDOW` | `0` | Claude: `1` оставляет окно Chrome на экране, для отладки |
| `XDG_CONFIG_HOME` | `~/.config` | Где находится каталог настроек `chatrig/` |

## Файлы настроек

Общие для пользователя файлы лежат в `~/.config/chatrig/`, файлы проекта в `.chatrig/` в корне проекта.

| Файл | Назначение |
| --- | --- |
| `AGENTS.md` (в проектах также `QWEN.md`, `GEMINI.md` или `CLAUDE.md`, смотря по веб-чату) | Инструкции для агента ([подробнее](./tools-and-permissions.md#инструкции-проекта)) |
| `settings.json` | Хуки ([подробнее](./tools-and-permissions.md#хуки)) |
| `permissions.json` | Сохранённые правила разрешения и запрета ([подробнее](./tools-and-permissions.md#сохранённые-правила)) |
| `commands/*.md`, `skills/<name>/SKILL.md` | Собственные slash-команды и навыки. Общая структура `.agents/` тоже поддерживается |
| `mcp.json` | MCP-серверы, если файл передан через `--mcp-config` |

## MCP-серверы

В T3 Code MCP-серверы приходят из T3. В остальных случаях передайте файл через `--mcp-config` или `CHATRIG_MCP_CONFIG`:

```bash
chatrig --mcp-config ~/.config/chatrig/mcp.json acp
```

Файл содержит JSON-массив серверов в формате ACP. Поддерживаются stdio, Streamable HTTP и SSE:

```json
[
  {
    "name": "workspace-tools",
    "command": "/path/to/mcp-server",
    "args": [],
    "env": []
  }
]
```

## Каталог данных

Все пути в таблице отсчитываются от каталога данных. По умолчанию это `~/.chatrig/` с правами `0700`. Другой путь можно задать в `CHATRIG_HOME`. При [входе по SSH](./security.md#вход-на-удалённой-машине) на сервере также появится временный каталог в `/tmp`.

| Путь | Содержимое |
| --- | --- |
| `chrome-profile/` | Отдельный профиль Chrome со входом в chat.qwen.ai |
| `browser.json`, `browser-activity` | CDP-адрес запущенного Chrome и время последнего использования |
| `session.json` | Сохранённая сессия Qwen для запросов без браузера ([подробнее](./browser.md#запросы-без-браузера)) |
| `sessions/` | Рабочее состояние ACP-сессий: история, точки отката, активная ветка, веб-чаты, созданные сессией |
| `pending-chat-deletions.json` | Веб-чаты, которые ждут удаления, пока Chrome закрыт ([подробнее](./sessions.md#удаление-чатов)) |
| `checkpoints/` | Снимки файлов для `/rewind` |
| `jobs/` | Фоновые задачи командной оболочки |
| `usage.ndjson` | Локальный журнал запросов и токенов для `/usage` |
| `limits-cache.json`, `models-cache.json` | Сохранённые лимиты и список моделей |
| `browser-tabs.json` | Вкладки тестового браузера по сессиям |
| `logs/` | `chrome.log` (`chrome-<account>.log` для других аккаунтов) и `acp-trace.ndjson` |
| `accounts/<name>/` | Профили, сессии и кеши [дополнительных аккаунтов Qwen](./accounts.md) |
| `providers/<service>/` | Профили и кеши `gemini`, `chatgpt` и `claude`. У каждого сервиса внутри есть свой подкаталог `accounts/<name>/` для дополнительных аккаунтов. |
