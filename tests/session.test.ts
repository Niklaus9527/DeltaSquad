import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync, symlinkSync, statSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { canonicalWorkspace, configDir, stateRoot, resolveAssetsDir, ws6, writeGlobalConfig, readGlobalConfig, type GlobalConfig } from '../src/config.js';
import { reserveWorkspace } from '../src/scope.js';
import { builderReproduction } from '../src/receipts.js';
import { initSession, loadSession, effectiveRoles, roleContract, listSessions, buildRoleCommand, reconcileRole, dispatchAssignment, recoverAssignment, stopManagedRoles, listRuntime, roleDisplayLabel, refreshFrontendNames, attachSession, advisorConnection, claimSessionWriter, releaseSessionWriter, type AgentHost } from '../src/session.js';
import { approvalStatus, approvedPlan, requestApproval, confirmApproval, planTemplate, type Gate } from '../src/control/approvals.js';
import { captureCandidate, ensureBaseline, recordChecks } from '../src/control/evidence.js';
import { renderContinuityPanel } from '../src/cli/status.js';
import { localStatus, recentEvents } from '../src/control/commands.js';
import { inspectProvider, matchesProvider } from '../src/session/runtime.js';
import { resolveExecutable, resolveCommand } from '../src/shared/process.js';
import type { WorkerInput, Terminal } from '../src/core/ports/host.js';
import { HcClient } from '../src/adapters/host/herdr/client.js';
import { HcError, HcTargetError } from '../src/adapters/host/herdr/protocol.js';
import { modelFingerprint } from '../src/shared/hash.js';
import { advisorActions } from '../src/control/advisor.js';
import { advisorChannel, sendAdvisorAction } from '../src/control/advisor-channel.js';
import { advisorFiles } from '../src/shared/assignment-paths.js';
import { isSessionWriter } from '../src/session/views.js';
import { setTimeout as delay } from 'node:timers/promises';

const roles = { advisor: { cli: 'custom', model: 'node -e "0"' }, builder: { cli: 'custom', model: 'node -e "0"' }, reviewer: { cli: 'custom', model: 'node -e "0"' } };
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
    assert.throws(() => writeGlobalConfig({ version: 1, roles: { advisor: roles.advisor } } as GlobalConfig, f.env));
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
    assert.ok(roleContract('reviewer', f.env).text.length > 20);
  } finally { f.cleanup(); }
});

test('previous role schema protects saved sessions and pending writes without blocking fresh work', async () => {
  const f = runtimeFixture();
  try {
    const { workspace } = f.session;
    const { env } = f.options;
    const old = initSession(workspace, 'previous', {}, env);
    await reconcileRole(old, 'advisor', 1, f.options, f.hc);
    const metadata = path.join(old.dir, 'session.json');
    const runtime = path.join(old.dir, 'runtime.json');
    const saved = JSON.parse(readFileSync(metadata, 'utf8'));
    const { advisor, builder, reviewer } = saved.roles;
    saved.roles = { lead: advisor, builder, auditor: reviewer };
    const original = JSON.stringify(saved);
    writeFileSync(metadata, original);
    const review = { role: 'auditor', state: 'completed' };
    const state = JSON.parse(readFileSync(runtime, 'utf8'));
    state.providers = { 'lead/1': state.providers['advisor/1'] };
    const completed = JSON.stringify({ ...state, assignments: { review } });
    writeFileSync(runtime, completed);

    assert.throws(() => initSession(workspace, 'previous', {}, env), /previous role schema/);
    const fresh = initSession(workspace, 'fresh', {}, env);
    await reconcileRole(fresh, 'advisor', 1, f.options, f.hc);
    const reserve = () => reserveWorkspace(fresh, fresh.workspace, async () => true);
    assert.equal(await reserve(), true);
    await refreshFrontendNames(fresh, f.hc, { kind: 'gui', endpoint: 'test', caller: 'caller', container: 'app' }, env);
    assert.equal(readFileSync(metadata, 'utf8'), original);
    assert.equal(readFileSync(runtime, 'utf8'), completed);

    const write = { role: 'builder', state: 'dispatch_unknown' };
    writeFileSync(runtime, JSON.stringify({ ...state, assignments: { review, write } }));
    await assert.rejects(reserve(), /Workspace busy in session previous/);
    writeFileSync(runtime, JSON.stringify({ ...state, assignments: { review: { ...review, role: ['auditor'] } } }));
    await assert.rejects(reserve(), /Cannot verify workspace assignments/);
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
    assert.throws(() => initSession(f.workspace, 'invalid', { reviewer: { cli: 'unknown', model: '' } }, f.env));
    assert.ok(!existsSync(path.join(stateRoot(f.env), ws6(f.workspace), 'invalid')));
    assert.equal(effectiveRoles(roles, resumed.roles, { advisor: { model: 'override' } }).advisor.model, 'override');
  } finally { f.cleanup(); }
});

interface HcFixtureState { serial: number; terminals: Terminal[]; failRun: boolean | 'plain' | 'structured' }
function externalHc(f: { root: string; env: NodeJS.ProcessEnv }) {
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
  if(command==='server'&&args[1]==='status'){
    result={core:{id:'fixture'},pid:1};
  }else if(command==='ls'){
    // Deliberately ignore label filters: production HcClient must enrich and scope these rows.
    result=state.terminals.filter(t=>args.includes('--all')||!['finished','exited'].includes(t.state)).map(t=>({address:t.address}));
  }else if(command==='get'){
    result=state.terminals.find(t=>t.address===args[args.length-1]);if(!result)absent();
  }else if(command==='run'){
    if(state.failRun){
      const message=state.failRun===true?'external launch failed: actionable stderr':'cannot use '+args.at(-1);
      console.error(state.failRun==='structured'?JSON.stringify({error:{kind:'unavailable',message}}):message);
      process.exitCode=7;result=undefined;
    }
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
    const s = initSession(f.workspace, 'dispatch', { advisor: command, builder: command, reviewer: command }, f.env);
    await reconcileRole(s, 'advisor', 1, { dsqCommand: 'node /cli.js', env: external.env }, hc);
    for (const role of ['builder', 'reviewer'] as const) for (const slot of [1, 2]) {
      await reconcileRole(s, role, slot, { dsqCommand: 'node /cli.js', env: external.env }, hc);
      const launched = external.commands().at(-1)!;
      const handoff = path.join(s.dir, 'handoffs', `${role === 'builder' ? 'b' : 'r'}${slot}.md`);
      assert.equal(launched.env.DELTASQUAD_SLOT, String(slot));
      assert.equal(launched.env.DELTASQUAD_HANDOFF, handoff);
      assert.equal(existsSync(handoff), false, 'startup must permit handoff preparation before later dispatch');
      const prompt = launched.argv[launched.argv.indexOf('--prompt') + 1];
      assert.ok(prompt.includes(handoff), 'handoff must be delivered in the runtime prompt, not only environment');
      assert.ok(prompt.includes(`Slot: ${slot}`));
      assert.ok(prompt.includes(path.join(s.dir, 'reports')));
      assert.equal(prompt.match(/await Advisor dispatch/g)?.length, 1);
      assert.match(prompt, /DSQ_RESULT/);
      assert.doesNotMatch(prompt, /write a structured JSON object to/i);
      assert.doesNotMatch(prompt, /hc send --wait/);
      assert.match(prompt, /Do not edit source or write reports on startup/);
      assert.match(prompt, /Remain in this interactive session/);
      if (role === 'reviewer') {
        assert.match(prompt, /DSQ verifies SHA-256/);
        assert.match(prompt, /round, slot, review lens, and exact report path/);
        assert.match(prompt, /reports\/round-<N>-r<slot>\.md/);
      }
    }
    assert.equal(new Set(external.commands().filter(command => command.labels.ds_role !== 'advisor').map(command => command.env.DELTASQUAD_HANDOFF)).size, 4);
    const advisor = buildRoleCommand(s, 'advisor', 'node /cli.js', f.env);
    const advisorPrompt = advisor.argv[advisor.argv.indexOf('--prompt') + 1];
    assert.equal(advisorPrompt.split(roleContract('advisor', f.env).text).length, 2);
    assert.match(advisorPrompt, /DeltaSquad command: node \/cli\.js/);
    assert.doesNotMatch(advisorPrompt, /Resuming a task/);
    mkdirSync(path.join(s.dir, 'control'), { recursive: true });
    writeFileSync(path.join(s.dir, 'control', 'approvals.json'), '{}');
    const resumed = buildRoleCommand(s, 'advisor', 'node /cli.js', f.env);
    assert.match(resumed.argv.join(' '), /Resuming a task.*status <session> --json/);
    const guide = readFileSync(/^Dispatch guide: (.*)$/m.exec(advisorPrompt)![1], 'utf8');
    assert.doesNotMatch(advisorPrompt, /handoffs\/b<slot>/);
    assert.match(advisorPrompt, /Before the first approval/);
    assert.match(guide, /handoffs\/b<slot>\.md/);
    assert.match(guide, /handoffs\/r<slot>\.md/);
    assert.match(guide, /reports\/round-<N>-r<slot>\.md/);
    assert.doesNotMatch(advisorPrompt, /hc send --wait <worker>|ask the user to approve the request in an independent terminal/);
    assert.match(guide, /round, slot, review lens, and exact report path/);
    assert.equal(advisor.env.DELTASQUAD_HANDOFF, undefined);
    mkdirSync(path.join(configDir(f.env), 'roles'), { recursive: true });
    writeFileSync(path.join(configDir(f.env), 'roles', 'advisor.md'), 'Custom procedure');
    const custom = buildRoleCommand(s, 'advisor', 'dsq', f.env);
    const prompt = custom.argv[custom.argv.indexOf('--prompt') + 1];
    assert.match(prompt, /^Custom procedure\nWorkspace:/);
    assert.ok(prompt.includes(s.dir));
    assert.doesNotMatch(prompt, /request-approval|Dispatch guide/);
  } finally { f.cleanup(); }
});

test('all Advisor transports plan managed verification before requesting Gate 2', t => {
  const f = fixture();
  t.after(f.cleanup);
  const s = initSession(f.workspace, 'planning', {}, f.env);
  for (const cli of ['codex', 'claude', 'copilot', 'agy', 'custom']) {
    const model = cli === 'custom' ? 'sample --prompt {PROMPT}' : 'fixture';
    const { argv } = buildRoleCommand(s, 'advisor', 'dsq', f.env, { cli, model });
    const prompt = argv.join(' ');
    assert.match(prompt, /Before the first Gate 2, preflight builds and tests/, cli);
    assert.match(prompt, /without per-command prompts/, cli);
    assert.match(prompt, /Maven's/, cli);
  }
});

test('M9: managed workers reject ownership tampering and replace explicit model or cwd drift', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    const s = initSession(f.workspace, 'workers', {}, f.env);
    const options = { dsqCommand: 'node /cli.js', env: external.env };
    await reconcileRole(s, 'advisor', 1, options, hc);
    const first = await reconcileRole(s, 'builder', 1, options, hc);
    assert.equal(Object.keys(first.labels).length, 8);
    assert.equal(first.labels.ds_model, modelFingerprint(s.roles.builder.model));
    assert.match(first.labels.ds_project, /^[a-f0-9]{64}$/);
    assert.match(first.labels.ds_instance, /^[a-f0-9-]{36}$/);
    assert.equal((await reconcileRole(s, 'builder', 1, options, hc)).address, first.address);
    for (const field of ['ds_cli', 'ds_model', 'ds_instance'] as const) {
      external.mutate(state => { state.terminals.find(t => t.address === first.address)!.labels[field] = 'tampered'; });
      await assert.rejects(reconcileRole(s, 'builder', 1, options, hc), /ownership/);
      assert.deepEqual(external.killed(), [], 'ownership changes must never authorize cleanup');
      external.mutate(state => { state.terminals.find(t => t.address === first.address)!.labels[field] = first.labels[field]; });
    }
    external.mutate(state => { state.terminals.find(t => t.address === first.address)!.cwd = f.root; });
    await assert.rejects(reconcileRole(s, 'builder', 1, options, hc), /ownership/);
    assert.deepEqual(external.killed(), []);
    external.mutate(state => { state.terminals.find(t => t.address === first.address)!.cwd = first.cwd; });
    const changedModel = { ...options, model: 'node -e "1"' };
    const second = await reconcileRole(s, 'builder', 1, changedModel, hc);
    assert.notEqual(second.address, first.address);
    assert.equal(second.labels.ds_model, modelFingerprint(changedModel.model));
    const third = await reconcileRole(s, 'builder', 1, { ...changedModel, cwd: f.root }, hc);
    assert.notEqual(third.address, second.address);
    assert.equal(third.cwd, canonicalWorkspace(f.root));
    assert.deepEqual(external.killed(), [first.address, second.address]);
    assert.throws(() => buildRoleCommand(s, 'builder', '', f.env), /command|entry|invocation/i);
    await assert.rejects(reconcileRole(s, 'builder', 0, options, hc), /slot/);
  } finally { f.cleanup(); }
});

test('M9: scoped stop defends against unrelated rows returned by hc and logs events', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    const s = initSession(f.workspace, 'stop', {}, f.env), options = { dsqCommand: 'dsq', env: external.env };
    const advisor = await reconcileRole(s, 'advisor', 1, options, hc);
    const owned = await reconcileRole(s, 'builder', 1, options, hc);
    const reviewer = await reconcileRole(s, 'reviewer', 1, options, hc);
    external.mutate(state => {
      state.terminals.push({ ...owned, address: 'other-workspace', labels: { ...owned.labels, ds_ws: 'ffffff' } });
      state.terminals.push({ ...owned, address: 'other-session', labels: { ...owned.labels, ds_session: 'other' } });
    });
    assert.equal(await stopManagedRoles(s, hc, false, { role: 'builder', slot: 1 }), 1);
    assert.deepEqual(external.killed(), [owned.address]);
    assert.ok(external.state().terminals.some(t => t.address === advisor.address));
    assert.ok(external.state().terminals.some(t => t.address === reviewer.address));
    assert.equal(await stopManagedRoles(s, hc), 1);
    assert.deepEqual(external.killed(), [owned.address, reviewer.address]);
    assert.ok(external.state().terminals.some(t => t.address === advisor.address));
    assert.equal(await stopManagedRoles(s, hc, true), 1);
    assert.deepEqual(external.killed(), [owned.address, reviewer.address, advisor.address]);
    assert.deepEqual(external.state().terminals.map(t => t.address).sort(), ['other-session', 'other-workspace']);
    const events = readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(e => e.type === 'provider_start').length, 3);
    assert.equal(events.filter(e => e.type === 'provider_stop').length, 3);
  } finally { f.cleanup(); }
});

test('M9: concurrent reconciliation launches once, stale finished worker cleans up, launch errors preserve metadata', async () => {
  const f = fixture(), external = externalHc(f), hc = external.hc;
  try {
    const s = initSession(f.workspace, 'concurrent', {}, f.env), options = { dsqCommand: 'dsq', env: external.env };
    const advisor = await reconcileRole(s, 'advisor', 1, options, hc);
    const [a, b] = await Promise.all([reconcileRole(s, 'builder', 1, options, hc), reconcileRole(s, 'builder', 1, options, hc)]);
    assert.equal(a.address, b.address); assert.equal(external.state().terminals.length, 2);
    assert.equal(external.calls().filter(args => args[0] === 'run').length, 2, 'the state lock must permit one Advisor and prevent duplicate worker launches');
    external.mutate(state => { state.terminals.find(t => t.address === a.address)!.state = 'exited'; });
    await reconcileRole(s, 'builder', 1, options, hc); assert.ok(external.killed().includes(a.address));
    const before = readFileSync(path.join(s.dir, 'session.json'), 'utf8');
    external.mutate(state => { state.terminals = state.terminals.filter(t => t.address === advisor.address); state.failRun = true; });
    await assert.rejects(reconcileRole(s, 'builder', 1, options, hc), error => {
      assert.match(String(error), /hc run failed \(7\).*executable.*permissions.*working directory/i);
      assert.doesNotMatch(String(error), /actionable stderr/);
      return true;
    });
    assert.equal(readFileSync(path.join(s.dir, 'session.json'), 'utf8'), before);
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

function writeSlotDrafts(dir: string) {
  writeFileSync(path.join(dir, '01-requirements.md'), 'Keep concurrent workers on separate files.');
  writeFileSync(path.join(dir, '02-design.md'), 'Assign one source file per slot.');
}

function runtimeFixture(root = mkdtempSync(path.join(tmpdir(), 'dsq-b3-runtime-'))) {
  const workspace = path.join(root, 'project');
  mkdirSync(workspace);
  const env = { ...process.env, HOME: root, DELTASQUAD_DISPATCH_TIMEOUT_MS: '1',
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'), APPDATA: path.join(root, 'config'), LOCALAPPDATA: path.join(root, 'state') };
  const roles = { advisor: { cli: 'custom', model: 'node -e "0"' }, builder: { cli: 'custom', model: 'node -e "0"' }, reviewer: { cli: 'custom', model: 'node -e "0"' } };
  writeGlobalConfig({ version: 1, roles }, env);
  const session = initSession(workspace, 'login', {}, env);
  writeSlotDrafts(session.dir);
  const plan = planTemplate(session);
  plan.files = ['src/slot1.ts', 'src/slot2.ts', 'src/slot3.ts'];
  plan.checks = [{ id: 'unit', command: 'npm test', source: 'independent' }];
  const savePlan = () => writeFileSync(path.join(session.dir, 'plan.json'), JSON.stringify(plan));
  savePlan();
  const options = { dsqCommand: 'dsq', env };
  const rows = new Map<string, Terminal>();
  const output = new Map<string, string>();
  const sends: { address: string; message: Record<string, unknown> }[] = [];
  const starts: { input: WorkerInput; parent?: string }[] = [];
  let core = { id: 'isolated-core-A', pid: 1 };
  let behavior = 'ack';
  const hc: AgentHost = {
    env,
    coreIdentity: async () => core,
    listTerminals: async filters => [...rows.values()].filter(row => Object.entries(filters || {}).every(([key, value]) => row.labels[key] === value)),
    getTerminal: async address => {
      const row = rows.get(address);
      if (!row) throw Object.assign(new Error('not_found'), { result: { ok: false, code: 3, stdout: '', stderr: JSON.stringify({ error: { kind: 'not_found' } }) } });
      return structuredClone(row);
    },
    runWorker: async () => { throw new Error('Legacy startup is not allowed'); },
    runRole: async (input, parent) => {
      starts.push({ input, parent });
      const row = { address: `t${rows.size + 1}`, cwd: input.cwd, labels: input.labels, state: 'live' };
      rows.set(row.address, row);
      return structuredClone(row);
    },
    killAndRemove: async address => { rows.delete(address); },
    sendAssignment: async (address, message) => {
      const fields = JSON.parse(message);
      sends.push({ address, message: fields });
      if (behavior === 'throw') throw new Error('socket timed out after send');
      if (behavior === 'ack') output.set(address, `DSQ_RESULT ${JSON.stringify({ assignment_id: fields.assignment_id, role: fields.role, slot: fields.slot, status: 'completed' })}\n`);
      return { ok: true, stdout: '', stderr: '' };
    },
    readOutput: async address => output.get(address) || 'idle ready\n',
  };
  function decide(gate: Gate) {
    const request = requestApproval(session, gate);
    return confirmApproval(session, request.id, undefined, request.digest);
  }
  function approve() {
    decide(1);
    decide(2);
  }
  function verifyCandidate(outcome: 'passed' | 'failed' = 'passed') {
    const approval = approvedPlan(session);
    ensureBaseline(session, approval);
    const candidateId = captureCandidate(session, approval).id;
    mkdirSync(path.join(session.dir, 'logs'), { recursive: true });
    writeFileSync(path.join(session.dir, 'logs/unit.log'), '1 ' + outcome);
    const failed = outcome === 'failed' ? 1 : 0;
    recordChecks(session, approval, { candidateId, checks: [{ ...plan.checks[0], cwd: plan.workspace,
      source: 'independent', exitCode: failed, passed: 1 - failed, failed, skipped: 0, output: 'logs/unit.log' }] });
    return candidateId;
  }
  function handoff(slot = 1, role = 'builder', fields: Record<string, string> = {}) {
    const id = fields.assignment_id || randomUUID();
    const data = { assignment_id: id, role, slot: String(slot), files: `["src/slot${slot}.ts"]`, ...fields };
    writeFileSync(path.join(session.dir, 'handoffs', `${role === 'builder' ? 'b' : 'r'}${slot}.md`), Object.entries(data).map(([key, value]) => `${key}: ${value}`).join('\n') + '\n\nExecute only this scoped assignment.\n');
    return id;
  }
  return { session, options, hc, rows, output, sends, starts, approve, verifyCandidate, handoff, decide, plan, savePlan,
    setCore(value: string) { const parsed = /^(.*)\/pid-(\d+)$/.exec(value); core = { id: parsed?.[1] ?? value, pid: Number(parsed?.[2] ?? 1) }; }, setBehavior(value: string) { behavior = value; },
    cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

for (const format of ['plain', 'structured'] as const) {
  test(`SC-08: cold Builder launch keeps a ${format} argument echo out of saved diagnostics`, async t => {
    const f = runtimeFixture();
    t.after(f.cleanup);
    const external = externalHc({ root: path.dirname(f.session.workspace), env: f.options.env });
    const secret = 'private-' + randomUUID();
    const model = 'node -e "0" ' + secret;
    f.plan.roles.builder.model = model;
    f.savePlan();
    f.approve();
    const id = f.handoff();
    await reconcileRole(f.session, 'advisor', 1, f.options, external.hc);
    external.mutate(state => { state.failRun = format; });
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, { ...f.options, model }, external.hc), /hc run failed \(7\)/);
    assert.equal(external.commands().at(-1)!.argv.at(-1), secret);
    assert.ok(!external.calls().some(([op]) => op === 'send'));
    const status = localStatus(f.session);
    const failed = status.assignments.find(task => task.id === id);
    assert.equal(failed?.state, 'failed');
    if (format === 'structured') assert.match(failed.error!, /unavailable/);
    for (const name of ['runtime.json', 'events.jsonl']) {
      const raw = readFileSync(path.join(f.session.dir, name), 'utf8');
      assert.match(raw, /hc run failed \(7\)/);
      assert.ok(!raw.includes(secret), name);
    }
    assert.ok(!JSON.stringify([status, renderContinuityPanel(status, [])]).includes(secret));
  });
}

test('managed Advisor is unique under concurrent start and workers use its parent address', async () => {
  const f = runtimeFixture();
  try {
    const [a, b] = await Promise.all([reconcileRole(f.session, 'advisor', 1, f.options, f.hc), reconcileRole(f.session, 'advisor', 1, f.options, f.hc)]);
    assert.equal(a.address, b.address);
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].parent, undefined);
    const worker = await reconcileRole(f.session, 'builder', 2, f.options, f.hc);
    assert.equal(f.starts[1].parent, a.address);
    assert.equal(worker.labels.ds_project.length, 64);
    assert.ok(worker.labels.ds_instance);
  } finally { f.cleanup(); }
});
test('missing or stale Gate evidence rejects dispatch before external effects', async () => {
  const f = runtimeFixture();
  try {
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc));
    f.approve();
    writeFileSync(path.join(f.session.dir, '01-requirements.md'), 'changed requirement');
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /stale/);
    assert.equal(f.starts.length, 0);
    assert.equal(f.sends.length, 0);
  } finally { f.cleanup(); }
});
function dispatchEvents(f: ReturnType<typeof runtimeFixture>, id: string) {
  return recentEvents(f.session).filter(event => event.assignment_id === id);
}

test('assignment completes only with matching explicit result and repeat ID never resends', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    const id = f.handoff();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const first = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    const second = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(first.id, id);
    assert.equal(first.state, 'completed');
    assert.equal(second.id, id);
    assert.equal(f.sends.length, 1);
    assert.equal(f.starts.length, 2);
    const message = f.sends[0].message;
    assert.equal(createHash('sha256').update(readFileSync(path.join(f.session.dir, String(message.handoff)))).digest('hex'), message.digest);
    const events = dispatchEvents(f, id);
    assert.deepEqual(events.map(e => e.type), ['dispatch_start', 'dispatch_send_start', 'dispatch_send_end', 'dispatch_result']);
    const [start, sending, sent, result] = events;
    assert.ok(Number.isFinite(Date.parse(String(start.enteredAt))));
    assert.equal(sent.outcome, 'ack');
    assert.equal(result.source, 'dispatch');
    assert.equal(result.receiptStatus, 'completed');
    for (const ms of [sending.prepareMs, sent.sendMs, result.elapsedMs]) {
      assert.ok(Number.isSafeInteger(ms) && Number(ms) >= 0 && Number(ms) <= Number(result.elapsedMs));
    }
    assert.doesNotMatch(JSON.stringify(events), /handoff|slot1\.ts|Execute only|DSQ_RESULT/);
  } finally { f.cleanup(); }
});

test('an unavailable event log cannot change a cold send, receipt or lost acknowledgement', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  f.approve();
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const file = path.join(f.session.dir, 'events.jsonl');
  rmSync(file);
  mkdirSync(file);
  f.handoff();
  assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).state, 'completed');
  f.setBehavior('throw');
  const id = f.handoff();
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /socket timed out/);
  assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'dispatch_unknown');
  assert.equal(f.sends.length, 2);
});
test('a new assignment with identical scope gets a new task turn after completion', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const firstId = f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    const secondId = f.handoff();
    assert.notEqual(firstId, secondId);
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(f.sends.length, 2);
    assert.equal(f.starts.length, 2);
  } finally { f.cleanup(); }
});
test('idle readiness is unknown and rejects a competing task or overlapping file scope', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    f.setBehavior('idle');
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = f.handoff();
    assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).state, 'dispatch_unknown');
    const last = dispatchEvents(f, id).at(-1)!;
    assert.equal(last.state, 'dispatch_unknown');
    assert.equal(last.receiptStatus, undefined);
    const saved = () => ['runtime.json', 'events.jsonl'].map(file => statSync(path.join(f.session.dir, file), { bigint: true }).mtimeNs);
    const before = saved();
    assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).id, id);
    await recoverAssignment(f.session, id, f.hc);
    assert.deepEqual(saved(), before, 'unchanged polls must not replace runtime state or append duplicate events');
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /busy/);
    f.handoff(2, 'builder', { files: '["src/slot1.ts"]' });
    await assert.rejects(dispatchAssignment(f.session, 'builder', 2, f.options, f.hc), /busy/);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

