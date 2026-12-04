#!/bin/bash
# Real DeltaSquad logic; external hc/CLI lifecycle uses isolated test executables.
set -euo pipefail
ROOT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
# shellcheck source=lib/common.sh
source "$ROOT_DIR/lib/common.sh"
TEST_TMP="$(mktemp -d "$ROOT_DIR/.test-tmp.XXXXXX")"
TEST_TMP="$(cd "$TEST_TMP" && pwd -P)"
trap 'rm -rf "$TEST_TMP"' EXIT
trap 'echo "FAIL at line $LINENO: $BASH_COMMAND" >&2' ERR
export HOME="$TEST_TMP/home with spaces"
mkdir -p "$HOME"
export PYTHONDONTWRITEBYTECODE=1
# Fixtures stay inside the checkout, but plain folders must not inherit its Git root.
export GIT_CEILING_DIRECTORIES="$ROOT_DIR"
unset HERDR_ENV HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_PANE_ID HERDR_SOCKET_PATH DELTASQUAD_HERDR_PANES
unset DELTASQUAD_LEAD_CLI DELTASQUAD_LEAD_MODEL
unset DELTASQUAD_BUILDER_CLI DELTASQUAD_BUILDER_MODEL DELTASQUAD_AUDITOR_CLI DELTASQUAD_AUDITOR_MODEL

