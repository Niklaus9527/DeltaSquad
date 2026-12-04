#!/bin/bash
# shellcheck source=tests/helpers.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helpers.sh"

bootstrap
# Round 1: serialize real start/stop entrypoints at external hc boundaries.
python3 - "$ROOT_DIR" "$TEST_TMP/serialized-stop" "$DS_TEST_STATE" <<'PY_START_STOP'
import hashlib, json, os, subprocess, sys, time
from pathlib import Path
root,w,state=map(Path,sys.argv[1:]); w.mkdir()
model='stub-agent --prompt "{PROMPT}"'
start=[str(root/'bin/deltasquad-start'),'--no-panes']
for role in ('lead','builder','auditor'): start+=['--'+role+'-cli','custom','--'+role+'-model',model]
start+=[str(w)]; stop=[str(root/'bin/deltasquad-stop'),str(w)]
scope=hashlib.sha256(str(w.resolve()).encode()).hexdigest()[:6]
workers=[state/(role+'-'+scope+'.json') for role in ('builder','auditor')]
def wait_for(predicate):
    deadline=time.monotonic()+10
    while not predicate():
        assert time.monotonic()<deadline, 'start/stop synchronization timed out'
        time.sleep(.01)
def finish(p):
    out,err=p.communicate(timeout=15)
    assert p.returncode==0,(p.args,p.returncode,out,err)
