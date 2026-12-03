#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=/dev/null
source "$ROOT_DIR/lib/common.sh"

echo "🧹 Uninstalling DeltaSquad links and rendered configs..."

ds_remove_path "$HOME/.local/bin/deltasquad"
ds_remove_path "$HOME/.local/bin/dsq"
ds_remove_path "$(ds_active_config_path)"
ds_remove_path "$HOME/.config/deltasquad/rules"
ds_remove_path "$HOME/.config/deltasquad/roles"
ds_remove_path "$HOME/.config/deltasquad/templates/workflow"
rmdir "$HOME/.config/deltasquad/templates" 2>/dev/null || true

# Adapter cleanup is restricted to DeltaSquad-owned paths. Provider directories
# are never migrated, restored, or cleaned, even when legacy artifacts exist.
for adapter_file in "$ROOT_DIR"/adapters/*.sh; do
  [ -f "$adapter_file" ] || continue
  ds_load_adapter "$ROOT_DIR" "$(basename "$adapter_file" .sh)"
  adapter_uninstall
done

# Remove only our private index/temporary files. Never follow a redirected
# ownership directory into Herdr or provider configuration.
ownership_dir="$HOME/.config/deltasquad/herdr-panes"
if [ -L "$ownership_dir" ]; then
  ds_remove_path "$ownership_dir"
elif [ -d "$ownership_dir" ]; then
  for record in "$ownership_dir"/*.env "$ownership_dir"/.record.*; do
    if [ -f "$record" ] || [ -L "$record" ]; then ds_remove_path "$record"; fi
  done
  rmdir "$ownership_dir" 2>/dev/null || true
fi
rmdir "$HOME/.config/deltasquad" 2>/dev/null || true

echo "✅ DeltaSquad uninstalled cleanly. Your CLI binaries and subscription logins were untouched."
