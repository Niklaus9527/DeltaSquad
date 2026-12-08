import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalWorkspace, configDir, stateRoot, ws6, writeGlobalConfig, readGlobalConfig, type GlobalConfig } from '../src/config.js';
import { initSession, loadSession, effectiveRoles, roleContract, reconcileWorker, stopWorkers, buildRoleCommand } from '../src/session.js';
import { HcClient, modelFingerprint, resolveExecutable, resolveCommand, type WorkerInput, type Terminal } from '../src/hc.js';

const roles = { lead: { cli: 'custom', model: 'node -e "0"' }, builder: { cli: 'custom', model: 'node -e "0"' }, auditor: { cli: 'custom', model: 'node -e "0"' } };
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-session-'));
  const workspace = path.join(root, 'project'); mkdirSync(workspace);
  const env = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'), APPDATA: path.join(root, 'config'), LOCALAPPDATA: path.join(root, 'state') };
  writeGlobalConfig({ version: 1, roles }, env);
  return { root, workspace, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('M6: POSIX and Windows user directories honor platform environment and fallbacks', () => {
  assert.equal(configDir({ HOME: '/home/test' }, 'linux'), '/home/test/.config/deltasquad');
  assert.equal(configDir({ HOME: '/home/test', XDG_CONFIG_HOME: '/config' }, 'linux'), '/config/deltasquad');
  assert.equal(stateRoot({ HOME: '/home/test' }, 'linux'), '/home/test/.local/state/deltasquad');
  assert.equal(stateRoot({ HOME: '/home/test', XDG_STATE_HOME: '/state' }, 'darwin'), '/state/deltasquad');
  assert.equal(canonicalWorkspace('/project/../target', 'linux'), '/target');
  assert.equal(canonicalWorkspace('/project/../target', 'darwin'), '/target');
  assert.equal(configDir({ USERPROFILE: 'C:\\Users\\Test', APPDATA: 'C:\\Roaming' }, 'win32'), 'C:\\Roaming\\deltasquad');
  assert.equal(stateRoot({ USERPROFILE: 'C:\\Users\\Test', LOCALAPPDATA: 'C:\\Local' }, 'win32'), 'C:\\Local\\deltasquad');
  assert.equal(configDir({ USERPROFILE: 'C:\\Users\\Test' }, 'win32'), 'C:\\Users\\Test\\AppData\\Roaming\\deltasquad');
  assert.match(ws6('/project'), /^[a-f0-9]{6}$/); assert.equal(ws6('/project/../project'), ws6('/project'));
  assert.equal(ws6('C:\\Project', 'win32'), ws6('c:\\project\\', 'win32'));
});

test('M6: configuration roundtrip, malformed schema rejection and atomic cleanup', () => {
  const f = fixture();
  try {
    assert.deepEqual(readGlobalConfig(f.env).roles, roles);
    assert.throws(() => writeGlobalConfig({ version: 1, roles: { lead: roles.lead } } as GlobalConfig, f.env));
    assert.deepEqual(readGlobalConfig(f.env).roles, roles);
    assert.deepEqual(readdirSync(configDir(f.env)), ['config.json']);
    writeFileSync(path.join(configDir(f.env), 'config.json'), '{bad json');
    assert.throws(() => readGlobalConfig(f.env));
  } finally { f.cleanup(); }
});

test('M7: session init, resume and contracts preserve existing user content outside workspace', () => {
  const f = fixture();
  try {
    const s = initSession(f.workspace, 'Task-1', {}, f.env);
    assert.equal(s.sessionId, 'Task-1'); assert.equal(s.ws6, ws6(f.workspace));
    assert.ok(s.dir.startsWith(stateRoot(f.env))); assert.deepEqual(readdirSync(f.workspace), []);
    for (const name of ['01-requirements.md', '02-design.md', '03-review.md', 'session.json', 'events.jsonl', 'handoffs', 'reports']) assert.ok(existsSync(path.join(s.dir, name)), name);
    writeFileSync(path.join(s.dir, '01-requirements.md'), 'retained');
    initSession(f.workspace, 'Task-1', {}, f.env);
    assert.equal(readFileSync(path.join(s.dir, '01-requirements.md'), 'utf8'), 'retained');
    const events = readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.length, 2); assert.ok(events.every(event => event.type === 'start' && event.sessionId === 'Task-1'));
    assert.deepEqual(loadSession(f.workspace, 'Task-1', f.env).roles, s.roles);
    mkdirSync(path.join(configDir(f.env), 'roles'), { recursive: true });
    writeFileSync(path.join(configDir(f.env), 'roles', 'builder.md'), 'override');
    assert.equal(roleContract('builder', f.env).text, 'override');
    assert.ok(roleContract('auditor', f.env).text.length > 20);
  } finally { f.cleanup(); }
});

