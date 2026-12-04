#!/usr/bin/env bash
set -euo pipefail

# Bootstrap symlink resolution before sourcing lib/common.sh
_src="${BASH_SOURCE[0]}"
while [ -L "$_src" ]; do
  _dir="$(cd -P "$(dirname "$_src")" && pwd)"
  _src="$(readlink "$_src")"
  [[ "$_src" != /* ]] && _src="$_dir/$_src"
done
BIN_DIR="$(cd -P "$(dirname "$_src")" && pwd)"
ROOT_DIR="$(cd -P "$BIN_DIR/.." && pwd)"
# shellcheck source=/dev/null
source "$ROOT_DIR/lib/common.sh"

if [ "${1:-}" = --help ] || [ "${1:-}" = -h ]; then
  echo 'Usage: herdr-attach.sh <worker> <pane_id> <role> <cli> <agent_name>'
  exit 0
fi
if [ "$#" -ne 5 ] || [ -z "$1" ] || ! ds_herdr_valid_id "$2"; then
  echo 'Expected worker, pane ID, role, CLI, and agent name' >&2
  exit 1
fi
WORKER="$1" PANE="$2" ROLE="$3" CLI="$4" AGENT_NAME="$5"
case "$ROLE" in builder|auditor) ;; *) echo 'Viewer role must be builder or auditor' >&2; exit 1 ;; esac
if ! [[ "$AGENT_NAME" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]; then echo 'Invalid agent name' >&2; exit 1; fi
LISTENER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/deltasquad-events.XXXXXX")"
EVENT_PID='' READER_PID='' ATTACH_PID=''
# Called indirectly by trap.
# shellcheck disable=SC2329
cleanup() {
  trap - EXIT INT TERM HUP
  local child
  for child in "$EVENT_PID" "$READER_PID" "$ATTACH_PID"; do
    if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; fi
  done
  for child in "$EVENT_PID" "$READER_PID" "$ATTACH_PID"; do
    if [ -n "$child" ]; then wait "$child" 2>/dev/null || true; fi
  done
  herdr pane release-agent "$PANE" --source deltasquad --agent "$CLI" >/dev/null 2>&1 || true
  ds_herdr_clear_metadata "$PANE" || true
  rm -rf "$LISTENER_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
initial="$(hc get --json "$WORKER" 2>/dev/null | ds_json_extract_field status.state | sed -n '1p')" || initial=unknown
ds_herdr_report_state "$PANE" "$CLI" "${initial:-unknown}"
herdr agent rename "$PANE" "$AGENT_NAME" >/dev/null 2>&1 || ds_herdr_warn 'could not name viewer agent'
herdr pane report-metadata "$PANE" --source deltasquad --title "$WORKER" \
  --display-agent "$(ds_herdr_role_badge "$ROLE" "$CLI")" >/dev/null 2>&1 || ds_herdr_warn 'could not tag viewer'
mkfifo "$LISTENER_DIR/events"
hc events --json --terminal "$WORKER" > "$LISTENER_DIR/events" 2>/dev/null &
EVENT_PID="$!"
(
  # Each native child gets a private process group. Its PID is tracked before
  # wait, so TERM interrupts wait immediately and cleanup reaps the parser or
  # reporter and signals cooperative descendants in that process group.
  # Processes that detach (setsid) or ignore TERM are outside this guarantee.
  trap - EXIT INT TERM HUP
  set -m
  ACTIVE_CHILD=''
  # Called indirectly by trap.
  # shellcheck disable=SC2329
  reader_cleanup() {
    trap - EXIT INT TERM HUP
    if [ -n "$ACTIVE_CHILD" ]; then
      kill -TERM -- "-$ACTIVE_CHILD" 2>/dev/null || kill "$ACTIVE_CHILD" 2>/dev/null || true
      wait "$ACTIVE_CHILD" 2>/dev/null || true
    fi
  }
  trap reader_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  while IFS= read -r event; do
    printf '%s' "$event" > "$LISTENER_DIR/input"
    LC_ALL=C awk -v mode=extract -v field=status.state -f "$DS_LIB_DIR/json.awk" \
      < "$LISTENER_DIR/input" > "$LISTENER_DIR/state" &
    ACTIVE_CHILD="$!"
    if wait "$ACTIVE_CHILD"; then ACTIVE_CHILD=''; else ACTIVE_CHILD=''; continue; fi
    state=''
    IFS= read -r state < "$LISTENER_DIR/state" || true
    [ -n "$state" ] || continue
    ds_herdr_report_args "$PANE" "$CLI" "$state"
    herdr "${DS_HERDR_REPORT_CMD[@]}" </dev/null >/dev/null 2>&1 &
    ACTIVE_CHILD="$!"
    wait "$ACTIVE_CHILD" || ds_herdr_warn "could not report state on $PANE"
    ACTIVE_CHILD=''
  done < "$LISTENER_DIR/events"
) &
READER_PID="$!"
# Wait on an owned child with the original terminal input/output. This keeps
# hc attach interactive while allowing traps to interrupt and reap it promptly.
hc attach "$WORKER" <&0 &
ATTACH_PID="$!"
result=0
wait "$ATTACH_PID" || result="$?"
exit "$result"
