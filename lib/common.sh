# DeltaSquad shared shell library (macOS Bash 3.2+ and Linux GNU Bash compatible)
# shellcheck shell=bash
DS_LIB_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ds_active_config_path() {
  echo "$HOME/.config/deltasquad/active.env"
}

ds_load_active_config() {
  local root_dir="$1"
  local active_file
  active_file="$(ds_active_config_path)"
  if [ -f "$active_file" ]; then
    # shellcheck source=/dev/null
    source "$active_file"
  else
    # shellcheck source=/dev/null
    source "$root_dir/deltasquad.env"
    if [ -f "$root_dir/deltasquad.local.env" ]; then
      # shellcheck source=/dev/null
      source "$root_dir/deltasquad.local.env"
    fi
  fi
}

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
  adapter_herdr_integration adapter_reviewer_isolation adapter_check_binary adapter_version
  adapter_setup_role adapter_check_role_config adapter_uninstall adapter_build_cmd)

ds_reset_adapter_contract() {
  local func
  for func in "${DS_ADAPTER_CONTRACT_FUNCS[@]}"; do unset -f "$func"; done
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
    echo "❌ Unknown CLI adapter: '$cli' (expected $adapter_path)" >&2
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
  case "$(adapter_reviewer_isolation)" in
    hard|soft|prompt) return 0 ;;
    *) echo "Invalid Reviewer isolation for '$cli'" >&2; ds_reset_adapter_contract; return 1 ;;
  esac
}

ds_validate_session() {
  case "$1" in
    *[!a-zA-Z0-9_-]*) echo "Invalid session: '$1' (use letters, digits, _ or -)" >&2; return 1 ;;
  esac
}

ds_worker_name() {
  ds_validate_session "${2:-}" || return 1
  printf '%s%s\n' "$1" "${2:+-$2}"
}

# Read metadata as data, never as executable shell. Explicit session/env wins.
ds_resolve_workers() {
  local dir="$1" session="$2" explicit="$3" key value
  ds_validate_session "$session" || return 1
  CODER_WORKER="$(ds_worker_name coder "$session")"
  REVIEWER_WORKER="$(ds_worker_name reviewer "$session")"
  if [ "$explicit" -eq 0 ] && [ -f "$dir/.workflow/.workers" ]; then
    local saved_coder='' saved_reviewer=''
    while IFS='=' read -r key value; do
      case "$key" in
        CODER_WORKER) saved_coder="$value" ;;
        REVIEWER_WORKER) saved_reviewer="$value" ;;
      esac
    done < "$dir/.workflow/.workers"
    case "$saved_coder" in coder|coder-?*) ;; *) echo 'Invalid worker metadata' >&2; return 1 ;; esac
    session="${saved_coder#coder}"
    session="${session#-}"
    ds_validate_session "$session" || return 1
    if [ "$saved_reviewer" != "$(ds_worker_name reviewer "$session")" ]; then
      echo 'Mismatched worker metadata' >&2; return 1
    fi
    CODER_WORKER="$saved_coder"
    REVIEWER_WORKER="$saved_reviewer"
  fi
}

# Shared stop/status options. Empty --session explicitly selects legacy names.
ds_parse_worker_args() {
  local session="${DELTASQUAD_SESSION:-}" explicit=0
  PROJECT_DIR=''
  if [ -n "$session" ]; then explicit=1; fi
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --session)
        [ "$#" -ge 2 ] || { echo 'Missing --session value' >&2; return 1; }
        session="$2"; explicit=1; shift 2 ;;
      -h|--help)
        echo 'Usage: dsq stop|status [--session <slug>] [dir]'
        exit 0 ;;
      -*) echo "Unknown option: $1" >&2; return 1 ;;
      *)
        [ -z "$PROJECT_DIR" ] || { echo 'Only one project directory is allowed' >&2; return 1; }
        PROJECT_DIR="$1"; shift ;;
    esac
  done
  PROJECT_DIR="$(cd "${PROJECT_DIR:-.}" && pwd)" || return 1
  ds_resolve_workers "$PROJECT_DIR" "$session" "$explicit"
}