test('M7: session ID validation and generated IDs handle same-second collisions', () => {
  const f = fixture();
  try {
    for (const id of ['../escape', '', 'a'.repeat(65), 'space task', '-bad']) assert.throws(() => initSession(f.workspace, id, {}, f.env));
    const first = initSession(f.workspace, undefined, {}, f.env), second = initSession(f.workspace, undefined, {}, f.env);
    assert.notEqual(first.sessionId, second.sessionId); assert.notEqual(first.dir, second.dir);
    assert.throws(() => loadSession(f.workspace, '../escape', f.env));
  } finally { f.cleanup(); }
});

test('M7: missing and non-directory workspaces fail before creating session state', () => {
  const f = fixture();
  try {
    const missing = path.join(f.root, 'missing'), file = path.join(f.root, 'file');
    writeFileSync(file, 'not a directory');
    for (const workspace of [missing, file]) {
      assert.throws(() => initSession(workspace, 'invalid-workspace', {}, f.env), /existing directory/);
      assert.equal(existsSync(path.join(stateRoot(f.env), ws6(workspace))), false);
    }
    const valid = initSession(f.workspace, 'valid-workspace', {}, f.env);
    assert.equal(initSession(f.workspace, 'valid-workspace', {}, f.env).dir, valid.dir);
  } finally { f.cleanup(); }
});

test('M8: role precedence, fail-closed CLI changes and explicit empty model', () => {
  const f = fixture();
  try {
    const changed = { builder: { cli: 'codex', model: 'selected-model' } };
    const s = initSession(f.workspace, 'saved', changed, f.env);
    assert.equal(s.roles.builder.model, 'selected-model');
    const resumed = initSession(f.workspace, 'saved', { builder: { model: '' } }, f.env);
    assert.equal(resumed.roles.builder.cli, 'codex'); assert.equal(resumed.roles.builder.model, '');
    assert.equal(loadSession(f.workspace, 'saved', f.env).roles.builder.model, '');
    const before = readFileSync(path.join(s.dir, 'session.json'), 'utf8');
    assert.throws(() => initSession(f.workspace, 'saved', { builder: { cli: 'claude' } }, f.env), /model/);
    assert.equal(readFileSync(path.join(s.dir, 'session.json'), 'utf8'), before);
    for (const model of ['', 'node "unterminated', 'node trailing\\']) {
      assert.throws(() => initSession(f.workspace, 'saved', { builder: { cli: 'custom', model } }, f.env));
      assert.equal(readFileSync(path.join(s.dir, 'session.json'), 'utf8'), before);
    }
    assert.throws(() => initSession(f.workspace, 'invalid', { auditor: { cli: 'unknown', model: '' } }, f.env));
    assert.ok(!existsSync(path.join(stateRoot(f.env), ws6(f.workspace), 'invalid')));
    assert.equal(effectiveRoles(roles, resumed.roles, { lead: { model: 'override' } }).lead.model, 'override');
  } finally { f.cleanup(); }
});

