#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -P "$SCRIPT_DIR/.." && pwd)"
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
  -y, --yes                Non-interactive mode using deltasquad.env
      --no-doctor          Skip automatic `dsq doctor` self-check after setup
  -h, --help               Show this help message

When run interactively in a terminal without --yes or --preset, setup.sh opens
an arrow-key (↑/↓ + Enter) wizard to choose each role's CLI adapter & model ID
with input validation, installs `dsq`, and runs `dsq doctor`.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --preset)
      if [ $# -lt 2 ]; then echo "✗ --preset requires a file path" >&2; exit 1; fi
      PRESET_FILE="$2"
      NON_INTERACTIVE=1
      shift 2
      ;;
    -y|--yes|--non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    --no-doctor)
      RUN_DOCTOR=0
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "✗ Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# Refuse redirects before adapters or config writers can reach provider files.
ds_check_owned_parents || exit 1
for target in active.env roles templates agy-lead.settings.json; do
  path="$HOME/.config/deltasquad/$target"
  if [ -L "$path" ]; then
    case "$target" in roles) ;; *) echo "✗ Refusing redirected $path" >&2; exit 1 ;; esac
  fi
done

# Load defaults and optional preset. Setup persists only active.env.
# shellcheck source=/dev/null
source "$ROOT_DIR/deltasquad.env"

if [ -n "$PRESET_FILE" ]; then
  if [ ! -f "$PRESET_FILE" ]; then
    echo "✗ Preset file not found: $PRESET_FILE" >&2
    exit 1
  fi
  # shellcheck source=/dev/null
  source "$PRESET_FILE"
fi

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
        if [ -n "$agy_out" ] && ! grep -Fq "$model" <<< "$agy_out"; then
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
    echo "   !  $warn_msg"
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
        echo "   !  $(adapter_display_name) is not installed yet (install: $(adapter_install_hint))"
      fi
      break
    fi
    echo "   ✗ Unknown adapter '$custom_cli'. Available adapters: $available"
  done

  while true; do
    if [ "$custom_cli" = "custom" ]; then
      read -r -p "   Full CLI command for $role_label (e.g. 'opencode --model ...'): " custom_model
    else
      read -r -p "   Exact Model ID for $role_label (default: $cur_model): " custom_model
      custom_model="${custom_model:-$cur_model}"
    fi
    if [ -z "$custom_model" ]; then
      echo "   ✗ Model ID / command cannot be empty."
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

    ds_select_option "1) α Lead (Requirements, Architecture, Test Matrix, Orchestration)" \
      "Default     : agy    / Gemini 4 Neon (High)" \
      "Alternative : claude / claude-opus-5-5" \
      "Custom CLI & Model ID..."
    case "$SELECTED_IDX" in
      0) LEAD_CLI="agy"; LEAD_MODEL="Gemini 4 Neon (High)" ;;
      1) LEAD_CLI="claude"; LEAD_MODEL="claude-opus-5-5" ;;
      2)
        prompt_custom_role "α Lead" "$LEAD_CLI" "$LEAD_MODEL"
        LEAD_CLI="$SELECTED_CLI"
        LEAD_MODEL="$SELECTED_MODEL"
        ;;
    esac

    ds_select_option "2) β Builder (High-Throughput Implementation, Unit Tests, Review Fixes)" \
      "Default     : codex  / gpt-6.1-sol" \
      "Alternative : claude / claude-sonnet-5-5 (fast agentic coding & TDD)" \
      "Custom CLI & Model ID..."
    case "$SELECTED_IDX" in
      0) BUILDER_CLI="codex"; BUILDER_MODEL="gpt-6.1-sol" ;;
      1) BUILDER_CLI="claude"; BUILDER_MODEL="claude-sonnet-5-5" ;;
      2)
        prompt_custom_role "Builder" "$BUILDER_CLI" "$BUILDER_MODEL"
        BUILDER_CLI="$SELECTED_CLI"
        BUILDER_MODEL="$SELECTED_MODEL"
        ;;
    esac

    ds_select_option "3) γ Auditor (Strictly Read-Only Deep Diff + Architecture + Test Audit)" \
      "Default     : codex  / gpt-6.1-terra" \
      "Alternative : claude / claude-opus-5-5 (deep defect capture & cross-vendor audit)" \
      "Flagship    : codex  / gpt-6-astra (high-risk security/architecture audits)" \
      "Custom CLI & Model ID..."
    case "$SELECTED_IDX" in
      0) AUDITOR_CLI="codex"; AUDITOR_MODEL="gpt-6.1-terra" ;;
      1) AUDITOR_CLI="claude"; AUDITOR_MODEL="claude-opus-5-5" ;;
      2) AUDITOR_CLI="codex"; AUDITOR_MODEL="gpt-6-astra" ;;
      3)
        prompt_custom_role "Auditor" "$AUDITOR_CLI" "$AUDITOR_MODEL"
        AUDITOR_CLI="$SELECTED_CLI"
        AUDITOR_MODEL="$SELECTED_MODEL"
        ;;
    esac

    echo "------------------------------------------"
    echo " Selected Configuration:"
    echo "   α Lead : [$LEAD_CLI] $LEAD_MODEL"
    echo "   β Builder : [$BUILDER_CLI] $BUILDER_MODEL"
    echo "   γ Auditor : [$AUDITOR_CLI] $AUDITOR_MODEL"
    echo "------------------------------------------"
    local confirm_plan
    read -r -p "Apply this configuration? [Y/n] (n = re-select): " confirm_plan
    case "${confirm_plan:-Y}" in
      [Yy]*) break ;;
      *) echo "" ;;
    esac
  done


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
echo "  α Lead   : [$LEAD_CLI] $LEAD_MODEL"
echo "  β Builder: [$BUILDER_CLI] $BUILDER_MODEL"
echo "  γ Auditor: [$AUDITOR_CLI] $AUDITOR_MODEL"

for cli in "$LEAD_CLI" "$BUILDER_CLI" "$AUDITOR_CLI"; do ds_load_adapter "$ROOT_DIR" "$cli"; done

apply_role_adapter "lead" "$LEAD_CLI" "$LEAD_MODEL"
apply_role_adapter "builder" "$BUILDER_CLI" "$BUILDER_MODEL"
apply_role_adapter "auditor" "$AUDITOR_CLI" "$AUDITOR_MODEL"

echo 'Herdr hooks are user-managed; use dsq doctor to inspect required integrations.'

# Persist the resolved config and link role contracts and handoff templates
ds_write_env_file "$(ds_active_config_path)" \
  "# Auto-generated by DeltaSquad setup.sh" \
  "$LEAD_CLI" "$LEAD_MODEL" "$BUILDER_CLI" "$BUILDER_MODEL" "$AUDITOR_CLI" "$AUDITOR_MODEL"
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
         "$ROOT_DIR/lib/herdr-attach.sh" \
         "$ROOT_DIR/bin/deltasquad-runs" \
         "$ROOT_DIR/bin/deltasquad-gc"
ln -sf "$ROOT_DIR/bin/deltasquad" "$HOME/.local/bin/deltasquad"
ln -sf "$ROOT_DIR/bin/deltasquad" "$HOME/.local/bin/dsq"

echo "✓ Configuration applied. Run dsq doctor."

if [ "$RUN_DOCTOR" -eq 1 ]; then
  echo ""
  "$HOME/.local/bin/deltasquad" doctor || true
fi
