#!/bin/bash
# shellcheck source=tests/helpers.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helpers.sh"

bootstrap
/bin/bash scripts/setup.sh --preset "$ROOT_DIR/presets/agy-codex.env" --no-doctor > "$TEST_TMP/setup-doctor.log"

# An allowlisted PATH proves herdr is truly absent even on a developer machine
# with it installed. These are external executables, not DeltaSquad overrides.
NO_HERDR_BIN="$TEST_TMP/no-herdr-bin"
mkdir -p "$NO_HERDR_BIN"
for tool in bash shasum sha256sum dirname readlink uname git grep head python3 awk cksum od tr sed tail find rm mv chmod mktemp basename cut sort wc date ln mkdir rmdir sleep; do
  if command -v "$tool" >/dev/null 2>&1; then ln -s "$(command -v "$tool")" "$NO_HERDR_BIN/$tool"; fi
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
for option in -V -v --version version; do eq "$(bin/deltasquad "$option")" 'dsq 0.1.0'; done
for option in help -h --help; do
  out="$(bin/deltasquad "$option")"; contains "$out" --no-panes; contains "$out" 'Usage:'
done
for subcommand in runs gc; do contains "$(bin/deltasquad "$subcommand" --help)" 'Usage:'; done
cp "$(ds_active_config_path)" "$TEST_TMP/doctor-active"
ds_write_env_file "$(ds_active_config_path)" '' custom stub-agent custom stub-agent custom stub-agent
rm "$NO_HERDR_BIN/hc"
if out="$(PATH="$NO_HERDR_BIN" "$HOME/.local/bin/dsq" doctor)"; then fail 'doctor missing hc'; fi
contains "$out" 'hc missing'; contains "$out" '1 failed'
ln -s "$STUB_BIN/hc" "$NO_HERDR_BIN/hc"
out="$(PATH="$NO_HERDR_BIN" "$HOME/.local/bin/dsq" doctor)"
contains "$out" 'Auditor isolation is not hard'
# Use copied contracts, so a missing-file check never edits the source role tree.
rm "$HOME/.config/deltasquad/roles"
mkdir "$TEST_TMP/doctor-roles"
cp roles/lead.md roles/builder.md "$TEST_TMP/doctor-roles/"
ln -s "$TEST_TMP/doctor-roles" "$HOME/.config/deltasquad/roles"
if out="$(PATH="$NO_HERDR_BIN" "$HOME/.local/bin/dsq" doctor)"; then fail 'doctor missing contract'; fi
contains "$out" "Role 'auditor' config missing"; contains "$out" '1 failed'
rm "$HOME/.config/deltasquad/roles"
ln -s "$ROOT_DIR/roles" "$HOME/.config/deltasquad/roles"
ds_write_env_file "$(ds_active_config_path)" '' invalid unused custom stub-agent custom stub-agent
if out="$(PATH="$NO_HERDR_BIN" "$HOME/.local/bin/dsq" doctor)"; then fail 'doctor invalid adapter'; fi
contains "$out" '2 failed'
cp "$TEST_TMP/doctor-active" "$(ds_active_config_path)"
echo 'PASS T13: all version/help aliases; doctor succeeds with optional herdr absent'

eq "$(ds_herdr_agent_name lead FEAT_1)" lead-feat_1
name="$(ds_herdr_agent_name auditor AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA)"
[ "${#name}" -le 32 ]; [[ "$name" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
name="$(ds_herdr_agent_name '9!Bad Role' 'FEAT /;$(touch nope)')"
[[ "$name" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]
for state in idle working blocked "done" error unrelated; do
  case "$state" in idle|done) expected=idle ;; working|blocked) expected="$state" ;; *) expected=unknown ;; esac
  eq "$(ds_herdr_map_hc_state "$state")" "$expected"