test('only an attested launch records the Worker approval policy', async () => {
  const f = runtimeFixture();
  try {
    const options = { ...f.options, cli: 'codex', model: '' };
    await reconcileRole(f.session, 'advisor', 1, options, f.hc);
    const worker = await reconcileRole(f.session, 'builder', 1, options, f.hc);
    const runtime = (await listRuntime(f.session, f.hc))!;
    assert.equal(runtime.providers['advisor/1'].approvalPolicy, runtime.providers['advisor/1'].advisorRequests ? 'never' : 'on-request');
    assert.equal(runtime.providers['builder/1'].approvalPolicy, 'never');
    delete runtime.providers['builder/1'].approvalPolicy;
    writeFileSync(path.join(f.session.dir, 'runtime.json'), JSON.stringify(runtime));
    assert.equal((await reconcileRole(f.session, 'builder', 1, options, f.hc)).address, worker.address);
    assert.equal((await listRuntime(f.session, f.hc))!.providers['builder/1'].approvalPolicy, undefined);
    assert.equal(f.starts.length, 2);
  } finally { f.cleanup(); }
});

async function coordinated(t: import('node:test').TestContext) {
  const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-coordination-')));
  const f = runtimeFixture(root), original = process.env;
  process.env = f.options.env;
  t.after(() => { process.env = original; f.cleanup(); });
  const role = { cli: 'codex', model: 'fixture', isolation: 'os-sandbox' as const };
  f.session.roles = { advisor: role, builder: role, reviewer: role };
  f.plan.roles = { builder: { cli: role.cli, model: role.model }, reviewer: { cli: role.cli, model: role.model } };
  f.savePlan();
  writeFileSync(path.join(f.session.dir, 'session.json'), JSON.stringify(f.session));
  writeFileSync(path.join(root, role.cli), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  process.env.PATH = (f.options.env as NodeJS.ProcessEnv).PATH = root + path.delimiter + original.PATH;
  const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const lease = await claimSessionWriter(f.session, f.hc);
  const owns = () => isSessionWriter(f.session.dir, lease.id);
  const actions = advisorActions(f.session, { ...f.options, viewerArgv: () => [] }, f.hc, new AbortController().signal, owns);
  const channel = advisorChannel(f.session, owns, actions);
  const files = advisorFiles(advisor.labels.ds_instance);
  const request = path.join(f.session.dir, files.request), response = path.join(f.session.dir, files.response);
  const reply = () => JSON.parse(readFileSync(response, 'utf8'));
  return { ...f, advisor, owns, actions, channel, request, response, reply };
}

const posixView = { skip: process.platform === 'win32' };
test('Advisor dispatch and collect alert only the current writer and finish the original UUID', posixView, async t => {
  const f = await coordinated(t);
  f.approve();
  const approval = approvedPlan(f.session).id;
  let now = 0, owner = true;
  t.mock.method(performance, 'now', () => now);
  const alerts: string[] = [];
  const act = advisorActions(f.session, { ...f.options, viewerArgv: () => [] }, f.hc,
    new AbortController().signal, () => owner && f.owns(), undefined, worker => alerts.push(worker.id));
  for (const mode of ['dispatch', 'collect', 'transfer']) {
    now = 0;
    owner = true;
    const id = f.handoff();
    f.hc.readOutput = async address => {
      f.rows.get(address)!.status = 'blocked';
      if (mode === 'transfer' && now >= 10_000) owner = false;
      return now >= 17_000 ? f.output.get(address)! : 'Private prompt';
    };
    f.hc.waitForOutput = async (_, ms) => { now += ms; };
    const wait = mode === 'dispatch';
    const task = await act({ action: 'dispatch', role: 'builder', slot: 1, approval, wait });
    const result = wait ? task : await act({ action: 'collect', id });
    assert.equal((result as { state: string }).state, 'completed');
    assert.deepEqual(alerts.splice(0), mode === 'transfer' ? [] : [id]);
  }
  assert.equal(f.sends.length, 3);
});

test('a missing verification tool goes back to the Advisor before a Gate can open', posixView, async t => {
  const f = await coordinated(t);
  f.decide(1);
  const git = resolveCommand('git', ['init', '--quiet']);
  assert.equal(spawnSync(git.bin, git.args, { cwd: f.session.workspace, shell: false }).status, 0);
  const tool = 'dsq-missing-' + randomUUID();
  f.plan.checks = [{ id: 'unit', action: 'local', command: tool, argv: [tool], counts: true }];
  f.savePlan();
  await assert.rejects(f.actions({ action: 'gate', gate: 2 }), /Executable not found/);
  assert.equal(approvalStatus(f.session).pending, undefined);
  assert.equal(f.sends.length, 0);
});

test('Advisor actions request human gates, dispatch once, recover and register evidence without exposing the ledger', posixView, async t => {
  const f = await coordinated(t);
  const argv = f.starts[0].input.argv;
  assert.equal(argv[argv.indexOf('-a') + 1], 'never');
  assert.equal(f.advisor.cwd, path.dirname(f.request));
  assert.equal(argv[argv.indexOf('-C') + 1], path.dirname(f.request));
  assert.ok(!argv.includes('--add-dir'));
  assert.ok(!argv.includes(f.session.dir));
  assert.ok(argv.some(arg => arg.includes('coordinate --session login')));
  const draft = sendAdvisorAction(f.session, { action: 'draft', file: '01-requirements.md', text: 'Sample requirements' });
  f.channel.poll();
  await f.channel.settled();
  assert.deepEqual(await draft, { file: '01-requirements.md', saved: true });
  const gate = f.actions({ action: 'gate', gate: 1 });
  for (let i = 0; i < 50 && !approvalStatus(f.session).pending; i++) await delay(10);
  const status = approvalStatus(f.session);
  assert.equal(status.gate1, false);
  assert.equal(status.pending?.gate, 1);
  const joined = f.actions({ action: 'gate', request: status.pending!.id });
  await delay(30);
  assert.deepEqual(approvalStatus(f.session).pending, status.pending);
  await assert.rejects(f.actions({ action: 'approve' }), /Unsupported/);
  confirmApproval(f.session, status.pending!.id);
  assert.equal((await gate as { approved: boolean }).approved, true);
  assert.equal((await joined as { approved: boolean }).approved, true);
  f.decide(2);
  const approval = approvedPlan(f.session).id;
  assert.equal((await f.actions({ action: 'gate', gate: 2 }) as { id: string }).id, approval);
  assert.equal(approvalStatus(f.session).pending, undefined);
  const id = f.handoff();
  const dispatch = { action: 'dispatch', role: 'builder', slot: 1, approval };
  await assert.rejects(f.actions({ ...dispatch, approval: randomUUID() }), /Inactive/);
  await assert.rejects(f.actions({ ...dispatch, cwd: '/tmp' }), /Unexpected/);
  assert.equal(f.sends.length, 0);
  assert.equal((await f.actions(dispatch) as { state: string }).state, 'completed');
  const builder = f.starts[1].input;
  assert.deepEqual(builder.argv.flatMap((arg, i) => arg === '--add-dir' ? [builder.argv[i + 1]] : []), [f.session.workspace]);
  assert.equal(builder.cwd, path.join(f.session.dir, 'scratch', builder.labels.ds_instance));
  assert.equal(builder.argv[builder.argv.indexOf('-C') + 1], builder.cwd);
  assert.equal(builder.env.DELTASQUAD_PROJECT_DIR, f.session.workspace);
  assert.ok(!builder.argv.includes(f.session.dir));
  assert.ok(!builder.argv.includes('--approve-for-me'));
  assert.equal((await f.actions({ action: 'collect', id }) as { state: string }).state, 'completed');
  assert.equal(f.sends.length, 1);
  const { id: candidateId } = await f.actions({ action: 'candidate' }) as { id: string };
  const { output } = await f.actions({ action: 'log', text: 'one pass' }) as { output: string };
  await f.actions({ action: 'record', candidateId, checks: [{ ...f.plan.checks[0], output, cwd: f.session.workspace,
    source: 'independent', exitCode: 0, passed: 1, failed: 0, skipped: 0 }] });
  assert.equal(localStatus(f.session).delivery?.checks[0].status, 'passed');
  await assert.rejects(f.actions({ action: 'gate', gate: 3 }), /not ready/);
  await assert.rejects(f.actions({ action: 'release', id }), /No releasable/);
});

test('Advisor requests reject aliases, forged commands, replay and a changed writer', posixView, async t => {
  const f = await coordinated(t);
  const token = f.reply().token;
  for (const file of ['control/approvals.json', '../plan.json', 'runtime.json', 'handoffs/input-1.md', 'reports/round-1-r1.md']) {
    await assert.rejects(f.actions({ action: 'draft', file, text: 'tampered' }), /Expected/);
  }
  for (const action of ['stop', 'approve', 'exec', 'acknowledge-retrospective']) {
    await assert.rejects(f.actions({ action }), /Unsupported/);
  }
  await assert.rejects(f.actions({ action: 'verify', command: 'node' }), /Unexpected/);
  const message = JSON.stringify({ token, action: 'draft', file: '03-review.md', text: 'first' });
  writeFileSync(f.request, message);
  f.channel.poll();
  await f.channel.settled();
  assert.equal(f.reply().received, token);
  assert.notEqual(f.reply().token, token);
  const review = path.join(f.session.dir, '03-review.md');
  writeFileSync(review, 'newer');
  writeFileSync(f.request, message);
  f.channel.poll();
  await f.channel.settled();
  assert.equal(readFileSync(review, 'utf8'), 'newer');
  rmSync(f.request);
  symlinkSync(review, f.request);
  assert.throws(() => f.channel.poll(), /Invalid Advisor/);
  const runtime = (await listRuntime(f.session, f.hc))!;
  runtime.writer!.revoked = true;
  writeFileSync(path.join(f.session.dir, 'runtime.json'), JSON.stringify(runtime));
  await assert.rejects(f.actions({ action: 'draft', file: 'plan.json', text: 'blocked' }), /view changed/);
});

test('Advisor retries an interrupted response write without repeating the action', posixView, async t => {
  const f = await coordinated(t);
  const token = f.reply().token;
  writeFileSync(f.request, JSON.stringify({ token, action: 'draft', file: '03-review.md', text: 'first' }));
  f.channel.poll();
  rmSync(f.response);
  mkdirSync(f.response);
  await f.channel.settled();
  const review = path.join(f.session.dir, '03-review.md');
  assert.equal(readFileSync(review, 'utf8'), 'first');
  writeFileSync(review, 'newer');
  rmSync(f.response, { recursive: true });
  f.channel.poll();
  f.channel.poll();
  await f.channel.settled();
  assert.equal(f.reply().received, token);
  assert.equal(f.reply().result.saved, true);
  assert.equal(readFileSync(review, 'utf8'), 'newer');
});

test('managed status follows current built-in workers without disclosing command models', posixView, async t => {
  const f = await coordinated(t);
  const change = (cli: string, model: string) => {
    const current = structuredClone(f.session);
    current.roles.builder = { ...current.roles.builder, cli, model };
    writeFileSync(path.join(f.session.dir, 'session.json'), JSON.stringify(current));
  };
  change('codex', 'new-selection');
  const status = await f.actions({ action: 'status' }) as { workerSelections: typeof f.plan.roles };
  assert.equal(status.workerSelections.builder.model, 'new-selection');
  assert.equal(f.plan.roles.builder.model, 'fixture');
  change('custom', 'node private-command');
  const json = JSON.stringify(await f.actions({ action: 'status' }));
  assert.doesNotMatch(json, /private-command|workerSelections/);
});

test('structured startup trust returns immediately, then one original assignment can finish', posixView, async t => {
  const f = await coordinated(t);
  f.approve();
  const id = f.handoff();
  f.hc.sendAssignment = async address => {
    f.rows.get(address)!.records = { 'startup/trust': { kind: 'permission', state: 'blocked', text: 'sensitive-prompt-body' } };
    return { ok: true, stdout: '', stderr: '' };
  };
  const result = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, timeoutMs: 60000 }, f.hc);
  assert.equal(result.folderTrust, true);
  assert.equal(result.cliBlocked, true);
  const view = JSON.stringify(await f.actions({ action: 'status' }));
  assert.match(view, /"folderTrust":true/);
  assert.match(view, /Human: check the folder trust prompt/);
  assert.doesNotMatch(view, /sensitive-prompt-body/);
  assert.ok(!JSON.stringify(await listRuntime(f.session, f.hc)).includes('folderTrust'));
  const target = result.provider!.address;
  f.rows.get(target)!.records = {};
  f.output.set(target, 'DSQ_RESULT ' + JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed' }));
  assert.equal((await f.actions({ action: 'collect', id }) as { state: string }).state, 'completed');
});

test('coordinate client uses one bounded file exchange and rejects a different role', posixView, async t => {
  const f = await coordinated(t);
  const cli = path.resolve(import.meta.dirname, '../src/cli.js');
  const command = [cli, 'coordinate', '--session', f.session.sessionId];
  const env = { ...process.env, ...f.starts[0].input.env };
  const input = JSON.stringify({ action: 'draft', file: '03-review.md', text: 'Check this revision' });
  const child = spawn(process.execPath, command, { env, shell: false, cwd: f.advisor.cwd, timeout: 8000 });
  let output = '', diagnostics = '';
  child.stdout.on('data', part => { output += part; });
  child.stderr.on('data', part => { diagnostics += part; });
  const done = new Promise(resolve => child.on('close', resolve));
  child.stdin.end(input);
  const interval = setInterval(f.channel.poll, 20);
  try { assert.equal(await done, 0, diagnostics); } finally { clearInterval(interval); }
  assert.equal(JSON.parse(output).saved, true);
  assert.equal(readFileSync(path.join(f.session.dir, '03-review.md'), 'utf8'), 'Check this revision');
  const denied = spawnSync(process.execPath, command, { env: { ...env, DELTASQUAD_ROLE: 'reviewer' },
    shell: false, cwd: f.session.workspace, input, encoding: 'utf8', timeout: 8000 });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /session.s Advisor/);
});

test('release targets only a superseded blocked Builder in the same worktree', posixView, async t => {
  const f = await coordinated(t);
  f.approve();
  const id = f.handoff();
  f.hc.sendAssignment = async address => {
    f.output.set(address, 'DSQ_RESULT ' + JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'blocked' }));
    return { ok: true, stdout: '', stderr: '' };
  };
  await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
  await assert.rejects(f.actions({ action: 'release', id }), /superseded/);
  f.plan.files.push('extra.test.ts');
  f.savePlan();
  f.decide(2);
  assert.deepEqual(await f.actions({ action: 'release', id }), { released: 1 });
  assert.ok(f.rows.has(f.advisor.address));
  assert.equal(f.rows.size, 1);
  assert.equal(localStatus(f.session).assignments[0].state, 'interrupted');
});

test('dispatch reads before waiting and recovers the original receipt after a lost acknowledgement', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.setBehavior('throw');
    const id = f.handoff();
    let reads = 0;
    const read = f.hc.readOutput;
    f.hc.readOutput = async address => { reads++; return read(address); };
    f.hc.waitForOutput = async (address, timeout) => {
      assert.equal(reads, 1);
      assert.equal(address, f.sends[0].address);
      assert.ok(timeout > 0 && timeout <= 5000);
      assert.ok(!existsSync(path.join(f.session.dir, '.state.lock')));
      assert.ok(!existsSync(path.join(f.session.dir, '.receipt-' + id + '.lock')));
      f.output.set(address, 'DSQ_RESULT ' + JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed' }));
    };
    const done = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, timeoutMs: 5000 }, f.hc);
    assert.equal(done.state, 'completed');
    assert.equal(done.error, undefined);
    assert.equal(reads, 2);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

test('a fast empty wake at maximum backoff gets one early reread for a partial receipt', async t => {
  const f = await pendingWorker(t);
  let waits = 0, reads = 0, wake = 0;
  f.hc.waitForOutput = async (_, timeout) => {
    assert.equal(timeout, [1000, 2000, 4000][waits++]);
    if (waits < 3) await new Promise(resolve => setTimeout(resolve, 120));
    else wake = performance.now();
  };
  f.hc.readOutput = async () => {
    if (!wake) return '';
    if (++reads === 1) return 'DSQ_RESULT {"assignment_id":"';
    return 'DSQ_RESULT ' + JSON.stringify({ assignment_id: f.id, role: 'builder', slot: 1, status: 'completed' });
  };
  assert.equal((await f.recover(60_000)).state, 'completed');
  const elapsed = performance.now() - wake;
  assert.ok(elapsed >= 200 && elapsed < 3000, 'reread after ' + Math.round(elapsed) + ' ms');
  assert.equal(reads, 2);
  assert.equal(f.sends.length, 1);
});

test('a short Core outage still permits the final bounded read without another send', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    assert.equal(task.state, 'intent');
    const read = f.hc.readOutput;
    let reads = 0;
    f.hc.readOutput = async address => {
      if (++reads === 1) throw new HcError('read', { ok: false, code: 1, stdout: '', stderr: 'socket disconnected' });
      return read(address);
    };
    assert.equal((await recoverAssignment(f.session, id, f.hc, 100)).state, 'completed');
    assert.ok(reads >= 2);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

test('a replaced terminal cannot publish a receipt under the original identity', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    const read = f.hc.readOutput;
    f.hc.readOutput = async address => {
      f.rows.get(address)!.labels.ds_instance = randomUUID();
      return read(address);
    };
    await assert.rejects(recoverAssignment(f.session, id, f.hc, 5000), /ownership/);
    assert.equal(existsSync(path.join(f.session.dir, 'handoffs', `result-${id}.json`)), false);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});
test('dispatch rejects aliases to an uncreated Builder file, including dangling links', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.setBehavior('idle');
    const src = path.join(f.session.workspace, 'src');
    mkdirSync(src);
    symlinkSync(src, path.join(f.session.workspace, 'alias'), 'junction');
    symlinkSync(path.join(src, 'missing'), path.join(src, 'dangling'), 'junction');
    f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    for (const file of ['alias/slot1.ts', 'src/dangling/file.ts', 'src/dangling']) {
      f.handoff(2, 'builder', { files: JSON.stringify([file]) });
      await assert.rejects(dispatchAssignment(f.session, 'builder', 2, f.options, f.hc), /symlink/i);
    }
    assert.equal(f.sends.length, 1);
    assert.equal(f.starts.length, 2, 'only Advisor and the original Builder start');
  } finally { f.cleanup(); }
});

test('dispatch rechecks Builder scope after startup before consuming lightweight approval', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.decide('lightweight');
    const id = f.handoff();
    const launch = f.hc.runRole;
    f.hc.runRole = async (...args) => {
      const terminal = await launch(...args);
      symlinkSync(f.session.dir, path.join(f.session.workspace, 'src'), 'junction');
      return terminal;
    };
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /symlink/i);
    assert.equal(f.sends.length, 0);
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'failed');
    assert.equal(JSON.parse(readFileSync(path.join(f.session.dir, 'control/approvals.json'), 'utf8')).assignmentId, undefined);
  } finally { f.cleanup(); }
});

test('dispatch recovery frees abandoned preparations without reclaiming live or sent work', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const exited = spawnSync(process.execPath, ['-e', ''], { shell: false });
    assert.equal(exited.status, 0);
    const runtimeFile = path.join(f.session.dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(runtimeFile, 'utf8'));
    const prepare = (slot: number, owner: number) => {
      const id = f.handoff(slot);
      runtime.assignments[id] = { id, slot, role: 'builder', owner, state: 'preparing',
        digest: createHash('sha256').update(readFileSync(path.join(f.session.dir, `handoffs/b${slot}.md`))).digest('hex'),
        scope: [path.join(f.session.workspace, `src/slot${slot}.ts`)] };
      return id;
    };
    const abandoned = prepare(1, exited.pid);
    const live = prepare(2, process.pid);
    writeFileSync(runtimeFile, JSON.stringify(runtime));
    assert.equal((await recoverAssignment(f.session, live, f.hc)).state, 'preparing');
    assert.equal((await recoverAssignment(f.session, abandoned, f.hc)).state, 'failed');
    f.handoff(2);
    await assert.rejects(dispatchAssignment(f.session, 'builder', 2, f.options, f.hc), /busy/);

    // Restore the crash image and replace the handoff before any status query.
    writeFileSync(runtimeFile, JSON.stringify(runtime));
    const next = f.handoff(1);
    const dispatch = () => dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    assert.equal((await dispatch()).state, 'intent');
    const saved = JSON.parse(readFileSync(runtimeFile, 'utf8'));
    assert.equal(saved.assignments[abandoned].state, 'failed');
    saved.assignments[next].owner = exited.pid;
    writeFileSync(runtimeFile, JSON.stringify(saved));
    f.handoff(1);
    await assert.rejects(dispatch(), /busy/);
    assert.equal((await recoverAssignment(f.session, next, f.hc)).state, 'completed');
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

test('send timeout is persisted and late reply recovers without retransmission', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    f.setBehavior('throw');
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /timed out/);
    const runtime = JSON.parse(readFileSync(path.join(f.session.dir, 'runtime.json'), 'utf8'));
    assert.equal(runtime.assignments[id].state, 'dispatch_unknown');
    f.output.set(runtime.assignments[id].provider.address, `DSQ_RESULT ${JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed' })}\n`);
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
    assert.equal(f.sends.length, 1);
    const events = dispatchEvents(f, id);
    assert.deepEqual(events.map(e => e.type), ['dispatch_start', 'dispatch_send_start', 'dispatch_send_end', 'dispatch_unknown', 'dispatch_result']);
    assert.equal(events[2].outcome, 'error');
    assert.equal(events[4].source, 'recovery');
    assert.ok(Number.isSafeInteger(events[4].elapsedMs));
  } finally { f.cleanup(); }
});

test('a missing acknowledgement records no command output or receipt until explicit recovery', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  f.approve();
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const id = f.handoff();
  const send = f.hc.sendAssignment;
  f.hc.sendAssignment = async (address, message) => {
    await send(address, message);
    return { ok: false, stdout: message, stderr: 'private stderr' };
  };
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc), /acknowledgement unavailable/);
  const events = dispatchEvents(f, id);
  assert.equal(events.find(e => e.type === 'dispatch_send_end')?.outcome, 'no_ack');
  assert.ok(!events.some(e => e.type === 'dispatch_result'));
  assert.doesNotMatch(JSON.stringify(events), /handoff|private stderr/);
  assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
  assert.equal(f.sends.length, 1);
});

test('same assignment ID with changed handoff is rejected without another task turn', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    f.handoff(1, 'builder', { assignment_id: id, files: '["another.ts"]' });
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /content conflict/);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});
test('core mismatch and provider instance drift prevent stop from touching other terminals', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const worker = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    f.setCore('another-core');
    await assert.rejects(stopManagedRoles(f.session, f.hc), /[Cc]ore identity mismatch/);
    f.setCore('isolated-core-A');
    f.rows.get(worker.address)!.labels.ds_instance = 'new-instance';
    await assert.rejects(stopManagedRoles(f.session, f.hc), /ownership/);
    assert.equal(f.rows.size, 2);
  } finally { f.cleanup(); }
});
test('scoped stop preserves managed Advisor by default', async () => {
  const f = runtimeFixture();
  try {
    const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(await stopManagedRoles(f.session, f.hc), 1);
    assert.deepEqual([...f.rows.keys()], [advisor.address]);
  } finally { f.cleanup(); }
});
test('malformed Reviewer fields reject before starting its provider', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    f.handoff(1, 'reviewer');
    await assert.rejects(dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc), /review fields/);
    assert.equal(f.starts.length, 0);
  } finally { f.cleanup(); }
});
test('symlink handoff is rejected before dispatch', () => {
  const f = runtimeFixture();
  try {
    f.approve();
    f.handoff(2);
    symlinkSync(path.join(f.session.dir, 'handoffs/b2.md'), path.join(f.session.dir, 'handoffs/b1.md'));
    return assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /canonical/).finally(() => f.cleanup());
  } catch (error) { f.cleanup(); throw error; }
});

