import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { planTemplate, requestApproval, confirmApproval } from '../src/control/approvals.js';
import { join, delimiter } from 'node:path';
import { HcClient, execSafe, modelFingerprint, resolveExecutable, workerName } from '../src/hc.js';
import { canonicalWorkspace, writeGlobalConfig } from '../src/config.js';
import { dispatchAssignment, initSession, listRuntime, reconcileRole, recoverAssignment, stopManagedRoles } from '../src/session.js';

const scratch = mkdtempSync(join(tmpdir(), 'dsq-real-hc-'));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: scratch, USERPROFILE: scratch,
  HC_SESSION: `dsq-test-${process.pid}-${Date.now()}`, HC_SOCKET: join(scratch, 'hc.sock'),
  HERDR_SOCKET_PATH: join(scratch, 'herdr.sock'), XDG_CONFIG_HOME: join(scratch, 'config'),
  XDG_DATA_HOME: join(scratch, 'data'), XDG_STATE_HOME: join(scratch, 'state'),
  XDG_RUNTIME_DIR: join(scratch, 'runtime'), APPDATA: join(scratch, 'roaming'),
  LOCALAPPDATA: join(scratch, 'local') };
for (const key of ['HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_PARENT']) delete env[key];
for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR']) mkdirSync(env[key]!, { recursive: true, mode: 0o700 });
const client = new HcClient(env);
const addresses = new Set<string>();
let attempted = false;
after(async () => {
  for (const address of addresses) await client.killAndRemove(address).catch(() => {});
  if (attempted) await execSafe('hc', ['server', 'stop'], { env, timeout: 5000 });
  rmSync(scratch, { recursive: true, force: true });
});

test('model labels and worker names are bounded safe hashes', () => {
  for (const model of ['', 'a = "b"', 'x\n y']) assert.match(modelFingerprint(model), /^[0-9a-f]{12}$/);
  assert.notEqual(modelFingerprint(''), modelFingerprint('a'));
  for (const role of ['advisor', 'builder', 'reviewer']) {
    for (const slot of [1, 99]) {
      const name = workerName('abcdef', 'UPPER.case', role, slot);
      assert.match(name, /^[a-z0-9-]+$/);
      assert.ok(name.startsWith(role + '-') && name.endsWith('-' + slot), name);
      assert.ok(name.length <= 24, name);
    }
  }
});

test('safe Windows npm shims run Node directly and reject arbitrary batch commands', async () => {
  const script = join(scratch, 'shim.cjs'), shim = join(scratch, 'shim.cmd');
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  writeFileSync(shim, '@ECHO off\r\n"%_prog%" "%dp0%\\shim.cjs" %*\r\n');
  assert.equal(resolveExecutable(shim, env, 'win32'), shim);
  const literal = '" & echo danger | $(touch bad)';
  const result = await execSafe(shim, [literal, ''], { env, platform: 'win32' });
  assert.equal(result.ok, true, result.stderr); assert.deepEqual(JSON.parse(result.stdout), [literal, '']);
  writeFileSync(shim, '@echo off\r\necho unsafe %*\r\n');
  const unsafe = await execSafe(shim, ['ignored'], { env, platform: 'win32' });
  assert.equal(unsafe.ok, false); assert.match(unsafe.stderr, /shim|batch|unsafe|resolve/i);
  assert.equal(existsSync(join(scratch, 'bad')), false);
});

test('execSafe preserves argv and returns structured process errors', async () => {
  const value = '$HOME `literal` ; | >';
  const result = await execSafe(process.execPath, ['-e', 'console.log(process.argv[1]);process.exit(7)', value]);
  assert.equal(result.ok, false); assert.equal(result.code, 7); assert.equal(result.stdout.trim(), value);
  assert.equal((await execSafe('deltasquad-impossible-binary', [])).ok, false);
});