done
eq "$(ds_herdr_role_badge auditor codex)" 'γ Auditor · codex (RO)'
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
    ('{"decoy":{"tab_id":"wrong"},"result":{"tab_id":"primary"}}', 'tab_id', 'primary\n'),
    ('{"decoy":{"pane_id":"wrong"},"result":{"root_pane":{"pane_id":"primary"}}}', 'pane_id', 'primary\n'),
    ('{"decoy":{"terminal_id":"wrong"},"pane":{"terminal_id":"primary"}}', 'terminal_id', 'primary\n'),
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
eq "$(ds_herdr_role_badge lead agy)" 'α Lead · agy'
eq "$(ds_herdr_role_badge builder claude)" 'β Builder · claude'
python3 - "$ROOT_DIR/lib/json.awk" <<'PY_PERMISSIONS'
import json, os, subprocess, sys
payload=json.dumps({'permissions': {'allow': ['a','quote "\n中文'], 'deny':['b']}})
r=subprocess.run(['awk','-v','mode=agy_permissions','-f',sys.argv[1]],input=payload,text=True,capture_output=True,env=dict(os.environ,LC_ALL="C"))
assert r.returncode==0, r.stderr
assert [(key,json.loads(value)) for key,value in (s.split('\t',1) for s in r.stdout.splitlines())] == [('allow','a'),('allow','quote "\n中文'),('deny','b')]
for bad in ['{"permissions":{"allow":[1]}}','{"permissions":{"deny":"x"}}','{"permissions":{"allow":["ok",null]}}']:
    r=subprocess.run(['awk','-v','mode=agy_permissions','-f',sys.argv[1]],input=bad,text=True,capture_output=True,env=dict(os.environ,LC_ALL="C"))
    assert r.returncode!=0 and not r.stdout
PY_PERMISSIONS
echo 'PASS T13: names/state mapping; null, nested/escaped JSON and malformed input match with/without Python'


sidebar_fixture="$TEST_TMP/sidebar-checkout"
mkdir -p "$sidebar_fixture"
cp -R bin lib adapters "$sidebar_fixture/"
cp deltasquad.env "$sidebar_fixture/"
cat > "$STUB_BIN/herdr" <<'PY_HERDR'
#!/usr/bin/env python3
import fcntl, json, os, sys
from pathlib import Path
state = Path(os.environ['DS_TEST_STATE'])
args = sys.argv[1:]
# Coordinate only the external UI boundary, before its own state lock. This
# permits an incorrectly unlocked stop to proceed and expose the core race.
if os.environ.get('DS_TEST_UI_HOLD') and args[:2] == ['pane', os.environ['DS_TEST_UI_HOLD']]:
    import time
    (state / 'ui-boundary-ready').touch()
    deadline=time.monotonic()+15
    while not (state / 'ui-boundary-release').exists():
        assert time.monotonic()<deadline, 'Herdr boundary timed out'
        time.sleep(.01)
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
elif args[:2] == ['pane', 'wait-output']:
    assert args == ['pane', 'wait-output', args[2], '--regex', r'\S', '--timeout', '3000'], args
    assert any(tab['pane_id'] == args[2] for tab in ui['tabs'].values()), 'missing viewer shell'
    wait_status = int(os.environ.get('DS_TEST_WAIT_OUTPUT_STATUS', '0'))
    if wait_status:
        print('simulated shell-readiness timeout/failure', file=sys.stderr)
        sys.exit(wait_status)
    print('shell prompt')
elif args[:2] == ['pane', 'run']:
    calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
    pane_calls = [c for c in calls if c[:1] == ['pane'] and len(c) > 2 and c[2] == args[2]]
    assert pane_calls[-2:-1] == [['pane', 'wait-output', args[2], '--regex', r'\S', '--timeout', '3000']], 'pane run must follow shell-readiness wait'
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
        for role in ('BUILDER', 'AUDITOR'):
            if fields.get(role+'_PANE_ID') == args[2]:
                intents.append(fields.get(role+'_READY'))
    assert intents == ['1'], 'launch intent was not persisted before pane run'
    if os.environ.get('DS_TEST_PANE_RUN_FAIL'):
        sys.exit(1)
    if os.environ.get('DS_TEST_FAIL_AFTER_RUN'):
        (state / 'fail-record-write').touch()
        records.chmod(0o500)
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
    if '--message' in args and option('--message') == 'hc: error':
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
        if os.environ.get('DS_TEST_LEAD_DRIFT'):
            ui['tabs']['w1:t1']['terminal_id'] = 'replaced-terminal'
            save()
        sys.exit(1)
else:
    raise AssertionError('unexpected herdr argv: ' + repr(args))