interface HcFixtureState { serial: number; terminals: Terminal[]; failRun: boolean }
function externalHc(f: ReturnType<typeof fixture>) {
  const bin = path.join(f.root, 'bin'), stateFile = path.join(f.root, 'hc-state.json'), callsFile = path.join(f.root, 'hc-calls.jsonl');
  mkdirSync(bin);
  writeFileSync(stateFile, JSON.stringify({ serial: 0, terminals: [], failRun: false }));
  writeFileSync(callsFile, '');
  const script = String.raw`const fs=require('node:fs');
const args=process.argv.slice(2),file=process.env.DSQ_TEST_HC_STATE,calls=process.env.DSQ_TEST_HC_CALLS,lock=file+'.lock';
const deadline=Date.now()+10000;
for(;;){try{fs.mkdirSync(lock);break}catch(error){if(error.code!=='EEXIST'||Date.now()>deadline)throw error;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2)}}
try{
  const state=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.appendFileSync(calls,JSON.stringify(args)+'\n');
  const command=args[0],value=flag=>args[args.indexOf(flag)+1];
  let result={},changed=false;
  const absent=()=>{console.error(JSON.stringify({error:{kind:'not_found',message:'terminal absent'}}));process.exitCode=3;result=undefined};
  if(command==='ls'){
    // Deliberately ignore label filters: production HcClient must enrich and scope these rows.
    result=state.terminals.filter(t=>args.includes('--all')||!['finished','exited'].includes(t.state)).map(t=>({address:t.address}));
  }else if(command==='get'){
    result=state.terminals.find(t=>t.address===args[args.length-1]);if(!result)absent();
  }else if(command==='run'){
    if(state.failRun){console.error('external launch failed: actionable stderr');process.exitCode=7;result=undefined}
    else{
      const labels={};
      for(let i=1;i<args.indexOf('--');i++)if(args[i]==='--label'){const pair=args[++i],at=pair.indexOf('=');labels[pair.slice(0,at)]=pair.slice(at+1)}
      const terminal={address:'t'+(++state.serial),cwd:value('--cwd'),labels,state:'live',status:'idle',pid:1,exit_code:null};
      state.terminals.push(terminal);changed=true;result={address:terminal.address};
    }
  }else if(command==='kill'){
    const terminal=state.terminals.find(t=>t.address===args[1]);
    if(terminal){terminal.state='finished';terminal.pid=null;terminal.exit_code=0;changed=true}else absent();
  }else if(command==='rm'){
    const index=state.terminals.findIndex(t=>t.address===args[1]);
    if(index>=0){state.terminals.splice(index,1);changed=true}else absent();
  }else throw Error('unexpected external hc command: '+command);
  if(changed){const temp=file+'.'+process.pid+'.tmp';fs.writeFileSync(temp,JSON.stringify(state));fs.renameSync(temp,file)}
  if(result!==undefined)console.log(JSON.stringify(result));
}finally{fs.rmSync(lock,{recursive:true})}`;
  writeFileSync(path.join(bin, 'hc.cjs'), script);
  writeFileSync(path.join(bin, 'hc'), `#!/usr/bin/env node\n${script}`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'hc.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0hc.cjs" %*\r\n`);
  const env = { ...f.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
    DSQ_TEST_HC_STATE: stateFile, DSQ_TEST_HC_CALLS: callsFile };
  const state = (): HcFixtureState => JSON.parse(readFileSync(stateFile, 'utf8'));
  const calls = (): string[][] => readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const commands = (): WorkerInput[] => calls().filter(args => args[0] === 'run').map(args => {
    const split = args.indexOf('--'), launch = args.slice(split + 1), labels: Record<string, string> = {};
    for (let i = 1; i < split; i++) if (args[i] === '--label') {
      const pair = args[++i], at = pair.indexOf('='); labels[pair.slice(0, at)] = pair.slice(at + 1);
    }
    let argv = launch, injected: Record<string, string> = {};
    if (launch[0] === 'env') {
      let index = 1;
      for (; /^[A-Za-z_][A-Za-z0-9_]*=/.test(launch[index] ?? ''); index++) {
        const at = launch[index].indexOf('='); injected[launch[index].slice(0, at)] = launch[index].slice(at + 1);
      }
      argv = launch.slice(index);
    } else {
      assert.equal(launch[1], '-e'); assert.equal(launch[4], '--');
      injected = JSON.parse(launch[3]); argv = launch.slice(5);
    }
    return { name: args[args.indexOf('--name') + 1], cwd: args[args.indexOf('--cwd') + 1], labels, argv, env: injected };
  });
  return { hc: new HcClient(env), env, state, calls, commands,
    killed: () => calls().filter(args => args[0] === 'kill').map(args => args[1]),
    mutate(edit: (state: HcFixtureState) => void) { const next = state(); edit(next); writeFileSync(stateFile, JSON.stringify(next)); } };
}

test('M7/M9: persistent multi-slot workers wait for explicit dispatch with exact handoff paths', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    assert.ok(hc instanceof HcClient, 'reconciliation must execute the production process client');
    const command = { cli: 'custom', model: 'node --prompt "{PROMPT}"' };
    const s = initSession(f.workspace, 'dispatch', { lead: command, builder: command, auditor: command }, f.env);
    for (const role of ['builder', 'auditor'] as const) for (const slot of [1, 2]) {
      await reconcileWorker(s, role, slot, { dsqCommand: 'node /cli.js', env: external.env }, hc);
      const launched = external.commands().at(-1)!;
      const handoff = path.join(s.dir, 'handoffs', `${role === 'builder' ? 'b' : 'a'}${slot}.md`);
      assert.equal(launched.env.DELTASQUAD_SLOT, String(slot));
      assert.equal(launched.env.DELTASQUAD_HANDOFF, handoff);
      assert.equal(existsSync(handoff), false, 'startup must permit handoff preparation before later dispatch');
      const prompt = launched.argv[launched.argv.indexOf('--prompt') + 1];
      assert.ok(prompt.includes(handoff), 'handoff must be delivered in the runtime prompt, not only environment');
      assert.ok(prompt.includes(`Slot: ${slot}`));
      assert.ok(prompt.includes(path.join(s.dir, 'reports')));
      assert.match(prompt, /await Lead dispatch/);
      assert.match(prompt, /hc send --wait/);
      assert.match(prompt, /Do not edit source or write reports on startup/);
      assert.match(prompt, /Remain in this interactive session/);
      if (role === 'auditor') {
        assert.match(prompt, /round, slot, review lens, and exact report path/);
        assert.match(prompt, /reports\/r<N>-a<slot>\.md/);
      }
    }
    assert.equal(new Set(external.commands().map(command => command.env.DELTASQUAD_HANDOFF)).size, 4);
    const lead = buildRoleCommand(s, 'lead', 'node /cli.js', undefined, f.env);
    const leadPrompt = lead.argv[lead.argv.indexOf('--prompt') + 1];
    assert.match(leadPrompt, /Begin Stage 0 immediately/);
    assert.match(leadPrompt, /handoffs\/b<slot>\.md/);
    assert.match(leadPrompt, /handoffs\/a<slot>\.md/);
    assert.match(leadPrompt, /reports\/r<N>-a<slot>\.md/);
    assert.match(leadPrompt, /hc send --wait <worker>/);
    assert.match(leadPrompt, /round, slot, review lens, and exact report path/);
    assert.equal(lead.env.DELTASQUAD_HANDOFF, undefined);
  } finally { f.cleanup(); }
});

