# Task archives are independent of workspace-scoped worker identity.
# shellcheck shell=bash

ds_validate_run_id() {
  case "$1" in ''|last|*[!a-zA-Z0-9_-]*) echo "Invalid run ID: '$1'" >&2; return 1 ;; esac
}

ds_run_root_safe() {
  [ ! -L "$1/.workflow" ] && [ ! -L "$1/.workflow/runs" ] || {
    echo 'Workflow/archive directory must not be a symlink' >&2; return 1;
  }
}

ds_current_run_id() {
  local target id
  ds_run_root_safe "$1" || return 1
  if [ ! -e "$1/.workflow/current" ] && [ ! -L "$1/.workflow/current" ]; then return 0; fi
  [ -L "$1/.workflow/current" ] || { echo '.workflow/current must be a relative run symlink' >&2; return 1; }
  target="$(readlink "$1/.workflow/current")" || return 1
  case "$target" in runs/*) id="${target#runs/}" ;; *) echo 'Invalid current run symlink' >&2; return 1 ;; esac
  ds_validate_run_id "$id" && [ -d "$1/.workflow/runs/$id" ] && [ ! -L "$1/.workflow/runs/$id" ] || return 1
  printf '%s\n' "$id"
}

ds_generate_run_id() {
  local id suffix
  ds_run_root_safe "$1" || return 1
  while :; do
    suffix="$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')" || return 1
    id="$(date '+%y%m%d-%H%M')-$suffix"
    if [ ! -e "$1/.workflow/runs/$id" ] && [ ! -L "$1/.workflow/runs/$id" ]; then printf '%s\n' "$id"; return 0; fi
  done
}

# Every archive mutation shares this mkdir lock. Callbacks execute in a
# subshell so EXIT/signal cleanup never replaces the caller's traps.
ds_release_run_lock() {
  local lock="$1" owner="$2" swap="$3" intent="${4:-}"
  if [ -n "$swap" ]; then
    rm -f "$swap/current"
    rmdir "$swap" 2>/dev/null || true
  fi
  if [ -n "$owner" ] && [ -f "$owner" ]; then
    rm -f "$owner"
    rmdir "$lock" 2>/dev/null || true
  fi
  if [ -n "$intent" ]; then rm -f "$intent"; fi
}

# Acquisition intent is published before mkdir, closing the otherwise invisible
# live-acquirer window. PID metadata is read from filenames, never executed.
# 0: a live acquirer; 1: none; 2: invalid/unremovable intent (fail closed).
ds_run_acquirers_live() {
  local workflow="$1" entry base live=0
  for entry in "$workflow"/.run-acquire.*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base="${entry##*/}"; base="${base#.run-acquire.}"; base="${base%%.*}"
    case "$base" in ''|0|*[!0-9]*) echo 'Invalid run acquisition intent; preserved' >&2; return 2 ;; esac
    if [ ! -f "$entry" ] || [ -L "$entry" ] || [ ! -O "$entry" ]; then
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      echo 'Invalid run acquisition intent file; preserved' >&2; return 2
    fi
    if kill -0 "$base" 2>/dev/null; then live=1; else rm -f "$entry" || return 2; fi
  done
  [ "$live" -eq 1 ]
}

