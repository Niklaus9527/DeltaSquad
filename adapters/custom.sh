# DeltaSquad Pluggable Adapter: Generic Custom CLI Passthrough (`custom`)
# Allows running ANY Herdr-supported agent CLI (e.g. opencode, cursor, pi, kimi,
# qwen, grok, devin) by setting <ROLE>_CLI="custom" and <ROLE>_MODEL="<command>".
# shellcheck shell=bash

adapter_display_name() {
  echo "Custom CLI Command (custom)"
}

adapter_install_hint() {
  echo "Install your chosen CLI binary and ensure it is in PATH (see adapters/README.md)"
}

adapter_models_hint() {
  echo "Pass the full CLI command as the model value (e.g. 'opencode --model ...')"
}

adapter_herdr_integration() {
  echo ""
}

adapter_check_binary() {
  # Binary name is supplied per-role inside <ROLE>_MODEL; checked at role level
  return 0
}

adapter_version() {
  echo "passthrough"
}

adapter_auditor_isolation() { echo prompt; }

adapter_setup_role() { : "$@"; }

adapter_check_role_config() {
  [ -f "$(ds_role_contract_path "$1")" ] || return 1
  local cmd_str
  case "$1" in
    lead) cmd_str="${LEAD_MODEL:-}" ;;
    builder) cmd_str="${BUILDER_MODEL:-}" ;;
    auditor) cmd_str="${AUDITOR_MODEL:-}" ;;
    *) return 1 ;;
  esac
  ds_split_cmd "$cmd_str" || return 1
  [ "${#DS_SPLIT_OUT[@]}" -gt 0 ] || return 1
  command -v "${DS_SPLIT_OUT[0]}" >/dev/null 2>&1
}

adapter_uninstall() { return 0; }

adapter_build_cmd() {
  local role="$1" model="$2" prompt arg
  prompt="$(ds_role_instructions "$role" "${3:-}" "${4:-}")" || return 1
  ds_split_cmd "$model" || return 1
  ADAPTER_CMD=()
  [ "${#DS_SPLIT_OUT[@]}" -gt 0 ] || { echo 'Custom command is empty' >&2; return 1; }
  for arg in "${DS_SPLIT_OUT[@]}"; do
    ADAPTER_CMD+=("${arg//\{PROMPT\}/$prompt}")
  done
}
