# DeltaSquad shared shell library (macOS Bash 3.2+ and Linux GNU Bash compatible)
# shellcheck shell=bash
DS_LIB_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ds_active_config_path() {
  echo "$HOME/.config/deltasquad/active.env"
}

ds_load_active_config() {
  local root_dir="$1" active_file role setting key value
  # Load defaults first so partial machine configuration also has a fallback.
  # shellcheck source=/dev/null
  source "$root_dir/deltasquad.env"
  active_file="$(ds_active_config_path)"
  if [ -f "$active_file" ]; then
    # shellcheck source=/dev/null
    source "$active_file"
  fi
  for role in LEAD BUILDER AUDITOR; do
    for setting in CLI MODEL; do
      key="DELTASQUAD_${role}_${setting}"
      if [ "${!key+x}" = x ]; then
        value="${!key}"
        printf -v "${role}_${setting}" '%s' "$value"
      fi
    done
  done
}

ds_canonical_dir() { (cd -P "$1" && pwd); }

# stdin is hashed without evaluating or normalizing the input.
ds_sha256_hex() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    echo 'SHA-256 utility required (shasum or sha256sum)' >&2; return 1
  fi
}

ds_workspace_id() {
  local canonical digest
  canonical="$(ds_canonical_dir "$1")" || return 1
  digest="$(printf '%s' "$canonical" | ds_sha256_hex)" || return 1
  printf '%.6s\n' "$digest"
}

ds_worker_name() {
  case "$1" in lead|builder|auditor) ;; *) return 1 ;; esac
  [ "${#2}" -eq 6 ] || return 1
  case "$2" in *[!0-9a-f]*) return 1 ;; esac
  printf '%s-%s\n' "$1" "$2"
}

# Worker records are inert data and must belong to this canonical workspace.
ds_resolve_workers() {
  local dir="$1" key value seen='|' saved_builder='' saved_auditor=''
  DS_WORKSPACE_ID="$(ds_workspace_id "$dir")" || return 1
  BUILDER_WORKER="$(ds_worker_name builder "$DS_WORKSPACE_ID")"
  AUDITOR_WORKER="$(ds_worker_name auditor "$DS_WORKSPACE_ID")"
  [ ! -L "$dir/.workflow/.workers" ] || { echo 'Invalid worker metadata symlink' >&2; return 1; }
  if [ -e "$dir/.workflow/.workers" ]; then
    [ -f "$dir/.workflow/.workers" ] || return 1
    while IFS='=' read -r key value || [ -n "$key$value" ]; do
      case "$seen" in *"|$key|"*) echo 'Duplicate worker metadata' >&2; return 1 ;; esac
      seen="$seen$key|"
      case "$key" in
        BUILDER_WORKER) saved_builder="$value" ;;
        AUDITOR_WORKER) saved_auditor="$value" ;;
        *) echo 'Invalid worker metadata' >&2; return 1 ;;
      esac
    done < "$dir/.workflow/.workers"
    if [ "$saved_builder" != "$BUILDER_WORKER" ] || [ "$saved_auditor" != "$AUDITOR_WORKER" ]; then
      echo 'Worker metadata does not match canonical workspace' >&2; return 1
    fi
  fi
}

ds_parse_workspace_args() {
  PROJECT_DIR=''
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h|--help) printf 'Usage: dsq %s [dir]\n' "${0##*deltasquad-}"; exit 0 ;;
      -*) echo "Unknown option: $1" >&2; return 1 ;;
      *)
        [ -z "$PROJECT_DIR" ] || { echo 'Only one project directory is allowed' >&2; return 1; }
        PROJECT_DIR="$1"; shift ;;
    esac
  done
  PROJECT_DIR="$(ds_canonical_dir "${PROJECT_DIR:-.}")" || return 1
  ds_run_root_safe "$PROJECT_DIR"
}

ds_parse_worker_args() {
  ds_parse_workspace_args "$@" && ds_resolve_workers "$PROJECT_DIR"
}

ds_role_contract_path() {
  case "$1" in lead|builder|auditor) ;; *) echo "Unknown role: $1" >&2; return 1 ;; esac
  printf '%s/.config/deltasquad/roles/%s.md\n' "$HOME" "$1"
}

ds_role_instructions() {
  local role="$1" path builder auditor
  builder="${2:-builder-$(ds_workspace_id .)}"
  auditor="${3:-auditor-$(ds_workspace_id .)}"
  path="$(ds_role_contract_path "$role")" || return 1
  printf 'You are DeltaSquad %s. Immediately read and obey the role contract at "%s". Active workers: BUILDER_WORKER=%s AUDITOR_WORKER=%s; read .workflow/.workers and .workflow/current/. ' \
    "$role" "$path" "$builder" "$auditor"
  case "$role" in
    lead) printf 'Run Stage 0 now: hc get on both active workers, then hc read on startup or blocked to inspect trust dialogs; no polling loops. Never edit source or tests; orchestrate via hc. Enforce explicit human Gates 1/2/3 and the three-round review limit. If Round 3 still has Blocker/Major issues, STOP automatic fixes and deliver a structured Design & Root-Cause Retrospective checking .workflow/current/02-design.md for design flaws, .workflow/current/01-requirements.md for requirement gaps, and Builder/Auditor trade-offs; present evidence, options, and a recommendation to the user before any further work.\n' ;;
    builder) printf 'Implement only the approved .workflow/current/02-design.md; obey repository guidance and conventions, preserve non-git baselines, execute the Mandatory Test Matrix without mocking core logic, and report exact verification results.\n' ;;
    auditor) printf 'Strictly read-only: never modify any files, including review artifacts. Audit code, architecture/domain boundaries, and test quality against the Mandatory Test Matrix; output the structured report for Lead to save.\n' ;;
  esac
}