# Inspect/reap only unique dead-owner files; malformed contents are preserved.
ds_run_reap_owners() {
  local lock="$1" entry base
  DS_RUN_REAP_STALE=0; DS_RUN_REAP_SEEN=0
  for entry in "$lock"/* "$lock"/.[!.]* "$lock"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    DS_RUN_REAP_SEEN=1
    base="${entry##*/}"
    case "$base" in
      swap.owner.*.*)
        if [ ! -d "$entry" ] || [ -L "$entry" ]; then
          [ -e "$entry" ] || [ -L "$entry" ] || continue
          echo 'Invalid run lock swap; preserved' >&2; return 1
        fi
        continue ;;
      owner.*.*) ;;
      *) echo 'Invalid run lock contents; preserved' >&2; return 1 ;;
    esac
    base="${base#owner.}"; base="${base%%.*}"
    case "$base" in ''|0|*[!0-9]*) echo 'Invalid run lock owner; preserved' >&2; return 1 ;; esac
    if [ ! -f "$entry" ] || [ -L "$entry" ]; then
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      echo 'Invalid run lock owner file; preserved' >&2; return 1
    fi
    if ! kill -0 "$base" 2>/dev/null; then
      # Remove only this unique owner's file. A competing stale reaper
      # cannot unlink a new holder's differently named ownership file.
      if [ -d "$lock/swap.${entry##*/}" ] && [ ! -L "$lock/swap.${entry##*/}" ]; then
        rm -f "$lock/swap.${entry##*/}/current" || return 1
        rmdir "$lock/swap.${entry##*/}" 2>/dev/null || {
          echo 'Stale run lock has unexpected swap contents; preserved' >&2; return 1;
        }
      fi
      rm -f "$entry" || return 1
      DS_RUN_REAP_STALE=1
    fi
  done
}

ds_with_run_lock() (
  local dir="$1" lock owner='' pid stale seen entries_live empty_passes=0 attempts=0 owners=()
  # These trap values are subshell globals: Bash 3.2 unwinds local variables
  # before running EXIT traps after an errexit inside a function.
  DS_RUN_SWAP_DIR='' DS_RUN_LOCK_OWNER='' DS_RUN_LOCK_DIR='' DS_RUN_ACQUIRE_FILE=''
  shift
  ds_run_root_safe "$dir" || return 1
  mkdir -p "$dir/.workflow" || return 1
  lock="$dir/.workflow/.run-lock"
  DS_RUN_LOCK_DIR="$lock"
  trap 'ds_release_run_lock "$DS_RUN_LOCK_DIR" "$DS_RUN_LOCK_OWNER" "$DS_RUN_SWAP_DIR" "$DS_RUN_ACQUIRE_FILE"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  # $$ remains the parent PID in Bash 3.2 subshells. An execed child reports
  # this actual lock holder's PID, so SIGKILL recovery cannot evict live work.
  IFS= read -r pid < <(exec /bin/sh -c 'printf "%s\n" "$PPID"') || return 1
  while :; do
    attempts=$((attempts + 1))
    if [ "$attempts" -gt 30 ]; then echo 'Timed out waiting for run lock; active/unknown lock preserved' >&2; return 1; fi
    DS_RUN_ACQUIRE_FILE="$(mktemp "$dir/.workflow/.run-acquire.$pid.XXXXXX")" || return 1
    if (umask 077; mkdir "$lock") 2>/dev/null; then
      if ! owner="$(mktemp "$lock/owner.$pid.XXXXXX" 2>/dev/null)"; then
        # An empty-directory reaper may have won just before publication.
        # Retry acquisition; no callback may run without a published owner.
        rmdir "$lock" 2>/dev/null || true
        rm -f "$DS_RUN_ACQUIRE_FILE" || return 1
        DS_RUN_ACQUIRE_FILE=''
        continue
      fi
      DS_RUN_LOCK_OWNER="$owner"
      # A stale reaper may have removed a just-created empty lock directory.
      # Before entering the critical section require our unique owner file to
      # be the sole owner in the directory, even if the directory was replaced.
      owners=("$lock"/owner.*)
      if [ "${#owners[@]}" -ne 1 ] || [ "${owners[0]}" != "$owner" ]; then
        ds_release_run_lock "$lock" "$owner" '' "$DS_RUN_ACQUIRE_FILE"
        DS_RUN_LOCK_OWNER='' DS_RUN_ACQUIRE_FILE=''
        owner=''
        continue
      fi
      rm -f "$DS_RUN_ACQUIRE_FILE" || return 1
      DS_RUN_ACQUIRE_FILE=''
      break
    fi
    rm -f "$DS_RUN_ACQUIRE_FILE" || return 1
    DS_RUN_ACQUIRE_FILE=''
    if [ ! -e "$lock" ] && [ ! -L "$lock" ]; then continue; fi
    [ -d "$lock" ] && [ ! -L "$lock" ] && [ -O "$lock" ] || {
      echo 'Invalid run lock; preserved' >&2; return 1;
    }
    ds_run_reap_owners "$lock" || return 1
    stale="$DS_RUN_REAP_STALE"; seen="$DS_RUN_REAP_SEEN"
    if [ "$seen" -eq 0 ]; then
      empty_passes=$((empty_passes + 1))
      if [ "$empty_passes" -ge 3 ]; then
        # Two one-second grace waits allow normal owner publication. A live
        # pre-mkdir intent protects even a paused acquirer beyond that grace.
        entries_live=0
        ds_run_acquirers_live "$dir/.workflow" || entries_live=$?
        case "$entries_live" in
          0) ;;
          1) rmdir "$lock" 2>/dev/null || true ;;
          *) return 1 ;;
        esac
      fi
    else
      empty_passes=0
    fi
    if [ "$stale" -eq 1 ]; then rmdir "$lock" 2>/dev/null || true; fi
    if [ "$stale" -eq 0 ]; then sleep 1; fi
  done
  "$@"
)

