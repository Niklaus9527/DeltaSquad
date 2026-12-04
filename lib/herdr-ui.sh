# shellcheck shell=bash
# Herdr is an optional UI, never the worker runtime or a configuration target.
ds_herdr_warn() { printf '! Herdr sidebar: %s\n' "$*" >&2; }

ds_herdr_valid_id() {
  case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9:_-]*) return 1 ;; esac
}

ds_in_herdr() {
  [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_SOCKET_PATH:-}" ] && command -v herdr >/dev/null 2>&1 &&
    ds_herdr_valid_id "${HERDR_WORKSPACE_ID:-}" && ds_herdr_valid_id "${HERDR_PANE_ID:-}"
}

ds_herdr_agent_name() {
  local name
  name="$(printf '%s%s' "$1" "${2:+-$2}" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -cd 'a-z0-9_-')"
  case "$name" in [a-z]*) ;; *) name="agent-$name" ;; esac
  printf '%.32s\n' "$name"
}

ds_herdr_role_badge() {
  case "$1" in
    lead) printf 'α Lead · %s\n' "$2" ;;
    builder) printf 'β Builder · %s\n' "$2" ;;
    auditor) printf 'γ Auditor · %s (RO)\n' "$2" ;;
  esac
}

ds_herdr_map_hc_state() {
  case "$1" in working|blocked) echo "$1" ;; idle|done) echo idle ;; *) echo unknown ;; esac
}

# One validating parser is used with or without Python: null, envelopes,
# escaping, malformed input, and ownership checks therefore share semantics.
ds_json_extract_field() {
  case "$1" in tab_id|pane_id|terminal_id|root_pane.terminal_id|status.state) ;; *) return 1 ;; esac
  LC_ALL=C awk -v mode=extract -v field="$1" -f "$DS_LIB_DIR/json.awk"
}

# Index canonical project and exact socket. Full encoded identities are also
# validated, so a copied record cannot authorize another workspace or server.
ds_herdr_record_path() {
  local project digest
  project="$(ds_canonical_dir "$1")" || return 1
  digest="$(printf '%s\000%s' "$project" "${HERDR_SOCKET_PATH:-}" | ds_sha256_hex)" || return 1
  printf '%s/.config/deltasquad/herdr-panes/%s.env\n' "$HOME" "$digest"
}

# Hex encoding preserves the exact socket path (including spaces, equals,
# backslashes, or newlines) without making private KV records executable.
ds_herdr_socket_hex() {
  [ -n "${HERDR_SOCKET_PATH:-}" ] || return 1
  printf '%s' "$HERDR_SOCKET_PATH" | od -An -v -tx1 | tr -d ' \n'
}

ds_herdr_project_hex() {
  local project
  project="$(ds_canonical_dir "$1")" || return 1
  printf '%s' "$project" | od -An -v -tx1 | tr -d ' \n'
}

