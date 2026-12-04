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

adapter_auditor_isolation() { echo soft; }

# Build an explicit permissions union even if --settings replaces user settings
# or shallowly overrides permissions. User provider configuration is read only.
adapter_setup_role() {
  local role="$1" model="$2" user rows temporary kind encoded existing duplicate comma item
  local allow=() deny=()
  [ "$role" = lead ] || return 0
  user="$HOME/.gemini/antigravity-cli/settings.json"
  rows="$(LC_ALL=C awk -v mode=agy_permissions -f "$DS_LIB_DIR/json.awk" <<'PERMISSIONS'
{
  "permissions": {
    "allow": [
      "command(hc)",
      "command(herdr)",
      "command(dsq)",
      "command(git status)",
      "command(git diff)",
      "command(git log)",
      "command(git branch)",
      "command(git show)",
      "command(git -C * status*)",
      "command(git -C * diff*)",
      "command(git -C * log*)",
      "command(git -C * show*)",
      "command(git -C * branch*)",
      "command(diff)"
    ],
    "deny": [
      "command(rm -rf)",
      "command(git push --force)",
      "command(git reset --hard)"
    ]
  }
}
PERMISSIONS
)" || return 1
  if [ -f "$user" ]; then
    rows="$(LC_ALL=C awk -v mode=agy_permissions -f "$DS_LIB_DIR/json.awk" "$user")
$rows" || { echo 'Invalid user agy permissions; settings left unchanged' >&2; return 1; }
  fi
  while IFS=$'\t' read -r kind encoded; do
    [ -n "$kind" ] || continue
    duplicate=0
    if [ "$kind" = allow ]; then
      for existing in ${allow[@]+"${allow[@]}"}; do [ "$existing" != "$encoded" ] || duplicate=1; done
      if [ "$duplicate" -eq 0 ]; then allow+=("$encoded"); fi
    else
      for existing in ${deny[@]+"${deny[@]}"}; do [ "$existing" != "$encoded" ] || duplicate=1; done
      if [ "$duplicate" -eq 0 ]; then deny+=("$encoded"); fi
    fi
  done <<< "$rows"
  ds_check_owned_parents || return 1
  mkdir -p "$HOME/.config/deltasquad" || return 1
  temporary="$(mktemp "$HOME/.config/deltasquad/.agy-settings.XXXXXX")" || return 1
  # Both write and move failures require cleanup.
  # shellcheck disable=SC2015
  {
    printf '{\n'
    if [ -n "$model" ]; then printf '  "model": "%s",\n' "$(ds_json_escape "$model")"; fi
    printf '  "permissions": {"allow": ['
    comma=''
    for item in ${allow[@]+"${allow[@]}"}; do printf '%s%s' "$comma" "$item"; comma=,; done
    printf '], "deny": ['
    comma=''
    for item in ${deny[@]+"${deny[@]}"}; do printf '%s%s' "$comma" "$item"; comma=,; done
    printf ']}\n}\n'
  } > "$temporary" && mv -f "$temporary" "$HOME/.config/deltasquad/agy-lead.settings.json" || {
    rm -f "$temporary"; return 1;
  }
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
  prompt="$(ds_role_instructions "$role" "${3:-}" "${4:-}")" || return 1
  ADAPTER_CMD=(agy)
  if [ -n "$model" ]; then ADAPTER_CMD+=(--model "$model"); fi
  case "$role" in
    lead) ADAPTER_CMD+=(--settings "$HOME/.config/deltasquad/agy-lead.settings.json") ;;
    auditor) ADAPTER_CMD+=(--mode plan) ;;
  esac
  ADAPTER_CMD+=(--prompt-interactive "$prompt")
}