test('startup intent recovers the created provider after the client loses its response', async () => {
  const f = runtimeFixture();
  try {
    const launch = f.hc.runRole;
    f.hc.runRole = async (input, parent) => {
      await launch(input, parent);
      f.hc.runRole = launch;
      throw new Error('client exited after external create');
    };
    await assert.rejects(reconcileRole(f.session, 'advisor', 1, f.options, f.hc), /external create/);
    const intent = JSON.parse(readFileSync(path.join(f.session.dir, 'runtime.json'), 'utf8')).providers['advisor/1'];
    assert.equal(intent.phase, 'starting');
    assert.ok(intent.instance);
    const recovered = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    assert.equal(recovered.labels.ds_instance, intent.instance);
    assert.equal(f.starts.length, 1);
  } finally { f.cleanup(); }
});
test('the Advisor keeps input during worker stops, including failure and retry, but loses it on full stop', async () => {
  const f = runtimeFixture();
  try {
    const { isSessionWriter, verifiedAdvisorAddress } = await import('../src/session.js');
    const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    for (const role of ['builder', 'reviewer'] as const) await reconcileRole(f.session, role, 1, f.options, f.hc);
    const lease = await claimSessionWriter(f.session, f.hc);
    const before = (await listRuntime(f.session, f.hc))!;
    const writable = () => isSessionWriter(f.session.dir, lease.id, before);
    const kill = f.hc.killAndRemove;
    let fail = true;
    f.hc.killAndRemove = async address => {
      assert.equal(writable(), address !== advisor.address);
      if (address !== advisor.address) assert.equal(await verifiedAdvisorAddress(f.session, f.hc), advisor.address);
      if (fail) throw new Error('worker is busy');
      await kill(address);
    };
    const narrow = () => stopManagedRoles(f.session, f.hc, false, { role: 'builder', slot: 1 });
    await assert.rejects(narrow(), /worker is busy/);
    assert.ok(writable());
    fail = false;
    assert.equal(await narrow(), 1);
    assert.equal(await narrow(), 0);
    assert.equal(await stopManagedRoles(f.session, f.hc), 1);
    assert.ok(writable());
    assert.equal(await stopManagedRoles(f.session, f.hc, true), 1);
    assert.equal(writable(), false);
  } finally { f.cleanup(); }
});
test('partial stop is durable and worker-only stop allows a subsequent new assignment', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    const second = await reconcileRole(f.session, 'builder', 2, f.options, f.hc);
    const stop = f.hc.killAndRemove;
    f.hc.killAndRemove = async address => {
      if (address === second.address) throw new Error('second kill failed');
      await stop(address);
    };
    await assert.rejects(stopManagedRoles(f.session, f.hc), /second kill/);
    const partial = await listRuntime(f.session, f.hc);
    assert.equal(partial?.stopping, true);
    assert.equal(partial?.providers['builder/1'], undefined);
    assert.equal(partial?.providers['builder/2'].phase, 'stopping');
    f.hc.killAndRemove = stop;
    assert.equal(await stopManagedRoles(f.session, f.hc), 1);
    assert.equal((await listRuntime(f.session, f.hc))?.stopping, false);
    f.approve();
    f.handoff();
    assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).state, 'completed');
  } finally { f.cleanup(); }
});
test('managed overrides derive argv labels and cwd from the same effective configuration', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const other = path.join(f.session.workspace, 'worktree');
    mkdirSync(other);
    const first = await reconcileRole(f.session, 'builder', 1, { ...f.options, model: 'node -e "1"', cwd: other }, f.hc);
    assert.equal(first.cwd, canonicalWorkspace(other));
    assert.equal(first.labels.ds_model, modelFingerprint('node -e "1"'));
    const reused = await reconcileRole(f.session, 'builder', 1, { ...f.options, model: 'node -e "1"', cwd: other }, f.hc);
    assert.equal(reused.address, first.address);
    const next = await reconcileRole(f.session, 'builder', 1, { ...f.options, model: 'node -e "2"', cwd: other }, f.hc);
    assert.notEqual(next.labels.ds_instance, first.labels.ds_instance);
    assert.equal(next.labels.ds_model, modelFingerprint('node -e "2"'));
  } finally { f.cleanup(); }
});
test('short workspace bucket collisions are rejected across different session IDs', () => {
  const f = runtimeFixture();
  try {
    const foreign = path.join(path.dirname(f.session.dir), 'foreign');
    mkdirSync(foreign);
    writeFileSync(path.join(foreign, 'session.json'), JSON.stringify({ ...f.session, sessionId: 'foreign', workspace: path.dirname(f.session.workspace) }));
    assert.throws(() => initSession(f.session.workspace, 'another', {}, f.options.env), /hash collision/);
    assert.throws(() => loadSession(f.session.workspace, f.session.sessionId, f.options.env), /hash collision/);
  } finally { f.cleanup(); }
});
test('six-label legacy address alone cannot prove ownership in a new core', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.rows.set('legacy', { address: 'legacy', cwd: f.session.workspace, state: 'live', pid: 7, created_ms: 123,
      labels: { ds_ws: f.session.ws6, ds_session: f.session.sessionId, ds_role: 'builder', ds_slot: '1', ds_cli: 'custom', ds_model: modelFingerprint(f.session.roles.builder.model) } });
    writeFileSync(path.join(f.session.dir, 'events.jsonl'), JSON.stringify({ type: 'worker_start', sessionId: f.session.sessionId, role: 'builder', slot: 1, address: 'legacy' }) + '\n');
    await assert.rejects(reconcileRole(f.session, 'builder', 1, f.options, f.hc), /Unattested legacy/);
    assert.equal(f.rows.size, 2);
    assert.equal(f.starts.length, 1);
  } finally { f.cleanup(); }
});
test('duplicate unknown dispatch reads a matching late acknowledgement without another send', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.setBehavior('idle');
    const id = f.handoff();
    const waiting = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(waiting.state, 'dispatch_unknown');
    f.output.set(waiting.provider!.address, `DSQ_RESULT ${JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed' })}\n`);
    assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).state, 'completed');
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});
test('role labels retain slots and neutralize terminal and bidi control characters', () => {
  const f = runtimeFixture();
  try {
    assert.equal(roleDisplayLabel(f.session, 'advisor', 1, 'api'), 'α Advisor · login @ api');
    assert.equal(roleDisplayLabel(f.session, 'builder', 1, 'api'), 'β Builder 1 · login @ api');
    const label = roleDisplayLabel(f.session, 'reviewer', 2, 'api\n\u001b\u202e');
    assert.doesNotMatch(label, /[\n\u001b\u202e]/);
    assert.match(label, /\\u000a\\u001b\\u202e/);
  } finally { f.cleanup(); }
});

test('concurrent dead-generation recovery preserves new participants and launches once', async () => {
  const f = runtimeFixture();
  try {
    const lock = path.join(f.session.dir, '.state.lock');
    writeFileSync(lock, JSON.stringify({ version: 1, pid: 99999999, birth: 0, token: randomUUID(), createdAt: Date.now() }));
    const external = path.join(f.session.dir, 'external.json');
    writeFileSync(external, JSON.stringify({ count: 0, rows: [] }));
    const sessionModule = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/session.js')).href;
    const script = `
      import fs from 'node:fs';
      const { loadSession, reconcileRole } = await import(process.argv[1]);
      const [workspace, id, external] = process.argv.slice(2);
      const state = () => JSON.parse(fs.readFileSync(external, 'utf8'));
      const hc = {
        coreIdentity: async () => ({ id: 'isolated-reaper-core', pid: 1 }),
        getTerminal: async address => state().rows.find(row => row.address === address),
        listTerminals: async (filters = {}) => state().rows.filter(row => Object.entries(filters).every(([k,v]) => row.labels[k] === v)),
        runRole: async input => {
          const data = state();
          data.count++;
          const row = { address: 't' + data.count, cwd: input.cwd, labels: input.labels, state: 'live' };
          data.rows.push(row);
          fs.writeFileSync(external, JSON.stringify(data));
          return row;
        },
        runWorker: async () => { throw Error('legacy path'); },
        killAndRemove: async () => { throw Error('unrequested cleanup'); }
      };
      const session = loadSession(workspace, id);
      const terminal = await reconcileRole(session, 'advisor', 1, { dsqCommand: 'dsq' }, hc);
      console.log(terminal.address);
    `;
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, sessionModule, f.session.workspace, f.session.sessionId, external], { env: f.options.env, shell: false });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
    })));
    const addresses = results.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    assert.deepEqual(new Set(addresses), new Set(['t1']));
    assert.equal(JSON.parse(readFileSync(external, 'utf8')).count, 1);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(lock + '.reap'), false);
    assert.equal(readdirSync(f.session.dir).some(name => name.startsWith('.lock-participants-')), false);
  } finally { f.cleanup(); }
});
test('session writer lease grants one owner and observes until that owner releases', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const first = await claimSessionWriter(f.session, f.hc);
    const second = await claimSessionWriter(f.session, f.hc);
    assert.equal(first.observe, false);
    assert.equal(second.observe, true);
    await releaseSessionWriter(f.session, second.id, f.hc);
    assert.equal((await listRuntime(f.session, f.hc))?.writer?.id, first.id);
    await releaseSessionWriter(f.session, first.id, f.hc);
    assert.equal((await claimSessionWriter(f.session, f.hc)).observe, false);
  } finally { f.cleanup(); }
});

test('one pending view binding grants exactly one real child process the writer lease', async () => {
  const f = runtimeFixture();
  try {
    f.setCore('isolated/pid-1');
    const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = randomUUID();
    await claimSessionWriter(f.session, f.hc, id);
    const runtimeFile = path.join(f.session.dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(runtimeFile, 'utf8'));
    runtime.writer.pending = true;
    runtime.views[id] = { role: 'advisor', slot: 1, provider: runtime.providers['advisor/1'],
      frontend: { kind: 'tui', endpoint: 'test', container: 'test', caller: 'test' },
      target: { address: advisor.address, instance: advisor.labels.ds_instance, core: 'isolated/pid-1', observe: false, marker: `dsq-${id}` } };
    writeFileSync(runtimeFile, JSON.stringify(runtime));
    const bin = path.join(f.session.dir, 'bin');
    mkdirSync(bin);
    const status = "console.log(JSON.stringify({core:{id:'isolated'},pid:1}));";
    writeFileSync(path.join(bin, 'hc.cjs'), status);
    writeFileSync(path.join(bin, 'hc'), '#!/usr/bin/env node\n' + status, { mode: 0o755 });
    writeFileSync(path.join(bin, 'hc.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0hc.cjs" %*\r\n`);
    const env = { ...f.options.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH || ''].join(path.delimiter) };
    const module = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/session.js')).href;
    const script = `
      const { readViewerTarget } = await import(process.argv[1]);
      const target = await readViewerTarget(process.argv[2], process.argv[3]);
      console.log(JSON.stringify({ observe: target.observe, pid: process.pid }));
      await new Promise(resolve => setTimeout(resolve, 600));
    `;
    const results = await Promise.all(Array.from({ length: 2 }, () => new Promise<{ observe: boolean; pid: number }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, module, f.session.dir, id], { env, shell: false });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.once('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    })));
    assert.deepEqual(results.map(result => result.observe).sort(), [false, true]);
    const stored = JSON.parse(readFileSync(runtimeFile, 'utf8'));
    assert.equal(stored.writer.pending, false);
    assert.equal(stored.writer.pid, results.find(result => !result.observe)!.pid);
    assert.equal(stored.views[id].target.observe, false, 'the observer must leave shared binding eligibility intact');
  } finally { f.cleanup(); }
});

test('explicit writer transfer waits for the old process to release its revoked lease', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const module = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/session.js')).href;
    const script = `
      const { loadSession, claimSessionWriter, isSessionWriter, releaseSessionWriter } = await import(process.argv[1]);
      const session = loadSession(process.argv[2], process.argv[3]);
      const hc = { coreIdentity: async () => ({ id: 'isolated-core-A', pid: 1 }) };
      const lease = await claimSessionWriter(session, hc);
      console.log('READY ' + lease.id);
      while (isSessionWriter(session.dir, lease.id)) await new Promise(resolve => setTimeout(resolve, 25));
      await releaseSessionWriter(session, lease.id, hc);
      console.log('RELEASED');
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, module, f.session.workspace, f.session.sessionId], { env: f.options.env, shell: false });
    let output = '', errors = '';
    // On Windows, exit can precede the last stdout chunk. Wait for both
    // pipes to close before checking RELEASED or removing the fixture.
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; if (output.includes('READY ')) resolve(); });
      child.stderr.on('data', chunk => { errors += chunk; });
      child.once('error', reject);
      child.once('close', code => {
        if (!output.includes('READY ')) reject(new Error(`Writer closed before READY (${code}): ${errors}`));
      });
    });
    try {
      await ready;
      const lease = await claimSessionWriter(f.session, f.hc, randomUUID(), true);
      assert.equal(lease.observe, false);
      assert.equal(await closed, 0, errors);
      assert.match(output, /RELEASED/);
      assert.equal((await listRuntime(f.session, f.hc))?.writer?.id, lease.id);
      await releaseSessionWriter(f.session, lease.id, f.hc);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  } finally { f.cleanup(); }
});

test('Reviewer completion requires its exact report and matching assignment identity', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff(1, 'reviewer', { round: '1', lens: 'behavior', report: 'reports/round-1-r1.md' });
    await assert.rejects(dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc), /check|evidence/i);
    assert.equal(f.sends.length, 0);
    f.verifyCandidate();
    const waiting = await dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc);
    assert.equal(waiting.state, 'dispatch_unknown');
    assert.match(waiting.error!, /exact report/);
    writeFileSync(path.join(f.session.dir, 'handoffs', `result-${id}.json`), JSON.stringify({ assignment_id: id, role: 'reviewer', slot: 1, status: 'completed' }));
    writeFileSync(path.join(f.session.dir, 'reports/round-1-r1.md'), 'Report for another assignment');
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'dispatch_unknown');
    writeFileSync(path.join(f.session.dir, 'reports/round-1-r1.md'), `# Independent report\nassignment_id: ${id}\nEvidence verified.\n`);
    assert.equal((await dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc)).state, 'completed');
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

for (const cli of ['claude', 'copilot']) test(`managed ${cli} Reviewer can only submit the instance draft for publication`, async t => {
  const f = runtimeFixture(canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-draft-'))));
  t.after(f.cleanup);
  f.plan.roles.reviewer = { cli, model: 'selected' };
  f.savePlan();
  f.approve();
  const candidateId = f.verifyCandidate();
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const report = 'reports/round-1-r1.md';
  const id = f.handoff(1, 'reviewer', { round: '1', lens: 'behavior', report });
  const task = await dispatchAssignment(f.session, 'reviewer', 1, { ...f.options, ...f.plan.roles.reviewer, noWait: true }, f.hc);
  assert.ok(task.provider?.reportDraft);
  const { argv } = f.starts[1].input;
  const input = path.join(f.session.dir, 'handoffs', 'input-' + task.provider.instance + '.md');
  assert.equal(createHash('sha256').update(readFileSync(input)).digest('hex'), task.documents!.inputDigest);
  assert.ok(argv.some(arg => arg.includes('Assignment input: ' + input)));
  const tools = cli === 'claude' ? argv[argv.indexOf('--allowedTools') + 1] : argv.find(arg => arg.startsWith('--allow-tool='))!;
  assert.ok(tools.includes(task.provider.instance + '.md'));
  assert.ok(!tools.includes('**'));
  const body = 'DSQ_REVIEW ' + JSON.stringify({ assignment_id: id, candidateId, round: 1, slot: 1, lens: 'behavior', findings: [] });
  writeFileSync(path.join(f.session.dir, report), body);
  assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'dispatch_unknown');
  const draft = path.join(f.session.dir, 'reports', '.incoming', task.provider.instance + '.md');
  writeFileSync(draft, body);
  assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
  // Changing CLIs must not consult the previous process's submission file.
  rmSync(draft);
  await reconcileRole(f.session, 'reviewer', 1, { ...f.options, cli: cli === 'claude' ? 'copilot' : 'claude', model: '' }, f.hc);
  assert.ok(!f.starts[2].input.argv.some(arg => arg.includes(task.provider!.instance)));
});

test('a legacy Reviewer with untracked grants can finish its UUID but cannot receive a new dispatch', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  const reviewer = { cli: 'copilot', model: 'selected' };
  f.plan.roles.reviewer = reviewer;
  f.savePlan();
  f.approve();
  const candidateId = f.verifyCandidate();
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const report = 'reports/round-1-r1.md';
  const id = f.handoff(1, 'reviewer', { round: '1', lens: 'behavior', report });
  await dispatchAssignment(f.session, 'reviewer', 1, { ...f.options, ...reviewer, noWait: true }, f.hc);
  const runtime = (await listRuntime(f.session, f.hc))!;
  // v0.9.0 used direct delivery and a four-field selection, even with broad tool rules.
  delete runtime.assignments[id].documents!.inputDigest;
  for (const provider of [runtime.providers['reviewer/1'], runtime.assignments[id].provider!]) {
    delete provider.reportDraft;
    delete provider.sessionFiles;
    provider.selection = createHash('sha256').update(JSON.stringify([
      reviewer.cli, reviewer.model, provider.workspace, provider.cwd,
    ])).digest('hex');
  }
  writeFileSync(path.join(f.session.dir, 'runtime.json'), JSON.stringify(runtime));
  writeFileSync(path.join(f.session.dir, report), 'DSQ_REVIEW ' + JSON.stringify({
    assignment_id: id, candidateId, round: 1, slot: 1, lens: 'behavior', findings: [],
  }) + '\n');
  assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
  f.handoff(1, 'reviewer', { round: '2', lens: 'behavior', report: 'reports/round-2-r1.md' });
  await assert.rejects(dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc), /Worker instance differs/);
  assert.equal(f.sends.length, 1);
});

test('a state root alias cannot widen single-file submission to a directory grant', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  const alias = path.join(path.dirname(f.session.workspace), 'state-alias');
  symlinkSync(path.dirname(path.dirname(f.session.dir)), alias, 'junction');
  const session = { ...f.session, dir: path.join(alias, f.session.ws6, f.session.sessionId) };
  await reconcileRole(session, 'advisor', 1, f.options, f.hc);
  for (const cli of ['claude', 'copilot', 'agy']) {
    await reconcileRole(session, 'reviewer', 1, { ...f.options, cli, model: '' }, f.hc);
    const { argv } = f.starts.at(-1)!.input;
    assert.ok(!argv.some(arg => /--allow-tool|--add-dir|--settings|Write\(|Edit\(/.test(arg)));
  }
});

// A POSIX path identifies one file even after the CLI normalizes permission targets.
if (path.sep === '/') {
  async function prewarmReviewer(t: { after(fn: () => void): void },
    { model = '', supportsSettings = true, failStart = false } = {}) {
    const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-review-draft-')));
    const f = runtimeFixture(root);
    t.after(f.cleanup);
    const env: NodeJS.ProcessEnv = f.options.env;
    env.DSQ_CLIENT_SECRET = 'never-forward';
    const agy = path.join(root, 'agy');
    writeFileSync(agy, `#!/usr/bin/env node
if (process.argv.length !== 3 || process.argv[2] !== '--help') process.exit(1);
require('node:fs').appendFileSync(__filename + '.calls', '1');
console.error('Usage of agy:');
console.error('  --mode      Set the agent execution mode for this session (accept-edits, auto, plan)');
if (process.env.DSQ_TEST_AGY_SETTINGS === '1')
  console.error('  --settings  Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path');
`, { mode: 0o755 });
    env.PATH = [root, path.dirname(process.execPath), env.PATH].join(path.delimiter);
    env.DSQ_TEST_AGY_SETTINGS = supportsSettings ? '1' : '0';
    f.plan.roles.reviewer = { cli: 'agy', model };
    f.savePlan();
    f.approve();
    const candidateId = f.verifyCandidate();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const launch = () => reconcileRole(f.session, 'reviewer', 1, { ...f.options, ...f.plan.roles.reviewer }, f.hc);
    if (failStart) {
      const run = f.hc.runRole;
      f.hc.runRole = async () => { throw new Error('launch failed'); };
      await assert.rejects(launch, /launch failed/);
      f.hc.runRole = run;
      env.DSQ_TEST_AGY_SETTINGS = '0';
      await assert.rejects(launch, /policy changed/);
      assert.equal(f.starts.length, 1);
      env.DSQ_TEST_AGY_SETTINGS = '1';
    }
    const worker = await launch();
    if (supportsSettings) {
      assert.equal(f.starts[1].input.env.HOME, env.HOME);
      assert.equal(f.starts[1].input.env.DSQ_CLIENT_SECRET, undefined);
    }
    const probes = () => readFileSync(agy + '.calls', 'utf8').length;
    const startupProbes = probes();
    assert.equal(startupProbes, failStart ? 3 : 1);
    const draft = path.join(f.session.dir, 'reports', '.incoming', worker.labels.ds_instance + '.md');
    async function dispatch(round: number) {
      const report = `reports/round-${round}-r1.md`;
      const id = f.handoff(1, 'reviewer', { round: String(round), lens: 'behavior', report });
      const task = await dispatchAssignment(f.session, 'reviewer', 1, { ...f.options, noWait: true }, f.hc);
      assert.equal(task.provider!.instance, worker.labels.ds_instance);
      assert.equal(probes(), startupProbes, 'only probe the CLI at startup');
      const body = `# Review ${round}\n\nDSQ_REVIEW ` + JSON.stringify({
        assignment_id: id, candidateId, slot: 1, round, lens: 'behavior', findings: [],
      }) + '\n';
      return { id, task, body, file: path.join(f.session.dir, report), recover: () => recoverAssignment(f.session, id, f.hc) };
    }
    return { ...f, env, worker, draft, dispatch };
  }

  test('a prewarmed agy Reviewer stages two independent reports without republishing a stale draft', async t => {
    const f = await prewarmReviewer(t, { model: 'another-model' });
    assert.ok(statSync(f.draft).isFile());
    const { argv } = f.starts[1].input;
    assert.equal(argv[argv.indexOf('--model') + 1], 'another-model');
    assert.ok(argv.includes('--settings'));
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    const input = path.join(f.session.dir, 'handoffs', 'input-' + f.worker.labels.ds_instance + '.md');
    assert.deepEqual(settings.permissions.allow, [`write_file(${f.draft})`, `read_file(${input})`]);
    assert.ok(argv.some(arg => arg.includes('Assignment input: ' + input)));
    assert.equal(readFileSync(input, 'utf8'), '');
    const first = await f.dispatch(1);
    const contents = readFileSync(input, 'utf8');
    assert.equal(first.task.documents!.inputDigest, createHash('sha256').update(contents).digest('hex'));
    for (const file of [`handoffs/dispatch-${first.id}.md`, first.task.documents!.requirements, first.task.documents!.design,
      `handoffs/evidence-${first.task.documents!.evidence}.json`]) {
      assert.ok(contents.includes(`# ${file}\n\n${readFileSync(path.join(f.session.dir, file), 'utf8')}`));
    }
    assert.equal(first.task.provider!.reportDraft, true);
    const row = f.rows.get(f.worker.address)!;
    row.status = 'blocked';
    assert.equal((await first.recover()).cliBlocked, true);
    assert.equal(existsSync(first.file), false);
    row.status = 'idle';
    writeFileSync(f.draft, first.body);
    assert.equal((await first.recover()).state, 'completed');
    assert.equal(readFileSync(first.file, 'utf8'), first.body);

    const second = await f.dispatch(2);
    assert.notEqual(first.id, second.id);
    assert.ok(readFileSync(input, 'utf8').includes(second.id));
    assert.ok(!readFileSync(input, 'utf8').includes(first.id));
    writeFileSync(f.draft, first.body);
    assert.equal((await second.recover()).state, 'dispatch_unknown');
    assert.equal(existsSync(second.file), false);
    writeFileSync(f.draft, second.body);
    assert.equal((await second.recover()).state, 'completed');
    writeFileSync(f.draft, 'later draft');
    const reports = localStatus(f.session).delivery!.reports;
    assert.deepEqual(reports.map(r => r.assignmentId), [first.id, second.id]);
    for (const [index, review] of [first, second].entries()) {
      assert.match(String(f.sends[index].message.instruction), /Submit final report/);
      assert.equal(reports[index].integrity, 'verified');
      assert.equal(readFileSync(review.file, 'utf8'), review.body);
      assert.equal(readFileSync(path.join(f.session.dir, reports[index].original), 'utf8'), review.body);
    }
    assert.equal(f.starts.length, 2);
    assert.equal(f.sends.length, 2);
  });

  for (const kind of ['input', 'evidence']) {
    test('changed Reviewer ' + kind + ' invalidates the receipt even if the file is restored later', async t => {
      const f = await prewarmReviewer(t);
      const review = await f.dispatch(1);
      const file = kind === 'input' ? `input-${f.worker.labels.ds_instance}.md` : `evidence-${review.task.documents!.evidence}.json`;
      const target = path.join(f.session.dir, 'handoffs', file);
      const original = readFileSync(target);
      writeFileSync(f.draft, review.body);
      writeFileSync(target, 'replaced');
      assert.equal((await review.recover()).state, 'completed');
      writeFileSync(target, original);
      assert.equal((await review.recover()).state, 'completed');
      const delivery = localStatus(f.session).delivery!;
      assert.equal(delivery.ready, false);
      assert.equal(delivery.reports[0].integrity, kind === 'input' ? 'assignment input changed' : 'evidence changed on receipt');
      assert.equal(f.sends.length, 1);
    });
  }

  test('an unattached startup with the CLI default model rechecks grants before another launch', async t => {
    const f = await prewarmReviewer(t, { failStart: true });
    assert.ok(!f.starts[1].input.argv.includes('--model'));
    assert.ok(f.starts[1].input.argv.includes('--settings'));
  });

  test('a malformed, redirected or conflicting draft cannot certify delivery or wedge explicit stop', async t => {
    const f = await prewarmReviewer(t);
    const review = await f.dispatch(1);
    for (const body of [review.id, review.body.replace('"round":1', '"round":2'), review.body + review.body]) {
      writeFileSync(f.draft, body);
      const task = await review.recover();
      assert.equal(task.state, 'dispatch_unknown');
      assert.match(task.error!, /Cannot archive/);
      assert.ok(!existsSync(review.file));
    }
    const other = path.join(f.session.dir, 'another.md');
    writeFileSync(other, review.body);
    rmSync(f.draft);
    symlinkSync(other, f.draft);
    assert.equal((await review.recover()).state, 'dispatch_unknown');
    assert.ok(!existsSync(review.file));
    rmSync(f.draft);
    writeFileSync(f.draft, review.body);
    writeFileSync(review.file, 'unrelated report');
    assert.equal((await review.recover()).state, 'dispatch_unknown');
    rmSync(path.dirname(f.draft), { recursive: true });
    writeFileSync(path.dirname(f.draft), 'not a directory');
    assert.equal((await review.recover()).state, 'dispatch_unknown');
    await stopManagedRoles(f.session, f.hc);
    assert.equal((await listRuntime(f.session, f.hc))?.assignments[review.id].state, 'interrupted');
    assert.equal(readFileSync(review.file, 'utf8'), 'unrelated report');
    assert.equal(localStatus(f.session).delivery!.reports.length, 0);
  });

  test('an older prewarmed agy Reviewer keeps direct report delivery after a CLI upgrade', async t => {
    const f = await prewarmReviewer(t, { supportsSettings: false });
    assert.ok(!f.starts[1].input.argv.includes('--settings'));
    f.env.DSQ_TEST_AGY_SETTINGS = '1';
    const review = await f.dispatch(1);
    assert.ok(!review.task.provider!.reportDraft);
    assert.equal(existsSync(f.draft), false);
    writeFileSync(review.file, review.body);
    assert.equal((await review.recover()).state, 'completed');
    assert.equal(localStatus(f.session).delivery!.reports[0].integrity, 'verified');
  });
}

test('Reviewer dispatch fits below the macOS canonical PTY input limit', async t => {
  const f = runtimeFixture(mkdtempSync(path.join(tmpdir(), 'long-session-directory-' + 'x'.repeat(48))));
  try {
    f.approve();
    const candidateId = f.verifyCandidate();
    const report = 'reports/round-1-r1.md';
    const id = f.handoff(1, 'reviewer', { round: '1', lens: 'behavior', report });
    writeFileSync(path.join(f.session.dir, report), 'DSQ_REVIEW ' + JSON.stringify({
      assignment_id: id, candidateId, slot: 1, round: 1, lens: 'behavior', findings: [],
    }));
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const sendAssignment = f.hc.sendAssignment;
    let payload = '';
    f.hc.sendAssignment = async (address, message) => {
      payload = message;
      return sendAssignment(address, message);
    };
    const assignment = await dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc);
    assert.equal(assignment.state, 'completed');
    const message = JSON.parse(payload);
    assert.deepEqual(Object.keys(message).sort(), ['assignment_id', 'candidateId', 'design', 'digest', 'evidence', 'handoff', 'instruction', 'lens', 'report', 'requirements', 'role', 'round', 'slot', 'source']);
    assert.equal(message.assignment_id, id); assert.equal(message.role, 'reviewer'); assert.equal(message.slot, 1);
    assert.equal(message.candidateId, assignment.candidateId);
    assert.match(message.candidateId, /^[a-f0-9]{64}$/);
    const evidence = readFileSync(path.join(f.session.dir, 'handoffs', `evidence-${message.evidence}.json`), 'utf8');
    assert.equal(createHash('sha256').update(evidence).digest('hex'), message.evidence);
    assert.equal(JSON.parse(evidence).candidateId, candidateId);
    assert.equal(JSON.parse(evidence).checks[0].status, 'passed');
    assert.equal(message.round, 1); assert.equal(message.lens, 'behavior');
    const input = path.join(f.session.dir, 'handoffs', 'input-' + assignment.provider!.instance + '.md');
    assert.deepEqual(assignment.documents, { requirements: message.requirements, design: message.design,
      evidence: message.evidence, verifyOnReceipt: true, ...(assignment.provider!.sessionFiles
        ? { inputDigest: createHash('sha256').update(readFileSync(input)).digest('hex') } : {}) });
    assert.equal(message.handoff, `handoffs/dispatch-${id}.md`);
    assert.equal(message.source, 'handoffs/r1.md');
    assert.equal(message.digest, createHash('sha256').update(readFileSync(path.join(f.session.dir, message.handoff))).digest('hex'));
    assert.equal(message.report, report);
    for (const [key, original] of [['requirements', '01-requirements.md'], ['design', '02-design.md']]) {
      const body = readFileSync(path.join(f.session.dir, original));
      const hash = createHash('sha256').update(body).digest('hex');
      assert.equal(message[key], `handoffs/${key}-${hash}.md`);
      assert.deepEqual(readFileSync(path.join(f.session.dir, message[key])), body);
    }
    assert.ok(!payload.includes(f.session.dir));
    assert.match(message.instruction, /DSQ verifies SHA-256/);
    assert.match(message.instruction, /DELTASQUAD_SESSION_DIR/);
    assert.match(message.instruction, /DSQ_RESULT/);
    const bytes = Buffer.byteLength(payload, 'utf8');
    assert.ok(bytes < 900, `Reviewer dispatch payload is ${bytes} bytes; expected fewer than 900`);
    t.diagnostic(`Reviewer dispatch payload: ${bytes} UTF-8 bytes`);
  } finally { f.cleanup(); }
});