test('hc client enriches list rows, normalizes status and launches literal environment argv', async () => {
  const bin = join(scratch, 'stub-bin'), log = join(scratch, 'hc-argv.json');
  mkdirSync(bin);
  const code = `const fs=require('node:fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
if(a[0]==='ls')console.log(JSON.stringify([{address:'t-stub'}]));
else if(a[0]==='get')console.log(JSON.stringify({address:'t-stub',cwd:${JSON.stringify(scratch)},state:'live',status:{state:'idle'},labels:{ds_ws:'abcdef',ds_session:'unit'}}));
else if(a[0]==='run')console.log(JSON.stringify({address:'t-stub'}));`;
  writeFileSync(join(bin, 'hc.cjs'), code);
  if (process.platform === 'win32') writeFileSync(join(bin, 'hc.cmd'), '@echo off\r\n"%_prog%" "%dp0%\\hc.cjs" %*\r\n');
  else writeFileSync(join(bin, 'hc'), `#!${process.execPath}\n${code}`, { mode: 0o755 });
  const stub = new HcClient({ ...env, PATH: bin + delimiter + process.env.PATH });
  const listed = await stub.listTerminals({ ds_ws: 'abcdef' }, true);
  assert.equal(listed.length, 1); assert.equal(listed[0].status, 'idle');
  assert.equal(listed[0].labels.ds_session, 'unit');
  assert.deepEqual(await stub.listTerminals({ ds_ws: 'ffffff' }, true), []);
  const launched = await stub.runWorker({ name: 'unit-worker', cwd: scratch, labels: { ds_ws: 'abcdef' },
    argv: [process.execPath, '-e', '0'], env: { LITERAL: 'a b="c"' } });
  assert.equal(launched.address, 't-stub');
  const calls: string[][] = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const run = calls.find(args => args[0] === 'run')!;
  assert.ok(run.includes('--outlive-parent'));
  const launch = run.slice(run.indexOf('--') + 1);
  if (process.platform === 'win32') assert.equal(JSON.parse(launch[3]).LITERAL, 'a b="c"');
  else assert.equal(launch[1], 'LITERAL=a b="c"');
  await stub.killAndRemove('t-stub');
});