# No source/eval, expansion, arbitrary variable names, or executable workspace
# metadata. Globals have fixed, whitelisted names; values are opaque IDs/slugs.
ds_read_kv_file() {
  local file="$1" key value seen='|' count=0
  DS_PANES_SCHEMA_VERSION=''
  DS_PANES_WORKSPACE_ID='' DS_PANES_LEAD_TAB_ID='' DS_PANES_LEAD_PANE_ID=''
  DS_PANES_BUILDER_TAB_ID='' DS_PANES_BUILDER_PANE_ID=''
  DS_PANES_AUDITOR_TAB_ID='' DS_PANES_AUDITOR_PANE_ID='' DS_PANES_PROJECT_HEX=''
  DS_PANES_HERDR_SOCKET_PATH_HEX='' DS_PANES_LEAD_TERMINAL_ID=''
  DS_PANES_BUILDER_TERMINAL_ID='' DS_PANES_AUDITOR_TERMINAL_ID=''
  DS_PANES_BUILDER_READY=0 DS_PANES_AUDITOR_READY=0
  [ -f "$file" ] || return 1
  while IFS='=' read -r key value || [ -n "$key$value" ]; do
    case "$key" in
      ''|'#'*) continue ;;
      SCHEMA_VERSION) [ "$value" = 1 ] || return 1 ;;
      WORKSPACE_ID|LEAD_TAB_ID|LEAD_PANE_ID|BUILDER_TAB_ID|BUILDER_PANE_ID|AUDITOR_TAB_ID|AUDITOR_PANE_ID|LEAD_TERMINAL_ID|BUILDER_TERMINAL_ID|AUDITOR_TERMINAL_ID)
        if [ -n "$value" ]; then ds_herdr_valid_id "$value" || return 1; fi ;;
      BUILDER_READY|AUDITOR_READY) case "$value" in 0|1) ;; *) return 1 ;; esac ;;
      PROJECT_HEX|HERDR_SOCKET_PATH_HEX) case "$value" in ''|*[!0-9a-f]*) return 1 ;; esac ;;
      *) return 1 ;;
    esac
    case "$seen" in *"|$key|"*) return 1 ;; esac
    seen="$seen$key|"
    count=$((count + 1))
    printf -v "DS_PANES_$key" '%s' "$value"
  done < "$file"
  [ "$count" -eq 15 ] && [ "$DS_PANES_SCHEMA_VERSION" = 1 ] && [ -n "$DS_PANES_WORKSPACE_ID" ] &&
    [ -n "$DS_PANES_LEAD_TAB_ID" ] && [ -n "$DS_PANES_LEAD_PANE_ID" ] &&
    [ -n "$DS_PANES_LEAD_TERMINAL_ID" ] && [ -n "$DS_PANES_HERDR_SOCKET_PATH_HEX" ] || return 1
  for value in "$DS_PANES_LEAD_TAB_ID" "$DS_PANES_LEAD_PANE_ID" \
    "$DS_PANES_BUILDER_TAB_ID" "$DS_PANES_BUILDER_PANE_ID" "$DS_PANES_AUDITOR_TAB_ID" "$DS_PANES_AUDITOR_PANE_ID"; do
    case "$value" in ''|"$DS_PANES_WORKSPACE_ID":*) ;; *) return 1 ;; esac
  done
  [ -z "$DS_PANES_BUILDER_TAB_ID" ] || [ "$DS_PANES_BUILDER_TAB_ID" != "$DS_PANES_LEAD_TAB_ID" ] || return 1
  [ -z "$DS_PANES_AUDITOR_TAB_ID" ] || [ "$DS_PANES_AUDITOR_TAB_ID" != "$DS_PANES_LEAD_TAB_ID" ] || return 1
}

# Only private, user-owned regular records can authorize UI mutations. Workspace
# .workflow/.herdr-panes is never read or migrated into this trust boundary.
ds_herdr_load_record() {
  local file
  file="$(ds_herdr_record_path "$1")" || return 1
  ds_check_owned_parents && [ ! -L "$HOME/.config/deltasquad/herdr-panes" ] &&
    [ -O "$HOME/.config/deltasquad/herdr-panes" ] &&
    [ -O "$file" ] && [ ! -L "$file" ] && ds_read_kv_file "$file" &&
    [ "$DS_PANES_PROJECT_HEX" = "$(ds_herdr_project_hex "$1")" ] &&
    [ "$DS_PANES_HERDR_SOCKET_PATH_HEX" = "$(ds_herdr_socket_hex)" ]
}

