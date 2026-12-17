# PROJECT_LOG — opencode-deepfall

## 2026-12-17
- Репозиторий выделен из `deepfall/opencode-plugin/` в отдельный проект **opencode-deepfall**: мгновенное управление macOS для любой модели в OpenCode.
- Плагин OpenCode V2 (`Plugin.define({ id: "deepfall" })`):
  - tool `deepfall` (обычный tool call + Code Mode) — доступен каждой модели в каждой сессии; прогресс в live-статус, отмена через `signal`, `verify: false` → `--no-verify`;
  - команды `/deepfall` и `/mac` (алиас, общий executor) — детерминированный запуск без хода модели, результат постится synthetic-сообщением;
  - context-hook `session.hook("context")` добавляет в системный промпт каждого запроса `CONTEXT_HINT` — любая модель знает про deepfall tool и команды;
  - `runner.ts`: разбор аргументов, сборка argv, выбор лаунчера (`options.command` → `DEEPFALL_BIN` → `.venv/bin/deepfall` → `uv run --project` → PATH), стриминг, watchdog, abort, форматирование.
- `install.sh`: symlink `~/.config/opencode/plugins/deepfall`, запись в `opencode.json` (plugins + `permissions` allow для tool `deepfall`), поиск движка deepfall или клон `https://github.com/alien177122/deepfall` в `~/.local/share/opencode-deepfall/deepfall` + установка runtime (`.venv`).
- Тесты: `node --test test/runner.test.ts` — 18 passed; harness-проверка plugin (tool, /mac, /deepfall, context hook, verify:false) — OK.
- Опубликовано: https://github.com/alien177122/opencode-deepfall
