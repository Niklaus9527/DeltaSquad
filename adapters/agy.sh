# DeltaSquad Pluggable Adapter: Google Antigravity CLI (`agy`)
# shellcheck shell=bash

adapter_display_name() {
  echo "Antigravity CLI (agy)"
}

adapter_install_hint() {
  echo "curl -fsSL https://antigravity.google/cli/install.sh | bash"
}

adapter_models_hint() {
  echo "agy models"
}

adapter_herdr_integration() {
  echo "antigravity-cli"
}

adapter_check_binary() {
  command -v agy >/dev/null 2>&1
}

adapter_version() {
  agy --version 2>/dev/null || echo "installed"
}

adapter_reviewer_isolation() { echo soft; }

adapter_setup_role() {
  local role="$1" model="$2" root_dir="$3" model_esc
  if [ "$role" = lead ]; then
    mkdir -p "$HOME/.config/deltasquad"
    model_esc="$(ds_escape_sed "$(ds_json_escape "$model")")"
    sed -e "s|__LEAD_MODEL__|$model_esc|g" \
      "$root_dir/templates/agy/settings.json.tmpl" > "$HOME/.config/deltasquad/agy-lead.settings.json"
  fi
}

adapter_check_role_config() {
  [ -f "$(ds_role_contract_path "$1")" ] || return 1
  [ "$1" != lead ] || [ -f "$HOME/.config/deltasquad/agy-lead.settings.json" ]
}

adapter_uninstall() {
  ds_remove_path "$HOME/.config/deltasquad/agy-lead.settings.json"
}

adapter_build_cmd() {
  local role="$1" model="$2" prompt
  prompt="$(ds_role_instructions "$role" "${3:-coder}" "${4:-reviewer}")" || return 1
  ADAPTER_CMD=(agy)
  if [ -n "$model" ]; then ADAPTER_CMD+=(--model "$model"); fi
  case "$role" in
    lead) ADAPTER_CMD+=(--settings "$HOME/.config/deltasquad/agy-lead.settings.json") ;;
    reviewer) ADAPTER_CMD+=(--mode plan) ;;
  esac
  ADAPTER_CMD+=(--prompt-interactive "$prompt")
}
