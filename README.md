# qwen-browser-harness (`qwen-web`)

Браузерный агентный харнес для **Qwen Web (`https://chat.qwen.ai`)** с поддержкой всех доступных веб-моделей, локальным выполнением инструментов (`read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `bash`), продолжением существующих чатов, самовызовом агента (`ask_qwen`, `generate_image`) и тремя интерфейсами:

1. **CLI агент** (`qwen-web` / `qwen-web run "..."` / `qwen-web -p "..."`)
2. **Локальный ACP-провайдер для T3 Code** (`qwen-web acp`)
3. **Локальный OpenAI-совместимый прокси** (`qwen-web serve`)

## Как это работает

- Используется настоящий браузер Google Chrome с выделенным профилем `~/.qwen-browser-harness/chrome-profile` и CDP-брокером на `127.0.0.1` (`~/.qwen-browser-harness/browser.json`, права `0600`).
- Все запросы к `/api/v2/chats/new`, `/api/v2/chat/completions`, `/api/models`, `/api/v2/files/getstsToken` выполняются через `window.fetch(..., { credentials: "include" })` внутри открытой вкладки `https://chat.qwen.ai` — браузер и загруженный веб-клиент Qwen сами обрабатывают сессионные куки и заголовки. Загрузка файлов продолжается прямым OSS PUT (V1-подпись на `node:crypto`; accelerate-endpoint отвергает V4) по выданным STS-реквизитам.
- Каталог моделей не фильтруется: `qwen-web models` показывает все модели веб-версии (включая image-only, если сервер их отдаёт) плюс клиентский каталог image-моделей (`qwen-image-3.0`, `qwen-image-3.0-pro`) с допустимыми размерами.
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

Slash-команды в интерактивном режиме: `/models`, `/model <id>`, `/thinking <enabled|auto|disabled>`, `/search <on|off>`, `/mode <full-access|auto-accept-edits|approval-required|plan>`, `/chats`, `/resume <id|#>`, `/new`, `/exit`.

## Продолжение существующего чата

Харнес умеет выбирать и продолжать уже существующие чаты `chat.qwen.ai` (включая t2i-чаты с картинками): серверная история сохраняется, новый ход отправляется с корректным `parentId`, модель чата подхватывается автоматически.

```bash
# Список последних чатов (id, тип, дата, заголовок)
qwen-web chats --limit 20

# Продолжить конкретный чат
qwen-web run "что мы решили в прошлый раз?" --resume <chatId>
qwen-web chat --resume <chatId>

# Продолжить самый свежий чат
qwen-web -p "продолжай" --continue

# В REPL: /chats, затем /resume <id или номер из списка>
```

В ACP-провайдере (T3 Code) для этого есть настройка **Chat**: `New chat` или любой из последних чатов. Если в continuing-чате ещё не было системной преамбулы харнеса, она добавляется один раз при первом ходе; для t2i-чатов ходы остаются генерацией картинок.

## Самовызов агента и генерация картинок

Внутри чата агент может вызывать сам себя через два дополнительных инструмента:

- **`generate_image`** — генерирует или редактирует картинку **в текущем чате сессии** (новые чаты не создаются): ход отправляется с `chat_type=t2i` (или `image_edit`, если переданы входные изображения) и корректным `parentId`, как это делает веб-версия при переключении режима внутри чата. Параметры: `prompt`, `size` (`1:1|3:4|4:3|16:9|9:16`, `auto` для pro-модели, `origin` при редактировании), `model` (`qwen-image-3.0` по умолчанию, `qwen-image-3.0-pro`), `images` (массив локальных путей или http(s)-URL входных картинок для редактирования), `path`. Входные файлы загружаются в Qwen Web (`/api/v2/files/getstsToken` → OSS PUT с V4-подписью) и прикрепляются к ходу как `files[]`. Результат скачивается в локальный файл (по умолчанию `qwen-images/` в cwd), возвращается путь + CDN URL.
- **`ask_qwen`** — открывает новый t2t-чат с другой (или той же) моделью Qwen и возвращает её текстовый ответ: второе мнение, перевод, суммаризация, любая подзадача без доступа к локальным файлам.

Оба инструмента видны модели в списке `<local_tools>`, выполняются локально харнесом через тот же браузер и требуют разрешения в режимах `approval-required`/`plan` (в `plan` запрещены). Пример:

```bash
qwen-web run "Нарисуй схему архитектуры через generate_image и сохрани в docs/arch.png"
```

Сгенерированные в t2i-ходе картинки печатаются в CLI как `[image] <url>`, а в ACP приходят markdown-чанками `![generated image](url)`.

## Подключение как провайдер в локальный T3 Code

1. Убедитесь, что `qwen-web login` выполнен хотя бы один раз.
2. В **T3 Code** откройте **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Укажите параметры:
   - **Display Name**: `Qwen Web`
   - **Executable path/name**: `~/.local/bin/qwen-web`
   - **Arguments**: `acp` (одна строка)
4. После добавления в новом треде выберите провайдера **Qwen Web**, любую модель из списка (`Model`) и настройки `Image model` (модель генерации картинок), `Thinking`, `Web Search`, `Mode`, `Chat` (новый чат или продолжение существующего).

Картинки, прикреплённые к сообщению в T3 (ACP image blocks), загружаются в Qwen Web и прикрепляются к ходу как `files[]`: в t2t-чате это vision-вход модели, в t2i-чате ход автоматически становится `image_edit` с размером `origin`.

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