save()
PY_HERDR
chmod +x "$STUB_BIN/herdr"
# Round 2: viewer mount and teardown must share the worker lifecycle lock.
python3 - "$ROOT_DIR" "$TEST_TMP/concurrent-sidebar" "$DS_TEST_STATE" <<'PY_UI_LIFECYCLE'
import hashlib, json, os, subprocess, sys, time
from pathlib import Path
root,w,state=map(Path,sys.argv[1:]); w.mkdir()
scope=hashlib.sha256(str(w.resolve()).encode()).hexdigest()[:6]
socket=str(w/'herdr.sock')
env=dict(os.environ,HERDR_ENV='1',HERDR_WORKSPACE_ID='w1',HERDR_TAB_ID='w1:t1',HERDR_PANE_ID='w1:p1',HERDR_SOCKET_PATH=socket)
model='stub-agent --prompt "{PROMPT}"'
start=[str(root/'bin/deltasquad-start')]
for role in ('lead','builder','auditor'): start+=['--'+role+'-cli','custom','--'+role+'-model',model]
start+=[str(w)]; stop=[str(root/'bin/deltasquad-stop'),str(w)]
workers=[state/(role+'-'+scope+'.json') for role in ('builder','auditor')]
record=Path(os.environ['HOME'])/'.config/deltasquad/herdr-panes'/(hashlib.sha256(str(w.resolve()).encode()+b'\0'+socket.encode()).hexdigest()+'.env')
ready=state/'ui-boundary-ready'; release=state/'ui-boundary-release'
def wait_for(predicate):
    deadline=time.monotonic()+10
    while not predicate():
        assert time.monotonic()<deadline,'Herdr lifecycle synchronization timed out'
        time.sleep(.01)
def finish(p):
    out,err=p.communicate(timeout=15)
    assert p.returncode==0,(p.args,p.returncode,out,err)
