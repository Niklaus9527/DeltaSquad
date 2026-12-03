# DeltaSquad Pluggable Adapter: Anthropic Claude Code CLI (`claude`)
# shellcheck shell=bash

adapter_display_name() {
  echo "Anthropic Claude Code CLI (claude)"
}

adapter_install_hint() {
  echo "curl -fsSL https://claude.ai/install.sh | bash"
}

adapter_models_hint() {
  echo "Run 'claude' and use /model (IDs: claude-opus-5-5, claude-sonnet-5-5)"
}

adapter_herdr_integration() {
  echo "claude"
}

adapter_check_binary() {
  command -v claude >/dev/null 2>&1
}

adapter_version() {
  claude --version 2>/dev/null || echo "installed"
}

adapter_reviewer_isolation() { echo soft; }

adapter_setup_role() { : "$@"; }
adapter_check_role_config() { [ -f "$(ds_role_contract_path "$1")" ]; }
adapter_uninstall() { return 0; }

adapter_build_cmd() {
  local role="$1" model="$2" prompt readonly
  prompt="$(ds_role_instructions "$role" "${3:-coder}" "${4:-reviewer}")" || return 1
  readonly='Read,Glob,Grep,Bash(git status*),Bash(git diff*),Bash(git log*),Bash(git show*),Bash(git branch*),Bash(diff *)'
  ADAPTER_CMD=(claude)
  if [ -n "$model" ]; then ADAPTER_CMD+=(--model "$model"); fi
  ADAPTER_CMD+=(--append-system-prompt "$prompt")
  case "$role" in
    lead) ADAPTER_CMD+=(--allowedTools "$readonly,Bash(hc *),Bash(herdr *),Bash(dsq *),Bash(deltasquad *)") ;;
    reviewer) ADAPTER_CMD+=(--disallowedTools 'Edit,Write,NotebookEdit' --allowedTools "$readonly") ;;
  esac
}