test('M13 real hc: isolated labels, model drift and scoped lifecycle', { timeout: 90000 }, async t => {
  if (!resolveExecutable('hc')) {
    assert.notEqual(process.env.DELTASQUAD_REQUIRE_REAL_HC, '1', 'required real hc binary is absent');
    t.skip('hc binary absent'); return;
  }
  attempted = true;
  const coldIdentity = await client.coreIdentity();
  assert.equal(typeof coldIdentity.id, 'string');
  assert.ok(coldIdentity.id.length > 0);
  assert.ok(Number.isSafeInteger(coldIdentity.pid) && coldIdentity.pid > 0);
  const model = JSON.stringify(process.execPath) + ' -e "setInterval(()=>{},1000)"';
  const roles = { advisor: { cli: 'custom', model }, builder: { cli: 'custom', model }, reviewer: { cli: 'custom', model } };
  writeGlobalConfig({ version: 1, roles }, env);
  const session = initSession(scratch, 'isolated', {}, env);
  const options = { dsqCommand: 'dsq', env };
  const advisor = await reconcileRole(session, 'advisor', 1, options, client); addresses.add(advisor.address);
  const first = await reconcileRole(session, 'builder', 1, options, client); addresses.add(first.address);
  assert.deepEqual(await client.coreIdentity(), coldIdentity, 'creating the first holder preserves core identity');
  assert.equal(first.state, 'live'); assert.equal(Object.keys(first.labels).length, 8);
  assert.equal(first.labels.ds_model, modelFingerprint(model));
  const listed = await client.listTerminals({ ds_ws: session.ws6, ds_session: session.sessionId }, true);
  assert.equal(listed.length, 2); assert.ok(listed.some(terminal => terminal.address === first.address));
  assert.equal((await reconcileRole(session, 'builder', 1, options, client)).address, first.address);
  const worker = join(scratch, 'respond.cjs');
  writeFileSync(worker, `require('node:readline').createInterface({ input: process.stdin, terminal: false }).on('line', text => {
    const { assignment_id, role, slot } = JSON.parse(text);
    const receipt = JSON.stringify({ assignment_id, role, slot, status: 'completed' });
    setTimeout(() => console.log('• DSQ_RESULT ' + receipt.replace('-', '-\\n  ')), 1200);
  });`);
  const changedModel = JSON.stringify(process.execPath) + ' ' + JSON.stringify(worker);
  const cwd = join(scratch, 'alternate');
  mkdirSync(cwd);
  const drifted = await reconcileRole(session, 'builder', 1, { ...options, model: changedModel, cwd }, client);
  addresses.delete(first.address); addresses.add(drifted.address);
  assert.notEqual(drifted.address, first.address); assert.equal(drifted.labels.ds_model, modelFingerprint(changedModel));
  assert.equal(canonicalWorkspace((await client.getTerminal(drifted.address)).cwd), canonicalWorkspace(cwd));
  const plan = planTemplate(session);
  plan.workspace = canonicalWorkspace(cwd);
  plan.roles.builder.model = changedModel;
  plan.files = ['change.ts'];
  plan.checks = [{ id: 'fixture', command: 'node --version' }];
  writeFileSync(join(session.dir, '01-requirements.md'), 'Dispatch to the alternate worktree.');
  writeFileSync(join(session.dir, '02-design.md'), 'Reuse the Builder running in the approved directory.');
  writeFileSync(join(session.dir, 'plan.json'), JSON.stringify(plan));
  for (const gate of [1, 2] as const) confirmApproval(session, requestApproval(session, gate).id);
  writeFileSync(join(session.dir, 'handoffs/b1.md'), 'assignment_id: ' + randomUUID() + '\nrole: builder\nslot: 1\nfiles: ["change.ts"]\n');
  const assignment = await dispatchAssignment(session, 'builder', 1, { ...options, noWait: true }, client);
  assert.equal(assignment.provider!.address, drifted.address);
  assert.deepEqual(assignment.scope, [join(plan.workspace, 'change.ts')]);
  assert.equal(assignment.state, 'intent');
  const recovered = await recoverAssignment(session, assignment.id, client, 10000);
  assert.equal(recovered.state, 'completed', await client.readOutput(drifted.address));
  const other = initSession(scratch, 'other', {}, env);
  const otherAdvisor = await reconcileRole(other, 'advisor', 1, options, client); addresses.add(otherAdvisor.address);
  const unrelated = await reconcileRole(other, 'builder', 1, options, client); addresses.add(unrelated.address);
  assert.equal(await stopManagedRoles(session, client), 1); addresses.delete(drifted.address);
  assert.equal((await client.getTerminal(unrelated.address)).state, 'live');
  assert.equal((await client.getTerminal(advisor.address)).state, 'live');
  assert.equal(await stopManagedRoles(session, client, true), 1); addresses.delete(advisor.address);
  assert.deepEqual(await client.listTerminals({ ds_ws: session.ws6, ds_session: session.sessionId }, true), []);
  assert.equal(await stopManagedRoles(other, client, true), 2); addresses.delete(unrelated.address); addresses.delete(otherAdvisor.address);
});

test('M13 real hc: same-core restart repairs stale providers and preserves a live Advisor', { timeout: 90000 }, async t => {
  if (!resolveExecutable('hc')) {
    assert.notEqual(process.env.DELTASQUAD_REQUIRE_REAL_HC, '1', 'required real hc binary is absent');
    t.skip('hc binary absent'); return;
  }
  attempted = true;
  const model = JSON.stringify(process.execPath) + ' -e "setInterval(()=>{},1000)"';
  const roles = { advisor: { cli: 'custom', model }, builder: { cli: 'custom', model }, reviewer: { cli: 'custom', model } };
  writeGlobalConfig({ version: 1, roles }, env);
  const session = initSession(scratch, 'restart-recovery', {}, env);
  const options = { dsqCommand: 'dsq', env };
  const advisor = await reconcileRole(session, 'advisor', 1, options, client); addresses.add(advisor.address);
  const first = await reconcileRole(session, 'builder', 1, options, client); addresses.add(first.address);
  const before = await client.coreIdentity();
  await client.killAndRemove(first.address); addresses.delete(first.address);
  const restarted = await execSafe('hc', ['server', 'restart', '--json'], { env, timeout: 30000 });
  assert.equal(restarted.ok, true, restarted.stderr);
  const live = await client.coreIdentity();
  assert.equal(live.id, before.id); assert.notEqual(live.pid, before.pid);
  assert.equal((await reconcileRole(session, 'advisor', 1, options, client)).address, advisor.address);
  const recovered = await reconcileRole(session, 'builder', 1, options, client); addresses.add(recovered.address);
  assert.notEqual(recovered.address, first.address);
  const runtime = await listRuntime(session, client);
  assert.equal(runtime?.coreId, live.id); assert.equal(runtime?.corePid, live.pid);
  assert.equal(runtime?.providers['builder/1'].address, recovered.address);
  assert.match(readFileSync(join(session.dir, 'events.jsonl'), 'utf8'), /"type":"core_restarted"/);
  assert.equal(await stopManagedRoles(session, client, true), 2);
  addresses.delete(advisor.address); addresses.delete(recovered.address);
});