test('M9: workers start and reuse only matching six labels and cwd; drift and duplicates recreate', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    const s = initSession(f.workspace, 'workers', {}, f.env);
    const options = { dsqCommand: 'node /cli.js', env: external.env };
    const first = await reconcileWorker(s, 'builder', 1, options, hc);
    assert.equal(Object.keys(first.labels).length, 6);
    assert.equal(first.labels.ds_model, modelFingerprint(s.roles.builder.model));
    assert.equal((await reconcileWorker(s, 'builder', 1, options, hc)).address, first.address);
    external.mutate(state => { state.terminals.find(t => t.address === first.address)!.labels.ds_cli = 'drift'; });
    const second = await reconcileWorker(s, 'builder', 1, options, hc); assert.notEqual(first.address, second.address);
    external.mutate(state => { state.terminals.find(t => t.address === second.address)!.labels.ds_model = modelFingerprint('different'); });
    const third = await reconcileWorker(s, 'builder', 1, options, hc); assert.notEqual(second.address, third.address);
    external.mutate(state => { state.terminals.find(t => t.address === third.address)!.cwd = path.dirname(f.workspace); });
    const fourth = await reconcileWorker(s, 'builder', 1, options, hc); assert.notEqual(third.address, fourth.address);
    external.mutate(state => { state.terminals.push({ ...fourth, address: 'duplicate' }); });
    const fifth = await reconcileWorker(s, 'builder', 1, options, hc); assert.notEqual(fifth.address, fourth.address);
    assert.ok(external.killed().includes('duplicate'));
    assert.throws(() => buildRoleCommand(s, 'builder', '', undefined, f.env), /command|entry|invocation/i);
    await assert.rejects(reconcileWorker(s, 'builder', 0, options, hc), /slot/);
  } finally { f.cleanup(); }
});