for first,second,boundary in ((start,stop,'get'),(stop,start,'close')):
    if first==stop: subprocess.run(start,env=env,check=True,capture_output=True)
    ready.unlink(missing_ok=True); release.unlink(missing_ok=True)
    a=subprocess.Popen(first,env=dict(env,DS_TEST_UI_HOLD=boundary),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    b=None
    try:
        wait_for(lambda:ready.exists() or a.poll() is not None)
        assert a.poll() is None,a.communicate()
        before={p:p.read_bytes() for p in workers}
        b=subprocess.Popen(second,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        time.sleep(.3)
        assert (w/'.workflow/.run-lock').is_dir(),'Herdr mutation escaped the lifecycle lock'
        assert b.poll() is None,('opposing command interleaved with Herdr mutation',b.communicate())
        assert all(p.read_bytes()==before[p] for p in workers),'worker teardown interleaved with viewer mount'
        release.touch(); finish(a); finish(b)
        if first==start:
            assert not any(p.exists() for p in workers) and not record.exists()
            ui=json.loads((state/'herdr.json').read_text())
            assert set(ui['tabs'])=={'w1:t1'},ui
        else:
            assert all(json.loads(p.read_text())['live'] for p in workers)
            fields=dict(line.split('=',1) for line in record.read_text().splitlines())
            assert fields['BUILDER_READY']==fields['AUDITOR_READY']=='1'
            ui=json.loads((state/'herdr.json').read_text())
            assert {tab['label'] for key,tab in ui['tabs'].items() if key!='w1:t1'}=={'builder-'+scope,'auditor-'+scope},ui
        assert not (w/'.workflow/.run-lock').exists()
    finally:
        release.touch()
        for p in (a,b):
            if p is not None and p.poll() is None: p.kill(); p.communicate(timeout=5)
subprocess.run(stop,env=env,check=True,capture_output=True)
assert not record.exists() and not any(p.exists() for p in workers)
print('PASS T13: Herdr-enabled start/stop serialize viewer mount/teardown in both orders, with consistent workers and ownership')
PY_UI_LIFECYCLE

workspace="$TEST_TMP/sidebar workspace with spaces"
mkdir -p "$workspace"
scope="$(ds_workspace_id "$workspace")"
export HERDR_SOCKET_PATH="$TEST_TMP/herdr socket A.sock"
export DS_TEST_SOCKET_B="$TEST_TMP/herdr socket B.sock"
CURRENT_SOCKET_HEX="$(ds_herdr_socket_hex)"
ownership_record="$(ds_herdr_record_path "$workspace")"
: > "$DS_TEST_STATE/herdr.jsonl"
# Plain terminal, opt-out flag, env opt-out, and invalid context make no UI calls.
custom_start "$workspace" > "$TEST_TMP/plain.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 \
  custom_start --no-panes "$workspace" > "$TEST_TMP/no-panes.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 DELTASQUAD_HERDR_PANES=0 \
  custom_start "$workspace" > "$TEST_TMP/env-no-panes.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID='bad context' HERDR_PANE_ID=w1:p1 \
  custom_start "$workspace" > "$TEST_TMP/invalid-context.log"
HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 HERDR_SOCKET_PATH='' \
  custom_start "$workspace" > "$TEST_TMP/missing-socket.log"
test ! -s "$DS_TEST_STATE/herdr.jsonl"
test ! -e "$workspace/.workflow/.herdr-panes"
herdr_start() {
  HERDR_ENV=1 HERDR_WORKSPACE_ID=w1 HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 \
    "$sidebar_fixture/bin/deltasquad" start --lead-cli custom --lead-model "$CUSTOM_MODEL" \
      --builder-cli custom --builder-model "$CUSTOM_MODEL" --auditor-cli custom --auditor-model "$CUSTOM_MODEL" \
      "$workspace" "$@"
}
touch "$DS_TEST_STATE/lead-retry"
DS_TEST_LEAD_DELAY=1 herdr_start > "$TEST_TMP/sidebar.log"
test -f "$ownership_record"
ds_herdr_load_record "$workspace"
eq "$DS_PANES_SCHEMA_VERSION" 1
[[ "${ownership_record##*/}" =~ ^[0-9a-f]{64}\.env$ ]]
python3 - "$ownership_record" <<'PY_PRIVATE'
import stat, sys
from pathlib import Path
p=Path(sys.argv[1]); rows=dict(line.split('=',1) for line in p.read_text().splitlines())
assert len(rows)==15 and rows['SCHEMA_VERSION']=='1' and 'SESSION' not in rows, rows
assert stat.S_IMODE(p.stat().st_mode)==0o600
assert stat.S_IMODE(p.parent.stat().st_mode)==0o700
PY_PRIVATE
first_builder="$DS_PANES_BUILDER_TAB_ID"
first_auditor="$DS_PANES_AUDITOR_TAB_ID"
herdr_start > "$TEST_TMP/reuse.log"
ds_herdr_load_record "$workspace"
eq "$DS_PANES_BUILDER_TAB_ID" "$first_builder"; eq "$DS_PANES_AUDITOR_TAB_ID" "$first_auditor"
out="$("$HOME/.local/bin/dsq" status "$workspace")"
contains "$out" 'Herdr sidebar:'; contains "$out" '(mounted)'
python3 - "$DS_TEST_STATE" "$workspace" "$sidebar_fixture" <<'PY_SIDEBAR'
import json, shlex, sys
from pathlib import Path
state, workspace, root = map(Path, sys.argv[1:])
import hashlib
scope=hashlib.sha256(str(workspace.resolve()).encode()).hexdigest()[:6]
calls = [json.loads(line) for line in (state / 'herdr.jsonl').read_text().splitlines()]
creates = [c for c in calls if c[:2] == ['tab', 'create']]
assert len(creates) == 2, creates
assert {c[c.index('--label') + 1] for c in creates} == {'builder-'+scope, 'auditor-'+scope}
assert all('--no-focus' in c and c[c.index('--cwd')+1] == str(workspace) for c in creates)
assert ['tab', 'rename', 'w1:t1', 'lead-'+scope] in calls
assert ['pane', 'rename', 'w1:p1', 'lead-'+scope] in calls
assert calls.count(['agent', 'rename', 'w1:p1', 'lead-'+scope]) >= 2, 'Lead registration retry missing'
metadata = [c for c in calls if c[:2] == ['pane', 'report-metadata'] and '--display-agent' in c]
assert {c[c.index('--display-agent')+1] for c in metadata} == {'α Lead · custom', 'β Builder · custom', 'γ Auditor · custom (RO)'}
runs = [c for c in calls if c[:2] == ['pane', 'run']]
assert len(runs) == 2
waits = [c for c in calls if c[:2] == ['pane', 'wait-output']]
assert len(waits) == 2, 'reattach must not repeat waits or commands'
for call in runs:
    prior = [c for c in calls[:calls.index(call)] if c[:1] == ['pane'] and len(c) > 2 and c[2] == call[2]]
    assert prior[-1] == ['pane', 'wait-output', call[2], '--regex', r'\S', '--timeout', '3000'], prior
    argv = shlex.split(call[3])
    role = argv[3]
    assert argv == [str(root / 'lib/herdr-attach.sh'), role+'-'+scope, call[2], role, 'custom', role+'-'+scope], argv
assert not any(c[:2] in (['tab', 'focus'], ['pane', 'focus']) for c in calls)
PY_SIDEBAR
# A manually closed tab is replaced, not duplicated. Reset closes both current
# viewers; stop clears Lead metadata, closes viewers, and removes the record.
herdr tab close "$first_builder" >/dev/null
herdr_start > "$TEST_TMP/remount.log"
herdr_start --new > "$TEST_TMP/sidebar-reset.log"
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
# Shell-readiness timeout/error is best effort: both viewer commands still
# queue once, and reuse does not wait or attach again.
for wait_status in 1 2; do
  : > "$DS_TEST_STATE/herdr.jsonl"
  DS_TEST_WAIT_OUTPUT_STATUS="$wait_status" herdr_start > "$TEST_TMP/wait-output-$wait_status.log" 2>&1
  reject grep -Fq 'simulated shell-readiness timeout/failure' "$TEST_TMP/wait-output-$wait_status.log"
  ds_herdr_load_record "$workspace"
  eq "$DS_PANES_BUILDER_READY" 1; eq "$DS_PANES_AUDITOR_READY" 1
  herdr_start > /dev/null
  python3 - "$DS_TEST_STATE/herdr.jsonl" <<'PY_WAIT_FAILURE'
import json, sys
calls = [json.loads(line) for line in open(sys.argv[1])]
runs = [(i,c) for i,c in enumerate(calls) if c[:2] == ['pane','run']]
waits = [c for c in calls if c[:2] == ['pane','wait-output']]
assert len(runs) == len(waits) == 2, calls
for index, run in runs:
    prior = [c for c in calls[:index] if c[:1] == ['pane'] and len(c) > 2 and c[2] == run[2]]
    assert prior[-1] == ['pane','wait-output',run[2],'--regex',r'\S','--timeout','3000'], prior
PY_WAIT_FAILURE
  "$HOME/.local/bin/dsq" stop "$workspace" > /dev/null
done
# Every UI command can fail without preventing worker/Lead startup or teardown.
touch "$DS_TEST_STATE/herdr-fail"
herdr_start > "$TEST_TMP/ui-failure.log" 2> "$TEST_TMP/ui-failure.err"
contains "$(cat "$TEST_TMP/ui-failure.err")" '! Herdr sidebar:'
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
eq "$(ds_herdr_record_path "$TEST_TMP/sidebar alias")" "$ownership_record"
[ "$(HERDR_SOCKET_PATH=other ds_herdr_record_path "$workspace")" != "$ownership_record" ]
[ "$(ds_herdr_record_path "$TEST_TMP")" != "$ownership_record" ]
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
p.write_text('\n'.join('BUILDER_TAB_ID=w1:t900' if s.startswith('BUILDER_TAB_ID=') else
                       'BUILDER_PANE_ID=w1:p900' if s.startswith('BUILDER_PANE_ID=') else s for s in lines)+'\n')
PY_FORGE_WORKSPACE
herdr_start --new > "$TEST_TMP/forged-reset.log"
cp "$ownership_record" "$TEST_TMP/private-original"
# Tamper the private file too: syntax and same-workspace IDs still do not
# establish live label ownership. The foreign tab must survive this attempt.
python3 - "$ownership_record" <<'PY_TAMPER_PRIVATE'
import sys
from pathlib import Path
p = Path(sys.argv[1])
p.write_text('\n'.join('BUILDER_TAB_ID=w1:t900' if s.startswith('BUILDER_TAB_ID=') else
                       'BUILDER_PANE_ID=w1:p900' if s.startswith('BUILDER_PANE_ID=') else s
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
result=0; ds_herdr_tab_exists w1 w1:t404 w1:p404 "builder-$scope" missing-terminal "$CURRENT_SOCKET_HEX" || result="$?"; eq "$result" 1
result=0; ds_herdr_tab_exists w1 w1:t900 w1:p1 'personal terminal' A-terminal-900 "$CURRENT_SOCKET_HEX" || result="$?"; eq "$result" 2
for failure in herdr-list-fail herdr-list-malformed herdr-list-unexpected; do
  herdr_start > "$TEST_TMP/transient-start.log"
  cp "$ownership_record" "$TEST_TMP/ownership-before-error"
  ds_herdr_load_record "$workspace"
  : > "$DS_TEST_STATE/herdr.jsonl"
  touch "$DS_TEST_STATE/$failure"
  result=0
  ds_herdr_tab_exists w1 "$DS_PANES_BUILDER_TAB_ID" "$DS_PANES_BUILDER_PANE_ID" "builder-$scope" "$DS_PANES_BUILDER_TERMINAL_ID" "$CURRENT_SOCKET_HEX" || result="$?"
  eq "$result" 2
  herdr_start --new > "$TEST_TMP/transient-reset.log" 2>&1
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
test ! -e "$workspace/.workflow/.run-lock"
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
record_b="$(HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" ds_herdr_record_path "$workspace")"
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
HERDR_SOCKET_PATH="$DS_TEST_SOCKET_B" herdr_start --new > "$TEST_TMP/terminal-mismatch-reset.log" 2>&1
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
  ds_herdr_load_record "$workspace"
  eq "$DS_PANES_BUILDER_READY" 0
  pending_tab="$DS_PANES_BUILDER_TAB_ID"
  pending_pane="$DS_PANES_BUILDER_PANE_ID"
  pending_terminal="$DS_PANES_BUILDER_TERMINAL_ID"
  ds_herdr_valid_id "$pending_terminal"
  ds_herdr_tab_exists w1 "$pending_tab" "$pending_pane" "builder-$scope" "$pending_terminal" "$CURRENT_SOCKET_HEX"
  if [ "$recovery" = retry ]; then
    herdr_start > "$TEST_TMP/rename-recovery.log"
    ds_herdr_load_record "$workspace"
    eq "$DS_PANES_BUILDER_TAB_ID" "$pending_tab"
    eq "$DS_PANES_BUILDER_TERMINAL_ID" "$pending_terminal"
    eq "$DS_PANES_BUILDER_READY" 1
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
ds_herdr_load_record "$workspace"
split_tab="$DS_PANES_BUILDER_TAB_ID"
viewer_pane="$DS_PANES_BUILDER_PANE_ID"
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
# Fail the final real filesystem write after Herdr accepts the queued command.
# The external Herdr stub makes the private directory read-only at that point.
touch "$DS_TEST_STATE/pane-rename-fail-once"
herdr_start > "$TEST_TMP/intent-pending.log" 2>&1
ds_herdr_load_record "$workspace"
intent_pane="$DS_PANES_BUILDER_PANE_ID"
eq "$DS_PANES_BUILDER_READY" 0
: > "$DS_TEST_STATE/herdr.jsonl"
DS_TEST_FAIL_AFTER_RUN=1 herdr_start > "$TEST_TMP/intent-write-failure.log" 2>&1
test -f "$DS_TEST_STATE/fail-record-write"
ds_herdr_load_record "$workspace"
eq "$DS_PANES_BUILDER_READY" 1
chmod 700 "$HOME/.config/deltasquad/herdr-panes"
rm "$DS_TEST_STATE/fail-record-write"
herdr_start > "$TEST_TMP/intent-retry.log"
python3 - "$DS_TEST_STATE/herdr.jsonl" "$intent_pane" <<'PY_NO_DUPLICATE'
import json, sys
calls = [json.loads(line) for line in open(sys.argv[1])]
assert sum(c[:3] == ['pane','run',sys.argv[2]] for c in calls) == 1, calls
PY_NO_DUPLICATE
"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/intent-cleanup.log"
# A failed pane run must persist cleared state before returning to the caller.
DS_TEST_PANE_RUN_FAIL=1 herdr_start > "$TEST_TMP/pane-run-failure.log" 2>&1
ds_herdr_load_record "$workspace"
eq "$DS_PANES_BUILDER_PANE_ID" ''; eq "$DS_PANES_AUDITOR_PANE_ID" ''
eq "$DS_PANES_BUILDER_READY" 0; eq "$DS_PANES_AUDITOR_READY" 0
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null
# The schema is mandatory and legacy records cannot authorize UI mutations.
# Let Lead registration finish before testing invalid-record teardown alone.
DS_TEST_LEAD_DELAY=1 herdr_start > /dev/null
cp "$ownership_record" "$TEST_TMP/schema-record"
sed '/^SCHEMA_VERSION=/d' "$ownership_record" > "$TEST_TMP/legacy-record"
cp "$TEST_TMP/legacy-record" "$ownership_record"
reject ds_herdr_load_record "$workspace"
: > "$DS_TEST_STATE/herdr.jsonl"
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null 2>&1
python3 - "$DS_TEST_STATE/herdr.jsonl" <<'PY_INVALID_SCHEMA'
import json, sys
calls=[json.loads(s) for s in open(sys.argv[1])]
assert all(c[:2]==['pane','get'] for c in calls), calls
PY_INVALID_SCHEMA
cp "$TEST_TMP/schema-record" "$ownership_record"
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null
# Background Lead registration stops if the immutable terminal changes.
: > "$DS_TEST_STATE/herdr.jsonl"
touch "$DS_TEST_STATE/lead-retry"
DS_TEST_LEAD_DRIFT=1 DS_TEST_LEAD_DELAY=1 herdr_start > /dev/null
ds_herdr_load_record "$workspace"
python3 - "$DS_TEST_STATE" "$DS_PANES_LEAD_TERMINAL_ID" "$scope" <<'PY_DRIFT'
import json, sys
from pathlib import Path
state=Path(sys.argv[1]); calls=[json.loads(s) for s in (state/'herdr.jsonl').read_text().splitlines()]
assert calls.count(['agent','rename','w1:p1','lead-'+sys.argv[3]]) == 1, calls
p=state/'herdr.json'; ui=json.loads(p.read_text())
assert ui['tabs']['w1:t1']['terminal_id']=='replaced-terminal'
ui['tabs']['w1:t1']['terminal_id']=sys.argv[2]; p.write_text(json.dumps(ui))
PY_DRIFT
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null
# Missing hooks are warnings, not runtime failures.
cp "$(ds_active_config_path)" "$TEST_TMP/hook-active"
ds_write_env_file "$(ds_active_config_path)" '' codex x codex x codex x
out="$("$HOME/.local/bin/dsq" doctor)"
contains "$out" "herdr integration 'codex' not installed"; contains "$out" '0 failed'
cp "$TEST_TMP/hook-active" "$(ds_active_config_path)"
echo 'PASS T13: verified pane-only cleanup preserves user splits; durable pre-queue intent prevents duplicates; shell-readiness precedes run despite wait failures; socket/terminal safety and retries'




# Execute the actual helper from a symlink whose path contains spaces.
# Cooperative children remain in their inherited process groups and honor TERM;
# these tests make no claim about setsid-detached or TERM-ignoring processes.
ln -s "$ROOT_DIR/lib/herdr-attach.sh" "$TEST_TMP/viewer with spaces"
custom_start --no-panes "$workspace" > "$TEST_TMP/watch.log"
touch "$DS_TEST_STATE/herdr-list-malformed"
result=0; ds_herdr_tab_exists w1 w1:t900 w1:p900 'personal terminal' A-terminal-900 "$CURRENT_SOCKET_HEX" || result="$?"
eq "$result" 2
result=0; ds_herdr_close_viewer w1 w1:t900 w1:p900 'personal terminal' A-terminal-900 "$CURRENT_SOCKET_HEX" 2>/dev/null || result="$?"
eq "$result" 2
rm "$DS_TEST_STATE/herdr-list-malformed"
for old_role in coder reviewer; do reject "$ROOT_DIR/lib/herdr-attach.sh" "builder-$scope" w1:p9 "$old_role" custom "builder-$scope"; done
for viewer_role in builder auditor; do
for termination in normal term reporter; do
  : > "$DS_TEST_STATE/herdr.jsonl"
  rm -f "$DS_TEST_STATE/events.pid" "$DS_TEST_STATE/events.stopped" "$DS_TEST_STATE/done.reported" "$DS_TEST_STATE/attach-ready" "$DS_TEST_STATE/open-child.json" "$DS_TEST_STATE/open-child.stopped"
  mkfifo "$DS_TEST_STATE/attach-ready"
  python3 - "$TEST_TMP/viewer with spaces" "$DS_TEST_STATE" "$termination" "$viewer_role" "$scope" <<'PY_VIEWER'
import json, os, signal, subprocess, sys, time
from pathlib import Path
entry, state, termination, role = sys.argv[1], Path(sys.argv[2]), sys.argv[3], sys.argv[4]
worker=role+'-'+sys.argv[5]
badge='β Builder · custom' if role=='builder' else 'γ Auditor · custom (RO)'
env = dict(os.environ, TMPDIR=str(state))
if termination != 'normal':
    env['DS_TEST_ATTACH_HOLD'] = '1'
if termination == 'reporter':
    env['DS_TEST_HOLD_REPORTER'] = '1'
proc = subprocess.Popen([entry, worker, 'w1:p9', role, 'custom', worker], env=env)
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
expected = ['idle', 'working'] if termination == 'reporter' else ['idle', 'working', 'blocked', 'idle', 'idle', 'unknown']
assert [c[c.index('--state')+1] for c in reports] == expected, reports
if termination!='reporter':
    assert [c[c.index('--message')+1] for c in reports if '--message' in c]==['hc: done','hc: error'],reports
if termination == 'reporter':
    assert (state / 'open-child.stopped').exists(), 'active child cleanup did not run'
    for child_pid in json.loads((state / 'open-child.json').read_text()):
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise AssertionError('orphan active ' + termination + ' child: ' + str(child_pid))
assert ['agent', 'rename', 'w1:p9', worker] in calls
assert any('--display-agent' in c and c[c.index('--display-agent')+1] == badge for c in calls)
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
assert json.loads((state / (worker+'.json')).read_text())['live'], 'viewer killed underlying worker'
PY_VIEWER
done
done
# Hold the real AWK input stream open, then interrupt while that tracked child
# is blocked waiting for EOF. Only the external hc event source is coordinated;
# the helper, parser program, awk executable and cleanup traps run unchanged.
python3 - "$TEST_TMP/viewer with spaces" "$DS_TEST_STATE" "$scope" "$ROOT_DIR" <<'PY_REAL_PARSER'
import array, fcntl, json, os, re, signal, subprocess, sys, termios, time
from pathlib import Path
entry,state,scope,root=sys.argv[1],Path(sys.argv[2]),sys.argv[3],Path(sys.argv[4])
for role in ('builder','auditor'):
    for name in ('parser-events-ready','parser-events-release','events.pid','events.stopped','attach.pid','attach-ready'):
        (state/name).unlink(missing_ok=True)
    os.mkfifo(state/'attach-ready')
    trace=state/'parser-trace'; fifo_fd=None; tracked=[]
    env=dict(os.environ,TMPDIR=str(state),DS_TEST_PARSER_HOLD='1')
    with trace.open('wb') as log:
        proc=subprocess.Popen(['/bin/bash','-x',entry,role+'-'+scope,'w1:p9',role,'custom',role+'-'+scope],env=env,stderr=log)
        def wait_for(predicate):
            deadline=time.monotonic()+10
            while not predicate():
                assert proc.poll() is None,trace.read_text(errors='replace')
                assert time.monotonic()<deadline,'real parser synchronization timed out'
                time.sleep(.01)
        try:
            wait_for(lambda:(state/'parser-events-ready').exists())
            listeners=list(state.glob('deltasquad-events.*')); assert len(listeners)==1,listeners
            fifo=listeners[0]/'input'; os.mkfifo(fifo)
            fifo_fd=os.open(fifo,os.O_RDWR|os.O_NONBLOCK)
            os.write(fifo_fd,b' ') # only the real parser can consume this probe
            (state/'parser-events-release').touch()
            def parser_pid():
                matches=re.findall(r'^\++ ACTIVE_CHILD=([0-9]+)$',trace.read_text(errors='replace'),re.M)
                return int(matches[0]) if matches else None
            wait_for(lambda:parser_pid() is not None)
            parser=parser_pid()
            def consumed():
                pending=array.array('i',[0]); fcntl.ioctl(fifo_fd,termios.FIONREAD,pending,True)
                return pending[0]==0
            wait_for(consumed)
            wait_for(lambda:all(re.search(r'^\++ '+key+r'=([0-9]+)$',trace.read_text(errors='replace'),re.M) for key in ('EVENT_PID','READER_PID','ATTACH_PID')))
            text=trace.read_text(errors='replace')
            assert 'awk -v mode=extract -v field=status.state -f '+str(root/'lib/json.awk') in text,text
            assert os.getpgid(parser)==parser,'parser must own the process group being reaped'
            os.kill(parser,0) # still blocked: the test retains the FIFO writer
            for key in ('EVENT_PID','READER_PID','ATTACH_PID'):
                match=re.search(r'^\++ '+key+r'=([0-9]+)$',text,re.M)
                assert match,(key,text)
                tracked.append(int(match.group(1)))
            tracked.append(parser)
            proc.send_signal(signal.SIGTERM)
            assert proc.wait(timeout=10)==143
            # Keep the FIFO open until after these assertions: EOF must not be
            # what releases the parser, and zombies must not count as reaped.
            for pid in tracked:
                try: os.kill(pid,0)
                except ProcessLookupError: pass
                else: raise AssertionError('tracked child not reaped: '+str(pid))
            assert (state/'events.stopped').exists()
            assert not list(state.glob('deltasquad-events.*'))
            assert json.loads((state/(role+'-'+scope+'.json')).read_text())['live']
        finally:
            if proc.poll() is None: proc.kill(); proc.wait()
            if fifo_fd is not None: os.close(fifo_fd)
            for pid in tracked:
                try: os.kill(pid,signal.SIGTERM)
                except ProcessLookupError: pass
print('PASS T14: real AWK parser interrupted on an open FIFO; parser/reader/listener/attach children reaped and workers preserved')
PY_REAL_PARSER

"$HOME/.local/bin/dsq" stop "$workspace" > "$TEST_TMP/watch-stop.log"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T14: ordered live states; EXIT/TERM terminate cooperative process groups and reap tracked children; hc worker preserved'
