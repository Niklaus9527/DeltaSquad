# DeltaSquad Pluggable Adapter: OpenAI Codex CLI (`codex`)
# shellcheck shell=bash

adapter_display_name() {
  echo "OpenAI Codex CLI (codex)"
}

adapter_install_hint() {
  echo "curl -fsSL https://chatgpt.com/codex/install.sh | sh"
}

adapter_models_hint() {
  echo "grep -E '\"(slug|id)\"' ~/.codex/models_cache.json"
}

adapter_herdr_integration() {
  echo "codex"
}

adapter_check_binary() {
  command -v codex >/dev/null 2>&1
}

adapter_version() {
  codex --version 2>/dev/null || echo "installed"
}

adapter_reviewer_isolation() { echo hard; }

adapter_setup_role() { : "$@"; }
adapter_check_role_config() { [ -f "$(ds_role_contract_path "$1")" ]; }

adapter_uninstall() { return 0; }

adapter_build_cmd() {
  local role="$1" model="$2" prompt sandbox
  prompt="$(ds_role_instructions "$role" "${3:-coder}" "${4:-reviewer}")" || return 1
  case "$role" in
    lead|coder) sandbox=workspace-write ;;
    reviewer) sandbox=read-only ;;
  esac
  ADAPTER_CMD=(codex --no-daemon -s "$sandbox" -a on-request -c check_for_update_on_startup=false)
  if [ "$sandbox" = workspace-write ]; then
    ADAPTER_CMD+=(-c sandbox_workspace_write.network_access=false)
  fi
  ADAPTER_CMD+=(-c "developer_instructions=\"$(ds_toml_escape "$prompt")\"")
  if [ -n "$model" ]; then ADAPTER_CMD+=(-m "$model"); fi
  if [ "$role" = lead ]; then ADAPTER_CMD+=("$prompt"); fi
}