ds_herdr_save_record() {
  local file directory temporary
  file="$(ds_herdr_record_path "$1")" || return 1
  [ ! -L "$file" ] || return 1
  [ "$DS_PANES_HERDR_SOCKET_PATH_HEX" = "$(ds_herdr_socket_hex)" ] || return 1
  ds_check_owned_parents || return 1
  directory="$HOME/.config/deltasquad/herdr-panes"
  [ ! -L "$directory" ] || { ds_herdr_warn 'ownership directory is a symlink'; return 1; }
  (umask 077; mkdir -p "$directory") || return 1
  [ -O "$directory" ] || return 1
  chmod 700 "$directory" || return 1
  temporary="$(mktemp "$directory/.record.XXXXXX")" || return 1
  # Both write and move failures require cleanup.
  # shellcheck disable=SC2015
  {
    printf 'SCHEMA_VERSION=1\n'
    printf 'HERDR_SOCKET_PATH_HEX=%s\n' "$DS_PANES_HERDR_SOCKET_PATH_HEX"
    printf 'LEAD_TERMINAL_ID=%s\nBUILDER_TERMINAL_ID=%s\nAUDITOR_TERMINAL_ID=%s\n' \
      "$DS_PANES_LEAD_TERMINAL_ID" "$DS_PANES_BUILDER_TERMINAL_ID" "$DS_PANES_AUDITOR_TERMINAL_ID"
    printf 'BUILDER_READY=%s\nAUDITOR_READY=%s\n' "$DS_PANES_BUILDER_READY" "$DS_PANES_AUDITOR_READY"
    printf 'PROJECT_HEX=%s\n' "$(ds_herdr_project_hex "$1")"
    printf 'WORKSPACE_ID=%s\nLEAD_TAB_ID=%s\nLEAD_PANE_ID=%s\n' "$DS_PANES_WORKSPACE_ID" "$DS_PANES_LEAD_TAB_ID" "$DS_PANES_LEAD_PANE_ID"
    printf 'BUILDER_TAB_ID=%s\nBUILDER_PANE_ID=%s\n' "$DS_PANES_BUILDER_TAB_ID" "$DS_PANES_BUILDER_PANE_ID"
    printf 'AUDITOR_TAB_ID=%s\nAUDITOR_PANE_ID=%s\n' "$DS_PANES_AUDITOR_TAB_ID" "$DS_PANES_AUDITOR_PANE_ID"
  } > "$temporary" && chmod 600 "$temporary" && mv -f "$temporary" "$file" || {
    rm -f "$temporary"; return 1;
  }
}

# 0: matching socket, immutable terminal and live tab/pane (plus tab label);
# 1: both confirmed absent;
# 2: transient lookup/parse error or an ownership mismatch. Never mutate on 2.
ds_herdr_tab_exists() {
  local workspace="$1" tab="$2" pane="$3" label="${4:-}" terminal="${5:-}" socket="${6:-}" tabs panes result=0
  [ -n "$socket" ] && [ "$socket" = "$(ds_herdr_socket_hex)" ] || return 2
  if [ -z "$tab$pane" ]; then return 1; fi
  [ -n "$tab" ] && [ -n "$pane" ] && ds_herdr_valid_id "$terminal" || return 2
  tabs="$(herdr tab list --workspace "$workspace" 2>/dev/null)" || return 2
  panes="$(herdr pane list --workspace "$workspace" 2>/dev/null)" || return 2
  printf '[%s,%s]' "$tabs" "$panes" | LC_ALL=C awk -v mode=ownership \
    -v workspace="$workspace" -v tab_id="$tab" -v pane_id="$pane" -v terminal_id="$terminal" -v label="$label" -f "$DS_LIB_DIR/json.awk" || result="$?"
  case "$result" in 0|1) return "$result" ;; *) return 2 ;; esac
}

ds_herdr_clear_metadata() {
  if ! herdr pane report-metadata "$1" --source deltasquad --clear-title --clear-display-agent >/dev/null 2>&1; then
    ds_herdr_warn "could not clear metadata on $1"; return 2
  fi
}

# All pane-close calls go through a fresh structural ownership check. Even a
# private but stale/tampered record cannot close a foreign relabeled/moved pane.
ds_herdr_close_viewer() {
  local result=0
  ds_herdr_tab_exists "$1" "$2" "$3" "$4" "$5" "$6" || result="$?"
  case "$result" in
    0) ;;
    1) return 0 ;;
    *) ds_herdr_warn "ownership of $2 is unverified; retaining record"; return 2 ;;
  esac
  if ! herdr pane close "$3" >/dev/null 2>&1; then
    ds_herdr_warn "could not close $3; retaining record for retry"; return 2
  fi
}

ds_herdr_set_viewer() {
  case "$1" in
    builder) DS_PANES_BUILDER_TAB_ID="$2" DS_PANES_BUILDER_PANE_ID="$3" DS_PANES_BUILDER_TERMINAL_ID="$4" DS_PANES_BUILDER_READY="${5:-0}" ;;
    auditor) DS_PANES_AUDITOR_TAB_ID="$2" DS_PANES_AUDITOR_PANE_ID="$3" DS_PANES_AUDITOR_TERMINAL_ID="$4" DS_PANES_AUDITOR_READY="${5:-0}" ;;
  esac
}