function guiProcessFixture(f: ReturnType<typeof runtimeFixture>) {
  const root = path.dirname(f.session.workspace);
  const file = path.join(root, 'gui-external.json');
  const bin = path.join(root, 'gui-bin');
  mkdirSync(bin);
  const data = { serial: 0, closed: [] as string[], providers: [] as Terminal[], spaces: [
    { id: 'space-a', tabs: [{ id: 'caller-tab-a', terminals: [{ pane: 'caller-pane-a', terminal: 'caller-a' }] }] },
    { id: 'space-b', tabs: [{ id: 'caller-tab-b', terminals: [{ pane: 'caller-pane-b', terminal: 'caller-b' }] }] },
  ] };
  writeFileSync(file, JSON.stringify(data));
  const script = String.raw`
    const fs=require('node:fs');
    const file=process.env.DSQ_GUI_STATE,args=process.argv.slice(2),data=JSON.parse(fs.readFileSync(file,'utf8'));
    const tabs=()=>data.spaces.flatMap(space=>space.tabs);
    const save=()=>fs.writeFileSync(file,JSON.stringify(data));
    let result;
    if(process.env.DSQ_GUI_TOOL==='hc'){
      if(args[0]==='server')result={core:{id:'fixture'},pid:1};
      else if(args[0]==='get'){
        const id=args.at(-1);
        result=data.providers.find(row=>row.address===id)||tabs().flatMap(tab=>tab.terminals).find(row=>row.terminal===id)?.core;
        if(!result)throw Error('missing private core terminal '+id);
      }else throw Error('unexpected private hc '+JSON.stringify(args));
    }else if(args[0]==='ls') result={spaces:data.spaces};
    else if(args[0]==='do'){
      const input=JSON.parse(args[2]);
      if(args[1]==='tab.new'){
        const n=++data.serial,terminal='view-'+n,pane='pane-'+n,tab='tab-'+n;
        data.spaces.find(space=>space.id===input.space).tabs.push({id:tab,name:input.name,
          terminals:[{pane,terminal,core:{address:terminal,created_ms:n,state:'live',foreground:{pid:500000+n,argv:input.argv}}}]});
        result={tab,terminal};save();
      }else if(args[1]==='tab.rename'){
        tabs().find(tab=>tab.id===input.id).name=input.name;result={};save();
      }else if(args[1]==='pane.close'){
        for(const space of data.spaces)space.tabs=space.tabs.filter(tab=>!tab.terminals.some(row=>row.pane===input.pane));
        data.closed.push(input.pane);result={};save();
      }else throw Error('unexpected private GUI operation');
    }else throw Error('unexpected private GUI '+JSON.stringify(args));
    console.log(JSON.stringify(result));
  `;
  for (const [name, tool] of [['hc', 'hc'], ['herdr-app', 'gui']]) {
    const text = `process.env.DSQ_GUI_TOOL=${JSON.stringify(tool)};\n${script}`;
    writeFileSync(path.join(bin, name + '.cjs'), text);
    writeFileSync(path.join(bin, name), '#!/usr/bin/env node\n' + text, { mode: 0o755 });
    writeFileSync(path.join(bin, name + '.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
  }
  f.setCore('fixture/pid-1');
  const env = { ...f.options.env, HERDR_ENV: undefined, HERDR_SOCKET_PATH: undefined, HERDR_PANE_ID: undefined, HERDR_WORKSPACE_ID: undefined,
    HC_TERMINAL_ID: 'caller-a', HERDR_APP_HOME: path.join(root, 'app'),
    PATH: [bin, path.dirname(process.execPath), process.env.PATH || ''].join(path.delimiter), DSQ_GUI_STATE: file };
  Object.assign(f.hc, { env });
  const snapshot = (): any => JSON.parse(readFileSync(file, 'utf8'));
  const mutate = (action: (state: any) => void) => { const next = snapshot(); action(next); writeFileSync(file, JSON.stringify(next)); };
  const providers = () => mutate(state => { state.providers = [...f.rows.values()]; });
  const options = { ...f.options, env, viewerArgv: (directory: string, id: string) => [process.execPath, '/private-view-entry.js', '_view', directory, id] };
  return { options, snapshot, mutate, providers };
}

test('GUI recovery moves only a vanished space with a released writer and verified roles', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const builder = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    gui.providers();
    await attachSession(f.session, gui.options, f.hc);
    const before = (await listRuntime(f.session, f.hc))!;
    const options = { ...gui.options, env: { ...gui.options.env, HC_TERMINAL_ID: 'caller-b' } };
    const tryMove = () => attachSession(f.session, { ...options, write: true }, f.hc);
    gui.mutate(state => state.spaces.shift());
    await assert.rejects(tryMove(), /writer|already bound/);
    assert.deepEqual((await listRuntime(f.session, f.hc))!.writer, before.writer);

    await releaseSessionWriter(f.session, before.writer!.id, f.hc);
    gui.mutate(state => state.spaces.push({ id: 'space-a', tabs: [] }));
    await assert.rejects(tryMove(), /already bound/);
    gui.mutate(state => { delete state.spaces[1].id; });
    await assert.rejects(tryMove(), /already bound/);
    gui.mutate(state => state.spaces.pop());
    const labels = f.rows.get(builder.address)!.labels;
    labels.ds_instance = 'different-worker';
    await assert.rejects(tryMove(), /ownership/);
    labels.ds_instance = builder.labels.ds_instance;
    assert.deepEqual((await listRuntime(f.session, f.hc))!.frontends, before.frontends);
    assert.equal(gui.snapshot().serial, 1);

    // A previously visited frontend must not reopen and reserve input first.
    const file = path.join(f.session.dir, 'runtime.json');
    const state = (await listRuntime(f.session, f.hc))!;
    const other = { ...state.frontends[0], endpoint: 'other-app', container: 'space-b' };
    state.frontends.unshift(other);
    writeFileSync(file, JSON.stringify(state));
    await attachSession(f.session, options, f.hc);
    const after = (await listRuntime(f.session, f.hc))!;
    assert.equal(after.frontends.length, 2);
    assert.deepEqual(after.frontends[0], other);
    assert.equal(after.frontends[1].container, 'space-b');
    assert.deepEqual(after.providers, before.providers);
    assert.ok(after.writer);
    assert.notEqual(after.writer.id, before.writer!.id);
    assert.equal(after.views[after.writer.id].frontend.endpoint, gui.options.env.HERDR_APP_HOME);
    assert.equal(after.views[after.writer.id].frontend.container, 'space-b');
    assert.equal(after.views[before.writer!.id], undefined);
    assert.deepEqual(gui.snapshot().closed, []);
    assert.equal(gui.snapshot().serial, 2);
    assert.equal(f.starts.length, 2);
    assert.equal(f.sends.length, 0);
  } finally { f.cleanup(); }
});

test('GUI recovery never revokes a writer acquired while probing the old space', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const builder = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    gui.providers();
    await attachSession(f.session, gui.options, f.hc);
    const before = (await listRuntime(f.session, f.hc))!;
    await releaseSessionWriter(f.session, before.writer!.id, f.hc);
    gui.mutate(state => state.spaces.shift());
    const get = f.hc.getTerminal;
    f.hc.getTerminal = async address => {
      if (address === builder.address) {
        assert.equal(existsSync(path.join(f.session.dir, '.state.lock')), false);
        await claimSessionWriter(f.session, f.hc, 'other-writer');
      }
      return get(address);
    };
    const env = { ...gui.options.env, HC_TERMINAL_ID: 'caller-b' };
    await assert.rejects(attachSession(f.session, { ...gui.options, env, write: true }, f.hc), /changed during GUI recovery/);
    const current = (await listRuntime(f.session, f.hc))!;
    assert.deepEqual(current.frontends, before.frontends);
    assert.deepEqual(current.views, before.views);
    assert.equal(current.writer!.id, 'other-writer');
    assert.ok(!current.writer!.revoked);
  } finally { f.cleanup(); }
});

test('full GUI attach write replaces an exited viewer while preserving its physical pane', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    gui.providers();
    await attachSession(f.session, gui.options, f.hc);
    const runtimeFile = path.join(f.session.dir, 'runtime.json');
    const before = JSON.parse(readFileSync(runtimeFile, 'utf8'));
    const old = Object.values(before.views)[0] as any;
    const claimed = structuredClone(before);
    claimed.writer = { ...claimed.writer, pending: false, pid: process.pid };
    delete before.writer;
    writeFileSync(runtimeFile, JSON.stringify(before));
    gui.mutate(state => { state.spaces[0].tabs.find((tab: any) => tab.id === old.view.tab).terminals[0].core.foreground = null; });
    assert.deepEqual(await advisorConnection(claimed, gui.options.env), { input: 'unverified', views: [] });
    await attachSession(f.session, { ...gui.options, write: true }, f.hc);
    const after = await listRuntime(f.session, f.hc);
    const current = Object.values(after!.views)[0];
    assert.notEqual(current.view!.terminal, old.view.terminal);
    assert.match(current.warning!, /Provider activity is unknown/);
    assert.equal(current.error, undefined);
    const events = readFileSync(path.join(f.session.dir, 'events.jsonl'), 'utf8');
    assert.match(events, /"type":"view_warning"/);
    assert.doesNotMatch(events, /"type":"view_failed"/);
    assert.ok(after!.writer);
    assert.deepEqual(gui.snapshot().closed, []);
    assert.ok(gui.snapshot().spaces[0].tabs.some((tab: any) => tab.id === old.view.tab), 'exited or repurposed physical pane remains untouched');
    assert.equal(after!.providers['advisor/1'].address, advisor.address);
    assert.equal(f.starts.length, 1);
  } finally { f.cleanup(); }
});
test('a new assignment reopens only its explicitly dispatched closed GUI slot', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    gui.providers();
    await attachSession(f.session, gui.options, f.hc);
    f.approve();
    for (const slot of [1, 2]) {
      f.handoff(slot);
      await dispatchAssignment(f.session, 'builder', slot, gui.options, f.hc);
    }
    const before = (await listRuntime(f.session, f.hc))!;
    const workers = Object.values(before.views).filter(stored => stored.role === 'builder');
    const address = before.providers['builder/1'].address;
    gui.mutate(state => { state.spaces[0].tabs = state.spaces[0].tabs.filter((tab: any) => !workers.some(worker => worker.view!.tab === tab.id)); });
    f.handoff(1);
    await dispatchAssignment(f.session, 'builder', 1, gui.options, f.hc);
    const after = (await listRuntime(f.session, f.hc))!;
    const first = Object.values(after.views).find(stored => stored.role === 'builder' && stored.slot === 1)!;
    const second = Object.values(after.views).find(stored => stored.role === 'builder' && stored.slot === 2)!;
    assert.equal(first.closed, false);
    assert.equal(second.closed, true);
    assert.equal(after.providers['builder/1'].address, address);
    assert.equal(gui.snapshot().spaces[0].tabs.filter((tab: any) => tab.name?.startsWith('β Builder')).length, 1);
    assert.equal(f.starts.length, 3);
    assert.equal(f.sends.length, 3);
  } finally { f.cleanup(); }
});
test('lifecycle events restore short project names when the conflicting workspace stops', async () => {
  const f = runtimeFixture();
  let stop: (() => Promise<void>) | undefined;
  try {
    const gui = guiProcessFixture(f);
    const root = path.dirname(f.session.workspace);
    const workspaceA = path.join(root, 'a', 'api'), workspaceB = path.join(root, 'b', 'api');
    mkdirSync(workspaceA, { recursive: true }); mkdirSync(workspaceB, { recursive: true });
    const a = initSession(workspaceA, 'login', {}, f.options.env), b = initSession(workspaceB, 'login', {}, f.options.env);
    const corrupt = path.join(stateRoot(f.options.env), 'ffffff', 'broken'); mkdirSync(corrupt, { recursive: true });
    writeFileSync(path.join(corrupt, 'session.json'), '{broken'); writeFileSync(path.join(corrupt, 'runtime.json'), '{broken');
    await reconcileRole(a, 'advisor', 1, f.options, f.hc);
    await reconcileRole(b, 'advisor', 1, f.options, f.hc);
    gui.providers();
    await attachSession(a, gui.options, f.hc);
    await attachSession(b, { ...gui.options, env: { ...gui.options.env, HC_TERMINAL_ID: 'caller-b' } }, f.hc);
    const expanded = gui.snapshot();
    assert.ok(expanded.spaces[0].tabs.some((tab: any) => tab.name === 'α Advisor · login @ a/api'));
    assert.ok(expanded.spaces[1].tabs.some((tab: any) => tab.name === 'α Advisor · login @ b/api'));
    await stopManagedRoles(b, f.hc, true);
    assert.equal(f.starts.length, 2);
    assert.equal(f.sends.length, 0);
    assert.ok(gui.snapshot().spaces[0].tabs.some((tab: any) => tab.id === 'caller-tab-a'));
  } finally { await stop?.(); f.cleanup(); }
});

test('dispatch replaces an owned view when a missing provider gets a new generation', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc); gui.providers();
    await attachSession(f.session, gui.options, f.hc);
    f.approve(); f.handoff();
    const first = await dispatchAssignment(f.session, 'builder', 1, gui.options, f.hc);
    const before = Object.values((await listRuntime(f.session, f.hc))!.views).find(view => view.role === 'builder')!;
    f.rows.delete(first.provider!.address); f.handoff();
    const second = await dispatchAssignment(f.session, 'builder', 1, gui.options, f.hc);
    const after = Object.values((await listRuntime(f.session, f.hc))!.views).find(view => view.role === 'builder')!;
    assert.notEqual(second.provider!.instance, first.provider!.instance);
    assert.equal(after.provider.instance, second.provider!.instance);
    assert.notEqual(after.view!.terminal, before.view!.terminal);
    assert.equal(after.closed, false);
    assert.ok(gui.snapshot().closed.includes(before.view!.pane));
  } finally { f.cleanup(); }
});

test('restart propagates failed probes without discarding providers or relying on error text', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const worker = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
  f.rows.get(worker.address)!.state = 'finished';
  const saved = () => ['runtime.json', 'events.jsonl'].map(name => readFileSync(path.join(f.session.dir, name)));
  const before = saved();
  f.setCore('isolated-core-A/pid-2');
  const transport = new HcError('get', { ok: false, code: 7, stdout: '', stderr: 'Provider ownership or liveness mismatch: advisor/1' });
  for (const failure of [transport, new HcTargetError()]) {
    const offline = { ...f.hc, getTerminal: async () => { throw failure; } };
    await assert.rejects(listRuntime(f.session, offline), error => error === failure);
    assert.deepEqual(saved(), before);
  }
  const missing = new HcError('get', { ok: false, code: 3, stdout: '', stderr: '{"error":{"kind":"not_found"}}' });
  const invalidList = { ...f.hc, getTerminal: async () => { throw missing; }, listTerminals: async () => { throw new HcTargetError(); } };
  await assert.rejects(listRuntime(f.session, invalidList), HcTargetError);
  assert.deepEqual(saved(), before);
  const retried = (await listRuntime(f.session, f.hc))!;
  assert.equal(retried.corePid, 2);
  assert.equal(retried.providers['advisor/1'].address, advisor.address);
  assert.equal(retried.providers['builder/1'], undefined);
});

test('same-core restart preserves unresolved ownership until explicit stop', async () => {
  const f = runtimeFixture();
  try {
    f.setCore('isolated-core-A/pid-1');
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve(); f.setBehavior('idle');
    const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    f.rows.delete(task.provider!.address);
    f.setCore('isolated-core-A/pid-2');
    const runtime = (await listRuntime(f.session, f.hc))!;
    assert.equal(runtime.providers['builder/1'].instance, task.provider!.instance);
    assert.equal(runtime.assignments[id].state, 'dispatch_unknown');
    await assert.rejects(reconcileRole(f.session, 'builder', 1, f.options, f.hc), /unresolved/);
    await stopManagedRoles(f.session, f.hc);
    assert.equal((await listRuntime(f.session, f.hc))!.assignments[id].state, 'interrupted');
    assert.equal((runtime as any).corePid, 2);
    assert.match(readFileSync(path.join(f.session.dir, 'events.jsonl'), 'utf8'), /core_restarted/);
    await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
  } finally { f.cleanup(); }
});

test('missing external provider is recreated without bricking its slot', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const before = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    f.rows.delete(before.address);
    const after = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    assert.notEqual(after.labels.ds_instance, before.labels.ds_instance);
    assert.equal(f.starts.length, 3);
  } finally { f.cleanup(); }
});

test('dispatch preserves prewarmed worktree overrides and collects the result outside the worktree', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const cwd = path.join(path.dirname(f.session.workspace), 'worktree'); mkdirSync(cwd);
    const worker = await reconcileRole(f.session, 'builder', 1, { ...f.options, cwd, model: 'node -e "1"' }, f.hc);
    const runtimeFile = path.join(f.session.dir, 'runtime.json');
    const legacy = JSON.parse(readFileSync(runtimeFile, 'utf8')); delete legacy.providers['builder/1'].modelValue;
    writeFileSync(runtimeFile, JSON.stringify(legacy));
    f.plan.workspace = canonicalWorkspace(cwd);
    f.plan.roles.builder.model = 'node -e "1"';
    f.savePlan();
    f.approve(); const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(task.provider!.address, worker.address);
    assert.equal(task.scope[0], path.join(canonicalWorkspace(cwd), 'src/slot1.ts'));
    assert.equal(task.provider!.cwd, canonicalWorkspace(cwd));
    assert.equal(f.starts.length, 2);
    assert.ok(!('result_file' in f.sends[0].message));
    const receipt = JSON.parse(readFileSync(path.join(f.session.dir, 'handoffs', `result-${id}.json`), 'utf8'));
    assert.equal(receipt.assignment_id, id); assert.equal(receipt.status, 'completed');
  } finally { f.cleanup(); }
});

test('dispatch keeps a conflicting prewarm and uses the approved role and worktree on an empty slot', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const old = await reconcileRole(f.session, 'reviewer', 1, f.options, f.hc);
  const alternate = path.join(f.session.workspace, 'alternate');
  mkdirSync(alternate);
  f.plan.workspace = canonicalWorkspace(alternate);
  f.plan.roles.reviewer = { cli: 'codex', model: 'selected' };
  f.savePlan();
  f.approve();
  f.verifyCandidate();
  const id = f.handoff(1, 'reviewer', { round: '1', lens: 'behavior', report: 'reports/round-1-r1.md' });
  const options = { ...f.options, noWait: true };
  for (const request of [options, { ...options, ...f.plan.roles.reviewer, cwd: alternate }]) {
    await assert.rejects(dispatchAssignment(f.session, 'reviewer', 1, request, f.hc), /reviewer\/1.*CLI.*handoffs\/r2\.md/);
  }
  assert.equal((await listRuntime(f.session, f.hc))?.assignments[id], undefined);
  assert.equal(f.sends.length, 0);
  assert.equal(f.starts.length, 2);
  f.handoff(2, 'reviewer', { round: '1', lens: 'behavior', report: 'reports/round-1-r2.md' });
  await assert.rejects(dispatchAssignment(f.session, 'reviewer', 1, options, f.hc), /handoffs\/r3\.md/);
  const task = await dispatchAssignment(f.session, 'reviewer', 2, options, f.hc);
  assert.equal(task.provider?.cli, 'codex');
  assert.equal(task.provider?.model, modelFingerprint('selected'));
  assert.equal(task.provider?.workspace, f.plan.workspace);
  assert.equal(task.provider?.cwd, canonicalWorkspace(path.join(f.session.dir, 'reports')));
  assert.equal(f.rows.get(old.address)?.labels.ds_instance, old.labels.ds_instance);
  assert.equal(f.sends.length, 1);
  assert.equal(f.starts.length, 3);
});

test('a worker with an outstanding assignment gets recovery guidance instead of an alternate dispatch', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  f.approve();
  f.handoff();
  const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
  f.plan.roles.builder.model = 'node -e "1"';
  f.savePlan();
  f.decide(2);
  f.handoff();
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /outstanding assignment/);
  assert.equal((await recoverAssignment(f.session, task.id, f.hc)).state, 'completed');
  assert.equal(f.sends.length, 1);
});

test('dispatch cannot implicitly launch a new command from a model fingerprint approval', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  f.plan.roles.builder.model = 'node -e "1" private-argument';
  f.savePlan();
  f.approve();
  f.handoff();
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), error => {
    assert.match(String(error), /command.*--model/);
    assert.doesNotMatch(String(error), /private-argument/);
    return true;
  });
  assert.equal(f.starts.length, 1);
  assert.equal(f.sends.length, 0);
});

test('a declarative worker cannot take a new program from the plan without explicit overrides', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  const directory = path.join(configDir(f.options.env), 'adapters');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'sample.json'), JSON.stringify({
    version: 1, id: 'sample', displayName: 'Sample', familyHint: 'sample', binary: 'node',
    isolation: 'prompt-only', install: { kind: 'manual', hint: 'Install', login: 'Sign in' },
    argv: { base: ['node', '{MODEL}'] },
  }));
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  f.plan.roles.builder = { cli: 'sample', model: 'worker.js' };
  f.savePlan(); f.approve(); f.handoff();
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /command.*--model/);
  assert.equal(f.starts.length, 1);
});

test('an alternate worktree for a cold command worker requires explicit cwd', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const cwd = path.join(f.session.workspace, 'other');
  mkdirSync(cwd);
  f.plan.workspace = canonicalWorkspace(cwd);
  f.savePlan(); f.approve(); f.handoff();
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /worktree.*--cwd/);
  assert.equal(f.starts.length, 1);
  const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, cwd }, f.hc);
  assert.equal(task.state, 'completed');
});

test('dispatch does not replace a conflicting worker that appeared during preflight', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  f.approve();
  f.handoff();
  const preflight = async () => {
    await reconcileRole(f.session, 'builder', 1, { ...f.options, model: 'node -e "1"' }, f.hc);
  };
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, { ...f.options, preflight }, f.hc), /builder\/1/);
  assert.equal(f.starts.length, 2);
  assert.equal(f.sends.length, 0);
  assert.equal((await listRuntime(f.session, f.hc))?.providers['builder/1'].instance, f.starts[1].input.labels.ds_instance);
});

test('dispatch replaces a finished prewarmed provider instead of preserving it', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const worker = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    f.rows.get(worker.address)!.state = 'finished';
    f.approve(); f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(task.state, 'completed'); assert.notEqual(task.provider!.instance, worker.labels.ds_instance);
    assert.equal(f.starts.length, 3);
  } finally { f.cleanup(); }
});

test('explicit dispatch adapter changes still require an explicit model', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const worker = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    f.approve(); f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, { ...f.options, cli: 'claude' }, f.hc), /requires.*model/);
    assert.equal(f.starts.length, 2); assert.equal(f.sends.length, 0);
    assert.equal(f.rows.get(worker.address)!.labels.ds_instance, worker.labels.ds_instance);
  } finally { f.cleanup(); }
});

test('dispatch binds send intent to the provider generation selected for delivery', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const worker = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    f.approve(); f.handoff();
    const coreIdentity = f.hc.coreIdentity;
    let checks = 0;
    f.hc.coreIdentity = async () => {
      if (++checks === 3) {
        const file = path.join(f.session.dir, 'runtime.json');
        const runtime = JSON.parse(readFileSync(file, 'utf8'));
        const replacement = { ...worker, address: 'replacement', labels: { ...worker.labels, ds_instance: randomUUID() } };
        f.rows.delete(worker.address); f.rows.set(replacement.address, replacement);
        Object.assign(runtime.providers['builder/1'], { address: replacement.address, instance: replacement.labels.ds_instance });
        writeFileSync(file, JSON.stringify(runtime));
      }
      return coreIdentity();
    };
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /Provider changed before dispatch intent/);
    assert.equal(f.sends.length, 0, 'a replaced generation must never receive the original send');
  } finally { f.cleanup(); }
});

