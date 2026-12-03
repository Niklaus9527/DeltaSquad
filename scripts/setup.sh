#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=/dev/null
source "$ROOT_DIR/lib/common.sh"

PRESET_FILE=""
NON_INTERACTIVE=0
RUN_DOCTOR=1

usage() {
  cat <<'EOF'
Usage: ./scripts/setup.sh [options]

Options:
      --preset <file>      Load a preset file (e.g. presets/claude-codex.env) non-interactively
  -y, --yes                Non-interactive mode using deltasquad.env (+ deltasquad.local.env if present)
      --no-hooks           Compatibility flag; hooks are always managed manually
      --no-doctor          Skip automatic `deltasquad doctor` self-check after setup
  -h, --help               Show this help message

When run interactively in a terminal without --yes or --preset, setup.sh opens
an arrow-key (↑/↓ + Enter) wizard to choose each role's CLI adapter & model ID
with input validation, installs `deltasquad` and
its short alias `dsq`, and runs `dsq doctor`.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --preset)
      if [ $# -lt 2 ]; then echo "❌ --preset requires a file path" >&2; exit 1; fi
      PRESET_FILE="$2"
      NON_INTERACTIVE=1
      shift 2
      ;;
    -y|--yes|--non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    --no-hooks)
      : # Kept for compatibility; setup never modifies Herdr or CLI global config.
      shift
      ;;
    --no-doctor)
      RUN_DOCTOR=0
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "❌ Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# 1. Load defaults (deltasquad.env -> optional --preset -> optional deltasquad.local.env)
# shellcheck source=/dev/null
source "$ROOT_DIR/deltasquad.env"

if [ -n "$PRESET_FILE" ]; then
  if [ ! -f "$PRESET_FILE" ]; then
    echo "❌ Preset file not found: $PRESET_FILE" >&2
    exit 1
  fi
  # shellcheck source=/dev/null
  source "$PRESET_FILE"
fi

if [ -f "$ROOT_DIR/deltasquad.local.env" ] && [ -z "$PRESET_FILE" ]; then
  # shellcheck source=/dev/null
  source "$ROOT_DIR/deltasquad.local.env"
fi

# Always restore terminal cursor if interactive selector exits early
restore_cursor() {
  if [ -t 1 ]; then
    printf '\033[?25h'
  fi
}
trap restore_cursor EXIT INT TERM

# Pure-Bash arrow-key selector (compatible with macOS Bash 3.2 & Linux GNU Bash)
# Usage: select_option "<title>" "<opt1>" "<opt2>" ...
# Sets global SELECTED_IDX (0-based)
select_option() {
  local title="$1"
  shift
  local options=("$@")
  local count="${#options[@]}"
  local idx=0
  local i key k2 k3

  echo "$title"
  echo "   (Use ↑/↓ or j/k to move, Enter to confirm)"
  printf '\033[?25l'

  draw_menu() {
    for ((i = 0; i < count; i++)); do
      if [ "$i" -eq "$idx" ]; then
        printf '   \033[1;36m❯ %s\033[0m\033[K\n' "${options[$i]}"
      else
        printf '     %s\033[K\n' "${options[$i]}"
      fi
    done
  }

  draw_menu

  while true; do
    IFS= read -rsn1 key || break
    if [ "$key" = "" ]; then
      break
    elif [ "$key" = $'\x1b' ]; then
      IFS= read -rsn1 -t 1 k2 || true
      if [ "$k2" = "[" ]; then
        IFS= read -rsn1 -t 1 k3 || true
        case "$k3" in
          A) idx=$(( (idx - 1 + count) % count )) ;;
          B) idx=$(( (idx + 1) % count )) ;;
        esac
      fi
    elif [ "$key" = "k" ] || [ "$key" = "K" ]; then
      idx=$(( (idx - 1 + count) % count ))
    elif [ "$key" = "j" ] || [ "$key" = "J" ]; then
      idx=$(( (idx + 1) % count ))
    elif [[ "$key" =~ ^[1-9]$ ]] && [ "$key" -le "$count" ]; then
      idx=$((key - 1))
    fi
    printf '\033[%dA' "$count"
    draw_menu
  done

  printf '\033[?25h'
  SELECTED_IDX="$idx"
  echo ""
}