# Fixed role selection centralizes the viewer identity tuple without eval.
ds_herdr_viewer_identity() {
  case "$1" in
    builder)
      DS_VIEWER_TAB="$DS_PANES_BUILDER_TAB_ID" DS_VIEWER_PANE="$DS_PANES_BUILDER_PANE_ID"
      DS_VIEWER_TERMINAL="$DS_PANES_BUILDER_TERMINAL_ID" DS_VIEWER_READY="$DS_PANES_BUILDER_READY" ;;
    auditor)
      DS_VIEWER_TAB="$DS_PANES_AUDITOR_TAB_ID" DS_VIEWER_PANE="$DS_PANES_AUDITOR_PANE_ID"
      DS_VIEWER_TERMINAL="$DS_PANES_AUDITOR_TERMINAL_ID" DS_VIEWER_READY="$DS_PANES_AUDITOR_READY" ;;
    *) return 1 ;;
  esac
}

ds_herdr_unmount_sidebar() {
  local dir="$1" scope file role tab pane terminal failed=0 result=0
  scope="$(ds_workspace_id "$dir")" || return 1
  file="$(ds_herdr_record_path "$dir")" || return 0
  [ -e "$file" ] || [ -L "$file" ] || return 0
  if ! ds_herdr_load_record "$dir"; then
    ds_herdr_warn 'invalid private ownership record; preserved without UI mutations'; return 0
  fi
  if ! command -v herdr >/dev/null 2>&1; then
    ds_herdr_warn 'herdr unavailable; preserving ownership record for retry'; return 0
  fi
  for role in builder auditor; do
    ds_herdr_viewer_identity "$role" || return 1
    tab="$DS_VIEWER_TAB"; pane="$DS_VIEWER_PANE"; terminal="$DS_VIEWER_TERMINAL"
    if ds_herdr_close_viewer "$DS_PANES_WORKSPACE_ID" "$tab" "$pane" "$(ds_worker_name "$role" "$scope")" "$terminal" "$DS_PANES_HERDR_SOCKET_PATH_HEX"; then
      ds_herdr_set_viewer "$role" '' '' ''
    else failed=1; fi
  done
  if [ "$failed" -eq 0 ]; then
    ds_herdr_tab_exists "$DS_PANES_WORKSPACE_ID" "$DS_PANES_LEAD_TAB_ID" "$DS_PANES_LEAD_PANE_ID" "$(ds_worker_name lead "$scope")" "$DS_PANES_LEAD_TERMINAL_ID" "$DS_PANES_HERDR_SOCKET_PATH_HEX" || result="$?"
    case "$result" in
      0) ds_herdr_clear_metadata "$DS_PANES_LEAD_PANE_ID" || failed=1 ;;
      2) failed=1; ds_herdr_warn 'Lead ownership unavailable; preserving record' ;;
    esac
  fi
  if [ "$failed" -eq 0 ]; then
    rm -f "$file" || ds_herdr_warn 'could not remove ownership record'
  else
    ds_herdr_save_record "$dir" || ds_herdr_warn 'could not update retained ownership record'
  fi
}

