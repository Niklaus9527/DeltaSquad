# shellcheck shell=bash
ds_list_adapters() {
  local root_dir="$1"
  local out=""
  local f base
  for f in "$root_dir"/adapters/*.sh; do
    [ -f "$f" ] || continue
    base="$(basename "$f" .sh)"
    out="${out:+$out, }$base"
  done
  echo "$out"
}

DS_ADAPTER_CONTRACT_FUNCS=(adapter_display_name adapter_install_hint adapter_models_hint
  adapter_herdr_integration adapter_auditor_isolation adapter_check_binary adapter_version
  adapter_setup_role adapter_check_role_config adapter_uninstall adapter_build_cmd)

ds_reset_adapter_contract() {
  local func
  for func in "${DS_ADAPTER_CONTRACT_FUNCS[@]}"; do unset -f "$func"; done
  # Global argv is populated by adapters and consumed by entrypoints.
  # shellcheck disable=SC2034
  ADAPTER_CMD=()
}

ds_load_adapter() {
  local root_dir="$1"
  local cli="$2"
  local adapter_path="$root_dir/adapters/${cli}.sh"
  ds_reset_adapter_contract
  case "$cli" in
    ''|*[!a-zA-Z0-9_-]*) echo "Invalid adapter name: $cli" >&2; return 1 ;;
  esac
  if [ ! -f "$adapter_path" ]; then
    echo "✗ Unknown CLI adapter: '$cli' (expected $adapter_path)" >&2
    return 1
  fi
  # shellcheck source=/dev/null
  if ! source "$adapter_path"; then
    ds_reset_adapter_contract
    return 1
  fi
  local func
  for func in "${DS_ADAPTER_CONTRACT_FUNCS[@]}"; do
    if ! declare -F "$func" >/dev/null; then
      echo "Invalid adapter '$cli': missing $func" >&2
      ds_reset_adapter_contract
      return 1
    fi
  done
  case "$(adapter_auditor_isolation)" in
    hard|soft|prompt) return 0 ;;
    *) echo "Invalid Auditor isolation for '$cli'" >&2; ds_reset_adapter_contract; return 1 ;;
  esac
}

