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

adapter_auditor_isolation() { echo soft; }

adapter_setup_role() { : "$@"; }
adapter_check_role_config() { [ -f "$(ds_role_contract_path "$1")" ]; }
adapter_uninstall() { return 0; }

adapter_build_cmd() {
  local role="$1" model="$2" prompt read_tools
  prompt="$(ds_role_instructions "$role" "${3:-}" "${4:-}")" || return 1
  read_tools='Read,Glob,Grep,Bash(git status*),Bash(git diff*),Bash(git log*),Bash(git show*),Bash(git branch*),Bash(git -C * status*),Bash(git -C * diff*),Bash(git -C * log*),Bash(git -C * show*),Bash(git -C * branch*),Bash(diff *)'
  ADAPTER_CMD=(claude)
  if [ -n "$model" ]; then ADAPTER_CMD+=(--model "$model"); fi
  ADAPTER_CMD+=(--append-system-prompt "$prompt")
  case "$role" in
    lead) ADAPTER_CMD+=(--allowedTools "$read_tools,Bash(hc *),Bash(herdr *),Bash(dsq *),Bash(deltasquad *)") ;;
    auditor) ADAPTER_CMD+=(--disallowedTools 'Edit,Write,NotebookEdit' --allowedTools "$read_tools") ;;
  esac
}