for first,second,boundary in ((start,stop,'run:builder'),(stop,start,'kill:builder')):
    if first==stop: subprocess.run(start,check=True,capture_output=True)
    ready=state/'boundary-ready'; release=state/'boundary-release'
    ready.unlink(missing_ok=True); release.unlink(missing_ok=True)
    env=dict(os.environ,DS_TEST_HC_HOLD=boundary)
    a=subprocess.Popen(first,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    b=None
    try:
        wait_for(lambda:ready.exists() or a.poll() is not None)
        assert a.poll() is None,a.communicate()
        saved=workers[0].read_bytes()
        b=subprocess.Popen(second,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        time.sleep(.3)
        assert b.poll() is None, ('opposing lifecycle command escaped run lock',b.communicate())
        assert workers[0].read_bytes()==saved,'worker changed inside another command critical section'
        release.touch(); finish(a); finish(b)
        assert [p.exists() for p in workers]==([False,False] if first==start else [True,True])
        assert not (w/'.workflow/.run-lock').exists()
    finally:
        release.touch()
        for p in (a,b):
            if p is not None and p.poll() is None: p.kill(); p.communicate(timeout=5)
# Metadata must be read after the lock is acquired, not before waiting on it.
record=w/'.workflow/.workers'; original=record.read_bytes()
held=w/'held'
code='source "$1/lib/common.sh"; hold() { : > "$2/held"; IFS= read -r release; }; ds_with_run_lock "$2" hold "$@"'
holder=subprocess.Popen(['/bin/bash','-c',code,'fixture',str(root),str(w)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
try:
    wait_for(held.exists)
    record.write_text('INVALID=foreign\n')
    queued=subprocess.Popen(stop,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    time.sleep(.3)
    assert queued.poll() is None,'worker validation ran outside run lock'
    record.write_bytes(original)
    holder.communicate(input=b'release\n',timeout=5); assert holder.returncode==0
    finish(queued)
    assert not any(p.exists() for p in workers)
finally:
    if holder.poll() is None: holder.kill(); holder.communicate(timeout=5)
print('PASS T12: concurrent start/stop serialize both orders and validate worker metadata under lock')
PY_START_STOP

# Round 1: a failed target timeline cannot change current or stop live workers.
python3 - "$ROOT_DIR" "$TEST_TMP/failed-timeline" "$DS_TEST_STATE" <<'PY_FAILED_RESUME'
import hashlib, json, os, subprocess, sys
from pathlib import Path
root,w,state=map(Path,sys.argv[1:]); w.mkdir()
model='stub-agent --prompt "{PROMPT}"'
base=[str(root/'bin/deltasquad-start'),'--no-panes']
for role in ('lead','builder','auditor'): base+=['--'+role+'-cli','custom','--'+role+'-model',model]
def start(*options,success=True):
    result=subprocess.run(base+list(options)+[str(w)],capture_output=True,text=True,timeout=15)
    assert (result.returncode==0)==success,(result.args,result.returncode,result.stdout,result.stderr)
    return result
start('--new','history'); start('--new','active')
current=w/'.workflow/current'; timeline=w/'.workflow/runs/history/timeline.tsv'
scope=hashlib.sha256(str(w.resolve()).encode()).hexdigest()[:6]
workers=[state/(role+'-'+scope+'.json') for role in ('builder','auditor')]
foreign=w/'foreign-timeline'; foreign.write_text('preserve')
for failure in ('symlink','unwritable'):
    timeline.unlink()
    if failure=='symlink': timeline.symlink_to(foreign)
    else: timeline.write_text('preserve history\n'); timeline.chmod(0o400)
    before={p:p.read_bytes() for p in workers}; target=os.readlink(current)
    calls=(state/'hc.jsonl').read_text()
    try:
        start('--resume','history',success=False)
        assert os.readlink(current)==target,'failed resume switched current'
        assert all(p.read_bytes()==before[p] and json.loads(p.read_text())['live'] for p in workers),'failed resume stopped/replaced live workers'
        added=(state/'hc.jsonl').read_text()[len(calls):]
        assert all(json.loads(line)['argv'][0] not in ('kill','rm','run') for line in added.splitlines()),added
        assert foreign.read_text()=='preserve'
        if failure=='symlink': assert timeline.is_symlink() and timeline.resolve()==foreign
        else: assert timeline.read_text()=='preserve history\n'
    finally:
        if not timeline.is_symlink(): timeline.chmod(0o600)
# A new archive must also be prepared before worker teardown can happen.
timeline.unlink(); (w/'.workflow/runs').chmod(0o500)
try:
    before={p:p.read_bytes() for p in workers}; target=os.readlink(current)
    start('--new','cannot-create',success=False)
    assert os.readlink(current)==target and all(p.read_bytes()==before[p] for p in workers)
finally: (w/'.workflow/runs').chmod(0o700)
# Missing timelines must stay missing when teardown fails after preflight.
before={p:p.read_bytes() for p in workers}; target=os.readlink(current)
result=subprocess.run(base+['--resume','history',str(w)],env=dict(os.environ,DS_TEST_STOP_FAILURE='kill',DS_TEST_STOP_WORKER=workers[0].stem),capture_output=True,text=True,timeout=15)
assert result.returncode!=0 and os.readlink(current)==target
assert not timeline.exists(),'preflight created a timeline before teardown succeeded'
assert all(p.read_bytes()==before[p] for p in workers)
start('--resume','history')
assert os.readlink(current)=='runs/history'
assert len(timeline.read_text().splitlines())==1 and timeline.read_text().rstrip().endswith('run\tresume\tresumed')
# Exercise a real late write error after successful preflight/teardown. The
# activation is rolled back without recording a completed resume.
import time
ready=state/'boundary-ready'; release=state/'boundary-release'
ready.unlink(missing_ok=True); release.unlink(missing_ok=True)
late=w/'.workflow/runs/active/timeline.tsv'; before=late.read_bytes()
proc=subprocess.Popen(base+['--resume','active',str(w)],env=dict(os.environ,DS_TEST_HC_HOLD='kill:builder'),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
try:
    deadline=time.monotonic()+10
    while not ready.exists():
        assert proc.poll() is None,proc.communicate()
        assert time.monotonic()<deadline,'late timeline synchronization timed out'
        time.sleep(.01)
    late.chmod(0o400); release.touch()
    out,err=proc.communicate(timeout=15)
    assert proc.returncode!=0,(out,err)
    assert os.readlink(current)=='runs/history','late append failure did not restore current'
    assert late.read_bytes()==before,'late append failure wrote a false event'
    assert not any(p.exists() for p in workers)
finally:
    late.chmod(0o600); release.touch()
    if proc.poll() is None: proc.kill(); proc.communicate(timeout=5)
start()
subprocess.run([str(root/'bin/deltasquad-stop'),str(w)],check=True,capture_output=True)
print('PASS T11: failed resume/new preserve active symlink, live workers and rejected timelines')
PY_FAILED_RESUME

workspace="$TEST_TMP/run lifecycle 中文"
mkdir -p "$workspace"
custom_start --no-panes "$workspace" > "$TEST_TMP/run-initial.log"
initial="$(ds_current_run_id "$workspace")"
ds_validate_run_id "$initial"
eq "$(readlink "$workspace/.workflow/current")" "runs/$initial"
test -d "$workspace/.workflow/current/baseline"
python3 - "$workspace" "$initial" <<'PY_META'
import json, sys
from pathlib import Path
w, rid = Path(sys.argv[1]), sys.argv[2]
m = json.loads((w / '.workflow/current/meta.json').read_text())
assert m['run_id'] == rid and m['workspace_mode'] == 'non-git'
assert m['created_at'] and m['builder_worker'].startswith('builder-')
assert m['auditor_worker'] == 'auditor-' + m['builder_worker'][8:]
PY_META
custom_start --no-panes "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" "$initial"
restart "$workspace"
eq "$(ds_current_run_id "$workspace")" "$initial"
custom_start --no-panes --new alpha-one "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" alpha-one
test -d "$workspace/.workflow/runs/$initial"
custom_start --no-panes --new "$workspace" > /dev/null
automatic="$(ds_current_run_id "$workspace")"
[ "$automatic" != alpha-one ]
for bad in '../bad' '' last; do reject ds_validate_run_id "$bad"; done
reject custom_start --new alpha-one "$workspace"
reject custom_start --new --resume alpha-one "$workspace"
reject custom_start --run alone "$workspace"
reject custom_start --session '' "$workspace"
for option in --coder-cli --coder-model --reviewer-cli --reviewer-model; do
  reject custom_start "$option" codex "$workspace"
done
out="$("$HOME/.local/bin/dsq" status "$workspace")"
contains "$out" "Active run: $(ds_current_run_id "$workspace")"
contains "$out" 'Archived runs: 3'
# Errors and false-positive removals must fail task switches closed.
run_workspace="$workspace"
cp "$DS_TEST_STATE/hc.jsonl" "$TEST_TMP/run-hc-before-failures"
workspace="$TEST_TMP/failed-reset"; mkdir -p "$workspace"
custom_start --no-panes --new reset-old "$workspace" > /dev/null
custom_start --no-panes --new reset-history "$workspace" > /dev/null
custom_start --no-panes --resume reset-old "$workspace" > /dev/null
ds_resolve_workers "$workspace"
for failure in kill rm rm-noop; do
  for failing_worker in "$BUILDER_WORKER" "$AUDITOR_WORKER"; do
    for operation in new resume; do
      restart "$workspace"
      : > "$DS_TEST_STATE/agent.jsonl"
      : > "$DS_TEST_STATE/hc.jsonl"
      if [ "$operation" = new ]; then target="rejected-$failure-${failing_worker%%-*}"; else target=reset-history; fi
      if [ "$operation" = resume ]; then
        cp "$workspace/.workflow/runs/$target/timeline.tsv" "$TEST_TMP/target-timeline.before"
      fi
      if DS_TEST_STOP_FAILURE="$failure" DS_TEST_STOP_WORKER="$failing_worker" DS_TEST_EXPECT_CURRENT=runs/reset-old \
        custom_start --no-panes "--$operation" "$target" "$workspace" > "$TEST_TMP/reset-failure.log" 2>&1; then
        fail "failed $failure must reject --$operation"
      fi
      eq "$(ds_current_run_id "$workspace")" reset-old
      test ! -e "$workspace/.workflow/.run-lock"
      test ! -s "$DS_TEST_STATE/agent.jsonl"
      if [ "$operation" = new ]; then
        test ! -e "$workspace/.workflow/runs/$target"
      else
        cmp "$TEST_TMP/target-timeline.before" "$workspace/.workflow/runs/$target/timeline.tsv"
      fi
      contains "$(cat "$TEST_TMP/reset-failure.log")" 'worker'
    done
  done
done
# A successful reset also verifies the old run is visible throughout kill/rm.
restart "$workspace"
DS_TEST_EXPECT_CURRENT=runs/reset-old custom_start --no-panes --resume reset-history "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" reset-history
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null
cat "$TEST_TMP/run-hc-before-failures" "$DS_TEST_STATE/hc.jsonl" > "$TEST_TMP/run-hc-combined"
mv "$TEST_TMP/run-hc-combined" "$DS_TEST_STATE/hc.jsonl"
workspace="$run_workspace"
echo 'PASS T10: run lifecycle and failed kill/rm/removal verification fail new/resume closed for either worker'

custom_start --no-panes --new alpha-two "$workspace" > /dev/null
printf '# Requirements\n\n## 1. Goal & User Value\nSearchable task title\n' > "$workspace/.workflow/current/01-requirements.md"
cp templates/workflow/02-design.md "$workspace/.workflow/current/02-design.md"
printf '## Round 1\n### Verdict\nAPPROVE\n' > "$workspace/.workflow/current/03-review.md"
# Assign deterministic creation timestamps so ordering never depends on timing.
python3 - "$workspace" "$initial" <<'PY_TIMES'
import json, sys
from pathlib import Path
root = Path(sys.argv[1]) / '.workflow/runs'
for rid, stamp in [(sys.argv[2], '2026-01-01T00:00:00Z'), ('alpha-one','2026-01-02T00:00:00Z'), ('alpha-two','2026-01-04T00:00:00Z')]:
    p = root / rid / 'meta.json'; m=json.loads(p.read_text()); m['created_at']=stamp; p.write_text(json.dumps(m))
for p in root.glob('*/meta.json'):
    if p.parent.name not in [sys.argv[2], 'alpha-one', 'alpha-two']:
        m=json.loads(p.read_text()); m['created_at']='2026-01-03T00:00:00Z'; p.write_text(json.dumps(m))
PY_TIMES
out="$("$HOME/.local/bin/dsq" runs "$workspace")"
contains "$out" '* alpha-two'; contains "$out" 'Searchable task title'; contains "$out" 'APPROVE'
eq "$(ds_list_runs "$workspace")" "$(printf 'alpha-two\n%s\nalpha-one\n%s' "$automatic" "$initial")"
custom_start --no-panes --resume alpha-o "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" alpha-one
custom_start --no-panes --resume=alpha-two "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" alpha-two
custom_start --no-panes --resume last "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" "$automatic"
custom_start --no-panes --resume alpha-one "$workspace" > /dev/null
custom_start --no-panes --resume alpha-one "$workspace" > /dev/null
eq "$(ds_current_run_id "$workspace")" alpha-one
if custom_start --resume alpha- "$workspace" > "$TEST_TMP/ambiguous.log" 2>&1; then fail ambiguous; fi
contains "$(cat "$TEST_TMP/ambiguous.log")" alpha-one
contains "$(cat "$TEST_TMP/ambiguous.log")" alpha-two
reject custom_start --resume=missing "$workspace"
reject custom_start --resume "$workspace" < /dev/null
eq "$(ds_current_run_id "$workspace")" alpha-one
# Run the actual shared selector inside a PTY; command substitution must not
# make an interactive resume look like a non-TTY invocation.
python3 - "$ROOT_DIR" "$workspace" "$(ds_list_runs "$workspace" | sed -n '2p')" <<'PY_PICKER'
import os, pty, select, subprocess, sys, time
root, workspace, expected=sys.argv[1:]
master, slave=pty.openpty()
code='source "$1/lib/common.sh"; selected="$(ds_resolve_run_target "$2" "")" || exit; printf "TARGET=%s\n" "$selected"'
proc=subprocess.Popen(['/bin/bash','-c',code,'picker',root,workspace],stdin=slave,stdout=slave,stderr=slave)
os.close(slave); output=b''; sent=False; deadline=time.monotonic()+10
try:
    while time.monotonic()<deadline:
        if select.select([master],[],[],.1)[0]:
            try: chunk=os.read(master,65536)
            except OSError: break
            if not chunk: break
            output+=chunk
            if not sent and b'confirm' in output:
                os.write(master,b'\x1b[B\n'); sent=True
        if proc.poll() is not None: break
    assert proc.wait(timeout=2)==0, output
    while select.select([master],[],[],0)[0]:
        try: chunk=os.read(master,65536)
        except OSError: break
        if not chunk: break
        output+=chunk
    assert ('TARGET='+expected).encode() in output, output
    assert b'\x1b[?25h' in output, 'cursor not restored'
finally:
    if proc.poll() is None: proc.kill(); proc.wait()
    os.close(master)
PY_PICKER
# All new/resumed tasks restart workers, while keeping workspace worker IDs.
python3 - "$DS_TEST_STATE/hc.jsonl" "$workspace" <<'PY_RUN_RESETS'
import json, sys
calls=[json.loads(s)['argv'] for s in open(sys.argv[1])]
runs=[a for a in calls if a[0]=='run' and a[a.index('--cwd')+1]==sys.argv[2]]
assert len(runs)==20, len(runs)  # initial + reset + 3 new + 5 resumes, two workers each
assert len({a[a.index('--name')+1] for a in runs})==2
PY_RUN_RESETS
echo 'PASS T10: ordered runs, searchable titles, exact/prefix/last resume and fail-closed ambiguity'

outside="$TEST_TMP/outside-run"; mkdir -p "$outside"; printf keep > "$outside/keep"
ln -s "$outside" "$workspace/.workflow/runs/linked"
custom_start --no-panes --resume "$initial" "$workspace" > /dev/null
before="$(ds_list_runs "$workspace")"
"$HOME/.local/bin/dsq" gc --keep 1 --dry-run "$workspace" > "$TEST_TMP/gc-dry.log"
eq "$(ds_list_runs "$workspace")" "$before"
"$HOME/.local/bin/dsq" gc --keep 1 "$workspace" > "$TEST_TMP/gc.log"
eq "$(ds_list_runs "$workspace" | wc -l | tr -d ' ')" 2
test -d "$workspace/.workflow/runs/$initial"; test -d "$workspace/.workflow/runs/alpha-two"
test -f "$outside/keep"; test -L "$workspace/.workflow/runs/linked"
for keep in -1 abc 1.2 ''; do reject "$HOME/.local/bin/dsq" gc --keep "$keep" "$workspace"; done
"$HOME/.local/bin/dsq" gc --keep 0 "$workspace" > /dev/null
eq "$(ds_list_runs "$workspace")" "$initial"
"$HOME/.local/bin/dsq" stop "$workspace" > /dev/null
# Neither an archive-root symlink nor an invalid current link can authorize GC.
unsafe="$TEST_TMP/unsafe-archive"; mkdir -p "$unsafe/.workflow"
ln -s "$outside" "$unsafe/.workflow/runs"
reject "$HOME/.local/bin/dsq" gc --keep 0 "$unsafe"
test -f "$outside/keep"
ln -s "$outside" "$workspace/.workflow/foreign-current"
rm "$workspace/.workflow/current"
ln -s "$outside" "$workspace/.workflow/current"
reject "$HOME/.local/bin/dsq" gc --keep 0 "$workspace"
test -f "$outside/keep"
rm "$workspace/.workflow/current"
ln -s "runs/$initial" "$workspace/.workflow/current"
# No archives means no work and no filesystem mutation, even for normal GC.
fresh_gc="$TEST_TMP/fresh-gc"; mkdir -p "$fresh_gc"
"$HOME/.local/bin/dsq" gc --dry-run "$fresh_gc" > "$TEST_TMP/fresh-gc.log"
test ! -e "$fresh_gc/.workflow"
"$HOME/.local/bin/dsq" gc "$fresh_gc" > /dev/null
test ! -e "$fresh_gc/.workflow"
# Exercise real locking, process death, concurrent activation/GC and lock-free
# symlink readers. All production functions/commands execute without overrides.
python3 - "$ROOT_DIR" "$TEST_TMP/locked-runs" <<'PY_RUN_LOCK'
import errno, json, os, signal, stat, subprocess, sys, threading, time
from pathlib import Path
root, workspace=map(Path,sys.argv[1:]); workspace.mkdir()
common='source "$1/lib/common.sh"; shift; '
def command(code, *args):
    return ['/bin/bash','-eu','-c',common+code,'lock-test',str(root),str(workspace)]+list(args)
def run(code,*args,expected=0):
    result=subprocess.run(command(code,*args),text=True,capture_output=True,timeout=15)
    assert result.returncode==expected, (result.args,result.returncode,result.stdout,result.stderr)
    return result
activate='ds_activate_run "$1" "$2" non-git builder-lock auditor-lock "$3"'
run(activate,'first','1'); run(activate,'second','1'); run(activate,'first','0')
workflow=workspace/'.workflow'; lock=workflow/'.run-lock'
def wait_for(predicate):
    deadline=time.monotonic()+10
    while not predicate():
        assert time.monotonic()<deadline, 'synchronization timed out'
        time.sleep(.01)
def hold(create_swap=False):
    marker=workspace/'holding'; marker.unlink(missing_ok=True)
    pending='DS_RUN_SWAP_DIR="$DS_RUN_LOCK_DIR/swap.${DS_RUN_LOCK_OWNER##*/}"; mkdir "$DS_RUN_SWAP_DIR"; ln -s runs/first "$DS_RUN_SWAP_DIR/current"; ' if create_swap else ''
    code='hold() { '+pending+': > "$1/holding"; IFS= read -r release; }; ds_with_run_lock "$1" hold "$1"'
    proc=subprocess.Popen(command(code),stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    wait_for(lambda: marker.exists() or proc.poll() is not None)
    assert proc.poll() is None, proc.communicate()
    return proc
def finish(proc):
    out,err=proc.communicate(timeout=15)
    assert proc.returncode==0, (out,err,proc.returncode)
# Activation and GC must both block behind an already-held real mkdir lock.
for kind in ('activate','gc'):
    holder=hold(); marker=workspace/'queued'; marker.unlink(missing_ok=True)
    if kind=='activate': code=': > "$1/queued"; '+activate; args=('second','0')
    else: code=': > "$1/queued"; exec "$2/bin/deltasquad-gc" --keep 0 --dry-run "$1"'; args=(str(root),)
    proc=subprocess.Popen(command(code,*args),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    try:
        wait_for(lambda: marker.exists())
        time.sleep(.2)
        assert proc.poll() is None, (kind,proc.communicate())
        assert os.readlink(workflow/'current')=='runs/first', kind
        assert (workflow/'runs/second').is_dir(), kind
    finally:
        holder.communicate(input=b'release\n',timeout=10)
    assert holder.returncode==0
    finish(proc); assert not lock.exists()
    run(activate,'first','0')
# Recover legacy empty locks, and protect an acquirer paused before owner
# publication beyond the grace interval. These are real filesystem/process
# fixtures; the contender executes the real production lock and activation.
lock.mkdir()
started=time.monotonic()
run(activate,'second','0')
assert time.monotonic()-started>=1, 'ownerless recovery must allow a publication grace interval'
assert not lock.exists()
# Competing recoverers/acquirers must retry any empty-directory race safely.
lock.mkdir()
contenders=[subprocess.Popen(command(activate,rid,'0'),stdout=subprocess.PIPE,stderr=subprocess.PIPE) for rid in ('first','second','first')]
try:
    for contender in contenders: finish(contender)
finally:
    for contender in contenders:
        if contender.poll() is None: contender.kill(); contender.communicate(timeout=5)
assert not lock.exists() and not list(workflow.glob('.run-acquire.*'))
for outcome in ('publish','kill'):
    run(activate,'first','0')
    ready=workspace/'acquirer-ready'; ready.unlink(missing_ok=True)
    published=workspace/'owner-published'; published.unlink(missing_ok=True)
    fixture=r'''import os, sys
from pathlib import Path
w=Path(sys.argv[1]); workflow=w/'.workflow'; lock=workflow/'.run-lock'
intent=workflow/('.run-acquire.'+str(os.getpid())+'.fixture')
intent.touch(); lock.mkdir(); (w/'acquirer-ready').touch()
sys.stdin.readline()
owner=lock/('owner.'+str(os.getpid())+'.fixture')
owner.touch(); intent.unlink(); (w/'owner-published').touch()
sys.stdin.readline()
owner.unlink(); lock.rmdir()
'''
    acquirer=subprocess.Popen([sys.executable,'-c',fixture,str(workspace)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    wait_for(lambda:ready.exists() or acquirer.poll() is not None)
    assert acquirer.poll() is None, acquirer.communicate()
    contender=subprocess.Popen(command(activate,'second','0'),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    try:
        time.sleep(3.2)
        assert contender.poll() is None, 'a live pre-publication acquirer must not be evicted'
        assert lock.is_dir() and not list(lock.glob('owner.*'))
        assert os.readlink(workflow/'current')=='runs/first'
        if outcome=='kill':
            acquirer.kill(); acquirer.communicate(timeout=5)
            assert lock.is_dir() and not list(lock.glob('owner.*')), 'killed-before-publication fixture'
        else:
            acquirer.stdin.write(b'publish\n'); acquirer.stdin.flush()
            wait_for(lambda:published.exists() or acquirer.poll() is not None)
            assert acquirer.poll() is None, acquirer.communicate()
            time.sleep(.2); assert contender.poll() is None
            acquirer.communicate(input=b'release\n',timeout=5)
            assert acquirer.returncode==0
        finish(contender)
        assert os.readlink(workflow/'current')=='runs/second'
        assert not lock.exists() and not list(workflow.glob('.run-acquire.*'))
    finally:
        for proc in (acquirer,contender):
            if proc.poll() is None: proc.kill(); proc.communicate(timeout=5)
# Failure and TERM must release the lock, and a killed lock owner is reclaimed.
run('ds_with_run_lock "$1" false',expected=1); assert not lock.exists()
holder=hold(); os.killpg(holder.pid,signal.SIGTERM); holder.communicate(timeout=10)
wait_for(lambda:not lock.exists())
holder=hold(create_swap=True); owners=list(lock.glob('owner.*')); assert len(owners)==1, owners
owner_pid=int(owners[0].name.split('.')[1]); assert owner_pid!=holder.pid
os.kill(owner_pid,signal.SIGKILL); holder.communicate(timeout=10)
assert lock.exists(), 'SIGKILL must leave the stale-lock fixture'
run(activate,'second','0'); assert not lock.exists()
# A malformed lock is preserved and rejected without deleting foreign content.
lock.mkdir(); (lock/'foreign').write_text('preserve')
run(activate,'first','0',expected=1)
assert (lock/'foreign').read_text()=='preserve'
(lock/'foreign').unlink(); lock.rmdir()
# A real rename permission error must preserve current and clean swap/lock.
previous=os.readlink(workflow/'current')
code='fail_swap() { chmod 500 "$1/.workflow"; result=0; ds_activate_run_locked "$1" first non-git builder-lock auditor-lock 0 || result=$?; chmod 700 "$1/.workflow"; return "$result"; }; ds_with_run_lock "$1" fail_swap "$1"'
run(code,expected=1)
assert os.readlink(workflow/'current')==previous and not lock.exists()
# Repeated atomic swaps: a concurrent reader must see exactly one valid link,
# and no temporary symlinks may be moved inside the previous run directory.
errors=[]; stop=threading.Event(); reads=[0]
def reader():
    while not stop.is_set():
        try:
            target=os.readlink(workflow/'current')
            assert target in ('runs/first','runs/second'), target
            assert (workflow/target).is_dir(), target
            reads[0]+=1
        except OSError as exc:
            # Darwin also returns EINVAL during direct os.replace/rename(2)
            # swaps. Require a live symlink on that path; ENOENT always fails.
            if sys.platform=='darwin' and exc.errno==errno.EINVAL:
                try: assert stat.S_ISLNK(os.lstat(workflow/'current').st_mode)
                except BaseException as check: errors.append(check); return
                continue
            errors.append(exc); return
        except BaseException as exc:
            errors.append(exc); return
thread=threading.Thread(target=reader); thread.start()
try:
    run('for i in {1..20}; do ds_activate_run "$1" first non-git builder-lock auditor-lock 0; ds_activate_run "$1" second non-git builder-lock auditor-lock 0; done')
finally:
    stop.set(); thread.join(timeout=5)
assert not errors and reads[0]>0, (errors,reads)
assert not lock.exists()
for rid in ('first','second'):
    assert set(p.name for p in (workflow/'runs'/rid).iterdir())=={'meta.json','baseline'}
# Race actual deletion against resume. Either serial order is valid: activation
# wins and protects second, or GC wins and resume fails without recreating it.
for iteration in range(4):
    run(activate,'first','0'); run(activate,'second','1'); run(activate,'first','0')
    holder=hold()
    activation=subprocess.Popen(command(activate,'second','0'),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    gc=subprocess.Popen([str(root/'bin/deltasquad-gc'),'--keep','0',str(workspace)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    time.sleep(.2); assert activation.poll() is None and gc.poll() is None
    holder.communicate(input=b'release\n',timeout=10); assert holder.returncode==0
    finish(gc); activation.communicate(timeout=15)
    assert activation.returncode in (0,1)
    current=os.readlink(workflow/'current')
    assert (workflow/current).is_dir(), current
    if activation.returncode==0: assert current=='runs/second' and (workflow/'runs/second').is_dir()
    else: assert current=='runs/first' and not (workflow/'runs/second').exists()
    assert not lock.exists()
    # Recreate the historical first run if GC deleted it after successful resume.
    run(activate,'first','1')
print('PASS T12 regressions: lock serialization, ownerless/dead-owner recovery, live-acquirer protection, atomic swaps and concurrent GC/activation')
PY_RUN_LOCK

echo 'PASS T12: retention, active protection, dry-run, invalid keep and symlink safety'

# T10: exercise the unified grammar and metadata in all workspace modes.
for mode in single-git multi-git non-git; do
  workspace="$TEST_TMP/mode-$mode"; mkdir -p "$workspace"
  case "$mode" in
    single-git) git -C "$workspace" init -q; git -C "$workspace" symbolic-ref HEAD refs/heads/example ;;
    multi-git) mkdir "$workspace/child"; git -C "$workspace/child" init -q ;;
  esac
  custom_start --no-panes "$workspace" >/dev/null
  initial_mode="$(ds_current_run_id "$workspace")"
  [[ "$initial_mode" =~ ^[0-9]{6}-[0-9]{4}-[0-9a-f]{4}$ ]]
  ds_resolve_workers "$workspace"
  python3 - "$workspace" "$mode" "$BUILDER_WORKER" "$AUDITOR_WORKER" <<'PY_MODE'
import json, sys
from pathlib import Path
w=Path(sys.argv[1]); m=json.loads((w/'.workflow/current/meta.json').read_text())
assert m['workspace_mode']==sys.argv[2],m
assert m['builder_worker']==sys.argv[3] and m['auditor_worker']==sys.argv[4],m
assert m['git_branch']==('example' if sys.argv[2]=='single-git' else ''),m
if sys.argv[2]=='single-git': assert '.workflow/' in (w/'.git/info/exclude').read_text()
if sys.argv[2]=='non-git': assert (w/'.workflow/current/baseline').is_dir()
PY_MODE
  cp "$DS_TEST_STATE/hc.jsonl" "$TEST_TMP/hc-before"
  before_runs="$(wc -l < "$DS_TEST_STATE/agent.jsonl")"
  DELTASQUAD_SESSION=ignored custom_start --no-panes "$workspace" >/dev/null
  after_runs="$(wc -l < "$DS_TEST_STATE/agent.jsonl")"
  eq "$((after_runs-before_runs))" 1 # only Lead; workers reused
  eq "$(ds_current_run_id "$workspace")" "$initial_mode"
  custom_start --no-panes --new payments "$workspace" >/dev/null
  eq "$(ds_current_run_id "$workspace")" payments
  custom_start --no-panes --new=api "$workspace" >/dev/null
  eq "$(ds_current_run_id "$workspace")" api
  custom_start --no-panes --resume pay "$workspace" >/dev/null
  eq "$(ds_current_run_id "$workspace")" payments
  eq "$BUILDER_WORKER" "builder-$(ds_workspace_id "$workspace")"
  for removed in --session --reset --run; do reject custom_start "$removed" "$workspace"; done
  reject custom_start --new= "$workspace"
  reject custom_start --new=last "$workspace"
  reject custom_start --new='bad name' "$workspace"
  reject custom_start --resume "$workspace" < /dev/null
  # Existing directory after --new is the workspace, not a run name.
  custom_start --no-panes --new "$workspace" >/dev/null
  [[ "$(ds_current_run_id "$workspace")" =~ ^[0-9]{6}-[0-9]{4}-[0-9a-f]{4}$ ]]
  "$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
  "$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
done
echo 'PASS T10: all workspace modes, optional new names, branch metadata, worker reuse and removed flags'

# T2: full entrypoint precedence, with real adapters and external CLI processes.
cp "$(ds_active_config_path)" "$TEST_TMP/precedence.saved"
ds_write_env_file "$(ds_active_config_path)" '' custom 'stub-agent active' custom 'stub-agent active' custom 'stub-agent active'
workspace="$TEST_TMP/precedence"; mkdir -p "$workspace"
: > "$DS_TEST_STATE/agent.jsonl"
"$HOME/.local/bin/dsq" start --no-panes "$workspace" >/dev/null
"$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
DELTASQUAD_LEAD_MODEL='stub-agent environment' DELTASQUAD_BUILDER_MODEL='stub-agent environment' DELTASQUAD_AUDITOR_MODEL='stub-agent environment' \
  "$HOME/.local/bin/dsq" start --no-panes "$workspace" >/dev/null
"$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
DELTASQUAD_LEAD_MODEL='stub-agent environment' DELTASQUAD_BUILDER_MODEL='stub-agent environment' DELTASQUAD_AUDITOR_MODEL='stub-agent environment' \
  "$HOME/.local/bin/dsq" start --no-panes --lead-model 'stub-agent flags' --builder-model 'stub-agent flags' --auditor-model 'stub-agent flags' "$workspace" >/dev/null
python3 - "$DS_TEST_STATE/agent.jsonl" <<'PY_PRECEDENCE'
import json, sys
assert [json.loads(s)['argv'] for s in open(sys.argv[1])]==[['active']]*3+[['environment']]*3+[['flags']]*3
PY_PRECEDENCE
"$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
cp "$TEST_TMP/precedence.saved" "$(ds_active_config_path)"
echo 'PASS T2: flags > role environment > active configuration through actual start'

# T11: stage writes, sanitization, timestamp accuracy, malformed data and summaries.
workspace="$TEST_TMP/timing"; mkdir -p "$workspace"
reject bin/deltasquad mark build start # no active task at the checkout root
custom_start --no-panes "$workspace" >/dev/null
python3 - "$workspace/.workflow/current/timeline.tsv" <<'PY_CREATED'
import datetime, time, sys
rows=[s.rstrip('\n').split('\t') for s in open(sys.argv[1])]
assert len(rows)==1 and rows[0][2:]==['run','start','created'],rows
assert abs(int(rows[0][0])-time.time())<10
assert datetime.datetime.fromtimestamp(int(rows[0][0]),datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')==rows[0][1]
PY_CREATED
(
  cd "$workspace"
  "$ROOT_DIR/bin/deltasquad" mark build start $'hello\t\n\001world'
  "$ROOT_DIR/bin/deltasquad" mark build "done" "$(printf '%0150d' 1)"
  for stage in Bad '' 'a/b' abcdefghijklmnopqrstuvwxy; do reject "$ROOT_DIR/bin/deltasquad" mark "$stage" start; done
  reject "$ROOT_DIR/bin/deltasquad" mark build resume
)
python3 - "$workspace/.workflow/current/timeline.tsv" <<'PY_NOTES'
import sys
rows=[s.rstrip('\n').split('\t') for s in open(sys.argv[1])]
assert len(rows)==3 and all(len(r)==5 for r in rows),rows
assert rows[1][4]=='hello world',rows
assert len(rows[2][4])==120
PY_NOTES
file="$workspace/.workflow/current/timeline.tsv"
rm "$file"
ln -s "$TEST_TMP/protected-timeline" "$file"
reject ds_mark_stage "$workspace" audit start
[ ! -e "$TEST_TMP/protected-timeline" ]
rm "$file"
cat > "$file" <<'TIMELINE'
100	2026-01-01T00:00:00Z	run	start	created
110	2026-01-01T00:00:10Z	audit	start	one
155	2026-01-01T00:00:55Z	audit	done	one
160	2026-01-01T00:01:00Z	fix	start	one
200	2026-01-01T00:01:40Z	fix	done	one
210	2026-01-01T00:01:50Z	audit	start	two
240	2026-01-01T00:02:20Z	audit	done	two
250	2026-01-01T00:02:30Z	fix	start	two
310	2026-01-01T00:03:30Z	fix	done	two
bad	broken	build	done	bad
999	broken	audit	done	bad
320	2026-01-01T00:03:40Z	run	resume	resumed
TIMELINE
eq "$(ds_run_timing_summary "$workspace/.workflow/current")" 'audit=1m15s fix=1m40s total=3m40s'
eq "$(ds_run_total_duration "$workspace/.workflow/current")" 3m40s
contains "$(bin/deltasquad status "$workspace")" 'Timing: audit=1m15s fix=1m40s total=3m40s'
contains "$(bin/deltasquad runs "$workspace")" 'total=3m40s'
custom_start --no-panes --resume "$(ds_current_run_id "$workspace")" "$workspace" >/dev/null
contains "$(tail -1 "$file")" $'run\tresume\tresumed'
mkdir -p "$TEST_TMP/empty-timing"
eq "$(ds_run_total_duration "$TEST_TMP/empty-timing")" 0s
printf 'junk\n' > "$TEST_TMP/empty-timing/timeline.tsv"
eq "$(ds_run_total_duration "$TEST_TMP/empty-timing")" 0s
printf '0\t2026-01-01T00:00:00Z\tbuild\tstart\tx\n3900\t2026-01-01T01:05:00Z\tbuild\tdone\tx\n' > "$TEST_TMP/empty-timing/timeline.tsv"
eq "$(ds_run_total_duration "$TEST_TMP/empty-timing")" 1h05m
"$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
echo 'PASS T11: OS UTC stamps, note safety, repeated stage timing, malformed/missing data and CLI summaries'