function externalHcFixture(code: string) {
  const root = mkdtempSync(join(scratch, 'external-hc-')), bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'hc.cjs'), code);
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}\n${code}`, { mode: 0o755 });
  writeFileSync(join(bin, 'hc.cmd'), '@echo off\r\n"%_prog%" "%dp0%\\hc.cjs" %*\r\n');
  return { root, env: { ...env, PATH: bin + delimiter + process.env.PATH } };
}

test('A2 Windows PATH prefers a safe npm cmd over its paired POSIX shell shim', async () => {
  const root = mkdtempSync(join(scratch, 'paired-shim-'));
  writeFileSync(join(root, 'safe'), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
  writeFileSync(join(root, 'safe.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  const cmd = join(root, 'safe.cmd');
  writeFileSync(cmd, '@echo off\r\n"%_prog%" "%dp0%\\safe.cjs" %*\r\n');
  const windowsEnv = { ...env, PATH: root, PATHEXT: '.EXE;.CMD;.BAT;.COM' };
  assert.equal(resolveExecutable('safe', windowsEnv, 'win32'), cmd);
  const literal = 'literal & "$HOME"';
  const result = await execSafe('safe', [literal, ''], { env: windowsEnv, platform: 'win32' });
  assert.equal(result.ok, true, result.stderr); assert.deepEqual(JSON.parse(result.stdout), [literal, '']);
  const earlier = mkdtempSync(join(scratch, 'bare-only-'));
  writeFileSync(join(earlier, 'safe'), '#!/bin/sh\nexit 92\n', { mode: 0o755 });
  assert.equal(resolveExecutable('safe', { ...windowsEnv, PATH: earlier + ';' + root }, 'win32'), cmd);
  assert.equal(resolveExecutable('safe', { ...windowsEnv, PATH: earlier }, 'win32'), undefined);
  assert.equal(resolveExecutable('safe', { ...env, PATH: earlier }, 'linux'), join(earlier, 'safe'));
});

test('A7 kill and removal distinguish expected lifecycle errors from actionable failures', async t => {
  const fixture = externalHcFixture(`const command=process.argv[2];const prefix=command.toUpperCase();