ds_role_contract_path() {
  case "$1" in lead|coder|reviewer) ;; *) echo "Unknown role: $1" >&2; return 1 ;; esac
  printf '%s/.config/deltasquad/roles/%s.md\n' "$HOME" "$1"
}

ds_role_instructions() {
  local role="$1" path
  path="$(ds_role_contract_path "$role")" || return 1
  printf 'You are DeltaSquad %s. Immediately read and obey the role contract at "%s". Active workers: CODER_WORKER=%s REVIEWER_WORKER=%s; read .workflow/.workers. ' \
    "$role" "$path" "${2:-coder}" "${3:-reviewer}"
  case "$role" in
    lead) printf 'Run Stage 0 now: hc get on both active workers, then hc read on startup or blocked to inspect trust dialogs; no polling loops. Never edit source or tests; orchestrate via hc. Enforce explicit human Gates 1/2/3 and the two-round review limit.\n' ;;
    coder) printf 'Implement only the approved .workflow/02-design.md; obey active rule packs and conventions, preserve non-git baselines, execute the Mandatory Test Matrix without mocking core logic, and report exact verification results.\n' ;;
    reviewer) printf 'Strictly read-only: never modify any files, including review artifacts. Audit code, architecture/domain boundaries, and test quality against the Mandatory Test Matrix; output the structured report for Lead to save.\n' ;;
  esac
}

ds_lead_bootstrap_prompt() { ds_role_instructions lead "${1:-coder}" "${2:-reviewer}"; }

ds_toml_escape() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s' "$value"
}

