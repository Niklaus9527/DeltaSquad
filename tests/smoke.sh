#!/bin/bash
# Real DeltaSquad logic; external hc/CLI lifecycle uses isolated test executables.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
# shellcheck source=lib/common.sh
source "$ROOT_DIR/lib/common.sh"
TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/deltasquad-test.XXXXXX")"
TEST_TMP="$(cd "$TEST_TMP" && pwd -P)"
trap 'rm -rf "$TEST_TMP"' EXIT
trap 'echo "FAIL at line $LINENO: $BASH_COMMAND" >&2' ERR
export HOME="$TEST_TMP/home with spaces"
mkdir -p "$HOME"
export PYTHONDONTWRITEBYTECODE=1
unset HERDR_ENV HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_PANE_ID HERDR_SOCKET_PATH DELTASQUAD_HERDR_PANES
unset DELTASQUAD_SESSION DELTASQUAD_LEAD_CLI DELTASQUAD_LEAD_MODEL
unset DELTASQUAD_CODER_CLI DELTASQUAD_CODER_MODEL DELTASQUAD_REVIEWER_CLI DELTASQUAD_REVIEWER_MODEL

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

scripts=(bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh)
for file in "${scripts[@]}"; do /bin/bash -n "$file"; done
echo 'PASS T1: all scripts parsed individually by /bin/bash'
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "${scripts[@]}"
  echo 'PASS T2: ShellCheck (zero warnings)'
else
  echo 'SKIP T2: ShellCheck is not installed (required in CI)'
fi