test('result file recovery takes precedence over terminal output', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve(); f.setBehavior('idle'); const id = f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    writeFileSync(path.join(f.session.dir, 'handoffs', `result-${id}.json`), JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed', summary: 'done' }));
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
  } finally { f.cleanup(); }
});

test('wrapped bulleted terminal results recover and no-wait leaves intent', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve(); f.setBehavior('idle'); const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true } as any, f.hc);
    assert.equal(task.state, 'intent');
    f.output.set(task.provider!.address, `│ • DSQ_RESULT {"assignment_id":"${id}",\n│   "role":"builder","slot":1,"status":"completed"}\n`);
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
  } finally { f.cleanup(); }
});

test('approval helper merges exact document hashes and lightweight approval permits dispatch', async () => {
  const f = runtimeFixture();
  try {
    const first = f.decide(1);
    assert.ok(first.approved && approvalStatus(f.session).gate1);
    const second = f.decide(2);
    assert.ok(second.approved && approvalStatus(f.session).gate2);
    for (const file of ['01-requirements.md', '02-design.md']) {
      assert.ok(second.summary.includes(createHash('sha256').update(readFileSync(path.join(f.session.dir, file))).digest('hex')));
    }
    assert.throws(() => confirmApproval(f.session, ''), /Unknown/);
    assert.throws(() => requestApproval(f.session, 0 as Gate), /Choose/);
    writeFileSync(path.join(f.session.dir, '01-requirements.md'), 'changed');
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /stale/);
    f.decide('lightweight');
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).state, 'completed');
    assert.equal(approvalStatus(f.session).lightweight, true);
  } finally { f.cleanup(); }
});

test('session discovery sorts histories, skips corrupt directories and enriches live roles once', async () => {
  const f = runtimeFixture();
  try {
    const env = f.options.env;
    const second = initSession(f.session.workspace, 'zeta', {}, env);
    const third = initSession(f.session.workspace, 'alpha', {}, env);
    for (const session of [second, third]) {
      const file = path.join(session.dir, 'session.json');
      const metadata = JSON.parse(readFileSync(file, 'utf8')); metadata.updatedAt = '2099-01-01T00:00:00.000Z';
      writeFileSync(file, JSON.stringify(metadata));
    }
    const foreignWorkspace = path.join(path.dirname(f.session.workspace), 'foreign'); mkdirSync(foreignWorkspace);
    const foreign = initSession(foreignWorkspace, 'foreign', {}, env);
    const corrupt = path.join(path.dirname(f.session.dir), 'broken'); mkdirSync(corrupt);
    writeFileSync(path.join(corrupt, 'session.json'), '{broken');
    const corruptNull = path.join(path.dirname(f.session.dir), 'null'); mkdirSync(corruptNull);
    writeFileSync(path.join(corruptNull, 'session.json'), 'null');
    const corruptBucket = path.join(stateRoot(env), 'ffffff', 'broken'); mkdirSync(corruptBucket, { recursive: true });
    writeFileSync(path.join(corruptBucket, 'session.json'), 'null');
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    let queries = 0;
    const hc = { listTerminals: async (filters = {}) => { queries++; return f.hc.listTerminals(filters); } };
    const local = await listSessions(f.session.workspace, env, hc);
    assert.deepEqual(local.map(session => session.sessionId), ['zeta', 'alpha', 'login']);
    assert.equal(queries, 1);
    assert.deepEqual(local[2].liveRoles, ['advisor/1', 'builder/1']); assert.equal(local[2].live, true);
    const all = await listSessions(undefined, env, undefined, { all: true });
    assert.equal(all.length, 4); assert.ok(all.some(session => session.dir === foreign.dir));
    const offline = await listSessions(f.session.workspace, env, { listTerminals: async () => { throw new Error('offline'); } });
    assert.ok(offline.every(session => !session.live && session.liveRoles.length === 0));
  } finally { f.cleanup(); }
});

test('recovery rejects symlink results and ignores malformed or mismatched file evidence', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve(); f.setBehavior('idle'); const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    const file = path.join(f.session.dir, 'handoffs', `result-${id}.json`);
    for (const value of ['{broken', JSON.stringify({ assignment_id: randomUUID(), role: 'builder', slot: 1, status: 'completed' }), JSON.stringify({ assignment_id: id, role: 'builder', slot: 2, status: 'completed' })]) {
      writeFileSync(file, value);
      assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'dispatch_unknown');
    }
    rmSync(file);
    const outside = path.join(path.dirname(f.session.workspace), 'outside-result.json');
    writeFileSync(outside, JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed' }));
    symlinkSync(outside, file);
    await assert.rejects(recoverAssignment(f.session, id, f.hc), /canonical regular file/);
    rmSync(file);
    writeFileSync(file, readFileSync(outside));
    f.rows.delete(task.provider!.address);
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed', 'file results remain recoverable after the terminal exits');
  } finally { f.cleanup(); }
});

test('legacy runtime identity migrates and same-core restart closes only stale views', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const worker = await reconcileRole(f.session, 'builder', 1, f.options, f.hc);
    const file = path.join(f.session.dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(file, 'utf8'));
    delete runtime.coreId; delete runtime.corePid;
    runtime.views.fake = { role: 'builder', slot: 1, provider: runtime.providers['builder/1'], target: {}, frontend: {} };
    writeFileSync(file, JSON.stringify(runtime));
    assert.equal((await listRuntime(f.session, f.hc))!.coreId, 'isolated-core-A');
    f.rows.get(worker.address)!.labels.ds_instance = 'foreign';
    f.setCore('isolated-core-A/pid-2');
    const healed = (await listRuntime(f.session, f.hc))!;
    assert.ok(healed.providers['advisor/1']); assert.equal(healed.providers['builder/1'], undefined);
    assert.equal(healed.views.fake.closed, true);
    assert.equal(f.rows.get(worker.address)!.labels.ds_instance, 'foreign', 'restart cleanup does not kill unowned terminals');
  } finally { f.cleanup(); }
});

test('user adapter environment flows through session creation, resume and managed dispatch', async () => {
  const f = runtimeFixture();
  try {
    const env = f.options.env;
    const directory = path.join(configDir(env), 'adapters'); mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'fixture-agent.json'), JSON.stringify({ version: 1, id: 'fixture-agent', displayName: 'Fixture Agent',
      familyHint: 'fixture', isolation: 'prompt-only', binary: 'fixture-agent', install: { kind: 'manual', hint: 'fixture', login: 'fixture' },
      argv: { base: ['fixture-agent'], modelFlag: '--model', advisor: ['--prompt', '{PROMPT}'], builder: ['--prompt', '{PROMPT}'] } }));
    const session = initSession(f.session.workspace, 'plugins', { advisor: { cli: 'fixture-agent', model: 'advisor-model' }, builder: { cli: 'fixture-agent', model: 'worker-model' } }, env);
    assert.equal(loadSession(f.session.workspace, 'plugins', env).roles.builder.cli, 'fixture-agent');
    await reconcileRole(session, 'advisor', 1, f.options, f.hc);
    const worker = await reconcileRole(session, 'builder', 1, f.options, f.hc);
    assert.equal(worker.labels.ds_cli, 'fixture-agent');
    assert.deepEqual(f.starts[1].input.argv.slice(0, 3), ['fixture-agent', '--model', 'worker-model']);
    assert.equal(f.starts[1].input.env.DELTASQUAD_SLOT, '1');
  } finally { f.cleanup(); }
});

test('Gate 2 requires the current Gate 1 and a fresh Gate 1 revokes previous consent', async () => {
  const f = runtimeFixture();
  try {
    const approve = (gate: 1 | 2) => f.decide(gate);
    assert.throws(() => approve(2), /gate 1/i);
    approve(1);
    approve(2);
    writeFileSync(path.join(f.session.dir, '01-requirements.md'), 'Different scope');
    assert.throws(() => approve(2), /gate 1/i);
    const renewed = approve(1);
    assert.ok(renewed.approved); assert.equal(approvalStatus(f.session).gate2, false);
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /gate ?2/i);
    f.decide('lightweight');
    assert.equal(approve(1).gate, 1); assert.ok(!approvalStatus(f.session).lightweight);
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /gate ?2/i);
    assert.equal(f.starts.length, 0);
  } finally { f.cleanup(); }
});

test('lightweight approval binds both revisions and allows just one assignment without failure evidence', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const approve = () => f.decide('lightweight');
    approve();
    const id = f.handoff();
    writeFileSync(path.join(f.session.dir, '02-design.md'), 'Changed');
    const send = () => dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    await assert.rejects(send(), /stale/);
    approve();
    assert.equal((await send()).id, id);
    assert.equal((await send()).state, 'completed');
    f.handoff();
    await assert.rejects(send(), /lightweight/i);
    assert.equal(f.sends.length, 1);
    approve();
    assert.equal((await send()).state, 'completed');
    assert.equal(f.sends.length, 2);
  } finally { f.cleanup(); }
});

test('lightweight repairs serialize disjoint slots, preserve the original scope and pin the failed candidate', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  f.decide('lightweight');
  const send = (slot: number) => dispatchAssignment(f.session, 'builder', slot, f.options, f.hc);
  const id = f.handoff(1, 'builder', { files: '["src/slot1.ts","src/slot2.ts"]' });
  assert.equal((await send(1)).state, 'completed');
  const candidate = f.verifyCandidate('failed');
  f.handoff(3);
  await assert.rejects(send(3), /Lightweight approval already used/);
  f.handoff(1);
  f.handoff(2);
  const attempts = await Promise.allSettled([send(1), send(2)]);
  assert.equal(attempts.filter(row => row.status === 'fulfilled').length, 1);
  const repair = attempts.find(row => row.status === 'fulfilled')!.value;
  assert.equal(repair.state, 'completed');
  assert.equal(repair.repairOf, candidate);
  assert.equal(approvalStatus(f.session).assignmentId, id);
  assert.equal((await send(repair.slot)).id, repair.id, 'collect a completed repair without dispatching again');
  f.handoff(repair.slot);
  await assert.rejects(send(repair.slot), /Repair already dispatched/);
  assert.equal(f.sends.length, 2);
  mkdirSync(path.join(f.session.workspace, 'src'));
  writeFileSync(path.join(f.session.workspace, 'src', 'slot' + repair.slot + '.ts'), 'fixed');
  assert.equal(captureCandidate(f.session, approvedPlan(f.session)).repairOf, candidate);
});

for (const gate of [2, 'lightweight'] as const) {
  test(gate + ' rejects a repair if the current failure evidence changes during worker startup', async t => {
    const f = runtimeFixture();
    t.after(f.cleanup);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    if (gate === 2) f.decide(1);
    f.decide(gate);
    const send = (slot: number) => dispatchAssignment(f.session, 'builder', slot, f.options, f.hc);
    const first = f.handoff(1, 'builder', { files: '["src/slot1.ts","src/slot2.ts"]' });
    assert.equal((await send(1)).state, 'completed');
    const candidate = f.verifyCandidate('failed');
    const repair = f.handoff(2);
    const launch = f.hc.runRole;
    f.hc.runRole = async (...args) => {
      const terminal = await launch(...args);
      writeFileSync(path.join(f.session.dir, 'logs/unit.log'), 'replaced');
      return terminal;
    };
    await assert.rejects(send(2), /Repair candidate changed|requires current failure evidence/);
    const failed = await recoverAssignment(f.session, repair, f.hc);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.repairOf, candidate);
    assert.equal(f.sends.length, 1);
    if (gate === 'lightweight') assert.equal(approvalStatus(f.session).assignmentId, first);
  });
}

test('dispatch rechecks consent after worker startup and pins the approved documents', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.handoff();
    const design = path.join(f.session.dir, '02-design.md');
    const original = readFileSync(design, 'utf8');
    const runRole = f.hc.runRole;
    f.hc.runRole = async (...args) => {
      const worker = await runRole(...args);
      writeFileSync(design, 'Not approved');
      return worker;
    };
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /stale|changed/i);
    assert.equal(f.sends.length, 0);
    writeFileSync(design, original);
    f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    writeFileSync(design, 'Edited after dispatch');
    assert.equal(readFileSync(path.join(f.session.dir, String(f.sends[0].message.design)), 'utf8'), original);
  } finally { f.cleanup(); }
});

test('terminal receipts survive scrollback loss and a disappearing provider', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    for (const status of ['completed', 'failed']) {
      const id = f.handoff();
      const receipt = { assignment_id: id, role: 'builder', slot: 1, status, summary: 'Checks ran' };
      const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
      const address = task.provider!.address;
      f.output.set(address, 'DSQ_RESULT ' + JSON.stringify(receipt));
      assert.equal((await recoverAssignment(f.session, id, f.hc)).state, status);
      const file = path.join(f.session.dir, 'handoffs', `result-${id}.json`);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), receipt);
      f.output.delete(address);
      rmSync(file);
      f.rows.delete(address);
      assert.equal((await recoverAssignment(f.session, id, f.hc)).state, status);
    }
  } finally { f.cleanup(); }
});

test('a blocked receipt can advance and cannot be downgraded by empty output', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    const reply = (status: string) => 'DSQ_RESULT ' + JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status });
    for (const [text, state] of [[reply('blocked'), 'blocked'], ['', 'blocked'], [reply('completed'), 'completed']]) {
      f.output.set(task.provider!.address, text);
      assert.equal((await recoverAssignment(f.session, id, f.hc)).state, state);
    }
  } finally { f.cleanup(); }
});

test('an acknowledgement error cannot undo a concurrent successful status check', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff();
    const send = f.hc.sendAssignment;
    f.hc.sendAssignment = async (...args) => {
      await send(...args);
      assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
      throw new Error('lost acknowledgement');
    };
    const task = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(task.state, 'completed');
    assert.equal(task.error, undefined);
    assert.equal(f.sends.length, 1);
    const events = dispatchEvents(f, id);
    assert.deepEqual(events.map(e => e.type), ['dispatch_start', 'dispatch_send_start', 'dispatch_result', 'dispatch_send_end']);
    assert.equal(events[2].source, 'recovery');
    assert.equal(events[3].outcome, 'error');
  } finally { f.cleanup(); }
});

test('oversized UTF-8 review lenses fail before startup or send', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    f.verifyCandidate();
    f.handoff(1, 'reviewer', { round: '1', lens: '审'.repeat(305), report: 'reports/round-1-r1.md' });
    await assert.rejects(dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc), /bytes/i);
    assert.equal(f.starts.length, 0);
    assert.equal(f.sends.length, 0);
  } finally { f.cleanup(); }
});

test('indented terminal wraps inside a receipt UUID recover only the assigned identity', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    const reply = { assignment_id: id, role: 'builder', slot: 1, status: 'completed', summary: 'tests  +4 -0' };
    const read = async (json: string) => {
      f.output.set(task.provider!.address, '• DSQ_RESULT ' + json);
      return (await recoverAssignment(f.session, id, f.hc)).state;
    };
    const wrap = (value: typeof reply) => JSON.stringify(value).replace(/-(?=[0-9a-f]{12}")/, '-\n  ');
    assert.equal(await read(JSON.stringify(reply).replace('-', '-  ')), 'dispatch_unknown');
    assert.equal(await read(wrap(reply).replace('-\n  ', '-\n ')), 'dispatch_unknown');
    assert.equal(await read(wrap(reply).slice(0, -1)), 'dispatch_unknown');
    const otherId = id.slice(0, -1) + (id.endsWith('0') ? '1' : '0');
    assert.equal(await read(wrap({ ...reply, assignment_id: otherId })), 'dispatch_unknown');
    assert.equal(await read(wrap({ ...reply, role: 'reviewer' })), 'dispatch_unknown');
    assert.equal(await read(wrap({ ...reply, slot: 2 })), 'dispatch_unknown');
    assert.equal(await read(wrap(reply)), 'completed');
    const receipt = path.join(f.session.dir, 'handoffs', 'result-' + id + '.json');
    assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), reply);
  } finally { f.cleanup(); }
});

test('wrapped terminal output preserves UUID hyphens and punctuation in the summary', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff();
    const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    const reply = { assignment_id: id, role: 'builder', slot: 1, status: 'completed', summary: 'checks +4 -0' };
    const wrapped = JSON.stringify(reply).replaceAll('-', '\n│ -').replace('+4', '\n│ +4');
    f.output.set(task.provider!.address, '│ • DSQ_RESULT ' + wrapped);
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
    assert.deepEqual(JSON.parse(readFileSync(path.join(f.session.dir, 'handoffs', `result-${id}.json`), 'utf8')), reply);
  } finally { f.cleanup(); }
});

test('a Reviewer can correct a provisional completion that lacks the assigned report', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.verifyCandidate();
    const id = f.handoff(1, 'reviewer', { round: '1', lens: 'behavior', report: 'reports/round-1-r1.md' });
    const task = await dispatchAssignment(f.session, 'reviewer', 1, f.options, f.hc);
    assert.equal(task.state, 'dispatch_unknown');
    const reply = { assignment_id: id, role: 'reviewer', slot: 1, status: 'failed', summary: 'Report write failed' };
    f.output.set(task.provider!.address, f.output.get(task.provider!.address) + 'DSQ_RESULT ' + JSON.stringify(reply));
    const corrected = await recoverAssignment(f.session, id, f.hc);
    assert.equal(corrected.state, 'failed');
    assert.equal(corrected.error, reply.summary);
    assert.deepEqual(JSON.parse(readFileSync(path.join(f.session.dir, 'handoffs', `result-${id}.json`), 'utf8')), reply);
  } finally { f.cleanup(); }
});

test('parallel lightweight dispatches cannot share an approval between slots', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.handoff(1); f.handoff(2);
    f.decide('lightweight');
    const attempts = await Promise.allSettled([1, 2].map(slot => dispatchAssignment(f.session, 'builder', slot, f.options, f.hc)));
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    const rejected = attempts.find(r => r.status === 'rejected');
    assert.match(String(rejected?.reason), /lightweight/i);
    assert.equal(f.sends.length, 1);
    const binding = approvalStatus(f.session);
    assert.equal(binding.assignmentId, f.sends[0].message.assignment_id);
  } finally { f.cleanup(); }
});

test('a reused document snapshot with altered contents prevents dispatch', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    const snapshot = path.join(f.session.dir, String(f.sends[0].message.requirements));
    writeFileSync(snapshot, 'Unapproved edit');
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /snapshot mismatch/);
    assert.equal(f.sends.length, 1);
    assert.equal(readFileSync(snapshot, 'utf8'), 'Unapproved edit');
  } finally { f.cleanup(); }
});

test('design drift leaves in-flight collection intact but blocks a new UUID until reapproved', async () => {
  const f = runtimeFixture();
  try {
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const id = f.handoff();
    const before = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    assert.equal(before.state, 'intent');
    const design = path.join(f.session.dir, '02-design.md');
    const original = readFileSync(design, 'utf8');
    writeFileSync(design, 'Revised boundary');
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
    assert.equal((await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc)).state, 'completed');
    assert.equal(readFileSync(path.join(f.session.dir, before.documents!.design), 'utf8'), original);
    const next = f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /stale/);
    assert.deepEqual([f.sends.length, f.starts.length], [1, 2]);
    f.decide(2);
    const after = await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal(after.id, next);
    assert.equal(readFileSync(path.join(f.session.dir, after.documents!.design), 'utf8'), 'Revised boundary');
    assert.deepEqual([f.sends.length, f.starts.length], [2, 2]);
  } finally { f.cleanup(); }
});

test('legacy evidence cannot authorize a fresh dispatch but a previously sent task remains recoverable', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff();
    const assignment = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    const file = path.join(f.session.dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(file, 'utf8'));
    delete runtime.assignments[id].approvalId;
    delete runtime.assignments[id].workspace;
    writeFileSync(file, JSON.stringify(runtime));
    rmSync(path.join(f.session.dir, 'control'), { recursive: true });
    const documents = Object.fromEntries(['01-requirements.md', '02-design.md'].map(name => [name,
      createHash('sha256').update(readFileSync(path.join(f.session.dir, name))).digest('hex')]));
    const old = JSON.stringify({ gate1: 'approved', gate2: 'approved', evidence: 'legacy', approver: 'human', approvedAt: new Date().toISOString(), documents });
    writeFileSync(path.join(f.session.dir, 'approval.json'), old);
    assert.equal(localStatus(f.session).assignments[0].evidence, 'legacy-unverified');
    assert.equal((await recoverAssignment(f.session, assignment.id, f.hc)).state, 'completed');
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /legacy|Gate/i);
    assert.equal(readFileSync(path.join(f.session.dir, 'approval.json'), 'utf8'), old);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

test('unapproved files, prewarmed overrides and partial overrides fail before any new external effects', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.handoff(1, 'builder', { files: '["src/outside.ts"]' });
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /approved scope/);
    assert.equal(f.starts.length, 1);
    const cwd = path.join(f.session.workspace, 'other');
    mkdirSync(cwd);
    const model = 'node -e "1"';
    await reconcileRole(f.session, 'builder', 1, { ...f.options, model, cwd }, f.hc);
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /approved role/);
    f.plan.workspace = canonicalWorkspace(cwd);
    f.plan.roles.builder.model = model;
    f.savePlan(); f.decide(2);
    for (const override of [{ model }, { cwd }]) {
      await assert.rejects(dispatchAssignment(f.session, 'builder', 1, { ...f.options, ...override }, f.hc), /outside the approved/);
    }
    assert.deepEqual([f.sends.length, f.starts.length], [0, 2]);
    const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, model, cwd }, f.hc);
    assert.equal(task.workspace, canonicalWorkspace(cwd));
    assert.equal(task.scope[0], path.join(canonicalWorkspace(cwd), 'src/slot1.ts'));
  } finally { f.cleanup(); }
});

test('separate processes share one writer reservation until verified terminal state', async () => {
  const f = runtimeFixture();
  const module = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/session.js')).href;
  try {
    const work = f.session.workspace;
    const sessions = ['one', 'two'].map(name => initSession(work, name, {}, f.options.env));
    for (const session of sessions) {
      writeSlotDrafts(session.dir);
      writeFileSync(path.join(session.dir, 'plan.json'), JSON.stringify(f.plan));
      for (const gate of [1, 2] as const) confirmApproval(session, requestApproval(session, gate).id);
      writeFileSync(path.join(session.dir, 'handoffs/b1.md'), 'assignment_id: ' + randomUUID() + '\nrole: builder\nslot: 1\nfiles: ["src/slot1.ts"]\n');
    }
    const script = `
      import {appendFileSync} from 'node:fs';
      const {loadSession,reconcileRole,dispatchAssignment,recoverAssignment}=await import(process.argv[1]);
      const s=loadSession(process.argv[2],process.argv[3]);
      const rows=new Map(), opts={dsqCommand:'dsq', noWait:true,env:process.env};
      const hc={coreIdentity:async()=>({id:'test',pid:1}),listTerminals:async()=>[],
        getTerminal:async key=>{
          if(!rows.has(key)) throw Object.assign(new Error('not_found'),{result:{ok:false,code:3,stdout:'',stderr:JSON.stringify({error:{kind:'not_found'}})}});
          return rows.get(key);
        },runRole:async input=>{
          const row={address:'t'+rows.size,cwd:input.cwd,labels:input.labels,state:'live'};
          rows.set(row.address,row);return row;
        },sendAssignment:async()=>{
          appendFileSync(process.argv[4],s.sessionId+'\\n');
          if(process.argv[5]==='crash') process.exit(79);
          return {ok:true}
        }};
      try {
        await reconcileRole(s,'advisor',1,opts,hc);
        const task=await dispatchAssignment(s,'builder',1,opts,hc);
        console.log(task.id)
      } catch(e) {
        if(!/Workspace busy/.test(e.message)) throw e;
        console.log('busy')
      }`;
    const log = path.join(path.dirname(work), 'sends');
    const run = (name: string, crash = false) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, module, work, name, log, crash ? 'crash' : 'normal'], { shell: false, env: f.options.env });
      let stdout = '', errors = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { errors += chunk; });
      child.on('error', reject);
      child.on('close', code => {
        if (crash && code === 79) {
          const session = sessions.find(s => s.sessionId === name)!;
          const saved = JSON.parse(readFileSync(path.join(session.dir, 'runtime.json'), 'utf8'));
          const [id] = Object.keys(saved.assignments);
          if (saved.assignments[id]?.state === 'intent') { resolve(id); return; }
        }
        if (code === 0 && (!crash || stdout.trim() === 'busy')) resolve(stdout.trim());
        else reject(new Error(errors || 'Child did not persist intent before exit'));
      });
    });
    // Exit abruptly in the send boundary, before any acknowledgement.
    const outcomes = await Promise.all(sessions.map(s => run(s.sessionId, true)));
    assert.equal(outcomes.filter(id => id === 'busy').length, 1);
    const winner = outcomes.findIndex(id => id !== 'busy');
    const first = sessions[winner], other = sessions[1 - winner];
    assert.equal(readFileSync(log, 'utf8'), first.sessionId + '\n');
    const id = outcomes[winner];
    const save = (status: string) => writeFileSync(path.join(first.dir, 'handoffs', 'result-' + id + '.json'),
      JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status }));
    f.setCore('test');
    f.hc.readOutput = async () => '';
    const active = (await listRuntime(first, f.hc))!.assignments[id].provider!;
    f.rows.set(active.address, { address: active.address, cwd: active.cwd, state: 'live',
      labels: { ds_ws: first.ws6, ds_session: first.sessionId, ds_role: 'builder', ds_slot: '1',
        ds_cli: active.cli, ds_model: active.model, ds_project: createHash('sha256').update(work).digest('hex'), ds_instance: active.instance } });
    save('blocked');
    assert.equal((await recoverAssignment(first, id, f.hc)).state, 'blocked');
    assert.equal(await run(other.sessionId), 'busy');
    save('completed');
    assert.equal((await recoverAssignment(first, id, f.hc)).state, 'completed');
    assert.notEqual(await run(other.sessionId), 'busy');
    assert.equal(readFileSync(log, 'utf8'), first.sessionId + '\n' + other.sessionId + '\n');
  } finally { f.cleanup(); }
});