# Bash strings/argv cannot contain NUL (0x00). Escape every representable JSON
# control byte (0x01-0x1F), independently of TOML's more limited escape rules.
ds_json_escape() {
  local LC_ALL=C value="$1" out='' ch code escaped i
  for ((i=0; i<${#value}; i++)); do
    ch="${value:$i:1}"
    case "$ch" in
      '"') out="$out\\\"" ;;
      '\') out="$out\\\\" ;;
      *)
        printf -v code '%d' "'$ch"
        # Bash 3.2 may report bytes >= 0x80 as signed values in the C locale.
        code=$((code & 255))
        if [ "$code" -lt 32 ]; then
          printf -v escaped '\\u%04x' "$code"
          out="$out$escaped"
        else
          out="$out$ch"
        fi ;;
    esac
  done
  printf '%s' "$out"
}

# Quote-aware argv tokenizer; deliberately performs no expansion or evaluation.
# Double-quote escapes follow shell rules; unquoted backslash quotes one char.
ds_split_cmd() {
  DS_SPLIT_OUT=()
  local input="$1" state=plain token='' started=0 ch next i
  for ((i=0; i<${#input}; i++)); do
    ch="${input:$i:1}"
    case "$state" in
      single)
        if [ "$ch" = "'" ]; then state=plain; else token="$token$ch"; fi ;;
      double)
        case "$ch" in
          '"') state=plain ;;
          '\')
            i=$((i + 1))
            if [ "$i" -ge "${#input}" ]; then DS_SPLIT_OUT=(); echo 'Trailing backslash in command' >&2; return 1; fi
            next="${input:$i:1}"
            case "$next" in
              '"'|'\'|'$'|'`') token="$token$next" ;;
              $'\n') ;;
              *) token="$token\\$next" ;;
            esac ;;
          *) token="$token$ch" ;;
        esac ;;
      plain)
        case "$ch" in
          ' '|$'\t'|$'\n')
            if [ "$started" -eq 1 ]; then DS_SPLIT_OUT+=("$token"); token=''; started=0; fi ;;
          "'") state=single; started=1 ;;
          '"') state=double; started=1 ;;
          '\')
            i=$((i + 1))
            if [ "$i" -ge "${#input}" ]; then DS_SPLIT_OUT=(); echo 'Trailing backslash in command' >&2; return 1; fi
            next="${input:$i:1}"
            if [ "$next" != $'\n' ]; then token="$token$next"; started=1; fi ;;
          *) token="$token$ch"; started=1 ;;
        esac ;;
    esac
  done
  if [ "$state" != plain ]; then DS_SPLIT_OUT=(); echo 'Unterminated quote in command' >&2; return 1; fi
  if [ "$started" -eq 1 ]; then DS_SPLIT_OUT+=("$token"); fi
  return 0
}

# Detect workspace layout: single-git | multi-git | non-git
ds_detect_workspace_mode() {
  local dir="$1"
  if git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "single-git"
    return 0
  fi
  local child_git
  child_git="$(find "$dir" -mindepth 2 -maxdepth 2 -name .git \( -type d -o -type f \) 2>/dev/null || true)"
  if [ -n "$child_git" ]; then
    echo "multi-git"
  else
    echo "non-git"
  fi
}

# List direct child Git repositories in a multi-git workspace
ds_list_child_git_repos() {
  local dir="$1"
  local git_entry
  while IFS= read -r git_entry; do
    [ -n "$git_entry" ] || continue
    basename "$(dirname "$git_entry")"
  done < <(find "$dir" -mindepth 2 -maxdepth 2 -name .git \( -type d -o -type f \) 2>/dev/null | sort)
}

# Escape replacement strings for sed delimiter '|'
ds_escape_sed() {
  printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'
}

# Safely write KEY=VALUE lines using shell quoting
ds_write_env_file() {
  local dst="$1"
  local header="$2"
  local lead_cli="$3"
  local lead_model="$4"
  local coder_cli="$5"
  local coder_model="$6"
  local reviewer_cli="$7"
  local reviewer_model="$8"
  mkdir -p "$(dirname "$dst")"
  {
    printf '%s\n' "$header"
    printf 'LEAD_CLI=%q\n' "$lead_cli"
    printf 'LEAD_MODEL=%q\n' "$lead_model"
    printf 'CODER_CLI=%q\n' "$coder_cli"
    printf 'CODER_MODEL=%q\n' "$coder_model"
    printf 'REVIEWER_CLI=%q\n' "$reviewer_cli"
    printf 'REVIEWER_MODEL=%q\n' "$reviewer_model"
  } > "$dst"
}

# Remove a file or symlink if present
ds_remove_path() {
  local target="$1"
  if [ -e "$target" ] || [ -L "$target" ]; then
    rm -f "$target"
    echo "  Removed $target"
  fi
}

# Check if a named hc terminal exists (uses `hc get`, NOT piped `hc ls` which outputs JSON)
ds_hc_exists() {
  local name="$1"
  hc get "$name" >/dev/null 2>&1
}

# Stop and remove a named hc worker cleanly
ds_stop_worker() {
  local name="$1"
  local quiet="${2:-0}"
  if ds_hc_exists "$name"; then
    echo "🛑 Stopping worker [$name]..."
    hc kill "$name" >/dev/null 2>&1 || true
    hc rm "$name" >/dev/null 2>&1 || true
  elif [ "$quiet" -eq 0 ]; then
    echo "ℹ️  Worker [$name] is not running."
  fi
}

# Herdr is an optional UI, never the worker runtime or a configuration target.
ds_herdr_warn() { printf 'Warning: Herdr sidebar: %s\n' "$*" >&2; }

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
    lead) printf 'Lead · %s\n' "$2" ;;
    coder) printf 'Coder · %s\n' "$2" ;;
    reviewer) printf 'Reviewer · %s (RO)\n' "$2" ;;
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

# The digest indexes project, session and exact HERDR_SOCKET_PATH. The full
# PROJECT_HEX, SESSION and HERDR_SOCKET_PATH_HEX values are checked too,
# in addition to the portable checksum/length index, so collisions fail
# closed rather than selecting another workspace's ownership record.
ds_herdr_record_path() {
  local project digest
  project="$(cd -P "$1" && pwd)" || return 1
  ds_validate_session "$2" || return 1
  digest="$(printf '%s\000%s\000%s' "$project" "$2" "${HERDR_SOCKET_PATH:-}" | cksum | awk '{print $1 "-" $2}')" || return 1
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
  project="$(cd -P "$1" && pwd)" || return 1
  printf '%s' "$project" | od -An -v -tx1 | tr -d ' \n'
}

# No source/eval, expansion, arbitrary variable names, or executable workspace
# metadata. Globals have fixed, whitelisted names; values are opaque IDs/slugs.
ds_read_kv_file() {
  local file="$1" key value seen='|' count=0
  DS_PANES_WORKSPACE_ID='' DS_PANES_LEAD_TAB_ID='' DS_PANES_LEAD_PANE_ID=''
  DS_PANES_CODER_TAB_ID='' DS_PANES_CODER_PANE_ID=''
  DS_PANES_REVIEWER_TAB_ID='' DS_PANES_REVIEWER_PANE_ID='' DS_PANES_SESSION='' DS_PANES_PROJECT_HEX=''
  DS_PANES_HERDR_SOCKET_PATH_HEX='' DS_PANES_LEAD_TERMINAL_ID=''
  DS_PANES_CODER_TERMINAL_ID='' DS_PANES_REVIEWER_TERMINAL_ID=''
  DS_PANES_CODER_READY=0 DS_PANES_REVIEWER_READY=0
  [ -f "$file" ] || return 1
  while IFS='=' read -r key value || [ -n "$key$value" ]; do
    case "$key" in
      ''|'#'*) continue ;;
      WORKSPACE_ID|LEAD_TAB_ID|LEAD_PANE_ID|CODER_TAB_ID|CODER_PANE_ID|REVIEWER_TAB_ID|REVIEWER_PANE_ID|LEAD_TERMINAL_ID|CODER_TERMINAL_ID|REVIEWER_TERMINAL_ID)
        if [ -n "$value" ]; then ds_herdr_valid_id "$value" || return 1; fi ;;
      CODER_READY|REVIEWER_READY) case "$value" in 0|1) ;; *) return 1 ;; esac ;;
      PROJECT_HEX|HERDR_SOCKET_PATH_HEX) case "$value" in ''|*[!0-9a-f]*) return 1 ;; esac ;;
      SESSION) ds_validate_session "$value" || return 1 ;;
      *) return 1 ;;
    esac
    case "$seen" in *"|$key|"*) return 1 ;; esac
    seen="$seen$key|"
    count=$((count + 1))
    printf -v "DS_PANES_$key" '%s' "$value"
  done < "$file"
  [ "$count" -eq 15 ] && [ -n "$DS_PANES_WORKSPACE_ID" ] &&
    [ -n "$DS_PANES_LEAD_TAB_ID" ] && [ -n "$DS_PANES_LEAD_PANE_ID" ] &&
    [ -n "$DS_PANES_LEAD_TERMINAL_ID" ] && [ -n "$DS_PANES_HERDR_SOCKET_PATH_HEX" ] || return 1
  for value in "$DS_PANES_LEAD_TAB_ID" "$DS_PANES_LEAD_PANE_ID" \
    "$DS_PANES_CODER_TAB_ID" "$DS_PANES_CODER_PANE_ID" "$DS_PANES_REVIEWER_TAB_ID" "$DS_PANES_REVIEWER_PANE_ID"; do
    case "$value" in ''|"$DS_PANES_WORKSPACE_ID":*) ;; *) return 1 ;; esac
  done
  [ -z "$DS_PANES_CODER_TAB_ID" ] || [ "$DS_PANES_CODER_TAB_ID" != "$DS_PANES_LEAD_TAB_ID" ] || return 1
  [ -z "$DS_PANES_REVIEWER_TAB_ID" ] || [ "$DS_PANES_REVIEWER_TAB_ID" != "$DS_PANES_LEAD_TAB_ID" ] || return 1
}

# Only private, user-owned regular records can authorize UI mutations. Workspace
# .workflow/.herdr-panes is never read or migrated into this trust boundary.
ds_herdr_load_record() {
  local file
  file="$(ds_herdr_record_path "$1" "$2")" || return 1
  [ ! -L "$HOME/.config/deltasquad/herdr-panes" ] &&
    [ -O "$HOME/.config/deltasquad/herdr-panes" ] &&
    [ -O "$file" ] && [ ! -L "$file" ] && ds_read_kv_file "$file" &&
    [ "$DS_PANES_PROJECT_HEX" = "$(ds_herdr_project_hex "$1")" ] && [ "$DS_PANES_SESSION" = "$2" ] &&
    [ "$DS_PANES_HERDR_SOCKET_PATH_HEX" = "$(ds_herdr_socket_hex)" ]
}

ds_herdr_save_record() {
  local file directory temporary
  file="$(ds_herdr_record_path "$1" "$2")" || return 1
  [ "$DS_PANES_HERDR_SOCKET_PATH_HEX" = "$(ds_herdr_socket_hex)" ] || return 1
  directory="$HOME/.config/deltasquad/herdr-panes"
  [ ! -L "$directory" ] || { ds_herdr_warn 'ownership directory is a symlink'; return 1; }
  (umask 077; mkdir -p "$directory") || return 1
  [ -O "$directory" ] || return 1
  chmod 700 "$directory" || return 1
  temporary="$(mktemp "$directory/.record.XXXXXX")" || return 1
  {
    printf 'HERDR_SOCKET_PATH_HEX=%s\n' "$DS_PANES_HERDR_SOCKET_PATH_HEX"
    printf 'LEAD_TERMINAL_ID=%s\nCODER_TERMINAL_ID=%s\nREVIEWER_TERMINAL_ID=%s\n' \
      "$DS_PANES_LEAD_TERMINAL_ID" "$DS_PANES_CODER_TERMINAL_ID" "$DS_PANES_REVIEWER_TERMINAL_ID"
    printf 'CODER_READY=%s\nREVIEWER_READY=%s\n' "$DS_PANES_CODER_READY" "$DS_PANES_REVIEWER_READY"
    printf 'PROJECT_HEX=%s\n' "$(ds_herdr_project_hex "$1")"
    printf 'WORKSPACE_ID=%s\nLEAD_TAB_ID=%s\nLEAD_PANE_ID=%s\n' "$DS_PANES_WORKSPACE_ID" "$DS_PANES_LEAD_TAB_ID" "$DS_PANES_LEAD_PANE_ID"
    printf 'CODER_TAB_ID=%s\nCODER_PANE_ID=%s\n' "$DS_PANES_CODER_TAB_ID" "$DS_PANES_CODER_PANE_ID"
    printf 'REVIEWER_TAB_ID=%s\nREVIEWER_PANE_ID=%s\nSESSION=%s\n' "$DS_PANES_REVIEWER_TAB_ID" "$DS_PANES_REVIEWER_PANE_ID" "$2"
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
    coder) DS_PANES_CODER_TAB_ID="$2" DS_PANES_CODER_PANE_ID="$3" DS_PANES_CODER_TERMINAL_ID="$4" DS_PANES_CODER_READY="${5:-0}" ;;
    reviewer) DS_PANES_REVIEWER_TAB_ID="$2" DS_PANES_REVIEWER_PANE_ID="$3" DS_PANES_REVIEWER_TERMINAL_ID="$4" DS_PANES_REVIEWER_READY="${5:-0}" ;;
  esac
}

ds_herdr_unmount_sidebar() {
  local dir="$1" session="$2" file role tab pane terminal failed=0 result=0
  file="$(ds_herdr_record_path "$dir" "$session")" || return 0
  [ -e "$file" ] || [ -L "$file" ] || return 0
  if ! ds_herdr_load_record "$dir" "$session"; then
    ds_herdr_warn 'invalid private ownership record; preserved without UI mutations'; return 0
  fi
  if ! command -v herdr >/dev/null 2>&1; then
    ds_herdr_warn 'herdr unavailable; preserving ownership record for retry'; return 0
  fi
  for role in coder reviewer; do
    if [ "$role" = coder ]; then tab="$DS_PANES_CODER_TAB_ID"; pane="$DS_PANES_CODER_PANE_ID"; terminal="$DS_PANES_CODER_TERMINAL_ID"
    else tab="$DS_PANES_REVIEWER_TAB_ID"; pane="$DS_PANES_REVIEWER_PANE_ID"; terminal="$DS_PANES_REVIEWER_TERMINAL_ID"; fi
    if ds_herdr_close_viewer "$DS_PANES_WORKSPACE_ID" "$tab" "$pane" "$(ds_worker_name "$role" "$session")" "$terminal" "$DS_PANES_HERDR_SOCKET_PATH_HEX"; then
      ds_herdr_set_viewer "$role" '' '' ''
    else failed=1; fi
  done
  if [ "$failed" -eq 0 ]; then
    ds_herdr_tab_exists "$DS_PANES_WORKSPACE_ID" "$DS_PANES_LEAD_TAB_ID" "$DS_PANES_LEAD_PANE_ID" "$(ds_worker_name lead "$session")" "$DS_PANES_LEAD_TERMINAL_ID" "$DS_PANES_HERDR_SOCKET_PATH_HEX" || result="$?"
    case "$result" in
      0) ds_herdr_clear_metadata "$DS_PANES_LEAD_PANE_ID" || failed=1 ;;
      2) failed=1; ds_herdr_warn 'Lead ownership unavailable; preserving record' ;;
    esac
  fi
  if [ "$failed" -eq 0 ]; then
    rm -f "$file" || ds_herdr_warn 'could not remove ownership record'
  else
    ds_herdr_save_record "$dir" "$session" || ds_herdr_warn 'could not update retained ownership record'
  fi
}

ds_herdr_mount_viewer() {
  local root="$1" dir="$2" workspace="$3" worker="$4" role="$5" cli="$6" session="$7"
  local tab="$8" pane="$9" terminal="${10}" response command_text agent ready result=0
  if [ "$role" = coder ]; then ready="$DS_PANES_CODER_READY"; else ready="$DS_PANES_REVIEWER_READY"; fi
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
    ds_herdr_save_record "$dir" "$session" || { ds_herdr_warn 'cannot save new viewer ownership'; return 2; }
    if [ -z "$tab" ] || [ -z "$pane" ] || [ -z "$terminal" ]; then ds_herdr_warn 'incomplete tab response; retaining record'; return 2; fi
  fi
  # Pane labels are mutable presentation, not ownership. Reapply on retries.
  herdr pane rename "$pane" "$worker" >/dev/null 2>&1 || { ds_herdr_warn 'could not label viewer pane; pending viewer retained for retry'; return 2; }
  if [ "$ready" -eq 0 ]; then
    agent="$(ds_herdr_agent_name "$role" "$session")"
    printf -v command_text '%q ' "$root/bin/deltasquad-attach" "$worker" "$pane" "$role" "$cli" "$agent"
    # Commit launch intent before queueing. Later write/ack failures must never
    # cause a retry to send another command into this same interactive pane.
    ds_herdr_set_viewer "$role" "$tab" "$pane" "$terminal" 1
    if ! ds_herdr_save_record "$dir" "$session"; then
      ds_herdr_set_viewer "$role" "$tab" "$pane" "$terminal" 0
      ds_herdr_warn 'could not persist viewer launch intent'; return 2
    fi
    if ! herdr pane run "$pane" "$command_text" >/dev/null 2>&1; then
      if ds_herdr_close_viewer "$workspace" "$tab" "$pane" "$worker" "$terminal" "$DS_PANES_HERDR_SOCKET_PATH_HEX"; then ds_herdr_set_viewer "$role" '' '' ''; fi
      ds_herdr_warn "could not attach $role tab"; return 2
    fi
  fi
  herdr pane report-metadata "$pane" --source deltasquad --title "$worker" \
    --display-agent "$(ds_herdr_role_badge "$role" "$cli")" >/dev/null 2>&1 || ds_herdr_warn "could not tag $pane"
}

ds_herdr_mount_sidebar() {
  local root="$1" dir="$2" session="$3" lead_cli="$4" coder_cli="$5" reviewer_cli="$6"
  local workspace="$HERDR_WORKSPACE_ID" lead_pane="$HERDR_PANE_ID" lead_tab="${HERDR_TAB_ID:-}"
  local file label lead_info lead_terminal socket
  socket="$(ds_herdr_socket_hex)" || { ds_herdr_warn 'socket identity unavailable'; return 1; }
  file="$(ds_herdr_record_path "$dir" "$session")" || return 1
  lead_info="$(herdr pane get "$lead_pane" 2>/dev/null)" || { ds_herdr_warn 'Lead terminal identity unavailable'; return 1; }
  lead_terminal="$(printf '%s' "$lead_info" | ds_json_extract_field terminal_id | sed -n '1p')" || lead_terminal=''
  ds_herdr_valid_id "$lead_terminal" || { ds_herdr_warn 'Lead terminal identity unavailable'; return 1; }
  if ! ds_herdr_valid_id "$lead_tab"; then
    lead_tab="$(printf '%s' "$lead_info" | ds_json_extract_field tab_id | sed -n '1p')" || lead_tab=''
  fi
  ds_herdr_valid_id "$lead_tab" || { ds_herdr_warn 'current Lead tab unavailable'; return 1; }
  if [ -e "$file" ] || [ -L "$file" ]; then
    if ! ds_herdr_load_record "$dir" "$session" || [ "$DS_PANES_WORKSPACE_ID" != "$workspace" ] ||
      [ "$DS_PANES_LEAD_PANE_ID" != "$lead_pane" ] || [ "$DS_PANES_LEAD_TERMINAL_ID" != "$lead_terminal" ]; then
      ds_herdr_warn 'private ownership record does not match caller; preserved'; return 1
    fi
  else
    DS_PANES_WORKSPACE_ID="$workspace" DS_PANES_LEAD_TAB_ID="$lead_tab" DS_PANES_LEAD_PANE_ID="$lead_pane"
    DS_PANES_HERDR_SOCKET_PATH_HEX="$socket" DS_PANES_LEAD_TERMINAL_ID="$lead_terminal"
    DS_PANES_CODER_TERMINAL_ID='' DS_PANES_REVIEWER_TERMINAL_ID='' DS_PANES_CODER_READY=0 DS_PANES_REVIEWER_READY=0
    DS_PANES_CODER_TAB_ID='' DS_PANES_CODER_PANE_ID='' DS_PANES_REVIEWER_TAB_ID='' DS_PANES_REVIEWER_PANE_ID=''
  fi
  label="$(ds_worker_name lead "$session")"
  herdr tab rename "$lead_tab" "$label" >/dev/null 2>&1 || ds_herdr_warn 'could not label Lead tab'
  herdr pane rename "$lead_pane" "$label" >/dev/null 2>&1 || ds_herdr_warn 'could not label Lead pane'
  herdr pane report-metadata "$lead_pane" --source deltasquad --title "$label" \
    --display-agent "$(ds_herdr_role_badge lead "$lead_cli")" >/dev/null 2>&1 || ds_herdr_warn 'could not tag Lead pane'
  ds_herdr_save_record "$dir" "$session" || { ds_herdr_warn 'could not save private ownership'; return 1; }
  ds_herdr_mount_viewer "$root" "$dir" "$workspace" "$(ds_worker_name coder "$session")" coder "$coder_cli" "$session" "$DS_PANES_CODER_TAB_ID" "$DS_PANES_CODER_PANE_ID" "$DS_PANES_CODER_TERMINAL_ID" || true
  ds_herdr_mount_viewer "$root" "$dir" "$workspace" "$(ds_worker_name reviewer "$session")" reviewer "$reviewer_cli" "$session" "$DS_PANES_REVIEWER_TAB_ID" "$DS_PANES_REVIEWER_PANE_ID" "$DS_PANES_REVIEWER_TERMINAL_ID" || true
  ds_herdr_save_record "$dir" "$session" || { ds_herdr_warn 'could not update private ownership'; return 1; }
  (
    local attempt
    for attempt in 1 2 3 4 5 6; do
      [ -f "$file" ] && kill -0 "$$" 2>/dev/null || exit 0
      herdr agent rename "$lead_pane" "$(ds_herdr_agent_name lead "$session")" >/dev/null 2>&1 && exit 0
      if [ "$attempt" -lt 6 ]; then sleep 1; fi
    done
  ) </dev/null >/dev/null 2>&1 &
}

# Build argv separately so the event reader can own/reap the native herdr PID.
ds_herdr_report_args() {
  DS_HERDR_REPORT_CMD=(pane report-agent "$1" --source deltasquad --agent "$2" --state "$(ds_herdr_map_hc_state "$3")")
  case "$3" in done|error) DS_HERDR_REPORT_CMD+=(--message "hc: $3") ;; esac
}

ds_herdr_report_state() {
  ds_herdr_report_args "$1" "$2" "$3"
  herdr "${DS_HERDR_REPORT_CMD[@]}" >/dev/null 2>&1 || ds_herdr_warn "could not report state on $1"
}