test('M9: scoped stop defends against unrelated rows returned by hc and logs events', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    const s = initSession(f.workspace, 'stop', {}, f.env), options = { dsqCommand: 'dsq', env: external.env };
    const owned = await reconcileWorker(s, 'builder', 1, options, hc);
    external.mutate(state => {
      state.terminals.push({ ...owned, address: 'other-workspace', labels: { ...owned.labels, ds_ws: 'ffffff' } });
      state.terminals.push({ ...owned, address: 'other-session', labels: { ...owned.labels, ds_session: 'other' } });
    });
    assert.equal(await stopWorkers(s, hc), 1); assert.deepEqual(external.killed(), [owned.address]);
    assert.equal(await stopWorkers(s, hc, true), 1); assert.ok(external.killed().includes('other-session')); assert.ok(!external.killed().includes('other-workspace'));
    const events = readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.some(e => e.type === 'worker_start')); assert.ok(events.some(e => e.type === 'worker_stop')); assert.ok(events.some(e => e.type === 'stop'));
  } finally { f.cleanup(); }
});

test('M9: concurrent reconciliation launches once, stale finished worker cleans up, errors recorded', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    const s = initSession(f.workspace, 'concurrent', {}, f.env), options = { dsqCommand: 'dsq', env: external.env };
    const [a, b] = await Promise.all([reconcileWorker(s, 'builder', 1, options, hc), reconcileWorker(s, 'builder', 1, options, hc)]);
    assert.equal(a.address, b.address); assert.equal(external.state().terminals.length, 1);
    assert.equal(external.calls().filter(args => args[0] === 'run').length, 1, 'the worker lock must prevent duplicate external launches');
    external.mutate(state => { state.terminals[0].state = 'exited'; });
    await reconcileWorker(s, 'builder', 1, options, hc); assert.ok(external.killed().includes(a.address));
    const before = readFileSync(path.join(s.dir, 'session.json'), 'utf8');
    external.mutate(state => { state.terminals = []; state.failRun = true; });
    await assert.rejects(reconcileWorker(s, 'builder', 1, options, hc), /actionable stderr/);
    assert.equal(readFileSync(path.join(s.dir, 'session.json'), 'utf8'), before);
    assert.match(readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8'), /"type":"error"/);
  } finally { f.cleanup(); }
});

test('M10: Windows npm shims resolve directly to Node and reject generic unsafe batch wrappers', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-shim-'));
  try {
    writeFileSync(path.join(root, 'target.mjs'), 'console.log(process.argv.slice(2))');
    const shim = path.join(root, 'tool.cmd');
    writeFileSync(shim, '@ECHO off\n"%dp0%\\target.mjs" %*\n');
    const env = { PATH: root, PATHEXT: '.CMD;.EXE' };
    assert.equal(resolveExecutable('tool', env, 'win32'), shim);
    const special = ['space arg', '$(touch nope)', '& whoami', '"quoted"'];
    const command = resolveCommand('tool', special, { env, platform: 'win32' });
    assert.equal(command.bin, process.execPath);
    assert.deepEqual(command.args, [path.join(root, 'target.mjs'), ...special]);
    writeFileSync(shim, '@echo off\ncmd /c echo %*\n');
    assert.throws(() => resolveCommand('tool', [], { env, platform: 'win32' }), /unsupported|unsafe/i);
    assert.equal(resolveExecutable('tool\0bad', env, 'win32'), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