const code=Number(process.env['DSQ_'+prefix+'_CODE']||0),kind=process.env['DSQ_'+prefix+'_KIND'];
if(code){console[process.env.DSQ_STDOUT?'log':'error'](JSON.stringify({error:{kind,message:command+' diagnostic'}}));if(process.env.DSQ_CONFLICT)console.error(JSON.stringify({error:{kind:'permission_denied',message:'conflicting diagnostic'}}));}process.exit(code);`);
  for (const scenario of [
    { name: 'unexpected kill', kill: [7, 'permission_denied'], rm: [0, ''], fails: /kill.*7.*permission_denied/ },
    { name: 'unexpected removal', kill: [0, ''], rm: [7, 'unavailable'], fails: /rm.*7.*unavailable/ },
    { name: 'both errors preserved', kill: [7, 'permission_denied'], rm: [8, 'unavailable'], fails: /kill.*permission_denied[\s\S]*rm.*unavailable/ },
    { name: 'already absent', kill: [3, 'not_found'], rm: [3, 'not_found'] },
    { name: 'already finished', kill: [11, 'finished'], rm: [0, ''] },
    { name: 'kill exit 3 with unrelated error', kill: [3, 'permission_denied'], rm: [0, ''], fails: /kill.*3.*permission_denied/ },
    { name: 'rm exit 3 with unrelated error', kill: [0, ''], rm: [3, 'permission_denied'], fails: /rm.*3.*permission_denied/ },
    { name: 'not_found with wrong exit', kill: [0, ''], rm: [7, 'not_found'], fails: /rm.*7.*not_found/ },
    { name: 'finished with wrong exit', kill: [7, 'finished'], rm: [0, ''], fails: /kill.*7.*finished/ },
    { name: 'stdout already absent', kill: [3, 'not_found'], rm: [3, 'not_found'], stdout: '1' },
    { name: 'stdout already finished', kill: [11, 'finished'], rm: [0, ''], stdout: '1' },
    { name: 'stdout unexpected kill preserved', kill: [7, 'permission_denied'], rm: [0, ''], stdout: '1', fails: /kill.*7[\s\S]*permission_denied/ },
    { name: 'stdout unexpected removal preserved', kill: [0, ''], rm: [7, 'unavailable'], stdout: '1', fails: /rm.*7[\s\S]*unavailable/ },
    { name: 'conflicting structured streams fail closed with both diagnostics', kill: [3, 'not_found'], rm: [0, ''], stdout: '1', conflict: '1', fails: /permission_denied[\s\S]*not_found/ }
  ]) await t.test(scenario.name, async () => {
    const client = new HcClient({ ...fixture.env, DSQ_KILL_CODE: String(scenario.kill[0]), DSQ_KILL_KIND: String(scenario.kill[1]),
      DSQ_RM_CODE: String(scenario.rm[0]), DSQ_RM_KIND: String(scenario.rm[1]), DSQ_STDOUT: scenario.stdout, DSQ_CONFLICT: scenario.conflict });
    if (scenario.fails) await assert.rejects(client.killAndRemove('t-owned'), scenario.fails);
    else await client.killAndRemove('t-owned');
  });
});

test('M9 external hc process integrates production client and worker reconciliation', async () => {
  const fixture = externalHcFixture(`const fs=require('node:fs'),path=require('node:path');