# Validate custom model ID against local CLI catalog when available
validate_model_soft() {
  local cli="$1"
  local model="$2"
  local warn_msg=""

  case "$cli" in
    agy)
      if command -v agy >/dev/null 2>&1; then
        local agy_out
        agy_out="$(agy models 2>/dev/null || true)"
        if [ -n "$agy_out" ] && ! printf '%s\n' "$agy_out" | grep -Fq "$model"; then
          warn_msg="Model '$model' was not found in local 'agy models' output."
        fi
      fi
      ;;
    codex)
      if [ -f "$HOME/.codex/models_cache.json" ]; then
        if ! grep -Fq "\"$model\"" "$HOME/.codex/models_cache.json"; then
          warn_msg="Model '$model' was not found in ~/.codex/models_cache.json."
        fi
      fi
      ;;
    custom)
      local bin_name
      ds_split_cmd "$model" || return 1
      bin_name="${DS_SPLIT_OUT[0]:-}"
      [ -n "$bin_name" ] || return 1
      if ! command -v "$bin_name" >/dev/null 2>&1; then
        warn_msg="Command binary '$bin_name' was not found in PATH."
      fi
      ;;
  esac

  if [ -n "$warn_msg" ]; then
    echo "   ⚠️  $warn_msg"
    local confirm_anyway
    read -r -p "   Keep '$model' anyway? [y/N]: " confirm_anyway
    case "${confirm_anyway:-N}" in
      [Yy]*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  return 0
}

# Interactive prompt for custom CLI & Model ID with validation loops (never crashes on typo)
prompt_custom_role() {
  local role_label="$1"
  local cur_cli="$2"
  local cur_model="$3"
  local available custom_cli custom_model
  available="$(ds_list_adapters "$ROOT_DIR")"

  while true; do
    read -r -p "   CLI adapter for $role_label [$available] (default: $cur_cli): " custom_cli
    custom_cli="${custom_cli:-$cur_cli}"
    if [ -f "$ROOT_DIR/adapters/${custom_cli}.sh" ]; then
      # Inform user if binary isn't installed yet (non-blocking)
      ds_load_adapter "$ROOT_DIR" "$custom_cli"
      if [ "$custom_cli" != "custom" ] && ! adapter_check_binary; then
        echo "   ⚠️  $(adapter_display_name) is not installed yet (install: $(adapter_install_hint))"
      fi
      break
    fi
    echo "   ❌ Unknown adapter '$custom_cli'. Available adapters: $available"
  done

  while true; do
    if [ "$custom_cli" = "custom" ]; then
      read -r -p "   Full CLI command for $role_label (e.g. 'opencode --model ...'): " custom_model
    else
      read -r -p "   Exact Model ID for $role_label (default: $cur_model): " custom_model
      custom_model="${custom_model:-$cur_model}"
    fi
    if [ -z "$custom_model" ]; then
      echo "   ❌ Model ID / command cannot be empty."
      continue
    fi
    if validate_model_soft "$custom_cli" "$custom_model"; then
      break
    fi
  done

  SELECTED_CLI="$custom_cli"
  SELECTED_MODEL="$custom_model"
  echo ""
}

run_interactive_wizard() {
  while true; do
    echo "=========================================="
    echo " Δ DeltaSquad Interactive Setup Wizard"
    echo "=========================================="
    echo "Choose a pluggable CLI adapter + exact Model ID for each role."
    echo ""

    select_option "1) Tech Lead (Requirements, Architecture, Test Matrix, Orchestration)" \
      "Default     : agy    / Gemini 4 Neon (High)" \
      "Alternative : claude / claude-opus-5-5" \
      "Custom CLI & Model ID..."
    case "$SELECTED_IDX" in
      0) LEAD_CLI="agy"; LEAD_MODEL="Gemini 4 Neon (High)" ;;
      1) LEAD_CLI="claude"; LEAD_MODEL="claude-opus-5-5" ;;
      2)
        prompt_custom_role "Tech Lead" "$LEAD_CLI" "$LEAD_MODEL"
        LEAD_CLI="$SELECTED_CLI"
        LEAD_MODEL="$SELECTED_MODEL"
        ;;
    esac

    select_option "2) Coder (High-Throughput Implementation, Unit Tests, Review Fixes)" \
      "Default     : codex  / gpt-6.1-sol" \
      "Alternative : claude / claude-sonnet-5-5 (fast agentic coding & TDD)" \
      "Custom CLI & Model ID..."
    case "$SELECTED_IDX" in
      0) CODER_CLI="codex"; CODER_MODEL="gpt-6.1-sol" ;;
      1) CODER_CLI="claude"; CODER_MODEL="claude-sonnet-5-5" ;;
      2)
        prompt_custom_role "Coder" "$CODER_CLI" "$CODER_MODEL"
        CODER_CLI="$SELECTED_CLI"
        CODER_MODEL="$SELECTED_MODEL"
        ;;
    esac

    select_option "3) Reviewer (Strictly Read-Only Deep Diff + Architecture + Test Audit)" \
      "Default     : codex  / gpt-6.1-terra" \
      "Alternative : claude / claude-opus-5-5 (deep defect capture & cross-vendor audit)" \
      "Flagship    : codex  / gpt-6-astra (high-risk security/architecture audits)" \
      "Custom CLI & Model ID..."
    case "$SELECTED_IDX" in
      0) REVIEWER_CLI="codex"; REVIEWER_MODEL="gpt-6.1-terra" ;;
      1) REVIEWER_CLI="claude"; REVIEWER_MODEL="claude-opus-5-5" ;;
      2) REVIEWER_CLI="codex"; REVIEWER_MODEL="gpt-6-astra" ;;
      3)
        prompt_custom_role "Reviewer" "$REVIEWER_CLI" "$REVIEWER_MODEL"
        REVIEWER_CLI="$SELECTED_CLI"
        REVIEWER_MODEL="$SELECTED_MODEL"
        ;;
    esac

    echo "------------------------------------------"
    echo " Selected Configuration:"
    echo "   Tech Lead : [$LEAD_CLI] $LEAD_MODEL"
    echo "   Coder     : [$CODER_CLI] $CODER_MODEL"
    echo "   Reviewer  : [$REVIEWER_CLI] $REVIEWER_MODEL"
    echo "------------------------------------------"
    local confirm_plan
    read -r -p "Apply this configuration? [Y/n] (n = re-select): " confirm_plan
    case "${confirm_plan:-Y}" in
      [Yy]*) break ;;
      *) echo "" ;;
    esac
  done

  local save_local
  read -r -p "Save this selection to git-ignored deltasquad.local.env for this machine? [Y/n]: " save_local
  case "${save_local:-Y}" in
    [Yy]*)
      ds_write_env_file "$ROOT_DIR/deltasquad.local.env" \
        "# Machine-local DeltaSquad role & model config (git-ignored)" \
        "$LEAD_CLI" "$LEAD_MODEL" "$CODER_CLI" "$CODER_MODEL" "$REVIEWER_CLI" "$REVIEWER_MODEL"
      echo "💾 Saved to $ROOT_DIR/deltasquad.local.env"
      ;;
  esac
  echo ""
}