test('stop recovers an unacknowledged startup without touching a foreign generation', async () => {
  const f = runtimeFixture();
  try {
    const launch = f.hc.runRole;
    f.hc.runRole = async (input, parent) => {
      const created = await launch(input, parent);
      f.rows.set('foreign', { ...created, address: 'foreign', labels: { ...created.labels, ds_instance: randomUUID() } });
      throw new Error('lost startup response');
    };
    await assert.rejects(reconcileRole(f.session, 'advisor', 1, f.options, f.hc), /lost startup/);
    assert.equal(await stopManagedRoles(f.session, f.hc, true), 1);
    assert.deepEqual([...f.rows.keys()], ['foreign']);
  } finally { f.cleanup(); }
});

test('startup and terminal collection release state locks and recheck changes before intent', async () => {
  const f = runtimeFixture();
  try {
    const unlocked = () => assert.equal(existsSync(path.join(f.session.dir, '.state.lock')), false);
    for (const name of ['getTerminal', 'listTerminals', 'readOutput', 'sendAssignment', 'killAndRemove'] as const) {
      const original = f.hc[name];
      Object.assign(f.hc, { [name]: async (...args: unknown[]) => {
        unlocked();
        return Reflect.apply(original, f.hc, args);
      } });
    }
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.handoff();
    const launch = f.hc.runRole;
    // The first send establishes a completed scope. A second provider must
    // notice a change in a third approved but never assigned file.
    await dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    f.handoff(3);
    f.hc.runRole = async (input, parent) => {
      unlocked();
      mkdirSync(path.join(f.session.workspace, 'src'));
      writeFileSync(path.join(f.session.workspace, 'src/slot2.ts'), 'unattributed change');
      return launch(input, parent);
    };
    await assert.rejects(dispatchAssignment(f.session, 'builder', 3, f.options, f.hc), /unattributed/);
    assert.equal(f.sends.length, 1);
    await stopManagedRoles(f.session, f.hc, true);
  } finally { f.cleanup(); }
});

test('nested workspaces share ownership, separate workspaces run in parallel', async () => {
  const f = runtimeFixture();
  try {
    const send = async (workspace: string, name: string) => {
      mkdirSync(workspace, { recursive: true });
      const session = initSession(workspace, name, {}, f.options.env);
      writeSlotDrafts(session.dir);
      writeFileSync(path.join(session.dir, 'plan.json'), JSON.stringify({ ...f.plan, workspace: session.workspace }));
      for (const gate of [1, 2] as const) confirmApproval(session, requestApproval(session, gate).id);
      writeFileSync(path.join(session.dir, 'handoffs/b1.md'), 'assignment_id: ' + randomUUID() + '\nrole: builder\nslot: 1\nfiles: ["src/slot1.ts"]\n');
      await reconcileRole(session, 'advisor', 1, f.options, f.hc);
      return dispatchAssignment(session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    };
    const work = f.session.workspace;
    await send(work, 'parent');
    await assert.rejects(send(path.join(work, 'sub'), 'sub'), /Workspace busy/);
    await send(path.join(path.dirname(work), 'other'), 'other');
    assert.equal(f.sends.length, 2);
  } finally { f.cleanup(); }
});

function plainAttachOptions(f: ReturnType<typeof runtimeFixture>) {
  return { ...f.options, write: true,
    env: { ...f.options.env, HERDR_ENV: undefined, HC_TERMINAL_ID: undefined },
    viewerArgv: () => { throw new Error('Plain attachment must not open a frontend'); } };
}

test('plain attach refuses a foreign terminal at a reused Advisor address', async () => {
  const f = runtimeFixture();
  try {
    const { verifiedAdvisorAddress } = await import('../src/session.js');
    const advisor = await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const options = plainAttachOptions(f);
    assert.equal(await attachSession(f.session, options, f.hc), undefined);
    assert.equal(await verifiedAdvisorAddress(f.session, f.hc), advisor.address);
    f.rows.get(advisor.address)!.labels.ds_instance = randomUUID();
    await assert.rejects(attachSession(f.session, options, f.hc), /ownership/);
    await assert.rejects(verifiedAdvisorAddress(f.session, f.hc), /ownership/);
    assert.equal((await listRuntime(f.session, f.hc))!.writer, undefined);
  } finally { f.cleanup(); }
});

function replaceAdvisorDuringProbe(f: ReturnType<typeof runtimeFixture>, ready: () => boolean) {
  const getTerminal = f.hc.getTerminal;
  const file = path.join(f.session.dir, 'runtime.json');
  const instance = randomUUID();
  f.hc.getTerminal = async address => {
    assert.equal(existsSync(path.join(f.session.dir, '.state.lock')), false, 'Terminal lookup held the session lock');
    const observed = await getTerminal(address);
    if (ready()) {
      // Another writer publishes a new generation before this probe returns.
      const runtime = JSON.parse(readFileSync(file, 'utf8'));
      runtime.providers['advisor/1'].instance = instance;
      writeFileSync(file, JSON.stringify(runtime));
    }
    return observed;
  };
  return instance;
}

test('plain attach rechecks the Advisor generation after probing outside the session lock', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const instance = replaceAdvisorDuringProbe(f, () => true);
    await assert.rejects(attachSession(f.session, plainAttachOptions(f), f.hc), /changed during attach/);
    const state = (await listRuntime(f.session, f.hc))!;
    assert.equal(state.providers['advisor/1'].instance, instance);
    assert.equal(state.writer, undefined);
  } finally { f.cleanup(); }
});

test('a GUI view created during Advisor replacement is retired without touching the caller', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    gui.providers();
    const instance = replaceAdvisorDuringProbe(f, () => gui.snapshot().serial > 0);
    await attachSession(f.session, gui.options, f.hc);
    const state = (await listRuntime(f.session, f.hc))!;
    assert.equal(state.providers['advisor/1'].instance, instance);
    assert.equal(state.writer, undefined);
    assert.ok(Object.values(state.views).every(view => view.closed));
    const physical = gui.snapshot();
    assert.deepEqual(physical.closed, ['pane-1']);
    assert.deepEqual(physical.spaces[0].tabs.map((tab: { id: string }) => tab.id), ['caller-tab-a']);
  } finally { f.cleanup(); }
});

test('concurrent GUI attachments share one physical Advisor view', async () => {
  const f = runtimeFixture();
  try {
    const gui = guiProcessFixture(f);
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    gui.providers();
    await Promise.all([attachSession(f.session, gui.options, f.hc), attachSession(f.session, gui.options, f.hc)]);
    const state = (await listRuntime(f.session, f.hc))!;
    assert.equal(Object.values(state.views).filter(view => view.view && !view.closed).length, 1);
    assert.equal(gui.snapshot().serial, 1);
    assert.deepEqual(gui.snapshot().closed, []);
  } finally { f.cleanup(); }
});

test('a restored v0.3 in-flight assignment blocks another session even without a writer index', async () => {
  const f = runtimeFixture();
  try {
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    const id = f.handoff();
    await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
    const file = path.join(f.session.dir, 'runtime.json');
    const old = JSON.parse(readFileSync(file, 'utf8'));
    delete old.assignments[id].workspace;
    delete old.assignments[id].approvalId;
    delete old.assignments[id].provider.workspace;
    writeFileSync(file, JSON.stringify(old));
    rmSync(path.join(stateRoot(f.options.env), '.worktrees', 'writers.json'));
    const other = initSession(f.session.workspace, 'restored', {}, f.options.env);
    writeSlotDrafts(other.dir);
    writeFileSync(path.join(other.dir, 'plan.json'), JSON.stringify(f.plan));
    for (const gate of [1, 2] as const) confirmApproval(other, requestApproval(other, gate).id);
    writeFileSync(path.join(other.dir, 'handoffs/b2.md'), 'assignment_id: ' + randomUUID() + '\nrole: builder\nslot: 2\nfiles: ["src/slot2.ts"]\n');
    await reconcileRole(other, 'advisor', 1, f.options, f.hc);
    const dispatch = () => dispatchAssignment(other, 'builder', 2, f.options, f.hc);
    await assert.rejects(dispatch(), /Workspace busy/);
    assert.equal(f.sends.length, 1);
    assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'completed');
    assert.equal((await dispatch()).state, 'completed');
    assert.equal(f.sends.length, 2);
  } finally { f.cleanup(); }
});

test('damaged historical sessions only block dispatch to a related workspace', async () => {
  const f = runtimeFixture();
  try {
    const other = path.join(path.dirname(f.session.workspace), 'unrelated');
    mkdirSync(other);
    const brokenRuntime = initSession(other, 'bad-runtime', {}, f.options.env);
    const brokenMetadata = initSession(other, 'bad-metadata', {}, f.options.env);
    writeFileSync(path.join(brokenRuntime.dir, 'runtime.json'), '{');
    writeFileSync(path.join(brokenMetadata.dir, 'runtime.json'), JSON.stringify({ version: 1, assignments: {} }));
    rmSync(path.join(brokenMetadata.dir, 'session.json'));
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    f.approve();
    f.handoff();
    const dispatch = () => dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
    assert.equal((await dispatch()).state, 'completed');
    const local = initSession(f.session.workspace, 'bad-local', {}, f.options.env);
    writeFileSync(path.join(local.dir, 'runtime.json'), '{');
    f.handoff();
    await assert.rejects(dispatch(), /Cannot verify workspace assignments.*bad-local/);
    writeFileSync(path.join(local.dir, 'session.json'), '{');
    await assert.rejects(dispatch(), /Cannot verify workspace assignments.*bad-local/);
    assert.equal(f.sends.length, 1);
  } finally { f.cleanup(); }
});

test('damaged state preserves registered worktree overrides across unrelated reservations', async () => {
  const f = runtimeFixture();
  try {
    const checkout = (name: string) => {
      const workspace = path.join(path.dirname(f.session.workspace), name);
      mkdirSync(workspace);
      return initSession(workspace, name, {}, f.options.env);
    };
    const target = checkout('target'), unrelated = checkout('unrelated');
    f.plan.workspace = target.workspace;
    f.savePlan(); f.approve(); f.handoff();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    await dispatchAssignment(f.session, 'builder', 1, { ...f.options, cwd: target.workspace, noWait: true }, f.hc);
    writeFileSync(path.join(f.session.dir, 'runtime.json'), '{');
    rmSync(path.join(f.session.dir, 'plan.json'));
    await reconcileRole(unrelated, 'advisor', 1, f.options, f.hc);
    assert.equal(await reserveWorkspace(unrelated, unrelated.workspace, async () => 'ok'), 'ok');
    await assert.rejects(reserveWorkspace(target, target.workspace, async () => 'unsafe'), /Cannot verify previous workspace owner/);
  } finally { f.cleanup(); }
});

test('a damaged restored session still guards a legacy Builder cwd and an approved worktree override', async () => {
  const f = runtimeFixture();
  try {
    const other = path.join(path.dirname(f.session.workspace), 'restored');
    mkdirSync(other);
    const legacy = initSession(other, 'legacy', {}, f.options.env);
    const runtime = path.join(legacy.dir, 'runtime.json');
    const task = { role: 'builder', state: 'dispatch_unknown', provider: { cwd: f.session.workspace } };
    writeFileSync(runtime, JSON.stringify({ version: 1, assignments: { legacy: task } }));
    writeFileSync(path.join(legacy.dir, 'session.json'), '{');
    const reserve = () => reserveWorkspace(f.session, f.session.workspace, async () => 'unsafe');
    await assert.rejects(reserve(), /Cannot verify workspace assignments.*legacy/);
    writeFileSync(runtime, JSON.stringify({ version: 1, providers: { 'builder/1': task.provider } }));
    await assert.rejects(reserve(), /Cannot verify workspace assignments.*legacy/);
    writeFileSync(path.join(legacy.dir, 'plan.json'), JSON.stringify(f.plan));
    writeFileSync(runtime, '{');
    await assert.rejects(reserve(), /Cannot verify workspace assignments.*legacy/);
  } finally { f.cleanup(); }
});

async function pendingWorker(t: { after(fn: () => void): void }, timestamps: boolean | Record<string, unknown> = false, reviewer = false) {
  const f = runtimeFixture();
  t.after(f.cleanup);
  f.approve();
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  if (timestamps) {
    const launch = f.hc.runRole;
    f.hc.runRole = async (input, parent) => {
      const row = await launch(input, parent);
      Object.assign(row, timestamps === true ? { created_ms: 123 } : timestamps);
      Object.assign(f.rows.get(row.address)!, row);
      return row;
    };
  }
  if (reviewer) f.verifyCandidate();
  const role = reviewer ? 'reviewer' : 'builder';
  const report = 'reports/round-1-r1.md';
  const id = f.handoff(1, role, reviewer ? { round: '1', lens: 'logic', report } : {});
  const task = await dispatchAssignment(f.session, role, 1, { ...f.options, noWait: true }, f.hc);
  const address = task.provider!.address;
  const row = f.rows.get(address)!;
  const receipt = path.join(f.session.dir, 'handoffs', 'result-' + id + '.json');
  const save = (status: string) => writeFileSync(receipt, JSON.stringify({ assignment_id: id, role, slot: 1, status }));
  const review = () => writeFileSync(path.join(f.session.dir, report), 'DSQ_REVIEW ' + JSON.stringify({
    assignment_id: id, candidateId: task.candidateId, round: 1, slot: 1, lens: 'logic', findings: [] }));
  const recover = (timeout = 0) => recoverAssignment(f.session, id, f.hc, timeout);
  const stop = () => stopManagedRoles(f.session, f.hc);
  const state = async () => (await listRuntime(f.session, f.hc))!;
  const remove = (reuse: boolean) => {
    if (!reuse) f.rows.delete(address);
    else row.labels = { ds_instance: randomUUID(), ds_session: 'other' };
    f.hc.readOutput = async () => assert.fail('read foreign terminal');
    f.hc.waitForOutput = async () => assert.fail('waited on absent provider');
    f.hc.killAndRemove = async () => assert.fail('killed foreign terminal');
  };
  return { ...f, task, id, address, row, receipt, save, review, recover, stop, state, remove, report };
}

test('a narrow terminal can deliver a long Chinese reproduction without joining different replies', async t => {
  const f = await pendingWorker(t);
  const reproduction = { baseline: '原始'.repeat(100), before: '失败'.repeat(100), after: '通过'.repeat(100) };
  const line = 'DSQ_RESULT ' + JSON.stringify({ assignment_id: f.id, role: 'builder', slot: 1, status: 'completed', reproduction });
  const wrapped = line.match(/.{1,24}/g)!.join('\n');
  assert.ok(wrapped.split('\n').length > 20);
  f.output.set(f.address, wrapped.slice(0, -1) + '\n' + line.replace(f.id, randomUUID()));
  assert.equal((await f.recover()).state, 'dispatch_unknown');
  f.output.set(f.address, wrapped);
  assert.deepEqual((await f.recover()).reproduction, reproduction);
});

test('a second session can review the same tree but cannot write until collection', async t => {
  const f = await pendingWorker(t, false, true);
  const other = initSession(f.session.workspace, 'other', {}, f.options.env);
  await reconcileRole(other, 'advisor', 1, f.options, f.hc);
  const claim = (role: 'reviewer' | 'builder') => reserveWorkspace(other, other.workspace, async () => true, role);
  assert.equal(await claim('reviewer'), true);
  await assert.rejects(claim('builder'), /Workspace busy/);
  f.review();
  assert.equal((await f.recover()).state, 'completed');
  assert.equal(await claim('builder'), true);
  f.handoff();
  await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
  await assert.rejects(claim('reviewer'), /Workspace busy/);
});

test('malformed reproduction notes do not become review material', () => {
  for (const before of [undefined, 1, {}, '', 'x'.repeat(241), 'two\nlines', '\u001b[31m', 'hide\u202etext']) {
    assert.equal(builderReproduction({ baseline: 'v1', before, after: 'green' }), undefined);
  }
});

test('only the completed Builder can supply bounded, attributed reproduction notes to its review', async t => {
  const f = await pendingWorker(t);
  const reproduction = { baseline: 'fixture v1', before: 'unit: expected 2, got 1', after: 'unit: 2 passed' };
  const save = (note: object) => writeFileSync(f.receipt, JSON.stringify({
    assignment_id: f.id, role: 'builder', slot: 1, status: 'completed', summary: 'unrelated text', reproduction: note,
  }));
  save({ ...reproduction, command: 'unrelated text' });
  assert.equal((await f.recover()).state, 'completed');
  save({ ...reproduction, before: 'replacement' });
  f.verifyCandidate();
  f.handoff(1, 'reviewer', { round: '1', lens: 'logic', report: 'reports/round-1-r1.md' });
  const reviewer = await dispatchAssignment(f.session, 'reviewer', 1, { ...f.options, noWait: true }, f.hc);
  const manifest = readFileSync(path.join(f.session.dir, 'handoffs/evidence-' + reviewer.documents!.evidence + '.json'), 'utf8');
  assert.deepEqual(JSON.parse(manifest).builderReproductions, [{ assignmentId: f.id, ...reproduction }]);
  assert.doesNotMatch(manifest, /unrelated text|replacement/);
  const events = dispatchEvents(f, f.id);
  assert.doesNotMatch(JSON.stringify(events), /fixture v1|unrelated text/);
  const result = events.find(e => e.type === 'dispatch_result')!;
  assert.ok(Date.parse(String(result.observedAt)) <= Date.parse(String(result.ts)));
});

test('a pending review protects its candidate until every report has been collected', async t => {
  const f = await pendingWorker(t, false, true);
  const { session, hc, options } = f;
  const second = f.handoff(2, 'reviewer', { round: '1', lens: 'api', report: 'reports/round-1-r2.md' });
  await dispatchAssignment(session, 'reviewer', 2, { ...options, noWait: true }, hc);
  writeFileSync(path.join(session.dir, 'reports/round-1-r2.md'), 'DSQ_REVIEW ' + JSON.stringify({
    assignment_id: second, candidateId: f.task.candidateId, round: 1, slot: 2, lens: 'api', findings: [
      { id: 'R1', severity: 'Major', category: 'api', summary: 'Wrong result', status: 'open' },
    ] }));
  f.review();
  f.handoff();
  const build = () => dispatchAssignment(session, 'builder', 1, options, hc);
  await assert.rejects(build(), /review/i);
  assert.equal((await f.recover()).state, 'completed');
  await assert.rejects(build(), /review/i);
  assert.equal(f.sends.length, 2);
  assert.equal((await recoverAssignment(session, second, hc)).state, 'completed');
  const repair = await build();
  assert.equal(repair.repairOf, f.task.candidateId);
  mkdirSync(path.join(session.workspace, 'src'), { recursive: true });
  writeFileSync(path.join(session.workspace, 'src/slot1.ts'), 'fixed');
  f.verifyCandidate();
  assert.equal(localStatus(session).delivery?.rounds, 1);
  await recoverAssignment(session, second, hc);
  assert.equal(localStatus(session).delivery?.rounds, 1);
  assert.equal(f.sends.length, 3);
});

for (const stop of [false, true]) {
  test((stop ? 'stop' : 'recovery') + ' collects a Reviewer result without accepting changed dispatch materials', async t => {
    const f = await pendingWorker(t, false, true);
    f.review();
    const sealed = path.join(f.session.dir, String(f.sends[0].message.handoff));
    const original = readFileSync(sealed);
    writeFileSync(sealed, 'changed');
    if (stop) await f.stop();
    else await f.recover();
    const received = (await f.state()).assignments[f.id];
    assert.equal(received.state, 'completed');
    const delivery = localStatus(f.session).delivery!;
    assert.equal(delivery.ready, false);
    assert.match(delivery.reports[0].integrity, /dispatch changed/);
    writeFileSync(sealed, original);
    assert.deepEqual(await f.recover(), received);
    assert.deepEqual(localStatus(f.session).delivery!.reports, delivery.reports);
    assert.equal(f.sends.length, 1);
  });
}

test('recovery rejects missing and malformed bindings while accepting a pre-v0.10 review', async t => {
  for (const mode of ['absent', 'invalid', 'missing-digest', 'null-digest', 'missing-policy', 'legacy']) {
    const f = await pendingWorker(t, false, true);
    f.review();
    const file = path.join(f.session.dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(file, 'utf8'));
    const task = runtime.assignments[f.id];
    if (mode === 'absent') delete task.documents;
    if (mode === 'invalid') task.documents.verifyOnReceipt = false;
    if (mode === 'missing-digest' || mode === 'null-digest') {
      task.provider.sessionFiles = 'input-only';
      task.documents.inputDigest = mode === 'null-digest' ? null : undefined;
    }
    if (mode === 'missing-policy') {
      task.documents.inputDigest = createHash('sha256').update('altered').digest('hex');
      delete task.provider.sessionFiles;
    }
    if (mode === 'legacy') {
      delete task.documents.verifyOnReceipt;
      delete task.documents.inputDigest;
      delete task.provider.sessionFiles;
    } else writeFileSync(path.join(f.session.dir, String(f.sends[0].message.handoff)), 'different bytes');
    writeFileSync(file, JSON.stringify(runtime));
    assert.equal((await f.recover()).state, 'completed');
    const delivery = localStatus(f.session).delivery!;
    assert.equal(delivery.reports[0].integrity, mode === 'legacy' ? 'verified' : 'invalid document binding');
    assert.equal(delivery.ready, mode === 'legacy');
  }
});

test('a live CLI block keeps the original wait and reservations until a receipt arrives', async t => {
  const f = await pendingWorker(t);
  const before = (await f.state()).assignments[f.id];
  const events = () => readFileSync(path.join(f.session.dir, 'events.jsonl'), 'utf8');
  const prior = events();
  let waits = 0;
  f.hc.waitForOutput = async address => {
    assert.equal(address, f.address);
    assert.deepEqual((await f.state()).assignments[f.id], before);
    assert.equal(events(), prior);
    assert.ok(!('cliBlocked' in localStatus(f.session).assignments[0]));
    assert.throws(() => captureCandidate(f.session, approvedPlan(f.session)), /active/);
    f.row.status = 'working';
    waits++;
    f.save('completed');
  };
  f.hc.readOutput = async () => {
    f.row.status = 'blocked';
    return 'private terminal text';
  };
  const result = await f.recover(60_000);
  assert.equal(waits, 1);
  assert.equal(result.state, 'completed');
  assert.equal(result.cliBlocked, undefined);
  assert.equal(f.sends.length, 1);
});

for (const [kind, completedAt] of [
  ['truncated', 22_000], ['wrong UUID', 22_000], ['early receipt', 7000],
  ['threshold receipt', 12_000], ['late receipt', 17_000],
] as const) {
  test('sustained blocking with a result file · ' + kind, async t => {
    const f = await pendingWorker(t);
    f.row.status = 'blocked';
    let now = 0;
    let afterRead = false;
    t.mock.method(performance, 'now', () => {
      // Deliver between the empty terminal poll and the pre-notification check.
      if (afterRead) { afterRead = false; f.save('completed'); }
      return now;
    });
    const notices: number[] = [];
    const invalid = kind === 'truncated' || kind === 'wrong UUID';
    writeFileSync(f.receipt, kind === 'truncated' ? '{"assignment_id":' : JSON.stringify({
      assignment_id: randomUUID(), role: 'builder', slot: 1, status: 'completed',
    }));
    f.hc.readOutput = async () => {
      if (kind === 'threshold receipt' && now === 12_000) f.save('completed');
      if (kind === 'late receipt' && now === 12_000) afterRead = true;
      return '';
    };
    f.hc.waitForOutput = async (address, ms) => {
      assert.equal(address, f.address);
      now += ms;
      if (kind === 'early receipt' && now === 7000) f.save('completed');
      if (invalid && now === 17_000) rmSync(f.receipt);
      if (now === 22_000) f.save('completed');
    };
    const result = await recoverAssignment(f.session, f.id, f.hc, 30_000, {
      notifyBlocked(task) { assert.equal(task.id, f.id); notices.push(now); },
    });
    assert.equal(result.id, f.id);
    assert.equal(result.state, 'completed');
    assert.equal(f.sends.length, 1);
    assert.equal(now, completedAt);
    assert.deepEqual(notices, invalid ? [12_000] : []);
  });
}

test('sustained blocking alerts once during the original wait and prioritizes receipts and ownership', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const scenario of ['persistent', 'short', 'receipt', 'completed', 'writer', 'replacement', 'trust', 'unknown', 'stale hint']) {
    const f = await pendingWorker(t);
    now = 0;
    f.row.status = 'blocked';
    const notices: number[] = [];
    const runtime = path.join(f.session.dir, 'runtime.json');
    if (scenario === 'stale hint') {
      const current = JSON.parse(readFileSync(runtime, 'utf8'));
      current.assignments[f.id].cliBlocked = true;
      writeFileSync(runtime, JSON.stringify(current));
      f.row.status = 'idle';
    }
    f.hc.readOutput = async () => {
      if (now === 12_000) {
        if (scenario === 'receipt') f.save('completed');
        if (['writer', 'replacement', 'completed'].includes(scenario)) {
          const current = JSON.parse(readFileSync(runtime, 'utf8'));
          if (scenario === 'writer') current.writer = { id: randomUUID(), pid: process.pid, createdAt: Date.now(), generation: 1 };
          if (scenario === 'replacement') current.providers['builder/1'].instance = randomUUID();
          if (scenario === 'completed') current.assignments[f.id].state = 'completed';
          writeFileSync(runtime, JSON.stringify(current));
        }
      }
      return 'Private prompt text';
    };
    f.hc.waitForOutput = async (_, ms) => {
      now += ms;
      if (scenario === 'short') f.row.status = now === 7000 ? 'idle' : 'blocked';
      if (scenario === 'unknown') f.row.status = undefined;
      if (scenario === 'trust') f.row.records = { 'startup/trust': { kind: 'permission', state: 'blocked' } };
      if (now >= (scenario === 'persistent' ? 22_000 : 17_000)) f.save('completed');
    };
    const result = await recoverAssignment(f.session, f.id, f.hc, 30_000, {
      notifyBlocked(task) {
        assert.equal(task.id, f.id);
        notices.push(now);
      },
    });
    assert.equal(result.state, 'completed', scenario);
    assert.equal(f.sends.length, 1);
    assert.deepEqual(notices, scenario === 'persistent' ? [12_000] : [], scenario);
  }
});

