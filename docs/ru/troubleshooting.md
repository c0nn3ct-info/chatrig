<!-- Создано из site/content/docs командой `npm run export-docs` в site/. Правьте исходный .mdx, а не этот файл. -->

# Устранение проблем

Начните с `chatrig status`. Команда проверяет Chrome, сохранённую сессию и список моделей и сообщает, чего не хватает.

## Установка

**`chatrig: command not found`.** `npm install -g` и `npm link` кладут `chatrig` в глобальный каталог исполняемых файлов npm. Проверьте, что он есть в `PATH` (где он находится, покажет `npm prefix -g`). Если chatrig собран из исходников, можно создать ссылку на `bin/chatrig` в каталоге, который уже есть в `PATH`.

**Ошибки при запуске или клиент не может запустить chatrig.** Нужен Node.js 22.13 или новее. Клиент вроде T3 Code может запускать не тот Node, что ваша командная оболочка: сравните вывод `node --version` в обоих случаях.

## Chrome

**«Could not find Google Chrome or Playwright Chromium.»** chatrig ищет Google Chrome, Chromium и Brave в обычных местах установки. Установите Chrome или укажите путь к исполняемому файлу браузера в `CHATRIG_CHROME_PATH`.

**«CHATRIG_CHROME_PATH points to non-existent binary.»** Переменная задана, но по этому пути ничего нет. Исправьте путь или удалите переменную.

**«CDP did not become ready within 15s.»** Chrome запустился, но не успел открыть порт отладки. В сообщении указан журнал, который стоит посмотреть, обычно это `~/.chatrig/logs/chrome.log`. Чаще всего причина в другом экземпляре Chrome с тем же профилем: закройте его и повторите попытку.

**«Cannot reach Chrome CDP endpoint.»** Вы передали `--cdp` или `CHATRIG_CDP_URL`, но по этому адресу Chrome не отвечает. Запустите этот Chrome с `--remote-debugging-port` или уберите параметр, и chatrig запустит свой Chrome.

## Вход и проверки

**«Authentication required for chat.qwen.ai.»** Сохранённая сессия истекла или ещё не создана. Выполните `chatrig login` и войдите в открывшемся окне.

**«chat.qwen.ai returned a verification or security challenge.»** Qwen просит пройти капчу или другую проверку. Выполните `chatrig login` и пройдите её в окне. Такие проверки chatrig никогда не решает и не обходит.

Для Gemini Web используйте `chatrig login gemini`, для ChatGPT `chatrig login chatgpt`, для Claude `chatrig login claude`. Проблемы, характерные для этих сервисов, описаны на страницах [Gemini Web](./gemini.md#устранение-проблем) и [ChatGPT](./chatgpt.md#устранение-проблем).

## Лимиты

**Модель занята.** Когда модель ненадолго перегружена, Qwen отвечает `quota_limit` («high demand»). Около двух минут chatrig повторяет запрос и сообщает, что ждёт. Если все повторы не удались, отправьте запрос ещё раз.

**«Qwen Web usage limit reached.»** Исчерпан дневной лимит модели или общий пул, а в сообщении указано время обновления. Остаток покажет `chatrig limits`. Если подключено [несколько аккаунтов](./accounts.md), сессия перейдёт в следующий аккаунт, где лимиты ещё есть.

## T3 Code

**Провайдер не запускается.** T3 Code нужен полный путь к `chatrig` (выполните `which chatrig`) в качестве исполняемого файла и `acp` в качестве аргумента. После обновления пересоберите chatrig: T3 запускает `dist/`, а не исходники.

**Индикаторы лимитов пустые.** Проверьте, что вспомогательный демон отвечает:

```bash
curl http://127.0.0.1:8788/t3/quota?instance=qwen_web
```

Значение `instance` должно совпадать с ключом провайдера в настройках T3. Для Gemini Web используйте порт 8789, для ChatGPT 8790, для Claude 8791, или порт, заданный в `CHATRIG_QUOTA_PORT`.

**В сессии что-то пошло не так.** chatrig записывает ACP-запросы, которые отправляет T3, в `~/.chatrig/logs/acp-trace.ndjson`. Текст запросов туда не попадает, если не задано `CHATRIG_TRACE_PROMPTS=1`.

## Порты

OpenAI-совместимый прокси слушает порт 8787, вспомогательный демон порт 8788 (8789 для Gemini Web, 8790 для ChatGPT, 8791 для Claude). Если порт занят, передайте `chatrig serve --port <n>` или задайте `CHATRIG_QUOTA_PORT`.

## Если проблема не решилась

Откройте issue на [GitHub](https://github.com/c0nn3ct-info/chatrig/issues) и приложите вывод `chatrig status`, название клиента и описание того, что вы ожидали увидеть. Не прикладывайте cookies, токены, `session.json` и содержимое чатов.