fail() { echo "FAIL: $*" >&2; exit 1; }
eq() { [ "$1" = "$2" ] || fail "expected [$2], got [$1]"; }
contains() { [[ "$1" = *"$2"* ]] || fail "missing [$2] in [$1]"; }
reject() { if "$@" >/dev/null 2>&1; then fail "unexpected success: $*"; fi; }
split_eq() {
  local input="$1" arg i=0
  shift
  ds_split_cmd "$input"
  eq "${#DS_SPLIT_OUT[@]}" "$#"
  for arg in "$@"; do
    eq "${DS_SPLIT_OUT[$i]}" "$arg"
    i=$((i + 1))
  done
}
flag() {
  local i
  for ((i=0; i<${#ADAPTER_CMD[@]}-1; i++)); do
    if [ "${ADAPTER_CMD[$i]}" = "$1" ] && [ "${ADAPTER_CMD[$((i+1))]}" = "$2" ]; then return 0; fi
  done
  fail "missing flag pair: $1 $2"
}
# Seed every formerly destructive legacy path with user data before any setup.
# The current settings and backup deliberately differ: neither may be restored.
mkdir -p "$HOME/.gemini/antigravity-cli" "$HOME/.codex" "$HOME/.claude" "$HOME/.config/herdr"
printf '%s\n' '{"current":"keep newer user settings","permissions":{"allow":["user allow","command(dsq)","user allow","quote \" 中文\nline"],"deny":["user deny","command(rm -rf)"]}}' > "$HOME/.gemini/antigravity-cli/settings.json"
printf '{"backup":"keep older user settings too"}\n' > "$HOME/.gemini/antigravity-cli/settings.json.deltasquad.bak"
for role in lead builder auditor; do printf 'user-owned %s profile\n' "$role" > "$HOME/.codex/$role.config.toml"; done
for dir in .gemini/config/skills .codex/skills; do
  mkdir -p "$HOME/$dir/deltasquad-lead"
  printf 'user-owned skill\n' > "$HOME/$dir/deltasquad-lead/SKILL.md"
done
mkdir -p "$HOME/.claude/skills"
ln -s "$ROOT_DIR/roles" "$HOME/.claude/skills/deltasquad-lead"
ln -s "$ROOT_DIR/roles/lead.md" "$HOME/.codex/skills/deltasquad-lead/reference.md"
for dir in .codex .claude .config/herdr; do printf 'preserve\n' > "$HOME/$dir/user-data"; done
snapshot() {
  python3 - "$HOME" <<'PY_SNAPSHOT'
import hashlib, json, os, stat, sys
from pathlib import Path
root = Path(sys.argv[1])
for name in ('.gemini', '.codex', '.claude', '.config/herdr'):
    base = root / name
    paths = [base] + sorted(base.rglob('*'))
    for p in paths:
        if not p.exists() and not p.is_symlink():
            print(json.dumps([str(p.relative_to(root)), 'missing']))
            continue
        info = p.lstat()
        content = ('link:' + os.readlink(p) if p.is_symlink() else
                   'dir' if p.is_dir() else hashlib.sha256(p.read_bytes()).hexdigest())
        print(json.dumps([str(p.relative_to(root)), content, stat.S_IMODE(info.st_mode),
                          info.st_uid, info.st_gid, info.st_mtime_ns, info.st_ctime_ns]))
PY_SNAPSHOT
}
snapshot > "$TEST_TMP/global.before"
STUB_BIN="$TEST_TMP/stub-bin"
export DS_TEST_STATE="$TEST_TMP/hc-state"
mkdir -p "$STUB_BIN" "$DS_TEST_STATE"
cat > "$STUB_BIN/hc" <<'PY_HC'
#!/usr/bin/env python3
import json, os, signal, subprocess, sys
from pathlib import Path
state = Path(os.environ['DS_TEST_STATE'])
args = sys.argv[1:]
with (state / 'hc.jsonl').open('a') as log:
    log.write(json.dumps({'argv': args, 'contract': os.environ.get('DELTASQUAD_ROLE_CONTRACT')}) + '\n')
command = args[0]
def hold_boundary():
    import time
    role = args[args.index('--name')+1].split('-')[0] if command=='run' else args[1].split('-')[0]
    if os.environ.get('DS_TEST_HC_HOLD') != command+':'+role:
        return
    (state / 'boundary-ready').touch()
    deadline=time.monotonic()+15
    while not (state / 'boundary-release').exists():
        assert time.monotonic()<deadline, 'external hc boundary timed out'
        time.sleep(.01)
if command in ('kill', 'rm'):
    worker = state / (args[1] + '.json')
    if os.environ.get('DS_TEST_EXPECT_CURRENT'):
        cwd = Path(json.loads(worker.read_text())['cwd'])
        assert os.readlink(cwd / '.workflow/current') == os.environ['DS_TEST_EXPECT_CURRENT'], 'workers must reset before task activation'
    if args[1] == os.environ.get('DS_TEST_STOP_WORKER'):
        failure = os.environ.get('DS_TEST_STOP_FAILURE')
        if failure == command:
            sys.exit(7)
        if failure == 'rm-noop' and command == 'rm':
            sys.exit(0)
if command in ('--version', '-V'):
    print('hc test version')
elif command == 'server':
    assert args == ['server', 'start'], args
elif command == 'run':
    name = args[args.index('--name') + 1]
    cwd = args[args.index('--cwd') + 1]
    argv = args[args.index('--') + 1:]
    worker = state / (name + '.json')
    assert not worker.exists(), 'duplicate worker: ' + name
    # Execute the external stub CLI in the requested cwd, including env argv.
    subprocess.run(argv, cwd=cwd, check=True)
    worker.write_text(json.dumps({'name': name, 'cwd': cwd, 'argv': argv, 'live': True}))
    hold_boundary()
elif command == 'get':
    worker = state / (args[-1] + '.json')
    if not worker.exists():
        sys.exit(1)
    data = json.loads(worker.read_text())
    data['status'] = {'state': 'idle'}
    print(json.dumps(data))
elif command == 'events':
    assert args[:3] == ['events', '--json', '--terminal'], args
    (state / 'events.pid').write_text(str(os.getpid()))
    def stop(signum, frame):
        (state / 'events.stopped').write_text('stopped')
        sys.exit(0)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    if os.environ.get('DS_TEST_PARSER_HOLD'):
        import time
        (state / 'parser-events-ready').touch()
        deadline=time.monotonic()+15
        while not (state / 'parser-events-release').exists():
            assert time.monotonic()<deadline, 'parser fixture timed out'
            time.sleep(.01)
    for value in (('working',) if os.environ.get('DS_TEST_PARSER_HOLD') else ('working', 'blocked', 'idle', 'done', 'error')):
        print(json.dumps({'terminal': {'status': {'state': value}}}), flush=True)
    while True:
        signal.pause()
elif command == 'attach':
    assert len(args) == 2, args
    (state / 'attach.pid').write_text(str(os.getpid()))
    with (state / 'attach-ready').open() as ready:
        ready.read()
elif command == 'ls':
    print('\n'.join(p.stem for p in sorted(state.glob('*.json'))))
elif command == 'kill':
    hold_boundary()
    worker = state / (args[1] + '.json')
    data = json.loads(worker.read_text())
    data['live'] = False
    worker.write_text(json.dumps(data))
elif command == 'rm':
    (state / (args[1] + '.json')).unlink()
else:
    raise AssertionError('unexpected hc command: ' + repr(args))
PY_HC
cat > "$STUB_BIN/stub-agent" <<'PY_AGENT'
#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
with (Path(os.environ['DS_TEST_STATE']) / 'agent.jsonl').open('a') as log:
    log.write(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd(),
                          'contract': os.environ.get('DELTASQUAD_ROLE_CONTRACT')}) + '\n')
if os.environ.get('DS_TEST_LEAD_DELAY') and Path(os.environ.get('DELTASQUAD_ROLE_CONTRACT', '')).stem == 'lead':
    import time
    time.sleep(1.5)
print('stub agent completed')
PY_AGENT
chmod +x "$STUB_BIN/hc" "$STUB_BIN/stub-agent"
ln -s stub-agent "$STUB_BIN/codex"
export PATH="$STUB_BIN:$PATH"
CUSTOM_MODEL='stub-agent --model "Gemini 4 Neon" --prompt "{PROMPT}"'
custom_start() {
  "$HOME/.local/bin/dsq" start --lead-cli custom --lead-model "$CUSTOM_MODEL" \
    --builder-cli custom --builder-model "$CUSTOM_MODEL" \
    --auditor-cli custom --auditor-model "$CUSTOM_MODEL" "$@"
}


bootstrap() {
  /bin/bash "$ROOT_DIR/scripts/setup.sh" --preset "$ROOT_DIR/presets/agy-codex.env" --no-doctor > "$TEST_TMP/setup.log"
}
restart() {
  "$HOME/.local/bin/dsq" stop "$1" >/dev/null
  custom_start --no-panes "$1" >/dev/null
}