const file=path.join(__dirname,'state.json'),args=process.argv.slice(2),command=args[0];
const state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{serial:0,terminals:[],calls:[]};state.calls.push(args);
const output=value=>console.log(JSON.stringify(value)),fail=()=>{console.error(JSON.stringify({error:{kind:'not_found',message:'terminal absent'}}));process.exitCode=3};
if(command==='ls'){const filters=[];args.forEach((a,i)=>{if(a==='--label')filters.push(args[i+1].split('='))});output(state.terminals.filter(t=>filters.every(([k,v])=>t.labels[k]===v)).map(t=>({address:t.address})))}
else if(command==='server')output({core:{id:'external-core'},pid:42})
else if(command==='get'){const t=state.terminals.find(t=>t.address===args[args.length-1]);t?output(t):fail()}
else if(command==='run'){const labels={};args.slice(0,args.indexOf('--')).forEach((a,i)=>{if(a==='--label'){const pair=args[i+1],j=pair.indexOf('=');labels[pair.slice(0,j)]=pair.slice(j+1)}});const t={address:'t'+(++state.serial),state:'live',status:{state:'idle'},cwd:args[args.indexOf('--cwd')+1],labels,argv:args.slice(args.indexOf('--')+1)};state.terminals.push(t);output({address:t.address})}
else if(command==='kill'){const t=state.terminals.find(t=>t.address===args[1]);if(t)t.state='finished';else fail()}
else if(command==='rm'){const i=state.terminals.findIndex(t=>t.address===args[1]);if(i<0)fail();else state.terminals.splice(i,1)}
fs.writeFileSync(file,JSON.stringify(state));`);
  const workspace = join(fixture.root, 'project'), moved = join(fixture.root, 'moved'), foreign = join(fixture.root, 'foreign');
  for (const dir of [workspace, moved, foreign]) mkdirSync(dir);
  const model = JSON.stringify(process.execPath) + ' -e "0"';
  const roles = { advisor: { cli: 'custom', model }, builder: { cli: 'custom', model }, reviewer: { cli: 'custom', model } };
  writeGlobalConfig({ version: 1, roles }, fixture.env);
  const session = initSession(workspace, 'integration', {}, fixture.env), client = new HcClient(fixture.env);
  const options = { dsqCommand: 'dsq', env: fixture.env };
  const advisor = await reconcileRole(session, 'advisor', 1, options, client);
  const first = await reconcileRole(session, 'builder', 1, options, client);
  assert.equal(Object.keys(first.labels).length, 8); assert.equal(first.labels.ds_model, modelFingerprint(model));
  assert.equal((await reconcileRole(session, 'builder', 1, options, client)).address, first.address);
  const second = await reconcileRole(session, 'builder', 1, { ...options, model: model + ' --literal' }, client);
  assert.notEqual(second.address, first.address);
  const third = await reconcileRole(session, 'builder', 1, { ...options, cwd: moved }, client);
  assert.notEqual(third.address, second.address); assert.equal(canonicalWorkspace(third.cwd), canonicalWorkspace(moved));
  const otherSession = initSession(workspace, 'unrelated', {}, fixture.env), otherWorkspace = initSession(foreign, 'integration', {}, fixture.env);
  await reconcileRole(otherSession, 'advisor', 1, options, client);
  await reconcileRole(otherWorkspace, 'advisor', 1, options, client);
  const a = await reconcileRole(otherSession, 'builder', 1, options, client), b = await reconcileRole(otherWorkspace, 'builder', 1, options, client);
  assert.equal(await stopManagedRoles(session, client), 1);
  assert.equal((await client.getTerminal(advisor.address)).state, 'live');
  assert.equal((await client.getTerminal(a.address)).state, 'live'); assert.equal((await client.getTerminal(b.address)).state, 'live');
  const state = JSON.parse(readFileSync(join(fixture.root, 'bin', 'state.json'), 'utf8'));
  assert.equal(state.calls.filter((args: string[]) => args[0] === 'run').length, 8);
  assert.equal(state.calls.filter((args: string[]) => args[0] === 'kill').length, 3);
  assert.match(readFileSync(join(session.dir, 'events.jsonl'), 'utf8'), /"type":"provider_stop"/);
  assert.equal(await stopManagedRoles(session, client, true), 1);
  assert.equal(await stopManagedRoles(otherSession, client, true), 2); assert.equal(await stopManagedRoles(otherWorkspace, client, true), 2);
});

test('A7 list tolerates only structured not_found with its documented exit code', async t => {
  const fixture = externalHcFixture(`const command=process.argv[2];
if(command==='ls')console.log(JSON.stringify([{address:'t-departed'}]));
else if(command==='get'){const code=Number(process.env.DSQ_GET_CODE);if(process.env.DSQ_RAW)console.error('not_found diagnostic');else console[process.env.DSQ_STDOUT?'log':'error'](JSON.stringify({error:{kind:process.env.DSQ_GET_KIND,message:'not_found diagnostic context'}}));process.exit(code);}`);
  for (const scenario of [
    { name: 'recognized disappearance', code: 3, kind: 'not_found' },
    { name: 'unavailable diagnostic mentions not_found', code: 7, kind: 'unavailable', fails: /get failed \(7\).*unavailable/ },
    { name: 'unrelated error with not_found text', code: 3, kind: 'permission_denied', fails: /get failed \(3\).*permission_denied/ },
    { name: 'not_found kind with mismatched exit', code: 7, kind: 'not_found', fails: /get failed \(7\).*not_found/ },
    { name: 'unstructured not_found text', code: 3, kind: '', raw: '1', fails: /get failed \(3\).*not_found/ },
    { name: 'stdout recognized disappearance', code: 3, kind: 'not_found', stdout: '1' },
    { name: 'stdout actionable get error', code: 7, kind: 'unavailable', stdout: '1', fails: /get failed \(7\)[\s\S]*unavailable/ }
  ]) await t.test(scenario.name, async () => {
    const client = new HcClient({ ...fixture.env, DSQ_GET_CODE: String(scenario.code), DSQ_GET_KIND: scenario.kind, DSQ_RAW: scenario.raw, DSQ_STDOUT: scenario.stdout });
    if (scenario.fails) await assert.rejects(client.listTerminals({}, true), scenario.fails);
    else assert.deepEqual(await client.listTerminals({}, true), []);
  });
});
