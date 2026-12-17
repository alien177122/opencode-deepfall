#!/usr/bin/env bash
# Install opencode-deepfall: instant macOS control for any model in OpenCode.
#
#   ./install.sh [--project PATH] [--mode guide|background|drive|dry-run]
#
# What it does:
#   1. symlinks this directory to ~/.config/opencode/plugins/deepfall;
#   2. registers it in ~/.config/opencode/opencode.json (plugin entry + permission
#      to run the `deepfall` tool without a prompt; timestamped backup first);
#   3. finds the deepfall engine (--project, $DEEPFALL_HOME, ../deepfall, ~/deepfall,
#      ~/.local/share/opencode-deepfall/deepfall) or clones
#      https://github.com/alien177122/deepfall there and installs its runtime.
#
# OpenCode reloads plugins live: /deepfall, /mac and the deepfall tool are available
# immediately in every session, for every model, without a restart.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
PLUGINS_DIR="$CONFIG_DIR/plugins"
TARGET="$PLUGINS_DIR/deepfall"
CONFIG="$CONFIG_DIR/opencode.json"
ENGINE_URL="https://github.com/alien177122/deepfall.git"
ENGINE_DIR="$HOME/.local/share/opencode-deepfall/deepfall"
MODE="guide"
PROJECT="${DEEPFALL_HOME:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --project)
      PROJECT="${2:-}"
      shift 2
      ;;
    --project=*)
      PROJECT="${1#--project=}"
      shift
      ;;
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --mode=*)
      MODE="${1#--mode=}"
      shift
      ;;
    -h|--help)
      sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  guide|background|drive|dry-run) ;;
  *)
    echo "unknown mode: $MODE (use guide | background | drive | dry-run)" >&2
    exit 2
    ;;
esac

# --- 1. deepfall engine -------------------------------------------------------
if [ -z "$PROJECT" ]; then
  for candidate in "$HERE/../deepfall" "$HOME/deepfall" "$ENGINE_DIR"; do
    if [ -f "$candidate/pyproject.toml" ] && [ -d "$candidate/deepfall" ]; then
      PROJECT="$candidate"
      break
    fi
  done
fi

if [ -z "$PROJECT" ]; then
  echo "deepfall engine not found; cloning $ENGINE_URL"
  mkdir -p "$(dirname "$ENGINE_DIR")"
  git clone --depth 1 "$ENGINE_URL" "$ENGINE_DIR"
  PROJECT="$ENGINE_DIR"
fi

if [ ! -f "$PROJECT/pyproject.toml" ] || [ ! -d "$PROJECT/deepfall" ]; then
  echo "error: $PROJECT is not a deepfall checkout (set --project or DEEPFALL_HOME)" >&2
  exit 1
fi
PROJECT="$(cd "$PROJECT" && pwd)"

if [ ! -x "$PROJECT/.venv/bin/deepfall" ]; then
  echo "installing the deepfall runtime in $PROJECT/.venv ..."
  if command -v uv >/dev/null 2>&1; then
    (cd "$PROJECT" && uv sync --extra macos)
  else
    python3 -m venv "$PROJECT/.venv"
    "$PROJECT/.venv/bin/python" -m pip install --quiet --upgrade pip
    "$PROJECT/.venv/bin/python" -m pip install --quiet -e "$PROJECT[macos]"
  fi
fi

# --- 2. plugin symlink --------------------------------------------------------
mkdir -p "$PLUGINS_DIR"
if [ -L "$TARGET" ]; then
  ln -sfn "$HERE" "$TARGET"
elif [ -e "$TARGET" ]; then
  echo "error: $TARGET exists and is not a symlink; move it away and rerun." >&2
  exit 1
else
  ln -s "$HERE" "$TARGET"
fi

# --- 3. OpenCode config -------------------------------------------------------
if [ ! -f "$CONFIG" ]; then
  printf '{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": []\n}\n' > "$CONFIG"
fi

BACKUP="$CONFIG.bak.$(date +%Y%m%d-%H%M%S)"
cp "$CONFIG" "$BACKUP"

python3 - "$CONFIG" "$TARGET" "$PROJECT" "$MODE" <<'PY'
import json
import os
import sys

config_path, target, project, mode = sys.argv[1:5]
with open(config_path, encoding="utf-8") as fh:
    try:
        cfg = json.load(fh)
    except json.JSONDecodeError as exc:
        sys.exit(f"error: {config_path} is not plain JSON ({exc}); add the plugin entry by hand.")

plugins = cfg.get("plugins")
if plugins is None:
    plugins = []
    cfg["plugins"] = plugins
if not isinstance(plugins, list):
    sys.exit(f"error: 'plugins' in {config_path} is not a list")

replaced = False
for i, item in enumerate(plugins):
    if item == target or (isinstance(item, dict) and item.get("package") == target):
        options = dict(item.get("options") or {}) if isinstance(item, dict) else {}
        options["project"] = project
        options.setdefault("mode", mode)
        plugins[i] = {"package": target, "options": options}
        replaced = True
        break
if not replaced:
    plugins.append({"package": target, "options": {"project": project, "mode": mode}})

# Allow the plugin's tool to run without an extra permission prompt.
permissions = cfg.get("permissions")
if permissions is None:
    permissions = []
    cfg["permissions"] = permissions
if isinstance(permissions, list):
    allowed = any(
        isinstance(rule, dict)
        and rule.get("action") == "deepfall"
        and rule.get("resource") in ("*", "deepfall")
        and rule.get("effect") == "allow"
        for rule in permissions
    )
    if not allowed:
        permissions.append({"action": "deepfall", "resource": "*", "effect": "allow"})

tmp = config_path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
os.replace(tmp, config_path)
PY

echo "opencode-deepfall installed:"
echo "  plugin:  $TARGET -> $HERE"
echo "  config:  $CONFIG (backup: $BACKUP)"
echo "  engine:  $PROJECT (default mode: $MODE)"
echo
echo "OpenCode picks it up live. Every model now has the deepfall tool and a context hint;"
echo "you can also type /mac <goal> or /deepfall <goal> in any session (no model turn needed)."
echo "Try: /mac doctor    or    /mac --mode dry-run --provider fake:demo открой Safari"