for file in adapters/*.sh; do
  ds_load_adapter "$ROOT_DIR" "$(basename "$file" .sh)"
  for func in "${DS_ADAPTER_CONTRACT_FUNCS[@]}"; do declare -F "$func" >/dev/null; done
  case "$(adapter_reviewer_isolation)" in hard|soft|prompt) ;; *) fail isolation ;; esac
done
mkdir -p "$TEST_TMP/incomplete/adapters"
printf 'adapter_display_name() { echo incomplete; }\n' > "$TEST_TMP/incomplete/adapters/broken.sh"
ds_load_adapter "$ROOT_DIR" codex
reject ds_load_adapter "$TEST_TMP/incomplete" broken
reject declare -F adapter_build_cmd
reject ds_load_adapter "$ROOT_DIR" ../codex
echo 'PASS T3: 11-function adapter contract and isolation after incomplete load'

split_eq 'opencode --model neon' opencode --model neon
split_eq 'opencode --model "Gemini 4 Neon"' opencode --model 'Gemini 4 Neon'
split_eq "opencode --model 'Gemini 4 Neon'" opencode --model 'Gemini 4 Neon'
split_eq 'opencode Gemini\ 4\ Neon' opencode 'Gemini 4 Neon'
split_eq ''
split_eq $' \t\n'
split_eq "cmd \"\" '' x\"y\"z" cmd '' '' xyz
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
split_eq 'cmd "a\"b\\c\$d\q"' cmd 'a"b\c$d\q'
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
split_eq 'cmd $(touch sentinel) * ; $HOME' cmd '$(touch' 'sentinel)' '*' ';' '$HOME'
[ ! -e sentinel ]
reject ds_split_cmd 'cmd "unterminated'
eq "${#DS_SPLIT_OUT[@]}" 0
reject ds_split_cmd "cmd 'unterminated"
eq "${#DS_SPLIT_OUT[@]}" 0
reject ds_split_cmd 'cmd trailing\'
eq "${#DS_SPLIT_OUT[@]}" 0
echo 'PASS T4: quote-aware splitting, empty args, escapes, no evaluation, invalid input'

for cli in agy codex claude custom; do
  ds_load_adapter "$ROOT_DIR" "$cli"
  for role in lead coder reviewer; do
    model='test-model'
    if [ "$cli" = custom ]; then model='env --model "Gemini 4 Neon" --prompt "{PROMPT}"'; fi
    adapter_build_cmd "$role" "$model" coder-feat1 reviewer-feat1
    joined="${ADAPTER_CMD[*]}"
    contains "$joined" "roles/$role.md"
    contains "$joined" coder-feat1; contains "$joined" reviewer-feat1
    case "$cli" in
      agy)
        flag --prompt-interactive "$(ds_role_instructions "$role" coder-feat1 reviewer-feat1)"
        if [ "$role" = lead ]; then flag --settings "$HOME/.config/deltasquad/agy-lead.settings.json"; fi
        if [ "$role" = reviewer ]; then flag --mode plan; fi ;;
      codex)
        contains "$joined" --no-daemon
        flag -a on-request
        flag -c check_for_update_on_startup=false
        flag -c "developer_instructions=\"$(ds_toml_escape "$(ds_role_instructions "$role" coder-feat1 reviewer-feat1)")\""
        if [ "$role" = reviewer ]; then
          flag -s read-only
          [[ "$joined" != *sandbox_workspace_write.network_access* ]] || fail 'Reviewer write options'
        else
          flag -s workspace-write
          flag -c sandbox_workspace_write.network_access=false
        fi
        if [ "$role" = lead ]; then eq "${ADAPTER_CMD[${#ADAPTER_CMD[@]}-1]}" "$(ds_lead_bootstrap_prompt coder-feat1 reviewer-feat1)"; fi ;;
      claude)
        flag --append-system-prompt "$(ds_role_instructions "$role" coder-feat1 reviewer-feat1)"
        if [ "$role" = reviewer ]; then
          flag --disallowedTools Edit,Write,NotebookEdit
          flag --allowedTools 'Read,Glob,Grep,Bash(git status*),Bash(git diff*),Bash(git log*),Bash(git show*),Bash(git branch*),Bash(diff *)'
        fi
        if [ "$role" = lead ]; then contains "$joined" 'Bash(dsq *)'; contains "$joined" 'Bash(deltasquad *)'; fi ;;
      custom)
        eq "${#ADAPTER_CMD[@]}" 5
        eq "${ADAPTER_CMD[2]}" 'Gemini 4 Neon'
        eq "${ADAPTER_CMD[4]}" "$(ds_role_instructions "$role" coder-feat1 reviewer-feat1)" ;;
    esac
  done
done
reject adapter_build_cmd lead '"bad'
reject adapter_build_cmd lead ''
LEAD_MODEL='"/usr/bin/env" --model "with spaces"'
adapter_check_role_config lead
LEAD_MODEL='"unterminated'
reject adapter_check_role_config lead
eq "$(ds_toml_escape $'a\\b"c\nd\te\r')" 'a\\b\"c\nd\te\r'
reject grep -Fq '\"' roles/lead.md
echo 'PASS T5: all adapters and roles, scoped workers, policy flags, custom placeholders'

for session in '' feat-1 pr_42; do
  ds_validate_session "$session"
  eq "$(ds_worker_name coder "$session")" "coder${session:+-$session}"
  eq "$(ds_worker_name reviewer "$session")" "reviewer${session:+-$session}"
done
for session in 'bad slug' 'a/b' ';rm' '.' $'a\nb'; do reject ds_validate_session "$session"; done
echo 'PASS T6: session validation and worker names'

# Seed every formerly destructive legacy path with user data before any setup.
# The current settings and backup deliberately differ: neither may be restored.
mkdir -p "$HOME/.gemini/antigravity-cli" "$HOME/.codex" "$HOME/.claude" "$HOME/.config/herdr"
printf '{"current":"keep newer user settings"}\n' > "$HOME/.gemini/antigravity-cli/settings.json"
printf '{"backup":"keep older user settings too"}\n' > "$HOME/.gemini/antigravity-cli/settings.json.deltasquad.bak"
for role in lead coder reviewer; do printf 'user-owned %s profile\n' "$role" > "$HOME/.codex/$role.config.toml"; done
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
for preset in "$ROOT_DIR"/presets/*.env; do
  /bin/bash scripts/setup.sh --preset "$preset" --no-doctor > "$TEST_TMP/setup.log"
  test -f "$HOME/.config/deltasquad/active.env"
  for resource in roles rules templates/workflow; do test -L "$HOME/.config/deltasquad/$resource"; test -d "$HOME/.config/deltasquad/$resource"; done
  test -L "$HOME/.local/bin/dsq"
  "$HOME/.local/bin/dsq" models > "$TEST_TMP/models.log"
  if grep -q '^LEAD_CLI="agy"' "$preset"; then
    test -f "$HOME/.config/deltasquad/agy-lead.settings.json"
    python3 - "$HOME/.config/deltasquad/agy-lead.settings.json" <<'PY'
import json, sys
settings = json.load(open(sys.argv[1]))
assert 'command(dsq)' in settings['permissions']['allow']
assert 'command(deltasquad)' in settings['permissions']['allow']
PY
  fi
  snapshot > "$TEST_TMP/global.after"
  diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
  /bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall.log"
  test ! -e "$HOME/.config/deltasquad"
  test ! -L "$HOME/.local/bin/dsq"; test ! -L "$HOME/.local/bin/deltasquad"
  snapshot > "$TEST_TMP/global.after"
  diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
done
# Exercise --yes and repeat setup against real source copied to an isolated
# checkout, so a developer's private deltasquad.local.env is never sourced.
fixture="$TEST_TMP/checkout with spaces"
mkdir -p "$fixture"
fixture="$(cd "$fixture" && pwd -P)"
cp -R scripts lib adapters bin roles rules templates "$fixture/"
cp deltasquad.env "$fixture/"
printf 'LEAD_MODEL="fixture local override"\n' > "$fixture/deltasquad.local.env"
for attempt in 1 2; do
  /bin/bash "$fixture/scripts/setup.sh" --yes --no-doctor > "$TEST_TMP/setup-$attempt.log"
  grep -q 'LEAD_MODEL=fixture\\ local\\ override' "$HOME/.config/deltasquad/active.env"
  test "$(readlink "$HOME/.config/deltasquad/roles")" = "$fixture/roles"
done
mkdir -p "$HOME/.config/deltasquad/herdr-panes"
printf 'private ownership fixture\n' > "$HOME/.config/deltasquad/herdr-panes/example.env"
printf 'incomplete atomic write fixture\n' > "$HOME/.config/deltasquad/herdr-panes/.record.example"
/bin/bash "$fixture/scripts/uninstall.sh" > "$TEST_TMP/uninstall.log"
test ! -e "$HOME/.config/deltasquad"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Render every control byte Bash can carry, quotes, backslashes, and Unicode.
# NUL cannot be represented in Bash strings or argv, so it cannot reach the
# helper. Bytes 0x01-0x1F must all round-trip without raw JSON control bytes.
control_model=$'model "quoted" \\ path \001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037 中文'
ds_json_escape "$control_model" > "$TEST_TMP/escaped-model"
ds_load_adapter "$ROOT_DIR" agy
adapter_setup_role lead "$control_model" "$ROOT_DIR"
python3 - "$TEST_TMP/escaped-model" "$HOME/.config/deltasquad/agy-lead.settings.json" <<'PY_JSON'
import json, sys
expected = 'model "quoted" \\ path ' + ''.join(chr(i) for i in range(1, 32)) + ' 中文'
escaped = open(sys.argv[1], encoding='utf-8').read()
assert all(ord(ch) >= 32 for ch in escaped), repr(escaped)
assert json.loads('"' + escaped + '"') == expected
assert json.load(open(sys.argv[2], encoding='utf-8'))['model'] == expected
PY_JSON
/bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall.log"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Idempotent uninstall must preserve legacy files and a direct skill symlink too.
/bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall.log"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Uninstall must unlink a redirected private directory without following it.
mkdir -p "$HOME/.config/deltasquad"
ln -s "$HOME/.codex" "$HOME/.config/deltasquad/herdr-panes"
/bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall-link.log"
test ! -L "$HOME/.config/deltasquad/herdr-panes"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T7: all presets and repeated setup/uninstall preserve every provider file/link and metadata; JSON controls round-trip'

# Only external hc and agent processes are substituted. Real installed dsq,
# config loading, adapters, argv parsing, metadata, reset and stop all execute.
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
elif command == 'get':
    worker = state / (args[-1] + '.json')
    if not worker.exists():
        sys.exit(1)
    data = json.loads(worker.read_text())
    if not data['live']:
        sys.exit(1)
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
    for value in ('working', 'blocked', 'done'):
        print(json.dumps({'terminal': {'status': {'state': value}}}), flush=True)
    while True:
        signal.pause()
elif command == 'attach':
    assert len(args) == 2, args
    with (state / 'attach-ready').open() as ready:
        ready.read()
elif command == 'ls':
    print('\n'.join(p.stem for p in sorted(state.glob('*.json'))))
elif command == 'kill':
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
    --coder-cli custom --coder-model "$CUSTOM_MODEL" \
    --reviewer-cli custom --reviewer-model "$CUSTOM_MODEL" "$@"
}

/bin/bash scripts/setup.sh --preset "$ROOT_DIR/presets/agy-codex.env" --no-hooks --no-doctor > "$TEST_TMP/setup.log"
for mode in single-git multi-git non-git; do
  workspace="$TEST_TMP/$mode"; mkdir -p "$workspace"
  case "$mode" in
    single-git) git -C "$workspace" init -q ;;
    multi-git) mkdir -p "$workspace/a" "$workspace/b"; git -C "$workspace/a" init -q; git -C "$workspace/b" init -q ;;
  esac
  out="$("$HOME/.local/bin/dsq" init --profile algorithm --with-arch-rules "$workspace")"
  contains "$out" "mode=$mode"
  test -f "$workspace/.deltasquad.env"; test -f "$workspace/ARCHITECTURE_RULES.md"
  cp "$workspace/.deltasquad.env" "$TEST_TMP/project.before"
  "$HOME/.local/bin/dsq" init --profile backend "$workspace" > /dev/null
  cmp "$TEST_TMP/project.before" "$workspace/.deltasquad.env"
  mkdir -p "$workspace/.workflow"
  cp templates/workflow/01-requirements.md templates/workflow/02-design.md "$workspace/.workflow/"
  printf '## Round 1\n### Verdict\nREQUEST_CHANGES\n## Round 2\n### Verdict\n`APPROVE`\n### Findings\nAn earlier REQUEST_CHANGES was resolved.\n' > "$workspace/.workflow/03-review.md"
  # The metadata and live worker state must be produced by real dsq start.
  : > "$DS_TEST_STATE/hc.jsonl"
  : > "$DS_TEST_STATE/agent.jsonl"
  out="$(custom_start --session feat1 "$workspace")"
  contains "$out" 'Reviewer isolation: prompt'
  printf 'CODER_WORKER=coder-feat1\nREVIEWER_WORKER=reviewer-feat1\n' > "$TEST_TMP/workers.expected"
  cmp "$TEST_TMP/workers.expected" "$workspace/.workflow/.workers"
  grep -qx "WORKSPACE_MODE=\"$mode\"" "$workspace/.workflow/.workspace-mode"
  if [ "$mode" = single-git ]; then
    grep -qxF '.workflow/' "$workspace/.git/info/exclude"
  elif [ "$mode" = non-git ]; then
    test -d "$workspace/.workflow/baseline"
  fi
  out="$("$HOME/.local/bin/dsq" status "$workspace")"
  contains "$out" "Mode: $mode"; contains "$out" 'Review rounds: 2'; contains "$out" 'Verdict: APPROVE'
  contains "$out" '[x] 01-requirements.md'; contains "$out" '[x] 02-design.md'; contains "$out" '[x] 03-review.md'
  contains "$out" 'Worker coder-feat1: live'; contains "$out" 'Worker reviewer-feat1: live'
  contains "$out" '"name": "coder-feat1"'; contains "$out" '"name": "reviewer-feat1"'
  # Reattach keeps both existing workers; reset kills/removes then recreates.
  out="$(custom_start --session feat1 "$workspace")"
  contains "$out" 'Worker [coder-feat1] is already running'
  contains "$out" 'Worker [reviewer-feat1] is already running'
  custom_start --reset --session feat1 "$workspace" > "$TEST_TMP/reset.log"
  "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/stop.log"
  out="$("$HOME/.local/bin/dsq" status "$workspace")"
  contains "$out" 'Worker coder-feat1: not running'; contains "$out" 'Worker reviewer-feat1: not running'
  test ! -e "$DS_TEST_STATE/coder-feat1.json"; test ! -e "$DS_TEST_STATE/reviewer-feat1.json"
  python3 - "$DS_TEST_STATE" "$HOME" "$workspace" <<'PY_LIFECYCLE'
import json, sys
from collections import Counter
from pathlib import Path
state, home, workspace = map(Path, sys.argv[1:])
calls = [json.loads(line) for line in (state / 'hc.jsonl').read_text().splitlines()]
runs = [call for call in calls if call['argv'][0] == 'run']
assert len(runs) == 4, runs  # 2 initial + 2 reset, none on reattach
assert [call['argv'] for call in calls if call['argv'][0] in ('kill', 'rm')] == [
    ['kill', 'coder-feat1'], ['rm', 'coder-feat1'],
    ['kill', 'reviewer-feat1'], ['rm', 'reviewer-feat1'],
] * 2
for call in runs:
    args = call['argv']
    name = args[args.index('--name') + 1]
    role = name.split('-')[0]
    contract = str(home / '.config/deltasquad/roles' / (role + '.md'))
    prefix = ['run', '--bg', '--no-parent', '--outlive-parent', '--keep',
              '--name', name, '--cwd', str(workspace), '--',
              'env', 'DELTASQUAD_ROLE_CONTRACT=' + contract, 'stub-agent',
              '--model', 'Gemini 4 Neon', '--prompt']
    assert args[:-1] == prefix, args
    assert 'roles/' + role + '.md' in args[-1]
    assert 'coder-feat1' in args[-1] and 'reviewer-feat1' in args[-1]
    assert call['contract'] == contract
agents = [json.loads(line) for line in (state / 'agent.jsonl').read_text().splitlines()]
assert len(agents) == 7, agents  # 4 workers + Lead initial/reattach/reset
assert Counter(Path(agent['contract']).stem for agent in agents) == {'coder': 2, 'reviewer': 2, 'lead': 3}
for agent in agents:
    assert Path(agent['cwd']).resolve() == workspace.resolve()
    assert len(agent['argv']) == 4 and agent['argv'][:3] == ['--model', 'Gemini 4 Neon', '--prompt']
    assert agent['contract'] in agent['argv'][3]
    assert 'coder-feat1' in agent['argv'][3] and 'reviewer-feat1' in agent['argv'][3]
PY_LIFECYCLE
  out="$("$HOME/.local/bin/dsq" status --session pr_42 "$workspace")"; contains "$out" 'Worker coder-pr_42:'
  out="$(DELTASQUAD_SESSION=env1 "$HOME/.local/bin/dsq" status "$workspace")"; contains "$out" 'Worker reviewer-env1:'
  out="$("$HOME/.local/bin/dsq" status --session '' "$workspace")"; contains "$out" 'Worker coder:'
  reject "$HOME/.local/bin/dsq" status --session 'bad slug' "$workspace"
  reject "$HOME/.local/bin/dsq" start --session 'bad slug' "$workspace"
  reject "$HOME/.local/bin/dsq" stop --session 'bad slug' "$workspace"
  # Metadata must never execute shell substitutions or malformed worker names.
  # Literal shell syntax is untrusted test data and must not expand.
  # shellcheck disable=SC2016
  printf 'CODER_WORKER=$(touch sentinel)\nREVIEWER_WORKER=reviewer\n' > "$workspace/.workflow/.workers"
  reject "$HOME/.local/bin/dsq" status "$workspace"
  test ! -e sentinel
done
# Exercise environment scope and explicit empty-session override through the
# built-in Codex adapter as well; stopping/resetting one scope must spare others.
codex_start() {
  "$HOME/.local/bin/dsq" start --lead-cli codex --lead-model 'lead model' \
    --coder-cli codex --coder-model 'coder model' \
    --reviewer-cli codex --reviewer-model 'reviewer model' "$@"
}
workspace="$TEST_TMP/non-git"
DELTASQUAD_SESSION=env1 codex_start "$workspace" > "$TEST_TMP/start-env.log"
DELTASQUAD_SESSION=env1 codex_start --session '' "$workspace" > "$TEST_TMP/start-default.log"
DELTASQUAD_SESSION=env1 codex_start --reset --session '' "$workspace" > "$TEST_TMP/reset-default.log"
out="$("$HOME/.local/bin/dsq" status --session env1 "$workspace")"
contains "$out" 'Worker coder-env1: live'; contains "$out" 'Worker reviewer-env1: live'
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/stop-default.log"
out="$("$HOME/.local/bin/dsq" status --session env1 "$workspace")"
contains "$out" 'Worker coder-env1: live'; contains "$out" 'Worker reviewer-env1: live'
DELTASQUAD_SESSION=env1 codex_start --reset "$workspace" > "$TEST_TMP/reset-env.log"
DELTASQUAD_SESSION=env1 "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/stop-env.log"
out="$("$HOME/.local/bin/dsq" status --session env1 "$workspace")"
contains "$out" 'Worker coder-env1: not running'; contains "$out" 'Worker reviewer-env1: not running'
python3 - "$DS_TEST_STATE" <<'PY_CODEX'
import json, sys
from pathlib import Path
state = Path(sys.argv[1])
assert not list(state.glob('*.json')), 'workers left after stop'
calls = [json.loads(line)['argv'] for line in (state / 'hc.jsonl').read_text().splitlines()]
runs = [args[args.index('--')+1:] for args in calls if args[0] == 'run' and 'codex' in args]
assert len(runs) == 8, runs
for args in runs:
    assert args[:1] == ['env'] and args[2:4] == ['codex', '--no-daemon'], args
    role = Path(args[1].split('=', 1)[1]).stem
    expected = 'read-only' if role == 'reviewer' else 'workspace-write'
    assert args[args.index('-s')+1] == expected
    assert args[args.index('-a')+1] == 'on-request'
    assert 'check_for_update_on_startup=false' in args
    assert any(arg.startswith('developer_instructions="') for arg in args)
PY_CODEX
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Direct entrypoints also work through relative chained symlinks.
mkdir -p "$TEST_TMP/links"
for file in bin/deltasquad*; do
  name="$(basename "$file")"
  ln -s "$ROOT_DIR/$file" "$TEST_TMP/links/$name.first"
  ln -s "$name.first" "$TEST_TMP/links/$name"
  "$TEST_TMP/links/$name" --help > /dev/null
done
out="$("$HOME/.local/bin/dsq" status --session '' "$TEST_TMP")"
contains "$out" '[ ] 01-requirements.md'; contains "$out" 'Review rounds: 0'; contains "$out" 'Verdict: UNKNOWN'
reject "$HOME/.local/bin/dsq" init --profile ../roles/lead "$TEST_TMP"
echo 'PASS T8: real start/status/reattach/reset/stop in three modes; scoped, env and default workers; exact hc/CLI argv and contracts; provider trees preserved'

# Each config starts with all six variables unset, so missing keys fail under
# nounset rather than inheriting a value from another file or the parent shell.
(
  unset LEAD_CLI LEAD_MODEL CODER_CLI CODER_MODEL REVIEWER_CLI REVIEWER_MODEL
  # shellcheck source=/dev/null
  source "$ROOT_DIR/deltasquad.env"
  ds_write_env_file "$TEST_TMP/default.env" '' "$LEAD_CLI" "$LEAD_MODEL" "$CODER_CLI" "$CODER_MODEL" "$REVIEWER_CLI" "$REVIEWER_MODEL"
)
(
  unset LEAD_CLI LEAD_MODEL CODER_CLI CODER_MODEL REVIEWER_CLI REVIEWER_MODEL
  # shellcheck source=/dev/null
  source "$ROOT_DIR/presets/agy-codex.env"
  ds_write_env_file "$TEST_TMP/preset.env" '' "$LEAD_CLI" "$LEAD_MODEL" "$CODER_CLI" "$CODER_MODEL" "$REVIEWER_CLI" "$REVIEWER_MODEL"
)
cmp "$TEST_TMP/default.env" "$TEST_TMP/preset.env"
eq "$(bin/deltasquad version)" 'deltasquad 0.1.0'
# Real config precedence without reading the developer's local overrides.
mkdir -p "$TEST_TMP/config-root"
cp deltasquad.env "$TEST_TMP/config-root/deltasquad.env"
printf 'LEAD_MODEL="local override"\n' > "$TEST_TMP/config-root/deltasquad.local.env"
ds_load_active_config "$TEST_TMP/config-root"
eq "$LEAD_MODEL" 'Gemini 4 Neon (High)'
ds_remove_path "$(ds_active_config_path)" > /dev/null
ds_load_active_config "$TEST_TMP/config-root"
eq "$LEAD_MODEL" 'local override'
echo 'PASS T9: default/preset parity, v0.1.0, active-config and local fallback precedence'

python3 -m unittest discover -s examples/sandbox-demo -v
echo 'PASS T10: Python sandbox regression'


/bin/bash scripts/setup.sh --preset "$ROOT_DIR/presets/agy-codex.env" --no-doctor > "$TEST_TMP/setup-doctor.log"

# An allowlisted PATH proves herdr is truly absent even on a developer machine
# with it installed. These are external executables, not DeltaSquad overrides.
NO_HERDR_BIN="$TEST_TMP/no-herdr-bin"
mkdir -p "$NO_HERDR_BIN"
for tool in bash dirname readlink uname git grep head python3 awk cksum od tr sed tail find rm mv chmod mktemp; do
  ln -s "$(command -v "$tool")" "$NO_HERDR_BIN/$tool"
done
ln -s "$STUB_BIN/hc" "$NO_HERDR_BIN/hc"
ln -s "$STUB_BIN/stub-agent" "$NO_HERDR_BIN/stub-agent"
cp "$(ds_active_config_path)" "$TEST_TMP/active.saved"
ds_write_env_file "$(ds_active_config_path)" '' custom stub-agent custom stub-agent custom stub-agent
out="$(PATH="$NO_HERDR_BIN" "$HOME/.local/bin/dsq" doctor)"
contains "$out" 'herdr missing'
contains "$out" 'hc alone is sufficient for plain terminals'
contains "$out" '0 failed'
cp "$TEST_TMP/active.saved" "$(ds_active_config_path)"
for option in -V -v --version version; do eq "$(bin/deltasquad "$option")" 'deltasquad 0.1.0'; done
for option in help -h --help; do
  out="$(bin/deltasquad "$option")"; contains "$out" --no-panes; contains "$out" 'Usage:'
done
echo 'PASS T11: all version/help aliases; doctor succeeds with optional herdr absent'

eq "$(ds_herdr_agent_name lead FEAT_1)" lead-feat_1
name="$(ds_herdr_agent_name reviewer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA)"
[ "${#name}" -le 32 ]; [[ "$name" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
name="$(ds_herdr_agent_name '9!Bad Role' 'FEAT /;$(touch nope)')"
[[ "$name" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]
for state in idle working blocked done error unrelated; do
  case "$state" in idle|done) expected=idle ;; working|blocked) expected="$state" ;; *) expected=unknown ;; esac
  eq "$(ds_herdr_map_hc_state "$state")" "$expected"
done
eq "$(ds_herdr_role_badge reviewer codex)" 'Reviewer · codex (RO)'
eq "$(printf '%s' '{"result":{"tab":{"tab_id":"w1:t2"},"root_pane":{"pane_id":"w1:p2"}}}' | ds_json_extract_field pane_id)" w1:p2
eq "$(printf '%s' '{"terminal":{"status":{"state":"blocked"}}}' | ds_json_extract_field status.state)" blocked
# Exercise the actual dependency-free JSON parser, without masking python via a
# function. Only the external utility search path changes for these calls.
NO_PYTHON_BIN="$TEST_TMP/no-python-bin"
mkdir -p "$NO_PYTHON_BIN"
for tool in grep sed tr awk; do ln -s "$(command -v "$tool")" "$NO_PYTHON_BIN/$tool"; done
eq "$(printf '%s' '{"tab_id":"w1:t2","pane_id":"w1:p2"}' | (export PATH="$NO_PYTHON_BIN"; ds_json_extract_field tab_id))" w1:t2
eq "$(printf '%s' '{"status":{"state":"working"}}' | (export PATH="$NO_PYTHON_BIN"; ds_json_extract_field status.state))" working
reject ds_json_extract_field 'x;touch sentinel'
python3 - "$ROOT_DIR" "$NO_PYTHON_BIN" <<'PY_JSON_PARITY'
import json, os, subprocess, sys
root, no_python = sys.argv[1:]
command = ['bash', '-c', 'source "$1/lib/common.sh"; if [ "$3" != - ]; then export PATH="$3"; fi; ds_json_extract_field "$2"', 'json-test', root]
fixtures = [
    ('null', 'tab_id', ''),
    ('{"result":{"terminal_id":"decoy","root_pane":{"terminal_id":"immutable-terminal"}}}', 'root_pane.terminal_id', 'immutable-terminal\n'),
    ('{"result":{"pane":{"terminal_id":"lead-terminal"}}}', 'terminal_id', 'lead-terminal\n'),
    ('{"tab_id":null}', 'tab_id', ''),
    ('{"status":null}', 'status.state', ''),
    ('{"status":{"state":null}}', 'status.state', 'unknown\n'),
    ('{"result":{"terminal":{"status":{"state":false}}}}', 'status.state', 'unknown\n'),
    (r'{"result":{"tab_id":"w1:t\u0032"}}', 'tab_id', 'w1:t2\n'),
    (r'{"terminal":{"status":{"state":"wo\u0072king"}}}', 'status.state', 'working\n'),
    (json.dumps({'result': [{'pane_id': 'quote " \\ /\n\t☺🚀'}]}), 'pane_id', 'quote " \\ /\n\t☺🚀\n'),
]
for payload, field, expected in fixtures:
    json.loads(payload)  # Independent grammar/reference check for valid fixtures.
    for path in ('-', no_python):
        result = subprocess.run(['/bin/' + command[0]] + command[1:] + [field, path], input=payload, text=True, capture_output=True)
        assert result.returncode == 0, (payload, result.stderr)
        assert result.stdout == expected, (payload, repr(result.stdout), repr(expected))
for payload in ('', '{bad}', '{"tab_id":"ok"} trailing', '{"tab_id":"partial",}',
                r'{"tab_id":"bad\x"}', r'{"tab_id":"bad\u00x1"}', '{"n":012}',
                '{"status":{"state":null}', r'{"pane_id":"\ud800"}', '{"tab_id":"a","tab_id":"b"}'):
    for path in ('-', no_python):
        result = subprocess.run(['/bin/' + command[0]] + command[1:] + ['tab_id', path], input=payload, text=True, capture_output=True)
        assert result.returncode != 0 and result.stdout == '', (payload, result)
PY_JSON_PARITY
echo 'PASS T12: names/state mapping; null, nested/escaped JSON and malformed input match with/without Python'


cat > "$STUB_BIN/herdr" <<'PY_HERDR'
#!/usr/bin/env python3
import fcntl, json, os, sys
from pathlib import Path
state = Path(os.environ['DS_TEST_STATE'])
lock = (state / 'herdr.lock').open('w')
fcntl.flock(lock, fcntl.LOCK_EX)
args = sys.argv[1:]
with (state / 'herdr.jsonl').open('a') as log:
    log.write(json.dumps(args) + '\n')
if (state / 'herdr-fail').exists():
    sys.exit(1)
server_b = os.environ.get('HERDR_SOCKET_PATH') == os.environ.get('DS_TEST_SOCKET_B')
server = 'B' if server_b else 'A'
store = state / ('herdr-b.json' if server_b else 'herdr.json')
ui = json.loads(store.read_text()) if store.exists() else {'next': 2, 'tabs': {
    'w1:t1': {'workspace_id': 'w1', 'tab_id': 'w1:t1', 'pane_id': 'w1:p1',
              'terminal_id': server+'-terminal-1', 'label': 'original lead', 'pane_label': 'original lead'}}, 'metadata': {}}
if args[:2] == ['tab', 'list'] and (state / 'herdr-list-fail').exists():
    sys.exit(1)
if args[:2] == ['tab', 'list'] and (state / 'herdr-list-malformed').exists():
    print('{malformed')
    sys.exit(0)
if args[:2] == ['tab', 'list'] and (state / 'herdr-list-unexpected').exists():
    print('{"result":null}')
    sys.exit(0)
if args[:2] == ['pane', 'close'] and (state / 'herdr-close-fail').exists():
    sys.exit(1)
def pane_view(tab):
    return dict(tab, label=tab.get('pane_label', ''))
def save():
    temporary = store.with_suffix('.tmp')
    temporary.write_text(json.dumps(ui))
    temporary.replace(store)
def option(name):
    return args[args.index(name) + 1]
if args == ['--version']:
    print('herdr test version')
elif args == ['integration', 'status']:
    print('')
elif args[:2] == ['tab', 'create']:
    assert option('--workspace') == 'w1'
    assert '--no-focus' in args and '--focus' not in args
    n = ui['next']; ui['next'] += 1
    tab = {'workspace_id': 'w1', 'tab_id': 'w1:t' + str(n), 'pane_id': 'w1:p' + str(n),
           'terminal_id': server+'-terminal-'+str(n), 'label': option('--label'), 'pane_label': '', 'cwd': option('--cwd')}
    ui['tabs'][tab['tab_id']] = tab
    print(json.dumps({'result': {'tab': {'tab_id': tab['tab_id']},
                                 'root_pane': {'pane_id': tab['pane_id'], 'terminal_id': tab['terminal_id']}}}))
elif args[:2] == ['tab', 'list']:
    print(json.dumps({'result': {'tabs': list(ui['tabs'].values())}}))
elif args[:2] == ['pane', 'list']:
    print(json.dumps({'result': {'panes': [pane for tab in ui['tabs'].values()
                                          for pane in [pane_view(tab)] + tab.get('extra_panes', [])]}}))
elif args[:2] == ['pane', 'get']:
    print(json.dumps(pane_view(next(tab for tab in ui['tabs'].values() if tab['pane_id'] == args[2]))))
elif args[:2] == ['tab', 'close']:
    if args[2] not in ui['tabs']:
        sys.exit(1)
    assert args[2] != 'w1:t1', 'must not close Lead tab'
    del ui['tabs'][args[2]]
elif args[:2] == ['pane', 'close']:
    assert args[2] != 'w1:p1', 'must not close Lead pane'
    tab = next((t for t in ui['tabs'].values() if t['pane_id'] == args[2]), None)
    if tab is None:
        sys.exit(1)
    extra = tab.get('extra_panes', [])
    if extra:
        replacement = dict(extra[0], label=tab['label'], pane_label=extra[0]['label'], extra_panes=extra[1:])
        ui['tabs'][tab['tab_id']] = replacement
    else:
        del ui['tabs'][tab['tab_id']]
elif args[:2] == ['tab', 'rename']:
    ui['tabs'][args[2]]['label'] = args[3]
elif args[:2] == ['pane', 'rename']:
    if args[2] != 'w1:p1' and (state / 'pane-rename-fail-once').exists():
        (state / 'pane-rename-fail-once').unlink()
        sys.exit(1)
    assert len(args) == 4
    next(tab for tab in ui['tabs'].values() if tab['pane_id'] == args[2])['pane_label'] = args[3]
elif args[:2] == ['pane', 'run']:
    # Record the exact shell command; T13 parses its argv independently. T14
    # runs the actual attach entrypoint to exercise event forwarding separately.
    assert len(args) == 4
    # Assert against the actual persisted core record before accepting a queue.
    records = Path(os.environ['HOME']) / '.config/deltasquad/herdr-panes'
    socket_hex = os.environ['HERDR_SOCKET_PATH'].encode().hex()
    intents = []
    for record in records.glob('*.env'):
        fields = dict(line.split('=', 1) for line in record.read_text().splitlines())
        if fields.get('HERDR_SOCKET_PATH_HEX') != socket_hex:
            continue
        for role in ('CODER', 'REVIEWER'):
            if fields.get(role+'_PANE_ID') == args[2]:
                intents.append(fields.get(role+'_READY'))
    assert intents == ['1'], 'launch intent was not persisted before pane run'
    if os.environ.get('DS_TEST_FAIL_AFTER_RUN'):
        (state / 'fail-record-write').touch()
elif args[:2] == ['pane', 'report-metadata']:
    assert option('--source') == 'deltasquad'
    ui['metadata'][args[2]] = args[3:]
elif args[:2] == ['pane', 'report-agent']:
    if option('--state') == 'working' and os.environ.get('DS_TEST_HOLD_REPORTER'):
        import signal, subprocess
        child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()'])
        def stop(signum, frame):
            child.terminate()
            child.wait()
            (state / 'open-child.stopped').write_text('reporter reaped')
            sys.exit(0)
        signal.signal(signal.SIGTERM, stop)
        (state / 'open-child.json').write_text(json.dumps([os.getpid(), child.pid]))
        while True:
            signal.pause()
    assert option('--state') in ('idle', 'working', 'blocked', 'unknown')
    if '--message' in args and option('--message') == 'hc: done':
        (state / 'done.reported').write_text('done')
        if not os.environ.get('DS_TEST_ATTACH_HOLD'):
            with (state / 'attach-ready').open('w') as ready:
                ready.write('done\n')
elif args[:2] == ['pane', 'release-agent']:
    assert option('--source') == 'deltasquad'
elif args[:2] == ['agent', 'rename']:
    import re
    assert re.fullmatch(r'[a-z][a-z0-9_-]{0,31}', args[3]), args
    if args[2] == 'w1:p1' and (state / 'lead-retry').exists():
        (state / 'lead-retry').unlink()
        sys.exit(1)
else:
    raise AssertionError('unexpected herdr argv: ' + repr(args))
save()
PY_HERDR
chmod +x "$STUB_BIN/herdr"
workspace="$TEST_TMP/sidebar workspace with spaces"
mkdir -p "$workspace"
export HERDR_SOCKET_PATH="$TEST_TMP/herdr socket A.sock"
export DS_TEST_SOCKET_B="$TEST_TMP/herdr socket B.sock"
CURRENT_SOCKET_HEX="$(ds_herdr_socket_hex)"
ownership_record="$(ds_herdr_record_path "$workspace" UI_1)"
: > "$DS_TEST_STATE/herdr.jsonl"
# Plain terminal, opt-out flag, env opt-out, and invalid context make no UI calls.
custom_start --session UI_1 "$workspace" > "$TEST_TMP/plain.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 \
  custom_start --session UI_1 --no-panes "$workspace" > "$TEST_TMP/no-panes.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 DELTASQUAD_HERDR_PANES=0 \
  custom_start --session UI_1 "$workspace" > "$TEST_TMP/env-no-panes.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID='bad context' HERDR_PANE_ID=w1:p1 \
  custom_start --session UI_1 "$workspace" > "$TEST_TMP/invalid-context.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 HERDR_SOCKET_PATH='' \
  custom_start --session UI_1 "$workspace" > "$TEST_TMP/missing-socket.log"
test ! -s "$DS_TEST_STATE/herdr.jsonl"
test ! -e "$workspace/.workflow/.herdr-panes"
herdr_start() {
  HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 \
    "$fixture/bin/deltasquad" start --lead-cli custom --lead-model "$CUSTOM_MODEL" \
      --coder-cli custom --coder-model "$CUSTOM_MODEL" --reviewer-cli custom --reviewer-model "$CUSTOM_MODEL" \
      --session UI_1 "$workspace" "$@"
}
touch "$DS_TEST_STATE/lead-retry"
DS_TEST_LEAD_DELAY=1 herdr_start > "$TEST_TMP/sidebar.log"
test -f "$ownership_record"
ds_herdr_load_record "$workspace" UI_1
eq "$DS_PANES_SESSION" UI_1
first_coder="$DS_PANES_CODER_TAB_ID"
first_reviewer="$DS_PANES_REVIEWER_TAB_ID"
herdr_start > "$TEST_TMP/reuse.log"
ds_herdr_load_record "$workspace" UI_1
eq "$DS_PANES_CODER_TAB_ID" "$first_coder"; eq "$DS_PANES_REVIEWER_TAB_ID" "$first_reviewer"
out="$("$HOME/.local/bin/dsq" status "$workspace")"
contains "$out" 'Herdr sidebar:'; contains "$out" '(mounted)'
python3 - "$DS_TEST_STATE" "$workspace" "$fixture" <<'PY_SIDEBAR'
import json, shlex, sys
from pathlib import Path
state, workspace, root = map(Path, sys.argv[1:])
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
creates = [c for c in calls if c[:2] == ['tab', 'create']]
assert len(creates) == 2, creates
assert {c[c.index('--label') + 1] for c in creates} == {'coder-UI_1', 'reviewer-UI_1'}
assert all('--no-focus' in c and c[c.index('--cwd')+1] == str(workspace) for c in creates)
assert ['tab', 'rename', 'w1:t1', 'lead-UI_1'] in calls
assert ['pane', 'rename', 'w1:p1', 'lead-UI_1'] in calls
assert calls.count(['agent', 'rename', 'w1:p1', 'lead-ui_1']) >= 2, 'Lead registration retry missing'
metadata = [c for c in calls if c[:2] == ['pane', 'report-metadata'] and '--display-agent' in c]
assert {c[c.index('--display-agent')+1] for c in metadata} == {'Lead · custom', 'Coder · custom', 'Reviewer · custom (RO)'}
runs = [c for c in calls if c[:2] == ['pane', 'run']]
assert len(runs) == 2
for call in runs:
    argv = shlex.split(call[3])
    role = argv[3]
    assert argv == [str(root / 'bin/deltasquad-attach'), role+'-UI_1', call[2], role, 'custom', role+'-ui_1'], argv
assert not any(c[:2] in (['tab', 'focus'], ['pane', 'focus']) for c in calls)
PY_SIDEBAR
# A manually closed tab is replaced, not duplicated. Reset closes both current
# viewers; stop clears Lead metadata, closes viewers, and removes the record.
herdr tab close "$first_coder" >/dev/null
herdr_start > "$TEST_TMP/remount.log"
herdr_start --reset > "$TEST_TMP/sidebar-reset.log"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/sidebar-stop.log"
test ! -e "$ownership_record"
python3 - "$DS_TEST_STATE" <<'PY_CLOSED'
import json, sys
from pathlib import Path
state = Path(sys.argv[1])
assert set(json.loads((state / 'herdr.json').read_text())['tabs']) == {'w1:t1'}
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
assert sum(c[:2] == ['tab', 'create'] for c in calls) == 5
assert any(c[:3] == ['pane', 'report-metadata', 'w1:p1'] and '--clear-title' in c and '--clear-display-agent' in c for c in calls)
PY_CLOSED
# Every UI command can fail without preventing worker/Lead startup or teardown.
touch "$DS_TEST_STATE/herdr-fail"
herdr_start > "$TEST_TMP/ui-failure.log" 2> "$TEST_TMP/ui-failure.err"
contains "$(cat "$TEST_TMP/ui-failure.err")" 'Warning: Herdr sidebar:'
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/ui-failure-stop.log" 2>&1
rm "$DS_TEST_STATE/herdr-fail"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/ui-retry-stop.log" 2>&1
test ! -e "$ownership_record"
# Treat executable-looking workspace metadata as inert text, including duplicate
# keys. Stop/status must never execute it or address arbitrary tabs from it.
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
printf 'WORKSPACE_ID=$(touch %s)\n' "$TEST_TMP/metadata-executed" > "$workspace/.workflow/.herdr-panes"
out="$("$HOME/.local/bin/dsq" status "$workspace")"; contains "$out" 'Ignored workspace .workflow/.herdr-panes'
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null 2>&1
test ! -e "$TEST_TMP/metadata-executed"
printf 'WORKSPACE_ID=w1\nWORKSPACE_ID=w1\n' > "$TEST_TMP/duplicate-kv"
reject ds_read_kv_file "$TEST_TMP/duplicate-kv"
# User-owned state keys are canonical per project/session, not workspace files.
ln -s "$workspace" "$TEST_TMP/sidebar alias"
eq "$(ds_herdr_record_path "$TEST_TMP/sidebar alias" UI_1)" "$ownership_record"
[ "$(ds_herdr_record_path "$workspace" another)" != "$ownership_record" ]
[ "$(ds_herdr_record_path "$TEST_TMP" UI_1)" != "$ownership_record" ]
herdr_start > "$TEST_TMP/owned-start.log"
python3 - "$DS_TEST_STATE" <<'PY_FOREIGN'
import fcntl, json, sys
from pathlib import Path
state = Path(sys.argv[1])
with (state / 'herdr.lock').open('w') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    store = state / 'herdr.json'
    ui = json.loads(store.read_text())
    ui['tabs']['w1:t900'] = {'workspace_id':'w1', 'tab_id':'w1:t900', 'pane_id':'w1:p900',
                             'terminal_id':'A-terminal-900', 'label':'personal terminal', 'pane_label':'personal terminal'}
    store.write_text(json.dumps(ui))
PY_FOREIGN
# A valid-looking forged workspace record cannot redirect reset/stop.
cp "$ownership_record" "$workspace/.workflow/.herdr-panes"
python3 - "$workspace/.workflow/.herdr-panes" <<'PY_FORGE_WORKSPACE'
import sys
from pathlib import Path
p = Path(sys.argv[1])
lines = p.read_text().splitlines()
p.write_text('\n'.join('CODER_TAB_ID=w1:t900' if s.startswith('CODER_TAB_ID=') else
                       'CODER_PANE_ID=w1:p900' if s.startswith('CODER_PANE_ID=') else s for s in lines)+'\n')
PY_FORGE_WORKSPACE
herdr_start --reset > "$TEST_TMP/forged-reset.log"
cp "$ownership_record" "$TEST_TMP/private-original"
# Tamper the private file too: syntax and same-workspace IDs still do not
# establish live label ownership. The foreign tab must survive this attempt.
python3 - "$ownership_record" <<'PY_TAMPER_PRIVATE'
import sys
from pathlib import Path
p = Path(sys.argv[1])
p.write_text('\n'.join('CODER_TAB_ID=w1:t900' if s.startswith('CODER_TAB_ID=') else
                       'CODER_PANE_ID=w1:p900' if s.startswith('CODER_PANE_ID=') else s
                       for s in p.read_text().splitlines())+'\n')
PY_TAMPER_PRIVATE
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/tampered-stop.log" 2>&1
test -f "$ownership_record"
cp "$TEST_TMP/private-original" "$ownership_record"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/tampered-retry.log"
python3 - "$DS_TEST_STATE" <<'PY_FOREIGN_SURVIVED'
import json, sys
from pathlib import Path
state = Path(sys.argv[1])
assert 'w1:t900' in json.loads((state / 'herdr.json').read_text())['tabs']
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
assert ['tab', 'close', 'w1:t900'] not in calls and ['pane', 'close', 'w1:p900'] not in calls, 'foreign viewer was addressed for close'
PY_FOREIGN_SURVIVED
# Confirmed absence is 1; mismatched associations and indeterminate data are 2.
result=0; ds_herdr_tab_exists w1 w1:t404 w1:p404 coder-UI_1 missing-terminal "$CURRENT_SOCKET_HEX" || result="$?"; eq "$result" 1
result=0; ds_herdr_tab_exists w1 w1:t900 w1:p1 'personal terminal' A-terminal-900 "$CURRENT_SOCKET_HEX" || result="$?"; eq "$result" 2
for failure in herdr-list-fail herdr-list-malformed herdr-list-unexpected; do
  herdr_start > "$TEST_TMP/transient-start.log"
  cp "$ownership_record" "$TEST_TMP/ownership-before-error"
  ds_herdr_load_record "$workspace" UI_1
  : > "$DS_TEST_STATE/herdr.jsonl"
  touch "$DS_TEST_STATE/$failure"
  result=0
  ds_herdr_tab_exists w1 "$DS_PANES_CODER_TAB_ID" "$DS_PANES_CODER_PANE_ID" coder-UI_1 "$DS_PANES_CODER_TERMINAL_ID" "$CURRENT_SOCKET_HEX" || result="$?"
  eq "$result" 2
  herdr_start --reset > "$TEST_TMP/transient-reset.log" 2>&1
  "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/transient-stop.log" 2>&1
  cmp "$TEST_TMP/ownership-before-error" "$ownership_record"
  out="$("$HOME/.local/bin/dsq" status "$workspace")"
  contains "$out" 'unavailable or ownership unverified; record retained'
  python3 - "$DS_TEST_STATE/herdr.jsonl" <<'PY_TRANSIENT'
import json, sys
calls = [json.loads(line) for line in open(sys.argv[1])]
assert not any(c[:2] in (['tab','create'], ['tab','close'], ['pane','close']) for c in calls), calls
PY_TRANSIENT
  rm "$DS_TEST_STATE/$failure"
  "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/transient-retry.log"
  test ! -e "$ownership_record"
done
# Close errors and a genuinely absent herdr executable retain the record too.
herdr_start > "$TEST_TMP/close-failure-start.log"
cp "$ownership_record" "$TEST_TMP/ownership-before-close-error"
touch "$DS_TEST_STATE/herdr-close-fail"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/close-failure-stop.log" 2>&1
cmp "$TEST_TMP/ownership-before-close-error" "$ownership_record"
rm "$DS_TEST_STATE/herdr-close-fail"
PATH="$NO_HERDR_BIN" "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/herdr-absent-stop.log" 2>&1
cmp "$TEST_TMP/ownership-before-close-error" "$ownership_record"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/close-retry.log"
test ! -e "$ownership_record"
# Distinct Herdr servers intentionally share all public IDs and labels. Socket
# keys isolate records, and immutable terminals reject even copied records.
herdr_start > "$TEST_TMP/socket-A-start.log"
cp "$ownership_record" "$TEST_TMP/socket-A-original"
python3 - "$DS_TEST_STATE" <<'PY_SERVER_B'
import json, sys
from pathlib import Path
state = Path(sys.argv[1])
ui = json.loads((state / 'herdr.json').read_text())
for tab in ui['tabs'].values():
    tab['terminal_id'] = 'B-' + tab['terminal_id']
(state / 'herdr-b.json').write_text(json.dumps(ui))
PY_SERVER_B
record_b="$(HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" ds_herdr_record_path "$workspace" UI_1)"
[ "$record_b" != "$ownership_record" ]
: > "$DS_TEST_STATE/herdr.jsonl"
HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/socket-B-stop.log"
cmp "$TEST_TMP/socket-A-original" "$ownership_record"
# Copying the A record into B's filename still fails the encoded socket check.
cp "$ownership_record" "$record_b"
HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/socket-mismatch-stop.log" 2>&1
# Even with the socket field changed, A's immutable terminal IDs do not match B.
SOCKET_B_HEX="$(HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" ds_herdr_socket_hex)"
python3 - "$record_b" "$SOCKET_B_HEX" <<'PY_FORGE_SOCKET'
import sys
from pathlib import Path
p = Path(sys.argv[1])
p.write_text('\n'.join('HERDR_SOCKET_PATH_HEX='+sys.argv[2] if line.startswith('HERDR_SOCKET_PATH_HEX=') else line
                       for line in p.read_text().splitlines())+'\n')
PY_FORGE_SOCKET
HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/terminal-mismatch-stop.log" 2>&1
HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" herdr_start --reset > "$TEST_TMP/terminal-mismatch-reset.log" 2>&1
test -f "$record_b"
python3 - "$DS_TEST_STATE" <<'PY_NO_CROSS_CLOSE'
import json, sys
from pathlib import Path
state = Path(sys.argv[1])
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
assert not any(c[:2] in (['tab','close'], ['pane','close'], ['tab','create']) for c in calls), calls
ui_a = json.loads((state / 'herdr.json').read_text())
ui_b = json.loads((state / 'herdr-b.json').read_text())
assert set(ui_a['tabs']) == set(ui_b['tabs'])
for key in ui_a['tabs']:
    a, b = ui_a['tabs'][key], ui_b['tabs'][key]
    assert (a['tab_id'], a['pane_id'], a['label']) == (b['tab_id'], b['pane_id'], b['label'])
    assert a['terminal_id'] != b['terminal_id']
PY_NO_CROSS_CLOSE
rm "$record_b"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/socket-A-cleanup.log"
test ! -e "$ownership_record"
# A renamed presentation label is not ownership. Retry a pending viewer without
# duplicating tabs or commands; teardown also works before rename succeeds.
for recovery in retry teardown; do
  : > "$DS_TEST_STATE/herdr.jsonl"
  touch "$DS_TEST_STATE/pane-rename-fail-once"
  herdr_start > "$TEST_TMP/rename-failure-$recovery.log" 2>&1
  ds_herdr_load_record "$workspace" UI_1
  eq "$DS_PANES_CODER_READY" 0
  pending_tab="$DS_PANES_CODER_TAB_ID"
  pending_pane="$DS_PANES_CODER_PANE_ID"
  pending_terminal="$DS_PANES_CODER_TERMINAL_ID"
  ds_herdr_valid_id "$pending_terminal"
  ds_herdr_tab_exists w1 "$pending_tab" "$pending_pane" coder-UI_1 "$pending_terminal" "$CURRENT_SOCKET_HEX"
  if [ "$recovery" = retry ]; then
    herdr_start > "$TEST_TMP/rename-recovery.log"
    ds_herdr_load_record "$workspace" UI_1
    eq "$DS_PANES_CODER_TAB_ID" "$pending_tab"
    eq "$DS_PANES_CODER_TERMINAL_ID" "$pending_terminal"
    eq "$DS_PANES_CODER_READY" 1
    python3 - "$DS_TEST_STATE/herdr.jsonl" <<'PY_RENAME_RETRY'
import json, sys
calls = [json.loads(line) for line in open(sys.argv[1])]
assert sum(c[:2] == ['tab','create'] for c in calls) == 2
assert sum(c[:2] == ['pane','run'] for c in calls) == 2
PY_RENAME_RETRY
  fi
  "$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/rename-recovery-stop.log"
  test ! -e "$ownership_record"
done
# A user split inside a viewer tab is outside DeltaSquad's ownership.
herdr_start > "$TEST_TMP/split-start.log"
ds_herdr_load_record "$workspace" UI_1
split_tab="$DS_PANES_CODER_TAB_ID"
viewer_pane="$DS_PANES_CODER_PANE_ID"
python3 - "$DS_TEST_STATE" "$split_tab" <<'PY_USER_SPLIT'
import json, sys
from pathlib import Path
state, tab_id = Path(sys.argv[1]), sys.argv[2]
store = state / 'herdr.json'
ui = json.loads(store.read_text())
user = {'workspace_id':'w1', 'tab_id':tab_id, 'pane_id':'w1:p990',
        'terminal_id':'user-terminal-990', 'label':'personal shell', 'cwd':'/user/work',
        'contents':'unsaved user work'}
ui['tabs'][tab_id]['extra_panes'] = [user]
store.write_text(json.dumps(ui))
(state / 'user-pane-before.json').write_text(json.dumps(user))
PY_USER_SPLIT
: > "$DS_TEST_STATE/herdr.jsonl"
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/split-stop.log"
test ! -e "$ownership_record"
python3 - "$DS_TEST_STATE" "$split_tab" "$viewer_pane" <<'PY_USER_PRESERVED'
import json, sys
from pathlib import Path
state, tab_id, viewer = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
ui = json.loads((state / 'herdr.json').read_text())
user = json.loads((state / 'user-pane-before.json').read_text())
tab = ui['tabs'][tab_id]
live = dict(tab, label=tab['pane_label'])
assert {key: live[key] for key in user} == user, 'user pane changed'
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
assert ['pane','close',viewer] in calls
assert not any(c[:2] == ['tab','close'] for c in calls), calls
assert not any(len(c)>2 and c[2] == user['pane_id'] for c in calls), 'user pane was addressed'
PY_USER_PRESERVED
# Fail the final ownership write after a pending viewer is queued. Its durable
# pre-queue READY=1 must prevent a duplicate attach on the next real start.
export DS_TEST_REAL_MV="$(command -v mv)"
cat > "$STUB_BIN/mv" <<'SH_MV'
#!/bin/bash
for last in "$@"; do :; done
if [ -f "$DS_TEST_STATE/fail-record-write" ]; then
  case "$last" in "$HOME/.config/deltasquad/herdr-panes/"*.env) exit 1 ;; esac
fi
exec "$DS_TEST_REAL_MV" "$@"
SH_MV
chmod +x "$STUB_BIN/mv"
hash -r
touch "$DS_TEST_STATE/pane-rename-fail-once"
herdr_start > "$TEST_TMP/intent-pending.log" 2>&1
ds_herdr_load_record "$workspace" UI_1
intent_pane="$DS_PANES_CODER_PANE_ID"
eq "$DS_PANES_CODER_READY" 0
: > "$DS_TEST_STATE/herdr.jsonl"
DS_TEST_FAIL_AFTER_RUN=1 herdr_start > "$TEST_TMP/intent-write-failure.log" 2>&1
test -f "$DS_TEST_STATE/fail-record-write"
ds_herdr_load_record "$workspace" UI_1
eq "$DS_PANES_CODER_READY" 1
rm "$DS_TEST_STATE/fail-record-write"
herdr_start > "$TEST_TMP/intent-retry.log"
python3 - "$DS_TEST_STATE/herdr.jsonl" "$intent_pane" <<'PY_NO_DUPLICATE'
import json, sys
calls = [json.loads(line) for line in open(sys.argv[1])]
assert sum(c[:3] == ['pane','run',sys.argv[2]] for c in calls) == 1, calls
PY_NO_DUPLICATE
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/intent-cleanup.log"
echo 'PASS T13: verified pane-only cleanup preserves user splits; durable pre-queue intent prevents duplicates; socket/terminal safety and retries'




# Execute the actual helper from a symlink whose path contains spaces.
# Cooperative children remain in their inherited process groups and honor TERM;
# these tests make no claim about setsid-detached or TERM-ignoring processes.
ln -s "$ROOT_DIR/bin/deltasquad-attach" "$TEST_TMP/viewer with spaces"
custom_start --session watch --no-panes "$workspace" > "$TEST_TMP/watch.log"
REAL_AWK="$(command -v awk)"
export DS_TEST_REAL_AWK="$REAL_AWK"
cat > "$STUB_BIN/awk" <<'PY_AWK'
#!/usr/bin/env python3
import json, os, signal, subprocess, sys
from pathlib import Path
payload = sys.stdin.buffer.read()
state = Path(os.environ['DS_TEST_STATE'])
if os.environ.get('DS_TEST_OWNER_FAILURE') and 'mode=ownership' in sys.argv:
    sys.exit(9)
if os.environ.get('DS_TEST_HOLD_PARSER') and b'"working"' in payload:
    child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()'])
    def stop(signum, frame):
        child.terminate()
        child.wait()
        (state / 'open-child.stopped').write_text('parser reaped')
        sys.exit(0)
    signal.signal(signal.SIGTERM, stop)
    (state / 'open-child.json').write_text(json.dumps([os.getpid(), child.pid]))
    while True:
        signal.pause()
sys.exit(subprocess.run([os.environ['DS_TEST_REAL_AWK']] + sys.argv[1:], input=payload).returncode)
PY_AWK
chmod +x "$STUB_BIN/awk"
hash -r
result=0
DS_TEST_OWNER_FAILURE=1 ds_herdr_tab_exists w1 w1:t900 w1:p900 'personal terminal' A-terminal-900 "$CURRENT_SOCKET_HEX" || result="$?"
eq "$result" 2
result=0
DS_TEST_OWNER_FAILURE=1 ds_herdr_close_viewer w1 w1:t900 w1:p900 'personal terminal' A-terminal-900 "$CURRENT_SOCKET_HEX" 2>/dev/null || result="$?"
eq "$result" 2
for termination in normal term parser reporter; do
  : > "$DS_TEST_STATE/herdr.jsonl"
  rm -f "$DS_TEST_STATE/events.pid" "$DS_TEST_STATE/events.stopped" "$DS_TEST_STATE/done.reported" "$DS_TEST_STATE/attach-ready" "$DS_TEST_STATE/open-child.json" "$DS_TEST_STATE/open-child.stopped"
  mkfifo "$DS_TEST_STATE/attach-ready"
  python3 - "$TEST_TMP/viewer with spaces" "$DS_TEST_STATE" "$termination" <<'PY_VIEWER'
import json, os, signal, subprocess, sys, time
from pathlib import Path
entry, state, termination = sys.argv[1], Path(sys.argv[2]), sys.argv[3]
env = dict(os.environ, TMPDIR=str(state))
if termination != 'normal':
    env['DS_TEST_ATTACH_HOLD'] = '1'
if termination == 'parser':
    env['DS_TEST_HOLD_PARSER'] = '1'
if termination == 'reporter':
    env['DS_TEST_HOLD_REPORTER'] = '1'
proc = subprocess.Popen([entry, 'coder-watch', 'w1:p9', 'coder', 'custom', 'coder-watch'], env=env)
try:
    if termination != 'normal':
        deadline = time.monotonic() + 10
        marker = 'done.reported' if termination == 'term' else 'open-child.json'
        while not (state / marker).exists():
            assert proc.poll() is None, 'viewer exited before event delivery'
            assert time.monotonic() < deadline, 'event delivery timed out'
            time.sleep(.02)
        proc.send_signal(signal.SIGTERM)
    code = proc.wait(timeout=10)
    assert code == (0 if termination == 'normal' else 143), code
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait()
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
reports = [c for c in calls if c[:2] == ['pane', 'report-agent']]
expected = ['idle'] if termination == 'parser' else ['idle', 'working'] if termination == 'reporter' else ['idle', 'working', 'blocked', 'idle']
assert [c[c.index('--state')+1] for c in reports] == expected, reports
if termination in ('parser', 'reporter'):
    assert (state / 'open-child.stopped').exists(), 'active child cleanup did not run'
    for child_pid in json.loads((state / 'open-child.json').read_text()):
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise AssertionError('orphan active ' + termination + ' child: ' + str(child_pid))
assert ['agent', 'rename', 'w1:p9', 'coder-watch'] in calls
assert any('--display-agent' in c and c[c.index('--display-agent')+1] == 'Coder · custom' for c in calls)
assert any(c[:2] == ['pane', 'release-agent'] for c in calls)
assert '--clear-title' in calls[-1] and '--clear-display-agent' in calls[-1], calls[-1]
assert (state / 'events.stopped').exists(), 'event process did not terminate cleanly'
pid = int((state / 'events.pid').read_text())
try:
    os.kill(pid, 0)
except ProcessLookupError:
    pass
else:
    raise AssertionError('orphan event listener: ' + str(pid))
assert not list(state.glob('deltasquad-events.*')), 'FIFO directory leaked'
assert json.loads((state / 'coder-watch.json').read_text())['live'], 'viewer killed underlying worker'
PY_VIEWER
done
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/watch-stop.log"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T14: ordered live states; EXIT/TERM terminate cooperative process groups and reap tracked children; hc worker preserved'
echo 'Smoke suite complete: all available checks passed.'