ds_activate_run() {
  ds_with_run_lock "$1" ds_activate_run_locked "$@"
}

# Internal callback: its caller owns the shared activation/GC lock.
ds_prepare_run_locked() {
  local dir="$1" id="$2" mode="$3" builder="$4" auditor="$5" create="$6" must_create="${7:-0}" run temporary
  [ -n "${DS_RUN_LOCK_OWNER:-}" ] && [ -f "$DS_RUN_LOCK_OWNER" ] || return 1
  ds_run_root_safe "$dir" && ds_validate_run_id "$id" || return 1
  ds_current_run_id "$dir" > /dev/null || return 1
  run="$dir/.workflow/runs/$id"
  [ ! -L "$run" ] || { echo 'Symlinked runs are not supported' >&2; return 1; }
  if [ "$must_create" -eq 1 ] && [ -e "$run" ]; then
    echo "Run already exists: $id" >&2; return 1
  fi
  if [ ! -d "$run" ]; then
    [ "$create" -eq 1 ] || { echo "Run not found: $id" >&2; return 1; }
    mkdir -p "$dir/.workflow/runs" && mkdir "$run" || return 1
  fi
  [ ! -L "$run/meta.json" ] || return 1
  if [ ! -f "$run/meta.json" ]; then
    temporary="$(mktemp "$run/.meta.XXXXXX")" || return 1
    # Both write and move failures require cleanup.
    # shellcheck disable=SC2015
    printf '{"run_id":"%s","created_at":"%s","workspace_mode":"%s","git_branch":"%s","builder_worker":"%s","auditor_worker":"%s"}\n' \
      "$(ds_json_escape "$id")" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$(ds_json_escape "$mode")" \
      "$(ds_json_escape "$(git -C "$dir" symbolic-ref --quiet --short HEAD 2>/dev/null || true)")" \
      "$(ds_json_escape "$builder")" "$(ds_json_escape "$auditor")" > "$temporary" &&
      mv -f "$temporary" "$run/meta.json" || { rm -f "$temporary"; return 1; }
  fi
  if [ "$mode" = non-git ]; then mkdir -p "$run/baseline" || return 1; fi
}