test('a CLI still blocked at the deadline returns a transient hint and permits recovery', async t => {
  const f = await pendingWorker(t);
  f.row.status = 'blocked';
  f.hc.readOutput = async () => '';
  const timed = await f.recover(25);
  assert.equal(timed.state, 'dispatch_unknown');
  assert.equal(timed.cliBlocked, true);
  const single = await f.recover();
  assert.equal(single.state, 'dispatch_unknown', 'a single status query still performs its final read');
  assert.equal(single.cliBlocked, true);
  assert.ok(!('cliBlocked' in (await f.state()).assignments[f.id]));
  f.save('completed');
  const done = await f.recover();
  assert.equal(done.state, 'completed');
  assert.equal(done.cliBlocked, undefined);
  assert.equal(f.sends.length, 1);
});

test('persistent CLI error ends the wait without releasing or resending the review', async t => {
  const f = await pendingWorker(t, false, true);
  f.row.status = 'error';
  f.hc.readOutput = async () => 'Individual quota reached. Private text.';
  let waits = 0;
  f.hc.waitForOutput = async () => { assert.equal(++waits, 1, 'kept waiting after a confirmed error'); };
  const result = await f.recover(60_000);
  assert.equal(waits, 1);
  assert.equal(result.cliError, true);
  assert.equal(result.state, 'dispatch_unknown');
  assert.equal(result.cliBlocked, undefined);
  assert.doesNotMatch(JSON.stringify(result), /Private text/);
  assert.equal(existsSync(f.receipt), false);
  assert.ok(!('cliError' in (await f.state()).assignments[f.id]));
  assert.equal(localStatus(f.session).delivery?.ready, false);
  assert.equal((await f.recover()).cliError, true);
  f.review();
  f.save('completed');
  const done = await f.recover(60_000);
  assert.equal(done.state, 'completed');
  assert.ok(!('cliError' in done));
  assert.equal(f.sends.length, 1);
});

test('a Reviewer receipt ahead of its report still needs two CLI errors to end the wait', async t => {
  for (const recovers of [true, false]) {
    const f = await pendingWorker(t, false, true);
    f.save('completed');
    f.row.status = 'error';
    let waits = 0;
    f.hc.waitForOutput = async () => {
      assert.equal(++waits, 1);
      if (recovers) {
        f.row.status = 'working';
        f.review();
      }
    };
    const result = await f.recover(60_000);
    assert.equal(waits, 1);
    assert.equal(result.state, recovers ? 'completed' : 'dispatch_unknown');
    assert.equal(result.cliError, recovers ? undefined : true);
    assert.equal(f.sends.length, 1);
  }
});

test('temporary CLI errors and quota text alone do not interrupt a healthy worker', async t => {
  const f = await pendingWorker(t);
  const series = ['error', 'working', 'error', 'working'];
  f.hc.readOutput = async () => {
    f.row.status = series.shift();
    if (!series.length) f.save('completed');
    return 'Individual quota reached.';
  };
  f.hc.waitForOutput = async () => {};
  const result = await f.recover(60_000);
  assert.equal(result.state, 'completed');
  assert.ok(!('cliError' in result));
  assert.equal(f.sends.length, 1);
});

test('a CLI error cannot mask a receipt arriving during confirmation or release a busy slot', async t => {
  const f = await pendingWorker(t);
  f.row.status = 'error';
  f.hc.readOutput = async () => '';
  f.hc.waitForOutput = async () => {
    assert.throws(() => captureCandidate(f.session, approvedPlan(f.session)), /active/);
    f.save('completed');
  };
  const done = await f.recover(60_000);
  assert.equal(done.state, 'completed');
  assert.equal(done.cliError, undefined);
  assert.equal(f.sends.length, 1);
});

test('a retired worker tab keeps the slot exclusive until its input reader exits', async t => {
  const f = await pendingWorker(t);
  assert.equal((await f.recover()).state, 'completed');
  const runtime = await f.state();
  const instance = f.task.provider!.instance;
  const owner = { view: randomUUID(), assignment: f.id, pid: process.pid };
  runtime.workerInputs = { [instance]: owner };
  const file = path.join(f.session.dir, 'runtime.json');
  writeFileSync(file, JSON.stringify(runtime));
  const next = f.handoff();
  const dispatch = () => dispatchAssignment(f.session, 'builder', 1, f.options, f.hc);
  await assert.rejects(dispatch(), /Worker input is still attached/);
  assert.equal(f.sends.length, 1);
  assert.ok(!(await f.state()).assignments[next]);
  delete runtime.workerInputs[instance];
  writeFileSync(file, JSON.stringify(runtime));
  assert.equal((await dispatch()).id, next);
  assert.equal(f.sends.length, 2);
});

test('a waiting CLI cannot transfer a pending assignment to a replacement process', async t => {
  const f = await pendingWorker(t, true);
  f.row.status = 'blocked';
  f.output.clear();
  f.hc.waitForOutput = async () => {
    f.row.labels.ds_instance = randomUUID();
    f.hc.readOutput = async () => assert.fail('read a replacement worker');
  };
  await assert.rejects(f.recover(60_000), /ownership mismatch/);
  assert.equal((await f.state()).assignments[f.id].state, 'intent');
  assert.equal(f.sends.length, 1);
});

test('explicit receipts take precedence over CLI status even when they arrive during the read', async t => {
  const f = await pendingWorker(t);
  f.row.status = 'blocked';
  f.hc.waitForOutput = async () => assert.fail('waited after receiving a result');
  f.hc.readOutput = async () => {
    f.save('blocked');
    return '';
  };
  const blocked = await f.recover(60_000);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.cliBlocked, undefined);
  f.hc.readOutput = async () => {
    f.save('completed');
    return 'unrelated output';
  };
  const done = await f.recover(60_000);
  assert.equal(done.state, 'completed');
  assert.equal(done.cliBlocked, undefined);
  const reviewer = await pendingWorker(t, false, true);
  reviewer.row.status = 'blocked';
  reviewer.hc.waitForOutput = async () => assert.fail('waited on a blocked Reviewer');
  const missing = await reviewer.recover(60_000);
  assert.equal(missing.state, 'dispatch_unknown');
  assert.match(missing.error!, /exact report/);
  assert.equal(missing.cliBlocked, true);
  reviewer.review();
  const reviewed = await reviewer.recover();
  assert.equal(reviewed.state, 'completed');
  assert.equal(reviewed.cliBlocked, undefined);
});

test('only the verified live status after the read can signal a CLI block', async t => {
  const f = await pendingWorker(t);
  for (const status of ['idle', 'error', undefined, 'blocked']) {
    f.row.status = 'blocked';
    f.hc.readOutput = async () => {
      f.row.status = status;
      if (status === 'blocked') f.row.state = 'finished';
      return '⚠ blocked: waiting for approval';
    };
    assert.equal((await f.recover()).cliBlocked, undefined);
  }
  f.row.state = 'live';
  f.hc.readOutput = async () => { throw new HcError('read', { ok: false, code: 1, stdout: '', stderr: 'offline' }); };
  await assert.rejects(f.recover(), HcError);
  f.hc.readOutput = async () => {
    f.row.labels.ds_instance = randomUUID();
    return '';
  };
  await assert.rejects(f.recover(), /ownership/);
});

test('a CLI block cannot mask a lost acknowledgement or prevent explicit stop', async t => {
  const f = runtimeFixture();
  t.after(f.cleanup);
  f.approve();
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  f.setBehavior('throw');
  const id = f.handoff();
  f.hc.readOutput = async address => {
    f.rows.get(address)!.status = 'blocked';
    return '';
  };
  f.hc.waitForOutput = async () => assert.fail('A rejected send to a blocked worker should surface immediately');
  await assert.rejects(dispatchAssignment(f.session, 'builder', 1, { ...f.options, timeoutMs: 5000 }, f.hc),
    new RegExp('timed out after send.*builder/1 is blocked.*--status ' + id));
  const result = await recoverAssignment(f.session, id, f.hc);
  assert.equal(result.cliBlocked, true);
  assert.equal(result.state, 'dispatch_unknown');
  assert.match(result.error!, /timed out after send/);
  await stopManagedRoles(f.session, f.hc);
  assert.equal((await recoverAssignment(f.session, id, f.hc)).state, 'interrupted');
  assert.equal(f.sends.length, 1);
});