ds_herdr_mount_viewer() {
  local root="$1" dir="$2" workspace="$3" role="$4" cli="$5" scope worker
  local tab pane terminal response command_text agent ready result=0
  scope="$(ds_workspace_id "$dir")" || return 1
  worker="$(ds_worker_name "$role" "$scope")" || return 1
  ds_herdr_viewer_identity "$role" || return 1
  tab="$DS_VIEWER_TAB"; pane="$DS_VIEWER_PANE"; terminal="$DS_VIEWER_TERMINAL"
  ready="$DS_VIEWER_READY"
  ds_herdr_tab_exists "$workspace" "$tab" "$pane" "$worker" "$terminal" "$DS_PANES_HERDR_SOCKET_PATH_HEX" || result="$?"
  if [ "$result" -eq 2 ]; then
    ds_herdr_warn "cannot verify $role viewer; keeping its ownership record"; return 2
  fi
  if [ "$result" -eq 1 ]; then
    response="$(herdr tab create --workspace "$workspace" --cwd "$dir" --label "$worker" --no-focus 2>/dev/null)" || {
      ds_herdr_warn "could not create $role tab"; return 2;
    }
    tab="$(printf '%s' "$response" | ds_json_extract_field tab_id | sed -n '1p')" || tab=''
    pane="$(printf '%s' "$response" | ds_json_extract_field pane_id | sed -n '1p')" || pane=''
    terminal="$(printf '%s' "$response" | ds_json_extract_field root_pane.terminal_id | sed -n '1p')" || terminal=''
    if ! ds_herdr_valid_id "$terminal"; then terminal=''; fi
    if ! ds_herdr_valid_id "$tab"; then tab=''; fi
    if ! ds_herdr_valid_id "$pane"; then pane=''; fi
    ready=0
    ds_herdr_set_viewer "$role" "$tab" "$pane" "$terminal" "$ready"
    # Persist before further UI operations, so errors never discard created IDs.
    ds_herdr_save_record "$dir" || { ds_herdr_warn 'cannot save new viewer ownership'; return 2; }
    if [ -z "$tab" ] || [ -z "$pane" ] || [ -z "$terminal" ]; then ds_herdr_warn 'incomplete tab response; retaining record'; return 2; fi
  fi
  # Pane labels are mutable presentation, not ownership. Reapply on retries.
  herdr pane rename "$pane" "$worker" >/dev/null 2>&1 || { ds_herdr_warn 'could not label viewer pane; pending viewer retained for retry'; return 2; }
  if [ "$ready" -eq 0 ]; then
    agent="$(ds_herdr_agent_name "$role" "$scope")"
    printf -v command_text '%q ' "$root/lib/herdr-attach.sh" "$worker" "$pane" "$role" "$cli" "$agent"
    # Commit launch intent before queueing. Later write/ack failures must never
    # cause a retry to send another command into this same interactive pane.
    ds_herdr_set_viewer "$role" "$tab" "$pane" "$terminal" 1
    if ! ds_herdr_save_record "$dir"; then
      ds_herdr_set_viewer "$role" "$tab" "$pane" "$terminal" 0
      ds_herdr_warn 'could not persist viewer launch intent'; return 2
    fi
    # Slow interactive shells may discard commands queued before their prompt.
    herdr pane wait-output "$pane" --regex '\S' --timeout 3000 >/dev/null 2>&1 || true
    if ! herdr pane run "$pane" "$command_text" >/dev/null 2>&1; then
      if ds_herdr_close_viewer "$workspace" "$tab" "$pane" "$worker" "$terminal" "$DS_PANES_HERDR_SOCKET_PATH_HEX"; then
        ds_herdr_set_viewer "$role" '' '' ''
        ds_herdr_save_record "$dir" || ds_herdr_warn 'could not persist cleared viewer'
      fi
      ds_herdr_warn "could not attach $role tab"; return 2
    fi
  fi
  herdr pane report-metadata "$pane" --source deltasquad --title "$worker" \
    --display-agent "$(ds_herdr_role_badge "$role" "$cli")" >/dev/null 2>&1 || ds_herdr_warn "could not tag $pane"
}

