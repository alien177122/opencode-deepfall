# opencode-deepfall

**Instant macOS control for any model in OpenCode.**

> Inspired by [Freefall](https://github.com/walidboulanouar/freefall) by [Boulanouar Walid](https://github.com/walidboulanouar) — the original macOS voice + screen agent whose command-grammar streaming loop started this whole idea. Freefall is MIT-licensed; this project is independent and not affiliated with it. See [Credits](#credits).

A server plugin for [OpenCode](https://opencode.ai) (Desktop and TUI) that connects the [deepfall](https://github.com/alien177122/deepfall) screen agent to every session. Whichever model you use — DeepSeek, Claude, GPT, Qwen, a local model — it gets macOS control the moment the plugin loads, with **no restart**: OpenCode reloads config and plugins live.

## What you get

- **`deepfall` tool** — registered globally for every session and every model. The model calls it with a goal in any language; progress (`[plan]`, `[run]`, `[decide]`, `[done]`…) streams into the tool's live status. Available as a plain tool call and inside Code Mode (`tools.deepfall(...)`).
- **Context hint** — a short context hook is injected into every model request ("macOS control is available: the deepfall tool…"), so models know the capability exists without any per-model instructions.
- **`/mac` and `/deepfall` commands** — deterministic slash commands handled by the plugin itself: `/mac открой Safari и покажи погоду в Астане` works even with models that cannot call tools, with zero model turns. Results are posted into the session transcript.
- **Permission allow rule** — the installer allows the `deepfall` tool in `opencode.json`, so tool calls run without an extra prompt.
- **Live progress, cancel, safety** — runs stream into progress, abort on session cancel or `/mac stop`, go through deepfall's safety gate (rules → Cloudflare Clef / Hugging Face / local rules → confirmation) and goal verification after `done`.

The heavy lifting lives in the [deepfall](https://github.com/alien177122/deepfall) engine (DeepSeek plans, Cloudflare Clef or Hugging Face decides). This repository is only the OpenCode bridge.

## Install

Requirements: macOS 14+, Python 3.11+ (and `uv`, or a plain venv), `git`, OpenCode V2.

```bash
git clone https://github.com/alien177122/opencode-deepfall.git
cd opencode-deepfall
./install.sh                       # auto-detects the deepfall checkout or clones it
./install.sh --mode drive          # optional default mode (guide is the default)
./install.sh --project ~/path/to/deepfall
```

The installer:

1. symlinks this directory to `~/.config/opencode/plugins/deepfall`;
2. registers `{ "package": ".../plugins/deepfall", "options": { "project": "<deepfall>", "mode": "guide" } }` in `~/.config/opencode/opencode.json` (timestamped backup first) and adds a `permissions` rule allowing the `deepfall` tool;
3. finds the deepfall engine (`--project`, `$DEEPFALL_HOME`, `../deepfall`, `~/deepfall`, `~/.local/share/opencode-deepfall/deepfall`) or clones `https://github.com/alien177122/deepfall` there and installs its runtime (`.venv` via `uv sync --extra macos` or `python3 -m venv` + pip).

OpenCode picks the plugin up live — no restart. In a session, type `/mac doctor` first: it checks `screencapture`, Accessibility and API keys. If screen capture or accessibility is not trusted, grant **Screen Recording** and **Accessibility** to OpenCode (Desktop) or your terminal (TUI) in *System Settings → Privacy & Security*.

## Use

In any OpenCode session, from the composer:

```
/mac открой Safari и покажи прогноз погоды в Астане
/mac --mode dry-run --steps 4 открой Notes и создай заметку
/mac --mode drive --confirm открой Calculator и посчитай 12*8
/mac doctor
/mac commands
/mac stop
/mac help
```

`/deepfall ...` is the same command under its full name.

Flags: `--mode guide|background|drive|dry-run`, `--decider auto|clef-2|clef|clef-flash|clef-omni|jev|hf|hf:<model>|local|off`, `--provider deepseek:deepseek-flash`, `--steps N`, `--seconds N`, `--thinking off|low|medium|high`, `--confirm` (`--yes`), `--paranoid`, `--speak`, `--verbose`, `--no-ax`, `--no-instant`, `--no-verify`. Shortcuts: `--dry-run`, `--guide`, `--drive`, `--background`.

From the model, the `deepfall` tool takes the same options as JSON:

```json
{ "goal": "открой Safari и покажи прогноз погоды в Астане", "mode": "guide", "maxSteps": 6 }
```

- `guide` (default) and `dry-run` never send input — annotations only / full simulation.
- `background` and `drive` actually operate the Mac. Risky actions need confirmation; pass `confirm: true` only when the user approved.
- The decision layer (Cloudflare Clef/Jev, Hugging Face via `decider: "hf"` / `"hf:<model>"`, or local rules) checks risky steps and verifies the goal after `done`; pass `verify: false` to skip the goal check.
- The run is aborted if the model call is cancelled, or with `/mac stop` / `/deepfall stop`.

## Any model

| Model capability | How it gets macOS control |
| --- | --- |
| Tool calling (most chat models) | Calls the `deepfall` tool; the context hint tells it when and how |
| Code Mode | `await tools.deepfall({ goal: "..." })` (registered with `codemode: true`) |
| No tool calling at all | The user types `/mac <goal>`; the plugin runs deepfall directly and posts the log into the session |
| Any model, zero model turns | `/mac doctor`, `/mac commands`, `/mac stop`, `/mac help` |

Nothing in the plugin is model-specific: it only registers a tool, a context hook and two commands in the OpenCode server.

## Keys

deepfall runs as a child of the OpenCode server and reads its environment. Put keys in the environment OpenCode is started with, or under `options.env` in `~/.config/opencode/opencode.json`:

| Variable | Needed for |
| --- | --- |
| `DEEPSEEK_API_KEY` | planner (`deepseek:deepseek-flash`) — required for real goals |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Cloudflare Clef/Jev decider (optional) |
| `HF_TOKEN` | Hugging Face decider `hf` (optional; `auto` falls back Cloudflare → HF → local) and the safety corpus download in `doctor` |

```json
{
  "package": "/Users/you/.config/opencode/plugins/deepfall",
  "options": {
    "project": "/Users/you/path/to/deepfall",
    "mode": "guide",
    "decider": "auto",
    "env": { "DEEPSEEK_API_KEY": "sk-...", "HF_TOKEN": "hf_..." }
  }
}
```

Without keys, `/mac doctor` still works and `/mac --mode dry-run --provider fake:demo ...` runs the offline demo.

## How the CLI is started

The plugin launches the deepfall CLI from the engine checkout:

1. `options.command` in `opencode.json` (string or argv array),
2. `$DEEPFALL_BIN`,
3. `<project>/.venv/bin/deepfall`,
4. `uv run --project <project> deepfall`,
5. `deepfall` from `PATH`.

`project` defaults to `$DEEPFALL_HOME`; the installer writes the absolute engine path into `opencode.json`.

## Configuration

All options go under the plugin entry's `options` in `~/.config/opencode/opencode.json` (or pass them via `install.sh`):

| Option | Default | Meaning |
| --- | --- | --- |
| `project` | `$DEEPFALL_HOME` | deepfall checkout that provides the CLI |
| `command` | — | explicit launcher argv overriding detection |
| `mode` | `guide` | default mode when neither the tool nor `/mac` flags set one |
| `provider` | deepfall default | planner spec, e.g. `deepseek:deepseek-flash` or `fake:demo` |
| `decider` | `auto` | decision layer: `auto`, `clef-2`, `hf`, `local`, … |
| `maxSteps` / `maxSeconds` | deepfall defaults | loop budget |
| `env` | — | extra environment variables for the deepfall process |

## Layout

```
opencode-deepfall/
  index.ts          Plugin.define({ id: "deepfall" }): tool + /deepfall + /mac + context hint
  runner.ts         argv building, launcher resolution, streaming, result formatting, CONTEXT_HINT
  test/             node --test tests (no OpenCode needed)
  install.sh        symlink + opencode.json (plugin, permission) + engine bootstrap
  LICENSE
```

## Development

```bash
node --test test/runner.test.ts     # Node 22.6+ (runs TypeScript natively)
```

Live reload: OpenCode watches `~/.config/opencode/plugins/deepfall` (a symlink to this checkout) and reloads the plugin when `index.ts` or `runner.ts` changes — no restart, no command.

## Credits

- **Freefall** — [Boulanouar Walid](https://github.com/walidboulanouar) ([github.com/walidboulanouar/freefall](https://github.com/walidboulanouar/freefall)): the original macOS voice + screen agent, its one-line command grammar and the streaming «plan → act → check» loop. deepfall and opencode-deepfall are independent reworks of that idea on DeepSeek, Cloudflare, Hugging Face and OpenCode; no affiliation or endorsement is implied.
- **deepfall engine** — [Степан Гордиенко / alien177122](https://github.com/alien177122/deepfall): DeepSeek planner, Cloudflare Clef / Hugging Face decision layer, safety corpus and goal verification.

## License

MIT — see [LICENSE](LICENSE). Engine: [alien177122/deepfall](https://github.com/alien177122/deepfall).