# Remove only files prepared in a newly-created archive; never recurse through
# unexpected contents or links when a launch fails before activation.
ds_discard_created_run_locked() {
  local dir="$1" id="$2" run
  ds_validate_run_id "$id" && ds_run_root_safe "$dir" || return 1
  [ -n "${DS_RUN_LOCK_OWNER:-}" ] && [ -f "$DS_RUN_LOCK_OWNER" ] || return 1
  [ "$(ds_current_run_id "$dir")" != "$id" ] || return 1
  run="$dir/.workflow/runs/$id"
  [ -d "$run" ] && [ ! -L "$run" ] || return 0
  rm -f "$run/meta.json" "$run/timeline.tsv" || return 1
  if [ -d "$run/baseline" ] && [ ! -L "$run/baseline" ]; then rmdir "$run/baseline" || return 1; fi
  rmdir "$run"
}

ds_activate_run_locked() {
  local dir="$1" id="$2"
  ds_prepare_run_locked "$@" || return 1
  # Build a sibling-filesystem symlink and rename over current without
  # dereferencing the previous directory link. Readers see old or new, never
  # an unlink/create gap. The outer lock trap also cleans a failed swap.
  DS_RUN_SWAP_DIR="$dir/.workflow/.run-lock/swap.${DS_RUN_LOCK_OWNER##*/}"
  mkdir -m 700 "$DS_RUN_SWAP_DIR" || return 1
  ln -s "runs/$id" "$DS_RUN_SWAP_DIR/current" || return 1
  case "$(uname -s)" in
    Darwin|*BSD) mv -fh "$DS_RUN_SWAP_DIR/current" "$dir/.workflow/current" || return 1 ;;
    Linux) mv -fT "$DS_RUN_SWAP_DIR/current" "$dir/.workflow/current" || return 1 ;;
    *) echo 'Unsupported platform for atomic run activation' >&2; return 1 ;;
  esac
  rmdir "$DS_RUN_SWAP_DIR" || return 1
  DS_RUN_SWAP_DIR=''
}

# Metadata is parsed as JSON data. Invalid timestamps sort below valid runs.
ds_run_created_at() {
  local file="$1/meta.json"
  [ -f "$file" ] && [ ! -L "$file" ] || return 0
  LC_ALL=C awk -v mode=run_timestamp -f "$DS_LIB_DIR/json.awk" "$file" 2>/dev/null || true
}

ds_list_runs() {
  local dir="$1" path id stamp
  ds_run_root_safe "$dir" || return 1
  for path in "$dir/.workflow/runs/"*; do
    [ -d "$path" ] && [ ! -L "$path" ] || continue
    id="${path##*/}"
    ds_validate_run_id "$id" 2>/dev/null || continue
    stamp="$(ds_run_created_at "$path")"
    printf '%s\t%s\n' "$stamp" "$id"
  done | LC_ALL=C sort -t $'\t' -k1,1r -k2,2r | cut -f2
}

ds_run_title() {
  [ -f "$1/01-requirements.md" ] || return 0
  awk '
    /^##[[:space:]]+1[.)]?[[:space:]]+/ { goal=1; next }
    goal && /^[[:space:]]*$/ { next }
    goal && !/^#/ { gsub(/[[:cntrl:]]/, " "); sub(/^[[:space:]]+/, ""); print substr($0,1,120); exit }
    !heading && /^#[[:space:]]+/ { heading=$0; sub(/^#[[:space:]]+/, "", heading) }
    END { if(!goal) print substr(heading,1,120) }
  ' "$1/01-requirements.md"
}