ds_herdr_mount_sidebar() {
  local root="$1" dir="$2" lead_cli="$3" builder_cli="$4" auditor_cli="$5" scope
  scope="$(ds_workspace_id "$dir")" || return 1
  local workspace="$HERDR_WORKSPACE_ID" lead_pane="$HERDR_PANE_ID" lead_tab="${HERDR_TAB_ID:-}"
  local file label lead_info lead_terminal socket
  socket="$(ds_herdr_socket_hex)" || { ds_herdr_warn 'socket identity unavailable'; return 1; }
  file="$(ds_herdr_record_path "$dir")" || return 1
  lead_info="$(herdr pane get "$lead_pane" 2>/dev/null)" || { ds_herdr_warn 'Lead terminal identity unavailable'; return 1; }
  lead_terminal="$(printf '%s' "$lead_info" | ds_json_extract_field terminal_id | sed -n '1p')" || lead_terminal=''
  ds_herdr_valid_id "$lead_terminal" || { ds_herdr_warn 'Lead terminal identity unavailable'; return 1; }
  if ! ds_herdr_valid_id "$lead_tab"; then
    lead_tab="$(printf '%s' "$lead_info" | ds_json_extract_field tab_id | sed -n '1p')" || lead_tab=''
  fi
  ds_herdr_valid_id "$lead_tab" || { ds_herdr_warn 'current Lead tab unavailable'; return 1; }
  if [ -e "$file" ] || [ -L "$file" ]; then
    if ! ds_herdr_load_record "$dir" || [ "$DS_PANES_WORKSPACE_ID" != "$workspace" ] ||
      [ "$DS_PANES_LEAD_PANE_ID" != "$lead_pane" ] || [ "$DS_PANES_LEAD_TERMINAL_ID" != "$lead_terminal" ]; then
      ds_herdr_warn 'private ownership record does not match caller; preserved'; return 1
    fi
  else
    DS_PANES_WORKSPACE_ID="$workspace" DS_PANES_LEAD_TAB_ID="$lead_tab" DS_PANES_LEAD_PANE_ID="$lead_pane"
    DS_PANES_HERDR_SOCKET_PATH_HEX="$socket" DS_PANES_LEAD_TERMINAL_ID="$lead_terminal"
    DS_PANES_BUILDER_TERMINAL_ID='' DS_PANES_AUDITOR_TERMINAL_ID='' DS_PANES_BUILDER_READY=0 DS_PANES_AUDITOR_READY=0
    DS_PANES_BUILDER_TAB_ID='' DS_PANES_BUILDER_PANE_ID='' DS_PANES_AUDITOR_TAB_ID='' DS_PANES_AUDITOR_PANE_ID=''
  fi
  label="$(ds_worker_name lead "$scope")"
  herdr tab rename "$lead_tab" "$label" >/dev/null 2>&1 || ds_herdr_warn 'could not label Lead tab'
  herdr pane rename "$lead_pane" "$label" >/dev/null 2>&1 || ds_herdr_warn 'could not label Lead pane'
  herdr pane report-metadata "$lead_pane" --source deltasquad --title "$label" \
    --display-agent "$(ds_herdr_role_badge lead "$lead_cli")" >/dev/null 2>&1 || ds_herdr_warn 'could not tag Lead pane'
  ds_herdr_save_record "$dir" || { ds_herdr_warn 'could not save private ownership'; return 1; }
  ds_herdr_mount_viewer "$root" "$dir" "$workspace" builder "$builder_cli" || true
  ds_herdr_mount_viewer "$root" "$dir" "$workspace" auditor "$auditor_cli" || true
  ds_herdr_save_record "$dir" || { ds_herdr_warn 'could not update private ownership'; return 1; }
  ds_herdr_register_lead "$dir" "$scope" "$file" "$lead_pane" "$lead_terminal" </dev/null >/dev/null 2>&1 &
}

# Registration retries are bounded and stop on immutable terminal drift.
ds_herdr_register_lead() (
  local dir="$1" scope="$2" file="$3" lead_pane="$4" lead_terminal="$5"
  local attempt
  for attempt in 1 2 3 4 5 6; do
    [ -f "$file" ] && kill -0 "$$" 2>/dev/null || exit 0
    ds_herdr_load_record "$dir" || exit 0
    [ "$DS_PANES_LEAD_PANE_ID" = "$lead_pane" ] &&
      [ "$DS_PANES_LEAD_TERMINAL_ID" = "$lead_terminal" ] || exit 0
    local live_info live_terminal
    live_info="$(herdr pane get "$lead_pane" 2>/dev/null)" || exit 0
    live_terminal="$(printf '%s' "$live_info" | ds_json_extract_field terminal_id)" || exit 0
    [ "$live_terminal" = "$lead_terminal" ] || exit 0
    herdr agent rename "$lead_pane" "$(ds_herdr_agent_name lead "$scope")" >/dev/null 2>&1 && exit 0
    if [ "$attempt" -lt 6 ]; then sleep 1; fi
  done

)

# Build argv separately so the event reader can own/reap the native herdr PID.
ds_herdr_report_args() {
  DS_HERDR_REPORT_CMD=(pane report-agent "$1" --source deltasquad --agent "$2" --state "$(ds_herdr_map_hc_state "$3")")
  case "$3" in done|error) DS_HERDR_REPORT_CMD+=(--message "hc: $3") ;; esac
}

ds_herdr_report_state() {
  ds_herdr_report_args "$1" "$2" "$3"
  herdr "${DS_HERDR_REPORT_CMD[@]}" >/dev/null 2>&1 || ds_herdr_warn "could not report state on $1"
}