if [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ] && [ -t 1 ]; then
  run_interactive_wizard
fi

# Validate and apply each role's pluggable adapter. All setup state belongs in
# ~/.config/deltasquad/ or ~/.local/bin/; provider directories stay untouched.
apply_role_adapter() {
  local role="$1"
  local cli="$2"
  local model="$3"
  ds_load_adapter "$ROOT_DIR" "$cli"
  # Validate argv (including custom quote syntax) without launching any CLI.
  adapter_build_cmd "$role" "$model"
  adapter_setup_role "$role" "$model" "$ROOT_DIR"
}

echo "Δ Configuring DeltaSquad from $ROOT_DIR"
echo "  Lead     : [$LEAD_CLI] $LEAD_MODEL"
echo "  Coder    : [$CODER_CLI] $CODER_MODEL"
echo "  Reviewer : [$REVIEWER_CLI] $REVIEWER_MODEL"

for cli in "$LEAD_CLI" "$CODER_CLI" "$REVIEWER_CLI"; do ds_load_adapter "$ROOT_DIR" "$cli"; done

apply_role_adapter "lead" "$LEAD_CLI" "$LEAD_MODEL"
apply_role_adapter "coder" "$CODER_CLI" "$CODER_MODEL"
apply_role_adapter "reviewer" "$REVIEWER_CLI" "$REVIEWER_MODEL"

echo 'Herdr hooks are user-managed; use dsq doctor to inspect required integrations.'

# Persist active resolved config & symlink universal rule packs
ds_write_env_file "$(ds_active_config_path)" \
  "# Auto-generated by DeltaSquad setup.sh" \
  "$LEAD_CLI" "$LEAD_MODEL" "$CODER_CLI" "$CODER_MODEL" "$REVIEWER_CLI" "$REVIEWER_MODEL"
ln -sfn "$ROOT_DIR/rules" "$HOME/.config/deltasquad/rules"
ln -sfn "$ROOT_DIR/roles" "$HOME/.config/deltasquad/roles"
mkdir -p "$HOME/.config/deltasquad/templates"
ln -sfn "$ROOT_DIR/templates/workflow" "$HOME/.config/deltasquad/templates/workflow"

# Install `deltasquad` CLI entrypoint + short alias `dsq` to ~/.local/bin
mkdir -p "$HOME/.local/bin"
chmod +x "$ROOT_DIR/bin/deltasquad" \
         "$ROOT_DIR/bin/deltasquad-start" \
         "$ROOT_DIR/bin/deltasquad-stop" \
         "$ROOT_DIR/bin/deltasquad-doctor" \
         "$ROOT_DIR/bin/deltasquad-init" \
         "$ROOT_DIR/bin/deltasquad-status" \
         "$ROOT_DIR/bin/deltasquad-attach"
ln -sf "$ROOT_DIR/bin/deltasquad" "$HOME/.local/bin/deltasquad"
ln -sf "$ROOT_DIR/bin/deltasquad" "$HOME/.local/bin/dsq"

echo "✅ DeltaSquad configuration applied! (CLI commands: 'deltasquad' and short alias 'dsq')"

if [ "$RUN_DOCTOR" -eq 1 ]; then
  echo ""
  "$HOME/.local/bin/deltasquad" doctor || true
fi