ds_lead_bootstrap_prompt() { ds_role_instructions lead "${1:-}" "${2:-}"; }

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
      \\) out="$out\\\\" ;;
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
          \\)
            i=$((i + 1))
            if [ "$i" -ge "${#input}" ]; then DS_SPLIT_OUT=(); echo 'Trailing backslash in command' >&2; return 1; fi
            next="${input:$i:1}"
            case "$next" in
              '"'|\\|'$'|'`') token="$token$next" ;;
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
          \\)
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

# Setup/uninstall must never traverse a directory redirect into provider state.
ds_check_owned_parents() {
  local path
  for path in "$HOME/.config" "$HOME/.config/deltasquad" "$HOME/.local" "$HOME/.local/bin"; do
    [ ! -L "$path" ] || { echo "✗ Refusing redirected directory: $path" >&2; return 1; }
  done
}

# Safely write KEY=VALUE lines using shell quoting
ds_write_env_file() {
  local dst="$1"
  local header="$2"
  local lead_cli="$3"
  local lead_model="$4"
  local builder_cli="$5"
  local builder_model="$6"
  local auditor_cli="$7"
  local auditor_model="$8"
  mkdir -p "$(dirname "$dst")"
  {
    printf '%s\n' "$header"
    printf 'LEAD_CLI=%q\n' "$lead_cli"
    printf 'LEAD_MODEL=%q\n' "$lead_model"
    printf 'BUILDER_CLI=%q\n' "$builder_cli"
    printf 'BUILDER_MODEL=%q\n' "$builder_model"
    printf 'AUDITOR_CLI=%q\n' "$auditor_cli"
    printf 'AUDITOR_MODEL=%q\n' "$auditor_model"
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
  local quiet="${2:-0}" result
  if ds_hc_exists "$name"; then
    echo "✓ Stopping worker [$name]"
    hc kill "$name" >/dev/null 2>&1 || {
      result=$?; echo "Could not kill worker [$name]" >&2; return "$result";
    }
    hc rm "$name" >/dev/null 2>&1 || {
      result=$?; echo "Could not remove worker [$name]" >&2; return "$result";
    }
    if ds_hc_exists "$name"; then
      echo "Removal verification failed for worker [$name]" >&2; return 1
    fi
  elif [ "$quiet" -eq 0 ]; then
    echo "! Worker [$name] is not running."
  fi
  return 0
}

# Focused modules share these helpers; callers source only common.sh.
# shellcheck source=lib/adapter.sh
source "$DS_LIB_DIR/adapter.sh"
# shellcheck source=lib/run.sh
source "$DS_LIB_DIR/run.sh"
# shellcheck source=lib/herdr-ui.sh
source "$DS_LIB_DIR/herdr-ui.sh"

# Always restore terminal cursor if interactive selector exits early
restore_cursor() {
  if [ -t 1 ]; then
    printf '\033[?25h'
  fi
}


# Pure-Bash arrow-key selector (compatible with macOS Bash 3.2 & Linux GNU Bash)
# Usage: ds_select_option "<title>" "<opt1>" "<opt2>" ...
# Sets global SELECTED_IDX (0-based)
ds_select_option() {
  [ -t 0 ] && [ -t 1 ] && [ "$#" -ge 2 ] || return 1
  local selected
  selected="$(ds_select_option_ui "$@")" || return 1
  SELECTED_IDX="$selected"
}

ds_select_option_ui() (
  trap 'restore_cursor >&2' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  local title="$1"
  shift
  local options=("$@")
  local count="${#options[@]}"
  local idx=0
  local i key k2 k3

  echo "$title" >&2
  echo "   (Use ↑/↓ or j/k to move, Enter to confirm)" >&2
  printf '\033[?25l' >&2

  draw_menu() {
    for ((i = 0; i < count; i++)); do
      if [ "$i" -eq "$idx" ]; then
        printf '   \033[1;36m❯ %s\033[0m\033[K\n' "${options[$i]}"
      else
        printf '     %s\033[K\n' "${options[$i]}"
      fi
    done
  }

  draw_menu >&2

  while true; do
    IFS= read -rsn1 key || break
    if [ "$key" = "" ]; then
      break
    elif [ "$key" = $'\x1b' ]; then
      IFS= read -rsn1 -t 1 k2 || true
      if [ "$k2" = "[" ]; then
        IFS= read -rsn1 -t 1 k3 || true
        case "$k3" in
          A) idx=$(( (idx - 1 + count) % count )) ;;
          B) idx=$(( (idx + 1) % count )) ;;
        esac
      fi
    elif [ "$key" = "k" ] || [ "$key" = "K" ]; then
      idx=$(( (idx - 1 + count) % count ))
    elif [ "$key" = "j" ] || [ "$key" = "J" ]; then
      idx=$(( (idx + 1) % count ))
    elif [[ "$key" =~ ^[1-9]$ ]] && [ "$key" -le "$count" ]; then
      idx=$((key - 1))
    fi
    printf '\033[%dA' "$count" >&2
    draw_menu >&2
  done

  echo "" >&2
  printf '%s\n' "$idx"
)