// Run the production decoder and both ownership probes against scripted Core
// replies. Only the external command is simulated. Null means structured loss.
function probeClient(f: Awaited<ReturnType<typeof pendingWorker>>, primary: unknown[], listed: unknown[] = [], secondary?: unknown) {
  const bin = mkdtempSync(path.join(path.dirname(f.session.workspace), 'probe-bin-'));
  const calls = path.join(bin, 'calls.json');
  writeFileSync(calls, '[]');
  const script = `const fs = require('node:fs'), file = require('node:path').join(__dirname, 'calls.json');
    const calls = JSON.parse(fs.readFileSync(file, 'utf8'));
    const [op, ...args] = process.argv.slice(2);
    const target = args.at(-1);
    const index = calls.filter(([command, address]) => command === 'get' && address === target).length;
    calls.push([op, target]);
    fs.writeFileSync(file, JSON.stringify(calls));
    const replies = ${JSON.stringify(primary)};
    const output = value => console.log(JSON.stringify(value));
    if (op === 'server') output({core:{id:'isolated-core-A'},pid:1});
    else if (op === 'ls') output(${JSON.stringify(listed)});
    else if (op === 'get') {
      const row = target === ${JSON.stringify(f.address)} ? replies[Math.min(index, replies.length - 1)] : ${JSON.stringify(secondary)};
      if (row === null || row?.error) { console.error(JSON.stringify(row ?? {error:{kind:'not_found'}})); process.exitCode = 3; }
      else output(row);
    } else if (!['read','kill','rm'].includes(op)) throw Error('Unexpected command ' + op);`;
  writeFileSync(path.join(bin, 'hc'), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
  writeFileSync(path.join(bin, 'hc.cjs'), script);
  writeFileSync(path.join(bin, 'hc.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0hc.cjs" %*\r\n`);
  const hc = new HcClient({ ...f.options.env, PATH: [bin, path.dirname(process.execPath)].join(path.delimiter) });
  const operations = () => (JSON.parse(readFileSync(calls, 'utf8')) as string[][])
    .map(([command]) => command).filter(command => ['read', 'kill', 'rm'].includes(command));
  return { hc, operations };
}

async function expectProtected(f: Awaited<ReturnType<typeof pendingWorker>>, probe: ReturnType<typeof probeClient>,
  stage: 'initial' | 'after read' | 'before kill' = 'initial') {
  const before = await f.state(), key = 'builder/1';
  if (stage === 'initial') {
    const outcome = await inspectProvider(f.session, probe.hc, before, key, before.providers[key]);
    assert.equal(outcome.kind, 'identity_mismatch');
    await assert.rejects(recoverAssignment(f.session, f.id, probe.hc), /ownership/);
  }
  await assert.rejects(stopManagedRoles(f.session, probe.hc), /ownership/);
  assert.deepEqual(probe.operations(), stage === 'initial' ? [] : ['read']);
  assert.equal(existsSync(f.receipt), false);
  const after = await f.state();
  // A verified read with no receipt moves intent to unknown before the last probe.
  assert.deepEqual(after.assignments[f.id], { ...before.assignments[f.id], state: stage === 'before kill' ? 'dispatch_unknown' : 'intent' });
  assert.equal(after.providers[key].instance, before.providers[key].instance);
  assert.equal(after.providers[key].phase, 'stopping');
  assert.equal(after.stopping, true);
}

for (const proof of [true, false]) {
  test(`SC-12: consistent envelopes allow reads and explicit cleanup, proof=${proof}`, async t => {
    const f = await pendingWorker(t, proof);
    const probe = probeClient(f, [{ address: f.address, terminal: f.row }]);
    assert.equal((await recoverAssignment(f.session, f.id, probe.hc)).state, 'dispatch_unknown');
    assert.equal(await stopManagedRoles(f.session, probe.hc), 1);
    assert.deepEqual(probe.operations(), ['read', 'read', 'kill', 'rm']);
    assert.equal((await f.state()).assignments[f.id].state, 'interrupted');
  });
  for (const wrong of ['outer', 'inner']) {
    for (const stage of ['initial', 'after read', 'before kill'] as const) {
      test(`SC-12: conflicting ${wrong} address, ${stage}, proof=${proof}`, async t => {
        const f = await pendingWorker(t, proof);
        const bad = { address: wrong === 'outer' ? 'other' : f.address,
          terminal: { ...f.row, address: wrong === 'inner' ? 'other' : f.address } };
        const good = { address: f.address, terminal: f.row };
        const replies = stage === 'initial' ? [bad] : stage === 'after read' ? [good, bad] : [good, good, bad];
        await expectProtected(f, probeClient(f, replies), stage);
      });
    }
  }

  test(`SC-12: not_found for another target cannot confirm loss, proof=${proof}`, async t => {
    const f = await pendingWorker(t, proof);
    await expectProtected(f, probeClient(f, [{ address: 'other', error: { kind: 'not_found' } }]));
  });
  test(`SC-12: conflicting not_found envelope before cleanup retains the worker, proof=${proof}`, async t => {
    const f = await pendingWorker(t, proof);
    const bad = { address: f.address, terminal: { address: 'other' }, error: { kind: 'not_found' } };
    await expectProtected(f, probeClient(f, [f.row, f.row, bad]), 'before kill');
  });
  test(`SC-12: same slot reappears during final loss confirmation, proof=${proof}`, async t => {
    const creation = { pid: 44, created_ms: 123, created_at: new Date(123).toISOString() };
    const f = await pendingWorker(t, proof ? creation : false);
    const worker = { ...f.row, ...creation };
    const missing = { address: f.address, error: { kind: 'not_found' } };
    const conflict = { ...worker, labels: { ...worker.labels, ds_instance: randomUUID() } };
    const probe = probeClient(f, [worker, worker, missing, conflict], [{ address: f.address }]);
    await expectProtected(f, probe, 'before kill');

    const retry = probeClient(f, [missing]);
    assert.equal(await stopManagedRoles(f.session, retry.hc), 1);
    assert.deepEqual(retry.operations(), []);
    const after = await f.state();
    assert.equal(after.assignments[f.id].state, 'interrupted');
    assert.equal(after.providers['builder/1'], undefined);
    assert.equal(after.stopping, false);
  });

  for (const reuse of [false, true]) {
    for (const conflict of ['listed envelope', 'listed labels', 'wrong get', 'nested get', 'nested labels', 'missing address', 'missing labels', 'same slot', 'none']) {
      test(`SC-12: secondary lookup with ${conflict}, reuse=${reuse}, proof=${proof}`, async t => {
        const f = await pendingWorker(t, proof);
        const foreign = { ...f.row, labels: { ds_instance: randomUUID(), ds_session: 'other' }, created_ms: 456 };
        const moved = { ...f.row, address: 'moved' };
        const other = { ...foreign, address: moved.address };
        const conflictingLabels = { address: moved.address, labels: moved.labels, terminal: other };
        const listing = conflict === 'listed envelope' ? [{ address: f.address, terminal: moved }]
          : conflict === 'listed labels' ? [conflictingLabels] : [{ address: moved.address }];
        const secondary = conflict === 'wrong get' ? foreign
          : conflict === 'nested get' ? { address: moved.address, terminal: foreign }
          : conflict === 'nested labels' ? conflictingLabels
          : conflict === 'missing address' ? { labels: other.labels }
          : conflict === 'missing labels' ? { address: moved.address }
          : conflict === 'same slot' ? { ...moved, labels: { ...moved.labels, ds_instance: randomUUID() } } : other;
        const probe = probeClient(f, [reuse ? foreign : null], listing, secondary);
        if (conflict !== 'none') return expectProtected(f, probe);
        const result = await recoverAssignment(f.session, f.id, probe.hc);
        assert.equal(result.state, 'dispatch_unknown');
        assert.match(result.error!, reuse ? /reused_address/ : /gone/);
        await stopManagedRoles(f.session, probe.hc);
        assert.deepEqual(probe.operations(), []);
        const after = await f.state();
        assert.equal(after.assignments[f.id].state, 'interrupted');
        assert.equal(after.stopping, false);
      });
    }
  }
}

for (const reuse of [false, true]) {
  const outcome = reuse ? 'reused_address' : 'gone';
  test('M2/M3: ' + outcome + ' ends a timed wait immediately without releasing reservations', async t => {
    const f = await pendingWorker(t);
    f.remove(reuse);
    const task = await f.recover(60_000);
    assert.equal(task.state, 'dispatch_unknown');
    assert.match(task.error!, new RegExp(outcome));
    assert.match(localStatus(f.session).next, new RegExp(outcome));
    f.handoff();
    await assert.rejects(dispatchAssignment(f.session, 'builder', 1, f.options, f.hc), /busy|ownership/);
    assert.throws(() => captureCandidate(f.session, approvedPlan(f.session)), /active/);
    assert.equal(f.sends.length, 1);
    f.save('blocked');
    assert.equal((await f.recover(60_000)).state, 'blocked');
    await f.stop();
    assert.equal((await f.state()).assignments[f.id].state, 'interrupted');
  });

  test('M2: explicit stop applies disk receipts before handling a ' + outcome + ' terminal', async t => {
    for (const status of ['completed', 'failed']) {
      const f = await pendingWorker(t);
      f.save(status);
      f.remove(reuse);
      await f.stop();
      assert.equal((await f.state()).assignments[f.id].state, status);
    }
    const r = await pendingWorker(t, false, true);
    r.save('completed');
    r.remove(reuse);
    const waiting = await r.recover(60_000);
    assert.equal(waiting.state, 'dispatch_unknown');
    assert.match(waiting.error!, /exact report/);
    writeFileSync(path.join(r.session.dir, r.report), 'Review for ' + r.id);
    await r.stop();
    assert.equal((await r.state()).assignments[r.id].state, 'completed');
    assert.equal(localStatus(r.session).delivery?.reports[0].assignmentId, r.id);
  });
}

test('M2: explicit stop collects late terminal output and refuses a change during collection', async t => {
  const good = await pendingWorker(t);
  await good.stop();
  assert.equal((await good.state()).assignments[good.id].state, 'completed');
  const f = await pendingWorker(t);
  f.hc.readOutput = async address => {
    f.rows.delete(address);
    return f.output.get(address)!;
  };
  await assert.rejects(f.stop(), /ownership/);
  assert.equal(existsSync(f.receipt), false);
  assert.equal((await f.state()).assignments[f.id].state, 'intent');
  assert.equal((await f.state()).stopping, true);
});

test('M3/M5: v0.8.0 runtime without proof fails closed on lost labels, tampering or a moved instance', async t => {
  const f = await pendingWorker(t);
  assert.equal('proof' in (await f.state()).providers['builder/1'], false);
  const original = structuredClone(f.row);
  const resumed = loadSession(f.session.workspace, f.session.sessionId, f.options.env);
  assert.equal(localStatus(resumed).assignments[0].state, 'intent');
  const altered: Record<string, string>[] = [{}, { ds_instance: randomUUID() }, { ...original.labels, ds_model: 'changed' },
    { ...original.labels, ds_instance: randomUUID() }];
  for (const labels of altered) {
    f.row.labels = labels;
    await assert.rejects(f.recover(), /ownership/);
  }
  f.rows.set('moved', { ...original, address: 'moved', labels: { ...original.labels, ds_cli: 'other' } });
  f.row.labels = { ds_instance: randomUUID(), ds_session: 'other' };
  await assert.rejects(f.recover(), /ownership/);
  f.rows.delete(f.address);
  await assert.rejects(f.stop(), /ownership/);
  assert.equal((await f.state()).assignments[f.id].state, 'intent');
  f.rows.delete('moved');
  f.rows.set(f.address, original);
  assert.equal((await recoverAssignment(resumed, f.id, f.hc)).state, 'completed');
  await f.stop();
  assert.equal((await f.state()).stopping, false);
});

test('M3: creation proof is mandatory once recorded and distinguishes a replacement from lost labels', async t => {
  const f = await pendingWorker(t, true);
  assert.ok(f.task.provider!.proof);
  f.row.created_ms = 456;
  await assert.rejects(f.recover(), /ownership/);
  f.row.labels = { ds_instance: randomUUID(), ds_session: 'other' };
  delete f.row.created_ms;
  await assert.rejects(f.recover(), /ownership/);
  f.row.labels = {};
  f.row.created_ms = 123;
  await assert.rejects(f.recover(), /ownership/);
  f.row.created_ms = 456;
  assert.match((await f.recover()).error!, /reused_address/);
  await f.stop();
  assert.ok(f.rows.has(f.address));
});

test('M3: transient Core errors and a last-moment mismatch keep the stop guard and allow retry', async t => {
  const f = await pendingWorker(t);
  const get = f.hc.getTerminal, list = f.hc.listTerminals;
  const offline = async () => { throw new HcError('get', { ok: false, code: 1, stdout: '', stderr: 'offline' }); };
  f.hc.getTerminal = offline;
  await assert.rejects(f.recover(), /offline/);
  f.hc.getTerminal = get;
  f.rows.delete(f.address);
  f.hc.listTerminals = offline;
  await assert.rejects(f.stop(), /offline/);
  f.hc.listTerminals = list;
  f.rows.set(f.address, f.row);
  f.output.clear();
  let probes = 0;
  f.hc.getTerminal = async address => {
    const row = await get(address);
    if (address === f.address && ++probes === 3) row.labels.ds_slot = '9';
    return row;
  };
  await assert.rejects(f.stop(), /ownership/);
  assert.ok(f.rows.has(f.address));
  assert.equal((await f.state()).stopping, true);
  assert.match(localStatus(f.session).next, /stop/i);
  assert.equal((await f.state()).assignments[f.id].state, 'dispatch_unknown');
  f.hc.getTerminal = get;
  await f.stop();
  assert.equal((await f.state()).assignments[f.id].state, 'interrupted');
  assert.equal((await f.state()).stopping, false);
});

test('M3: a failed second stop keeps pending work reserved across an unrelated scoped stop', async t => {
  const f = await pendingWorker(t);
  f.setBehavior('idle');
  const id = f.handoff(2);
  const task = await dispatchAssignment(f.session, 'builder', 2, { ...f.options, noWait: true }, f.hc);
  const stop = f.hc.killAndRemove;
  f.hc.killAndRemove = async address => {
    if (address === task.provider!.address) throw new Error('cannot stop second');
    return stop(address);
  };
  await assert.rejects(f.stop(), /cannot stop second/);
  const partial = await f.state();
  assert.equal(partial.assignments[f.id].state, 'completed');
  assert.equal(partial.assignments[id].state, 'dispatch_unknown');
  assert.equal(partial.providers['builder/2'].phase, 'stopping');
  await stopManagedRoles(f.session, f.hc, false, { role: 'builder', slot: 1 });
  assert.equal((await f.state()).stopping, true);
  assert.throws(() => captureCandidate(f.session, approvedPlan(f.session)), /active/);
  f.hc.killAndRemove = stop;
  await f.stop();
  assert.equal((await f.state()).assignments[id].state, 'interrupted');
  assert.equal((await f.state()).stopping, false);
});

for (const omitted of ['created_at', 'pid', 'hash-only']) {
  test('SC-01: lost labels plus partial identity are ambiguous: ' + omitted, async t => {
    const f = await pendingWorker(t, { id: 't2', pid: 44, created_ms: 123,
      ...(omitted === 'created_at' ? { created_at: new Date(123).toISOString() } : {}) });
    if (omitted === 'hash-only') {
      const runtime = await f.state();
      delete runtime.providers['builder/1'].identity;
      delete runtime.assignments[f.id].provider!.identity;
      writeFileSync(path.join(f.session.dir, 'runtime.json'), JSON.stringify(runtime));
      f.row.created_ms = 999;
    } else delete f.row[omitted];
    const labels = f.row.labels;
    f.row.labels = {};
    let reads = 0, kills = 0;
    f.hc.readOutput = async () => { reads++; return ''; };
    f.hc.killAndRemove = async () => { kills++; };
    await assert.rejects(f.recover(), /ownership/);
    await assert.rejects(f.stop(), /ownership/);
    const state = await f.state();
    assert.equal(state.assignments[f.id].state, 'intent');
    assert.equal(state.providers['builder/1'].phase, 'stopping');
    assert.equal(state.stopping, true);
    assert.deepEqual([reads, kills], [0, 0]);
    if (omitted !== 'hash-only') {
      f.row.labels = labels;
      assert.equal((await f.recover()).state, 'dispatch_unknown');
      assert.equal(reads, 1);
    }
  });
}

for (const change of ['created_ms', 'created_at', 'started_at', 'conflict with foreign labels', 'whole-second ISO']) {
  test('SC-01: ambiguous creation metadata protects the pending worker: ' + change, async t => {
    const f = await pendingWorker(t, { pid: 44, created_ms: 123,
      ...(change === 'whole-second ISO' ? {} : { created_at: new Date(123).toISOString() }) });
    if (change === 'whole-second ISO') {
      delete f.row.created_ms;
      f.row.created_at = '1970-01-01T00:00:00Z';
      f.row.labels = {};
    } else if (change === 'conflict with foreign labels') {
      f.row.labels = { ds_instance: randomUUID(), ds_session: 'other' };
      f.row.pid = 99;
      f.row.created_ms = 456;
    } else f.row[change] = change === 'created_ms' ? 456 : new Date(456).toISOString();
    let reads = 0, kills = 0;
    f.hc.readOutput = async () => { reads++; return ''; };
    f.hc.killAndRemove = async () => { kills++; };
    const before = await f.state();
    const key = 'builder/1';
    const result = await inspectProvider(f.session, f.hc, before, key, before.providers[key]);
    assert.equal(result.kind, 'identity_mismatch');
    await assert.rejects(f.recover(), /ownership/);
    await assert.rejects(f.stop(), /ownership/);
    const after = await f.state();
    assert.deepEqual([reads, kills], [0, 0]);
    assert.deepEqual(after.assignments[f.id], before.assignments[f.id]);
    assert.equal(after.assignments[f.id].state, 'intent');
    assert.equal(after.providers[key].instance, f.task.provider!.instance);
    assert.equal(after.providers[key].phase, 'stopping');
    assert.equal(after.stopping, true);
    assert.equal(existsSync(f.receipt), false);
  });
}

test('SC-01: creation timestamps compare across representations and numeric IDs match their string form', async t => {
  const f = await pendingWorker(t, { id: 7, created_ms: 123 });
  assert.deepEqual(f.task.provider!.identity, { id: 7, created_ms: 123 });
  f.row.id = '7';
  delete f.row.created_ms;
  f.row.started_at = new Date(123).toISOString();
  f.row.labels = {};
  await assert.rejects(f.recover(), /ownership/);
  f.row.started_at = new Date(456).toISOString();
  assert.match((await f.recover()).error!, /reused_address/);
  await f.stop();
  assert.ok(f.rows.has(f.address));
  assert.equal(existsSync(f.receipt), false);
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

for (const concurrent of [false, true]) {
  test('SC-02: stop protects unvisited slots across a ' + (concurrent ? 'concurrent' : 'later') + ' narrower stop', async t => {
    const f = await pendingWorker(t);
    f.handoff(2);
    await dispatchAssignment(f.session, 'builder', 2, { ...f.options, noWait: true }, f.hc);
    const core = f.hc.coreIdentity;
    const between = latch(), resume = latch();
    f.hc.coreIdentity = async () => {
      const runtime = JSON.parse(readFileSync(path.join(f.session.dir, 'runtime.json'), 'utf8'));
      if (runtime.providers['builder/1']) return core();
      f.hc.coreIdentity = core;
      between.release();
      await resume.wait;
      throw new Error('Core failed before second slot');
    };
    const failed = assert.rejects(f.stop(), /before second slot/);
    await between.wait;
    const narrow = () => stopManagedRoles(f.session, f.hc, false, { role: 'builder', slot: 1 });
    try { if (concurrent) await narrow(); } finally { resume.release(); }
    await failed;
    if (!concurrent) await narrow();
    const state = await f.state();
    assert.equal(state.stopping, true);
    assert.equal(state.providers['builder/2'].phase, 'stopping');
    await stopManagedRoles(f.session, f.hc, false, { role: 'builder', slot: 2 });
    assert.equal((await f.state()).stopping, false);
  });
}

for (const [role, status] of [['builder', 'completed'], ['builder', 'failed'], ['reviewer', 'completed']]) {
  test('SC-03: stop adopts a concurrent ' + role + ' ' + status + ' receipt exactly once', async t => {
    const f = await pendingWorker(t, false, role === 'reviewer');
    f.output.clear();
    if (role === 'reviewer') {
      f.review();
      f.row.status = 'blocked';
    }
    const inspected = latch(), resumeStop = latch(), saved = latch(), resumeRecovery = latch();
    const get = f.hc.getTerminal, core = f.hc.coreIdentity;
    let probes = 0;
    f.hc.getTerminal = async address => {
      if (address === f.address && ++probes === 3) {
        inspected.release();
        await resumeStop.wait;
      }
      return get(address);
    };
    const stopping = f.stop();
    await inspected.wait;
    f.output.set(f.address, 'DSQ_RESULT ' + JSON.stringify({ assignment_id: f.id, role, slot: 1, status }));
    f.hc.coreIdentity = async () => {
      if (existsSync(f.receipt)) {
        f.hc.coreIdentity = core;
        saved.release();
        await resumeRecovery.wait;
      }
      return core();
    };
    const recovery = f.recover();
    await saved.wait;
    resumeStop.release();
    try { await stopping; } finally { resumeRecovery.release(); }
    assert.equal((await recovery).state, status);
    assert.equal((await f.state()).assignments[f.id].state, status);
    const results = dispatchEvents(f, f.id).filter(e => e.type === 'dispatch_result' && e.state === status);
    assert.equal(results.length, 1);
    assert.equal(results[0].source, 'stop');
    assert.equal(results[0].elapsedMs, undefined);
    if (role === 'reviewer') {
      const reports = localStatus(f.session).delivery!.reports;
      assert.deepEqual(reports.map(r => [r.assignmentId, r.status]), [[f.id, 'verified']]);
    }
  });
}

for (const condition of ['missing', 'finished', 'mismatched']) {
  test('SC-07: TUI Advisor reattaches after Core restart with a ' + condition + ' pending worker', async t => {
    const f = await pendingWorker(t);
    const bin = path.join(path.dirname(f.session.workspace), 'tui-bin');
    mkdirSync(bin);
    const script = `console.log(JSON.stringify({result:{pane:{pane_id:'caller',workspace_id:'space',tab_id:'tab',terminal_id:'term'},
      process_info:{pane_id:'caller',foreground_processes:[{pid:${process.pid}}]}}}))`;
    writeFileSync(path.join(bin, 'herdr'), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
    writeFileSync(path.join(bin, 'herdr.cjs'), script);
    writeFileSync(path.join(bin, 'herdr.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0herdr.cjs" %*\r\n`);
    const env = { ...f.options.env, HERDR_ENV: '1', HERDR_SOCKET_PATH: path.join(bin, 'socket'),
      HERDR_WORKSPACE_ID: 'space', HERDR_PANE_ID: 'caller', PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };
    if (condition === 'missing') f.rows.delete(f.address);
    if (condition === 'finished') f.row.state = 'finished';
    if (condition === 'mismatched') f.row.labels.ds_model = 'foreign';
    let reads = 0, kills = 0;
    f.hc.readOutput = async () => { reads++; return ''; };
    f.hc.killAndRemove = async () => { kills++; };
    f.setCore('isolated-core-A/pid-2');
    const attached = await attachSession(f.session, { ...f.options, env, viewerArgv: () => [process.execPath, 'view'] }, f.hc);
    const runtime = await f.state();
    assert.equal(attached?.target?.address, runtime.providers['advisor/1'].address);
    assert.equal(runtime.providers['builder/1'].instance, f.task.provider!.instance);
    assert.equal(runtime.assignments[f.id].state, 'intent');
    assert.deepEqual(Object.values(runtime.views).map(view => view.role), ['advisor']);
    assert.deepEqual([reads, kills, f.sends.length], [0, 0, 1]);
    const events = readFileSync(path.join(f.session.dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.some(e => e.type === 'view_warning' && e.role === 'builder' && e.slot === 1));
  });
}

for (const proof of [true, false]) {
  for (const fault of ['wrong address', 'foreign row at another address', 'omitted', 'null', 'empty', 'relative']) {
    test('SC-12: ' + (proof ? 'attested' : 'v0.8.0') + ' worker refuses ' + fault + ' target metadata', async t => {
      const f = await pendingWorker(t, proof ? { pid: 44, created_ms: 123 } : false);
      const key = 'builder/1';
      const before = await f.state();
      const record = before.providers[key];
      assert.equal(!!record.proof, proof);
      const response = structuredClone(f.row);
      if (fault === 'wrong address' || fault === 'foreign row at another address') {
        response.address = 'different-terminal';
        if (fault === 'foreign row at another address') {
          f.rows.delete(f.address);
          response.labels = { ds_instance: randomUUID(), ds_session: 'other' };
          response.created_ms = 456;
        }
      } else if (fault === 'omitted') Reflect.deleteProperty(response, 'cwd');
      else Object.assign(response, { cwd: fault === 'null' ? null : fault === 'empty' ? '' : '.' });
      const get = f.hc.getTerminal;
      f.hc.getTerminal = async address => address === f.address ? response : get(address);
      const operations: string[] = [];
      f.hc.readOutput = async () => { operations.push('read'); return ''; };
      f.hc.killAndRemove = async () => { operations.push('kill', 'rm'); };
      const cwd = process.cwd();
      try {
        process.chdir(record.cwd);
        assert.equal(matchesProvider(f.session, before, key, record, response), false);
        assert.equal((await inspectProvider(f.session, f.hc, before, key, record)).kind, 'identity_mismatch');
        await assert.rejects(f.recover(), /ownership/);
        await assert.rejects(f.stop(), /ownership/);
      } finally { process.chdir(cwd); }
      assert.deepEqual(operations, []);
      assert.equal(existsSync(f.receipt), false);
      const after = await f.state();
      assert.deepEqual(after.assignments[f.id], before.assignments[f.id]);
      assert.equal(after.assignments[f.id].state, 'intent');
      assert.equal(after.providers[key].instance, record.instance);
      assert.equal(after.providers[key].phase, 'stopping');
      assert.equal(after.stopping, true);
    });
  }
  test('SC-12: the final probe rejects a different address after an absent worker, proof=' + proof, async t => {
    const f = await pendingWorker(t, proof);
    const get = f.hc.getTerminal;
    f.rows.delete(f.address);
    let probes = 0;
    f.hc.getTerminal = async address => address === f.address && ++probes === 2
      ? { ...f.row, address: 'different-terminal' } : get(address);
    const operations: string[] = [];
    f.hc.readOutput = async () => { operations.push('read'); return ''; };
    f.hc.killAndRemove = async () => { operations.push('kill', 'rm'); };
    await assert.rejects(f.stop(), /ownership/);
    assert.equal(probes, 2);
    assert.deepEqual(operations, []);
    assert.equal(existsSync(f.receipt), false);
    const state = await f.state();
    assert.equal(state.assignments[f.id].state, 'dispatch_unknown');
    assert.equal(state.providers['builder/1'].phase, 'stopping');
    assert.equal(state.stopping, true);
  });
}

for (const cli of ['claude', 'copilot', ...(path.sep === '/' ? ['agy'] : [])]) {
  test(cli + ' managed Builder refreshes only idle slots and writes only its reserved source files', posixView, async t => {
    const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-targets-')));
    const f = runtimeFixture(root);
    t.after(f.cleanup);
    if (cli === 'agy') {
      writeFileSync(path.join(root, cli), '#!/usr/bin/env node\nconsole.log("  --settings JSON")\n', { mode: 0o755 });
      const env: NodeJS.ProcessEnv = f.options.env;
      env.PATH = [root, path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
    }
    const role = { cli, model: 'builder' };
    f.plan.roles.builder = role;
    const protectedFiles = ['.env', 'src/(escape).ts', 'AGENTS.md', 'src/CLAUDE.local.md', 'GEMINI.md', '.mcp.json'];
    f.plan.files.push(...protectedFiles);
    f.savePlan();
    f.approve();
    await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
    const warm = await reconcileRole(f.session, 'builder', 1, { ...f.options, ...role }, f.hc);
    const opts = { ...f.options, noWait: true, pinLaunch: (name: string) => name };
    const dispatch = () => dispatchAssignment(f.session, 'builder', 1, opts, f.hc);
    const first = f.handoff(1, 'builder', { files: JSON.stringify(['src/slot1.ts', ...protectedFiles]) });
    const a = await dispatch();
    assert.notEqual(a.provider!.instance, warm.labels.ds_instance);
    assert.deepEqual(a.provider!.builderFiles, [path.join(f.session.workspace, 'src/slot1.ts')]);
    const rules = () => f.starts.at(-1)!.input.argv.filter(arg => /[Ee]dit\(|write(?:_file)?\(/.test(arg)).join(' ');
    assert.match(rules(), /slot1\.ts\)/);
    assert.doesNotMatch(rules(), /slot2|\.env|escape|\*\*/);
    if (cli === 'claude') {
      assert.ok(f.starts.at(-1)!.input.argv.includes('dontAsk'));
      assert.match(rules(), /Read,Glob,Grep,LS/);
      assert.deepEqual(rules().match(/Bash\([^)]+\)/g),
        ['Bash(git status)', 'Bash(git diff)', 'Bash(git diff --cached)', 'Bash(git log)']);
    }
    const second = f.handoff(1, 'builder', { files: '["src/slot2.ts"]' });
    await assert.rejects(dispatch(), /busy/);
    assert.equal(f.starts.length, 3);
    assert.equal((await recoverAssignment(f.session, first, f.hc)).state, 'completed');
    const b = await dispatch();
    assert.notEqual(b.provider!.instance, a.provider!.instance);
    assert.match(rules(), /slot2\.ts\)/);
    assert.doesNotMatch(rules(), /slot1/);
    assert.equal((await recoverAssignment(f.session, second, f.hc)).state, 'completed');
    f.handoff(1, 'builder', { files: '["src/slot2.ts"]' });
    assert.equal((await dispatch()).provider!.instance, b.provider!.instance);
    assert.equal(f.starts.length, 4);
  });

  test(cli + ' scopes Advisor drafts and refreshes prewarmed Builder grants on direct dispatch', async t => {
    const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-role Δ-')));
    const f = runtimeFixture(root);
    t.after(f.cleanup);
    if (cli === 'agy') {
      writeFileSync(path.join(root, cli), '#!/usr/bin/env node\nconsole.log("  --settings JSON")\n', { mode: 0o755 });
      const env: NodeJS.ProcessEnv = f.options.env;
      env.PATH = [root, path.dirname(process.execPath), env.PATH].join(path.delimiter);
    }
    const native = (argv: string[]) => cli === 'agy'
      ? JSON.parse(argv[argv.indexOf('--settings') + 1]).permissions.allow as string[]
      : cli === 'copilot' ? argv.filter(arg => arg.startsWith('--allow-tool=')).map(arg => arg.slice(13))
      : argv[argv.indexOf('--allowedTools') + 1].split(',').filter(rule => /^(Read|Edit)\(/.test(rule));
    const rule = (file: string, read = false) => {
      const absolute = file.replace(/\\/g, '/').replace(/^([a-z]):/i, (_, drive: string) => '/' + drive.toLowerCase());
      return cli === 'claude' ? (read ? 'Read' : 'Edit') + '(/' + absolute + ')'
        : (read ? 'read' : 'write') + (cli === 'agy' ? '_file' : '') + '(' + file + ')';
    };
    const options = { ...f.options, cli, model: 'family-one' };
    await reconcileRole(f.session, 'advisor', 1, options, f.hc);
    assert.ok(!f.starts[0].input.argv.join(' ').includes(f.session.roles.reviewer.model));
    const sessionFile = (file: string) => path.join(f.session.dir, file);
    const files = ['01-requirements.md', '02-design.md', '03-review.md', 'plan.json',
      'handoffs/b1.md', 'handoffs/r1.md', 'handoffs/b2.md', 'handoffs/r2.md'];
    const expected = files.map(file => rule(sessionFile(file)));
    const instance = f.starts[0].input.labels.ds_instance;
    if (process.platform !== 'win32') expected.push(rule(path.join(resolveAssetsDir(), 'guides', 'dispatch.md'), true),
      rule(sessionFile('requests/' + instance + '/request.json')),
      rule(sessionFile('control/advisor-' + instance + '.json'), true));
    assert.deepEqual(native(f.starts[0].input.argv), expected);
    const builder = await reconcileRole(f.session, 'builder', 1, { ...options, model: 'family-two' }, f.hc);
    const input = sessionFile('handoffs/input-' + builder.labels.ds_instance + '.md');
    assert.equal(readFileSync(input, 'utf8'), '');
    assert.deepEqual(native(f.starts[1].input.argv), [rule(input, true)]);
    assert.ok(f.starts[1].input.argv.some(arg => arg.includes('Assignment input: ' + input)));
    f.plan.roles.builder = { cli, model: 'family-two' };
    f.savePlan();
    f.approve();
    let previous = '';
    for (const filename of f.plan.files.slice(0, 2)) {
      const id = f.handoff(1, 'builder', { files: JSON.stringify([filename]) });
      const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, noWait: true }, f.hc);
      const active = sessionFile('handoffs/input-' + task.provider!.instance + '.md');
      const text = readFileSync(active, 'utf8');
      assert.notEqual(task.provider!.instance, builder.labels.ds_instance);
      assert.deepEqual(native(f.starts.at(-1)!.input.argv), [rule(active, true), rule(path.join(f.session.workspace, filename))]);
      assert.equal(task.documents?.inputDigest, createHash('sha256').update(text).digest('hex'));
      for (const item of [id, filename, 'Keep concurrent workers', 'Assign one source file']) assert.ok(text.includes(item));
      if (previous) {
        assert.ok(!text.includes(previous));
        writeFileSync(active, 'different assignment');
      }
      const result = await recoverAssignment(f.session, id, f.hc);
      assert.equal(result.state, previous ? 'blocked' : 'completed');
      if (previous) assert.match(result.error!, /assignment input changed/);
      previous = id;
    }
    assert.equal(f.starts.length, 4);
    assert.equal(f.sends.length, 2);
  });
}

test('Builder input is portable when a CLI has no file rules or preserves explicit Ask rules', async t => {
  const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-input-')));
  const f = runtimeFixture(root);
  t.after(f.cleanup);
  const settings = path.join(root, '.gemini/antigravity-cli/settings.json');
  mkdirSync(path.dirname(settings), { recursive: true });
  const original = '{"permissions":{"allow":["command(existing-tool)"],"ask":["read_file(*)"]}}';
  writeFileSync(settings, original);
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  for (const [cli, model] of [['codex', ''], ['agy', 'another-family'], ['custom', 'third-party --prompt "{PROMPT}"']]) {
    const worker = await reconcileRole(f.session, 'builder', 1, { ...f.options, cli, model }, f.hc);
    const { argv } = f.starts.at(-1)!.input;
    const file = path.join(f.session.dir, 'handoffs', 'input-' + worker.labels.ds_instance + '.md');
    const promptFile = cli === 'codex' ? JSON.stringify(file).slice(1, -1) : file;
    assert.ok(argv.some(arg => arg.includes('Assignment input: ' + promptFile)));
    assert.ok(!argv.some(arg => /--settings|--allow-tool|existing-tool/.test(arg)));
    if (cli === 'codex' && process.platform !== 'win32') {
      assert.equal(argv[argv.indexOf('--add-dir') + 1], f.session.workspace);
      assert.equal(worker.cwd, path.join(f.session.dir, 'scratch', worker.labels.ds_instance));
      assert.deepEqual(readdirSync(worker.cwd), []);
    } else assert.ok(!argv.includes('--add-dir'));
    assert.equal(readFileSync(file, 'utf8'), '');
  }
  assert.equal(readFileSync(settings, 'utf8'), original);
});

test('Advisor policy drift and aliased drafts cannot silently reuse or kill a live Advisor', async t => {
  const f = runtimeFixture(canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-advisor-'))));
  t.after(f.cleanup);
  const options = { ...f.options, cli: 'claude', model: '' };
  const start = () => reconcileRole(f.session, 'advisor', 1, options, f.hc);
  const live = await start();
  const target = path.join(f.session.dir, 'handoffs/b1.md');
  linkSync(path.join(f.session.dir, 'session.json'), target);
  await assert.rejects(start, /Invalid role file/);
  rmSync(target);
  const runtime = (await listRuntime(f.session, f.hc))!;
  const advisor = runtime.providers['advisor/1'];
  for (const legacy of [undefined, createHash('sha256').update(JSON.stringify([options.cli, '', advisor.workspace, advisor.cwd])).digest('hex')]) {
    delete advisor.sessionFiles;
    advisor.selection = legacy;
    writeFileSync(path.join(f.session.dir, 'runtime.json'), JSON.stringify(runtime));
    await assert.rejects(start, /Advisor permissions changed/);
    assert.ok(f.rows.has(live.address));
    assert.equal(f.starts.length, 1);
  }
});

test('Builder receives its exact files and completes against the original approval after re-planning', async t => {
  const f = await pendingWorker(t);
  const message = f.sends[0].message;
  assert.deepEqual(message.files, ['src/slot1.ts']);
  assert.match(String(message.instruction), /DSQ verifies SHA-256/);
  assert.equal(f.task.documents?.verifyOnReceipt, true);
  writeFileSync(path.join(f.session.dir, '02-design.md'), 'Updated design for the next assignment');
  f.decide(2);
  assert.notEqual(approvedPlan(f.session).id, f.task.approvalId);
  assert.equal((await f.recover()).state, 'completed');
  assert.equal(f.sends.length, 1);
});

for (const cli of ['claude', 'copilot']) test(cli + ' large UTF-8 Builder scopes bind the full list without a shell grant', async t => {
  const f = runtimeFixture(canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-large-'))));
  t.after(f.cleanup);
  f.plan.roles.builder = { cli, model: '' };
  f.plan.files = Array.from({ length: 18 }, (_, i) => `src/数据处理组件测试${i}.ts`);
  f.savePlan();
  f.decide('lightweight');
  await reconcileRole(f.session, 'advisor', 1, f.options, f.hc);
  const id = f.handoff(1, 'builder', { files: JSON.stringify(f.plan.files) });
  const task = await dispatchAssignment(f.session, 'builder', 1, { ...f.options, ...f.plan.roles.builder, noWait: true }, f.hc);
  const input = readFileSync(path.join(f.session.dir, 'handoffs', 'input-' + task.provider!.instance + '.md'), 'utf8');
  assert.equal(task.documents?.inputDigest, createHash('sha256').update(input).digest('hex'));
  const full = JSON.parse(input.split('\n')[0]);
  assert.deepEqual(full.files, f.plan.files);
  assert.equal(full.assignment_id, id);
  const message = f.sends[0].message;
  assert.ok(Buffer.byteLength(JSON.stringify(message)) < 900);
  assert.ok(!('files' in message));
  assert.equal(message.filesInInput, true);
  assert.equal(full.digest, message.digest);
  assert.match(String(message.instruction), /DSQ verifies SHA-256/);
  writeFileSync(path.join(f.session.dir, String(message.design)), 'changed');
  const recovered = await recoverAssignment(f.session, id, f.hc);
  assert.equal(recovered.state, 'blocked');
  assert.match(recovered.error!, /design changed/);
});

for (const field of ['handoff', 'requirements', 'design']) {
  test('a changed Builder ' + field + ' blocks capture until explicit stop even after restoration', async t => {
    const f = await pendingWorker(t);
    const file = path.join(f.session.dir, String(f.sends[0].message[field]));
    const original = readFileSync(file);
    writeFileSync(file, 'changed');
    const task = await f.recover();
    assert.equal(task.state, 'blocked');
    assert.match(task.error ?? '', /Builder inputs rejected/);
    assert.equal(JSON.parse(readFileSync(f.receipt, 'utf8')).status, 'completed');
    writeFileSync(file, original);
    assert.deepEqual(await f.recover(), task);
    assert.throws(() => captureCandidate(f.session, approvedPlan(f.session)), /Builder still active/);
    assert.equal(localStatus(f.session).delivery!.ready, false);
    await f.stop();
    assert.equal((await f.state()).assignments[f.id].state, 'interrupted');
    assert.equal(f.sends.length, 1);
  });
}

test('Builder recovery requires valid document bindings and preserves pre-v0.10 dispatches', async t => {
  for (const mode of ['absent', 'invalid', 'legacy']) {
    const f = await pendingWorker(t);
    const file = path.join(f.session.dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(file, 'utf8'));
    const task = runtime.assignments[f.id];
    if (mode === 'absent') delete task.documents;
    if (mode === 'invalid') task.documents.verifyOnReceipt = false;
    if (mode === 'legacy') {
      delete task.documents.verifyOnReceipt;
      delete task.documents.inputDigest;
      delete task.provider.sessionFiles;
    }
    writeFileSync(file, JSON.stringify(runtime));
    const received = await f.recover();
    assert.equal(received.state, mode === 'legacy' ? 'completed' : 'blocked');
    if (mode !== 'legacy') assert.match(received.error ?? '', /invalid document binding/);
  }
});

test('agy keeps local rules private, preserves denies and retires settings with the role', { skip: process.platform === 'win32' }, async t => {
  const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-rules-')));
  const f = runtimeFixture(root);
  t.after(f.cleanup);
  const env: NodeJS.ProcessEnv = f.options.env;
  writeFileSync(path.join(root, 'agy'), '#!/usr/bin/env node\nconsole.log("  --settings JSON or file path\\n  --mode plan")\n', { mode: 0o755 });
  env.PATH = [root, path.dirname(process.execPath), env.PATH].join(path.delimiter);
  const file = path.join(root, '.gemini/antigravity-cli/settings.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const allow = ['command(private-tool)'], deny = ['command(private-denial)'];
  const original = JSON.stringify({ permissions: { allow, deny }, unrelated: 'never-copy' });
  writeFileSync(file, original);
  const options = { ...f.options, cli: 'agy', model: 'one' };
  f.session.roles.builder = { cli: 'codex', model: 'updated-builder', isolation: 'os-sandbox' };
  f.session.roles.reviewer = { cli: 'agy', model: 'updated-reviewer', isolation: 'soft-policy' };
  const settings: string[] = [];
  for (const role of ['advisor', 'builder', 'reviewer'] as const) {
    const terminal = await reconcileRole(f.session, role, 1, options, f.hc);
    const { argv } = f.starts.at(-1)!.input;
    const target = argv[argv.indexOf('--settings') + 1];
    settings.push(target);
    assert.ok(target.startsWith(path.join(f.session.dir, 'control', 'permissions-')));
    assert.equal(statSync(target).mode & 0o777, 0o600);
    const policy = JSON.parse(readFileSync(target, 'utf8'));
    assert.deepEqual(Object.keys(policy), ['permissions']);
    assert.deepEqual(policy.permissions.deny, deny);
    assert.equal(policy.permissions.allow.includes(allow[0]), role !== 'reviewer');
    assert.ok(policy.permissions.allow.some((rule: string) => rule.includes(terminal.labels.ds_instance)));
    if (role === 'advisor') {
      assert.match(argv.at(-1)!, /updated-builder.*updated-reviewer/);
      assert.ok(policy.permissions.allow.includes('write_file(' + path.join(f.session.dir, '01-requirements.md') + ')'));
      assert.ok(policy.permissions.allow.includes('write_file(' + path.join(f.session.dir, advisorFiles(terminal.labels.ds_instance).request) + ')'));
    }
    if (role === 'reviewer') assert.equal(argv[argv.indexOf('--mode') + 1], 'plan');
    for (const text of [JSON.stringify(f.starts), ...['runtime.json', 'events.jsonl'].map(name => readFileSync(path.join(f.session.dir, name), 'utf8'))]) {
      assert.doesNotMatch(text, /private-tool|private-denial|never-copy/);
    }
  }
  assert.equal(readFileSync(file, 'utf8'), original);
  const get = f.hc.getTerminal;
  f.hc.getTerminal = async address => {
    const terminal = await get(address);
    writeFileSync(file, JSON.stringify({ permissions: { deny } }));
    return terminal;
  };
  await assert.rejects(reconcileRole(f.session, 'builder', 2, options, f.hc), /Role policy changed during startup/);
  assert.equal(f.starts.length, 3);
  await assert.rejects(reconcileRole(f.session, 'advisor', 1, options, f.hc), /permissions changed/);
  await stopManagedRoles(f.session, f.hc, true);
  assert.equal(settings.filter(name => existsSync(name)).length, 0);
});