ds_review_verdict() {
  if [ ! -f "$1/03-review.md" ]; then echo UNKNOWN; return; fi
  awk '
    BEGIN { verdict="UNKNOWN" }
    /^##[[:space:]]+Round[[:space:]]+[0-9]+/ { verdict="UNKNOWN"; active=0 }
    /^###[[:space:]]+Verdict[[:space:]]*$/ { active=1; next }
    /^#/ { active=0 }
    active { line=$0; gsub(/[`*[:space:]]/, "", line); if(line=="APPROVE" || line=="REQUEST_CHANGES") verdict=line }
    END { print verdict }
  ' "$1/03-review.md"
}

ds_run_summary() {
  local stage=0 artifact
  for artifact in 01-requirements.md 02-design.md 03-review.md; do
    if [ -s "$1/$artifact" ]; then stage=$((stage + 1)); fi
  done
  printf 'artifacts=%s/3 verdict=%s' "$stage" "$(ds_review_verdict "$1")"
}

ds_print_runs() {
  local dir="$1" current id marker
  current="$(ds_current_run_id "$dir")" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    marker=' '; [ "$id" != "$current" ] || marker='*'
    printf '%s %s  %s  %s total=%s  %s\n' "$marker" "$id" "$(ds_run_created_at "$dir/.workflow/runs/$id")" \
      "$(ds_run_summary "$dir/.workflow/runs/$id")" "$(ds_run_total_duration "$dir/.workflow/runs/$id")" "$(ds_run_title "$dir/.workflow/runs/$id")"
  done < <(ds_list_runs "$dir")
}

ds_resolve_run_target() {
  local dir="$1" target="$2" current id matches=() options=()
  ds_run_root_safe "$dir" || return 1
  current="$(ds_current_run_id "$dir")" || return 1
  if [ -z "$target" ]; then
    [ -t 0 ] && [ -t 2 ] || { echo 'Non-TTY resume needs a target: use dsq runs, then --resume last or --resume <id>' >&2; return 1; }
    while IFS= read -r id; do
      [ -n "$id" ] || continue
      matches+=("$id")
      options+=("$id  $(ds_run_created_at "$dir/.workflow/runs/$id")  $(ds_run_summary "$dir/.workflow/runs/$id")  $(ds_run_title "$dir/.workflow/runs/$id")")
    done < <(ds_list_runs "$dir")
    [ "${#matches[@]}" -gt 0 ] || { echo 'No archived runs' >&2; return 1; }
    ds_select_option 'Resume a task' "${options[@]}" >&2 || return 1
    printf '%s\n' "${matches[$SELECTED_IDX]}"; return
  fi
  if [ "$target" = last ]; then
    while IFS= read -r id; do
      if [ -n "$id" ] && [ "$id" != "$current" ]; then printf '%s\n' "$id"; return; fi
    done < <(ds_list_runs "$dir")
    echo 'No historical run other than current' >&2; return 1
  fi
  ds_validate_run_id "$target" || return 1
  if [ -d "$dir/.workflow/runs/$target" ] && [ ! -L "$dir/.workflow/runs/$target" ]; then printf '%s\n' "$target"; return; fi
  while IFS= read -r id; do
    case "$id" in "$target"*) matches+=("$id") ;; esac
  done < <(ds_list_runs "$dir")
  case "${#matches[@]}" in
    1) printf '%s\n' "${matches[0]}" ;;
    0) echo "Run not found: $target" >&2; return 1 ;;
    *) printf 'Ambiguous run prefix %s; candidates:\n' "$target" >&2; printf '  %s\n' "${matches[@]}" >&2; return 1 ;;
  esac
}

ds_gc_candidates() {
  local dir="$1" keep="$2" current id count=0
  current="$(ds_current_run_id "$dir")" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    count=$((count + 1))
    if [ "$count" -gt "$keep" ] && [ "$id" != "$current" ]; then printf '%s\n' "$id"; fi
  done < <(ds_list_runs "$dir")
}

# Append under the same lock as activation so marks cannot cross task switches.
ds_mark_stage() {
  local dir="$1" stage="$2" action="$3" note="${4:-}"
  [[ "$stage" =~ ^[a-z0-9_-]{1,24}$ ]] || { echo 'Invalid stage' >&2; return 1; }
  case "$action" in start|done) ;; *) echo 'Invalid action: use start or done' >&2; return 1 ;; esac
  [ -n "$(ds_current_run_id "$dir")" ] || { echo 'No active run' >&2; return 1; }
  note="$(printf '%s' "$note" | LC_ALL=C tr '[:cntrl:]' ' ' | LC_ALL=C sed 's/  */ /g' | cut -c 1-120)"
  ds_with_run_lock "$dir" ds_append_stage_locked "$dir" "$stage" "$action" "$note"
}

ds_append_stage_locked() {
  local dir="$1" id
  id="$(ds_current_run_id "$dir")" || return 1
  [ -n "$id" ] || { echo 'No active run' >&2; return 1; }
  ds_append_run_stage_locked "$dir" "$id" "$2" "$3" "$4"
}

# Shared path/type validation for preflight and commit. All callers own the
# lifecycle lock; metadata and timeline paths are never evaluated as shell code.
ds_run_timeline_path_locked() {
  local dir="$1" id="$2" file
  [ -n "${DS_RUN_LOCK_OWNER:-}" ] && [ -f "$DS_RUN_LOCK_OWNER" ] || return 1
  ds_run_root_safe "$dir" && ds_validate_run_id "$id" || return 1
  [ -d "$dir/.workflow/runs/$id" ] && [ ! -L "$dir/.workflow/runs/$id" ] || return 1
  file="$dir/.workflow/runs/$id/timeline.tsv"
  if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
    echo 'Timeline must be a regular file, never a symlink' >&2; return 1
  fi
  printf '%s\n' "$file"
}

# Check the real write permission before stopping workers, without recording an
# event or creating a missing timeline. A temporary sibling probes creation.
ds_preflight_run_timeline_locked() {
  local file probe
  file="$(ds_run_timeline_path_locked "$1" "$2")" || return 1
  if [ -e "$file" ]; then
    [ -w "$file" ] || { echo 'Timeline is not writable' >&2; return 1; }
    : >> "$file"
  else
    probe="$(mktemp "${file%/*}/.timeline-check.XXXXXX")" || return 1
    rm -f "$probe"
  fi
}

# Append only at the commit boundary after worker teardown has succeeded.
ds_append_run_stage_locked() {
  local stage="$3" action="$4" note="$5" file stamp
  file="$(ds_run_timeline_path_locked "$1" "$2")" || return 1
  stamp="$(date -u '+%s %Y-%m-%dT%H:%M:%SZ')" || return 1
  printf '%s\t%s\t%s\t%s\t%s\n' "${stamp%% *}" "${stamp#* }" "$stage" "$action" "$note" >> "$file"
}

# POSIX AWK: ignore incomplete, malformed or backwards events. A repeated
# start preserves the first open boundary; each done closes it exactly once.
ds_run_timing() {
  local file="$1/timeline.tsv" output="$2"
  if [ ! -f "$file" ] || [ -L "$file" ]; then printf '0s\n'; return; fi
  LC_ALL=C awk -F '\t' -v output="$output" '
    function duration(s) {
      if(s<60) return sprintf("%ds",s)
      if(s<3600) return sprintf("%dm%02ds",int(s/60),s%60)
      return sprintf("%dh%02dm",int(s/3600),int(s%3600/60))
    }
    NF==5 && $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z$/ &&
      $3 ~ /^[a-z0-9_-]+$/ && length($3)<=24 && ($4=="start" || $4=="done" || ($3=="run" && $4=="resume")) {
      t=$1+0; stage=$3
      if(!events || t<first) first=t
      if(!events || t>last) last=t
      events++
      if($4=="start" && !(stage in opened)) opened[stage]=t
      if($4=="done" && (stage in opened) && t>=opened[stage]) {
        if(!(stage in totals)) order[++count]=stage
        totals[stage]+=t-opened[stage]; delete opened[stage]
      }
    }
    END {
      if(output=="stages") {
        for(i=1;i<=count;i++) printf "%s=%s ",order[i],duration(totals[order[i]])
        printf "total="
      }
      print duration(events ? last-first : 0)
    }
  ' "$file"
}

ds_run_timing_summary() { ds_run_timing "$1" stages; }
ds_run_total_duration() { ds_run_timing "$1" total; }
