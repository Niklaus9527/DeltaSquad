import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveExecutable, resolveCommand, execSafe, binaryCheck } from '../src/shared/process.js';
import { HcClient } from '../src/adapters/host/herdr/client.js';
import { isTerminalNotFound } from '../src/adapters/host/herdr/protocol.js';
import { canMoveFrontend, createView, detectFrontend, getView, renameView, closeView, runViewer, startViewerReporting } from '../src/adapters/host/herdr/views.js';
import { initSession, claimSessionWriter, releaseSessionWriter, isSessionWriter } from '../src/session.js';
import { writeGlobalConfig } from '../src/config.js';
import { differentGrid, observeGrid, workerFrame } from '../src/session/worker-screen.js';

test('observer reflows the current screen for mismatched grids and drops stale rows', () => {
  const worker = { address: 't7', labels: {}, state: 'live', cwd: '/', cols: 200, rows: 120 };
  assert.ok(differentGrid(worker, 267, 69));
  assert.ok(differentGrid(worker, 200, 69));
  assert.ok(differentGrid(worker, 190, 120));
  assert.equal(differentGrid(worker, 200, 120), false);
  const status = '处理构建任务';
  const text = Array.from({ length: 119 }, (_, i) => 'row ' + i).join('\n') + '\n' + status;
  const frame = workerFrame(text, 267, 69);
  assert.equal(frame.split('\r\n').length, 69);
  assert.ok(frame.startsWith('\x1b[H\x1b[2Jrow 51\r\n'));
  assert.ok(frame.endsWith('\r\n' + status));
  assert.equal(frame.split(status).length, 2);
  assert.equal(workerFrame(status, 7, 3), '\x1b[H\x1b[2J处理构\r\n建任务');
  assert.equal(workerFrame('处理中', 2, 3), '\x1b[H\x1b[2J处\r\n理\r\n中');
  assert.equal(workerFrame('1️⃣2️⃣3️⃣中', 7, 3), '\x1b[H\x1b[2J1️⃣2️⃣3️⃣\r\n中');
});

test('observer preserves grapheme boundaries and never replays terminal controls', () => {
  const prefix = '\x1b[H\x1b[2J';
  assert.equal(workerFrame('abc👩‍💻e\u0301文', 5, 3), prefix + 'abc\r\n👩‍💻e\u0301\r\n文');
  const frame = workerFrame('x\x1b]52;c;data\x07\x9b2J\r\u202e\nok', 100, 3).slice(prefix.length);
  assert.doesNotMatch(frame, /[\x1b\x07\x9b\u202e]/);
  assert.ok(frame.endsWith('\r\nok'));
});

const root = mkdtempSync(path.join(tmpdir(), 'dsq-ui-unit-'));
after(() => rmSync(root, { recursive: true, force: true }));
function fixture() {
  const dir = mkdtempSync(path.join(root, 'case-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const stateFile = path.join(dir, 'state.json');
  const initial = { calls: [] as string[][], foregroundPid: 101, viewerArgv: [] as string[], closed: false };
  writeFileSync(stateFile, JSON.stringify(initial));
  const code = `const fs=require('node:fs');const args=process.argv.slice(2),tool=process.env.DSQ_TOOL;
const file=${JSON.stringify(stateFile)},state=JSON.parse(fs.readFileSync(file,'utf8'));state.calls.push([tool,...args]);
const output=x=>console.log(JSON.stringify(x));
const tab=()=>({id:'tab-own',space:'space-own',terminals:[{terminal:'t-view',pane:'pane-own'}]});
if(tool==='hc'){
if(args[0]==='server')output(state.coreStatus||{core:{id:'core-own'},pid:42});
else if(args[0]==='run')output({address:'t-view'});
else if(args[0]==='get'&&state.unavailable>0){state.unavailable--;console.error(JSON.stringify({error:{kind:'unavailable'}}));process.exitCode=7;}
else if(args[0]==='get'&&state.starting){state.starting=false;output({address:'t-view',pid:state.shellPid,state:'live',labels:{}});}
else if(state.hang===args[0])setInterval(()=>{},1000);
else if(args[0]==='get')output({address:'t-view',cwd:${JSON.stringify(dir)},state:'live',cols:state.cols,rows:state.rows,created_ms:1,argv:['/bin/zsh','-lic','wrapper',...state.viewerArgv],foreground:{pid:state.foregroundPid,argv:state.viewerArgv},labels:{ds_instance:'own'}});
else if(args[0]==='read')console.log('DSQ_RESULT exact-output');
else if(args[0]==='attach'){if(state.resizeOnAttach)state.cols=90;setInterval(()=>{},1000);}
else output({ok:true});
}else if(tool==='herdr-app'){
if(args[0]==='ls')output({spaces:[{id:'space-own',tabs:state.closed?[]:[tab()]}]});
else if(args[1]==='tab.new'){const input=JSON.parse(args[2]);state.viewerArgv=input.argv;output({space:'space-own',tab:'tab-own',terminal:'t-view'});}
else if(args[1]==='pane.close'){state.closed=true;output({ok:true});}
else output({ok:true});
}else if(tool==='herdr'){
const a=args[0]==='--session'?args.slice(2):args;
if(a[1]===state.tuiErrorAt){
console.error(state.tuiRaw||JSON.stringify({id:state.tuiResponseId||('cli:pane:'+a[1].replace('-','_')),error:{code:state.tuiCode,message:'pane_not_found diagnostic context'}}));
if(state.tuiConflict)output({id:'cli:pane:get',error:{code:'permission_denied'}});
process.exitCode=state.tuiExit||1;
}else if(a[0]==='workspace'&&a[1]==='list')output({result:{workspaces:state.workspaces}});
else if(a[1]==='list')output({result:{panes:state.panes}});
else if(a[1]==='process-info'&&state.panes)output({result:{process_info:{pane_id:a[3],
  foreground_processes:[{pid:state.panes.find(p=>p.pane_id===a[3])?.pid}]}}});
else if(a[0]==='tab'&&a[1]==='create')output({result:{root_pane:{pane_id:'pane-own',workspace_id:'workspace-own',tab_id:'tab-own',terminal_id:'term-own'}}});
else if(a[1]==='report-agent'){state.agent=a[a.indexOf('--agent')+1];output({ok:true});}
else if(a[1]==='report-metadata'){state.display=a[a.indexOf('--display-agent')+1];output({ok:true});}
else if(a[1]==='release-agent'){delete state.agent;output({ok:true});}
else if(a[0]==='pane'&&a[1]==='get')output({result:{pane:{pane_id:'pane-own',workspace_id:'workspace-own',tab_id:'tab-own',
  agent:state.agent,display_agent:state.display,terminal_id:state.tuiForeign?'term-other':'term-own'}}});
else if(a[0]==='pane'&&a[1]==='process-info')output({result:{process_info:{shell_pid:12,
  foreground_processes:[{pid:12,name:'sh'},{pid:state.foregroundPid,argv:state.viewerArgv}]}}});
else output({ok:true});
}
// The parent polls this file while the attach subprocess is running.
const pending=file+'.'+process.pid+'.tmp';
fs.writeFileSync(pending,JSON.stringify(state));
fs.renameSync(pending,file);`;
  for (const tool of ['hc', 'herdr-app', 'herdr']) {
    const script = path.join(bin, `${tool}.cjs`);
    writeFileSync(script, `process.env.DSQ_TOOL=${JSON.stringify(tool)};\n${code}`);
    writeFileSync(path.join(bin, tool), `#!${process.execPath}\nrequire(${JSON.stringify(script)});`, { mode: 0o755 });
    writeFileSync(path.join(bin, `${tool}.cmd`), `@echo off\r\n"%_prog%" "%dp0%\\${tool}.cjs" %*\r\n`);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, HERDR_APP_HOME: path.join(dir, 'app'),
    PATH: bin + path.delimiter + process.env.PATH, HC_TERMINAL_ID: 't-view' };
  delete env.HERDR_ENV;
  return { env, stateFile, read: () => JSON.parse(readFileSync(stateFile, 'utf8')) };
}

test('observer leaves native attach when only the provider grid changes at the same status', async () => {
  const f = fixture();
  const viewport = Object.assign(new EventEmitter(), { columns: 200, rows: 120 });
  writeFileSync(f.stateFile, JSON.stringify({ ...f.read(), cols: 200, rows: 120, resizeOnAttach: true }));
  const context = { kind: 'tui' as const, endpoint: path.join(path.dirname(f.stateFile), 'private.sock'), container: 'workspace-own', caller: 'pane-own' };
  const target = { address: 't-view', instance: 'own', core: 'core-own/pid-42' };
  const previousPath = process.env.PATH;
  process.env.PATH = f.env.PATH;
  try {
    const code = await startViewerReporting(target, context, async (controller, attach) => {
      const provider = await new HcClient().getTerminal(target.address);
      const stop = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
      assert.equal(await observeGrid(provider, stop, attach, viewport), 'reflow');
      assert.equal(viewport.listenerCount('resize'), 0);
      return 0;
    });
    assert.equal(code, 0);
    assert.deepEqual(f.read().calls.filter((a: string[]) => a[1] === 'attach'), [['hc', 'attach', '--observe', target.address]]);
  } finally { process.env.PATH = previousPath; }
});

test('screen read and identity checks release a blocked child on detach', async () => {
  const f = fixture(), hc = new HcClient(f.env);
  for (const hang of ['read', 'get']) {
    writeFileSync(f.stateFile, JSON.stringify({ ...f.read(), hang }));
    const detach = new AbortController();
    const child = hang === 'read' ? hc.readScreen('t-view', detach.signal) : hc.getTerminal('t-view', detach.signal);
    const stopped = assert.rejects(child, /ABORT_ERR/);
    const deadline = Date.now() + 2500;
    try {
      while (!f.read().calls.some((a: string[]) => a[1] === hang)) {
        assert.ok(Date.now() < deadline, 'Blocked child did not start');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally { detach.abort(); }
    await stopped;
  }
});

test('expired TUI caller requires a unique foreground PID in the same Herdr session', async () => {
  const f = fixture();
  delete f.env.HC_TERMINAL_ID;
  const env = { ...f.env, HERDR_ENV: '1', HERDR_SOCKET_PATH: 'private.sock', HERDR_SESSION: 'private',
    HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1' };
  const setup = (pids: number[], tuiCode = 'pane_not_found') => writeFileSync(f.stateFile, JSON.stringify({
    calls: [], tuiErrorAt: 'get', tuiCode, panes: pids.map((pid, i) => ({
      pane_id: 'w' + (i + 2) + ':p1', workspace_id: 'w' + (i + 2), focused: !i, pid
    }))
  }));
  setup([process.ppid, process.pid]);
  assert.deepEqual(await detectFrontend(env), { kind: 'tui', endpoint: 'private.sock', session: 'private',
    caller: 'w3:p1', container: 'w3' });
  for (const call of f.read().calls) assert.deepEqual(call.slice(0, 4), ['herdr', '--session', 'private', 'pane']);
  setup([process.ppid]);
  await assert.rejects(detectFrontend(env), /dsq resume/);
  setup([process.pid, process.pid]);
  await assert.rejects(detectFrontend(env), /Ambiguous/);
  setup([process.pid], 'permission_denied');
  await assert.rejects(detectFrontend(env), /permission_denied/);
  assert.equal(f.read().calls.length, 1);
});

test('switching frontends verifies foreground ownership even when both old IDs still resolve', async () => {
  const f = fixture();
  const env = { ...f.env, HERDR_ENV: '1', HERDR_SOCKET_PATH: 'private.sock',
    HERDR_PANE_ID: 'pane-own', HERDR_WORKSPACE_ID: 'workspace-own' };
  const panes = [{ pane_id: 'pane-own', workspace_id: 'workspace-own', pid: process.pid }];
  const setup = (foregroundPid: number, closed = false) =>
    writeFileSync(f.stateFile, JSON.stringify({ calls: [], viewerArgv: [], foregroundPid, closed, panes }));
  setup(process.pid);
  assert.equal((await detectFrontend(env))?.kind, 'gui');
  assert.ok(!f.read().calls.some(([tool]: string[]) => tool === 'herdr'));
  assert.equal((await detectFrontend({ ...env, HERDR_SOCKET_PATH: undefined }))?.kind, 'gui');
  setup(process.pid);
  writeFileSync(f.stateFile, JSON.stringify({ ...f.read(), starting: true, shellPid: process.ppid }));
  assert.equal((await detectFrontend(env))?.kind, 'gui');
  assert.equal(f.read().calls.filter(([tool]: string[]) => tool === 'hc').length, 2);
  setup(process.ppid);
  assert.equal((await detectFrontend(env))?.kind, 'tui');
  setup(process.ppid, true);
  assert.equal((await detectFrontend(env))?.kind, 'tui');
  panes[0].pid = process.ppid;
  setup(process.ppid);
  await assert.rejects(detectFrontend(env), /dsq resume/);
  panes.push({ pane_id: 'new-pane', workspace_id: 'new-workspace', pid: process.pid });
  setup(process.ppid);
  assert.equal((await detectFrontend(env))?.caller, 'new-pane');
});

test('returning to TUI requires a vanished old workspace and a verified new caller', async () => {
  const f = fixture();
  const context = { kind: 'tui' as const, endpoint: 'private.sock', caller: 'pane-own', container: 'workspace-own' };
  const probe = (ids: unknown[], pid = process.pid) => {
    writeFileSync(f.stateFile, JSON.stringify({ calls: [], panes: [{ pane_id: context.caller, pid }],
      workspaces: ids.map(workspace_id => ({ workspace_id })) }));
    return canMoveFrontend(context, 'old', f.env);
  };
  for (const ids of [[], ['old', context.container], [context.container, null], [context.container, context.container]]) {
    assert.equal(await probe(ids), false);
  }
  assert.equal(await probe([context.container], process.ppid), false);
  assert.equal(await probe([context.container]), true);
});

test('runtime core methods use literal argv and explicit role parent ownership', async () => {
  const f = fixture();
  const hc = new HcClient(f.env);
  assert.deepEqual(await hc.coreIdentity(), { id: 'core-own', pid: 42 });
  const input = { name: 'advisor-own', cwd: root, argv: [process.execPath, '-e', '0'], labels: { ds_instance: 'own' }, env: {} };
  await hc.runRole(input);
  await hc.runRole(input, 't-advisor');
  const message = 'literal $(touch bad) ; "quoted"';
  assert.equal((await hc.sendAssignment('t-view', message)).ok, true);
  assert.match(await hc.readOutput('t-view'), /exact-output/);
  const calls: string[][] = f.read().calls;
  assert.ok(calls.some(args => args[1] === 'run' && args.includes('--no-parent') && !args.includes('--no-notify')));
  const worker = calls.find(args => args[1] === 'run' && args.includes('--parent'));
  assert.ok(worker);
  assert.equal(worker[worker.indexOf('--parent') + 1], 't-advisor');
  assert.ok(worker.slice(0, worker.indexOf('--')).includes('--no-notify'));
  assert.deepEqual(calls.find(args => args[1] === 'send'), ['hc', 'send', '--json', 't-view', message]);
});

test('receipt wakeups have an independent timeout and never type into the terminal', async () => {
  const f = fixture();
  const hc = new HcClient({ ...f.env, DELTASQUAD_DISPATCH_TIMEOUT_MS: '123456' });
  await hc.sendAssignment('t-view', 'configured');
  await hc.waitForOutput('t-view', 2900);
  await hc.waitForOutput('t-view', 1000);
  assert.deepEqual(f.read().calls, [
    ['hc', 'send', '--json', 't-view', 'configured'],
    ['hc', 'wait', '--json', '--output', 'DSQ_RESULT', '--timeout', '2', 't-view'],
    ['hc', 'wait', '--json', '--output', 'DSQ_RESULT', '--timeout', '1', 't-view'],
  ]);
});

test('core identity rejects malformed status responses', async () => {
  const f = fixture();
  for (const coreStatus of [{}, { core: { id: 42 }, pid: 1 }, { core: { id: 'own' }, pid: 0 },
    { core: { id: 'own' }, pid: 1.5 }, { core: { id: '' }, pid: 1 }]) {
    writeFileSync(f.stateFile, JSON.stringify({ ...f.read(), coreStatus }));
    await assert.rejects(new HcClient(f.env).coreIdentity(), /identity is unavailable/);
  }
});

test('binary checking uses its explicit PATH', async () => {
  const f = fixture();
  assert.equal((await binaryCheck('hc', f.env)).path, resolveExecutable('hc', f.env));
  assert.equal((await binaryCheck('hc', { PATH: '' })).ok, false);
});

test('terminal absence requires a structured not_found result with the exact exit code', () => {
  const result = { ok: false, code: 3, stdout: '', stderr: JSON.stringify({ error: { kind: 'not_found' } }) };
  assert.equal(isTerminalNotFound(Object.assign(new Error('missing'), { result })), true);
  assert.equal(isTerminalNotFound({ result }), true, 'AgentHost boundaries are structural');
  for (const error of [undefined, null, 'not_found', new Error('not_found'), {}, { result: null },
    { result: { ...result, code: 1 } }, { result: { ...result, stderr: 'not_found' } },
    { result: { ...result, stdout: JSON.stringify({ error: { kind: 'permission_denied' } }) } },
    { result: { ...result, stdout: 42 } }]) {
    assert.equal(isTerminalNotFound(error), false);
  }
});

test('GUI view targets caller space, accepts its native shell wrapper, and validates current foreground ownership', async () => {
  const f = fixture();
  const context = await detectFrontend(f.env);
  assert.equal(context?.container, 'space-own');
  const argv = [process.execPath, path.join(root, 'cli.js'), '_view', 'opaque-binding'];
  const view = await createView(context!, { label: 'β Builder 1 · login @ api', argv, marker: 'own-view' }, f.env);
  assert.equal(await getView(view, f.env), true);
  await renameView(view, 'β Builder 1 · login @ work/api', f.env);
  const state = f.read();
  state.foregroundPid = 999;
  writeFileSync(f.stateFile, JSON.stringify(state));
  assert.equal(await getView(view, f.env), false);
  await assert.rejects(closeView(view, f.env), /ownership changed/);
  assert.equal(f.read().closed, false);
  state.foregroundPid = view.processId;
  writeFileSync(f.stateFile, JSON.stringify(state));
  await closeView(view, f.env);
  assert.equal(f.read().closed, true);
  const calls: string[][] = f.read().calls;
  const created = JSON.parse(calls.find(args => args[2] === 'tab.new')![3]);
  assert.equal(created.focus, false);
  assert.equal(created.space, 'space-own');
  assert.deepEqual(created.argv, argv);
  assert.equal(calls.filter(args => args[1] === 'run').length, 0);
});

test('plain environments do not query or attach a focused GUI session', async () => {
  const f = fixture();
  delete (f.env as NodeJS.ProcessEnv).HC_TERMINAL_ID;
  assert.equal(await detectFrontend(f.env), undefined);
  assert.deepEqual(f.read().calls, []);
});

test('Windows JS shims use PATH-selected Node and reject unsupported wrappers', () => {
  const f = fixture();
  const shim = path.join(path.dirname(f.stateFile), 'chosen.cmd');
  const script = path.join(path.dirname(f.stateFile), 'chosen.cjs');
  writeFileSync(script, 'console.log(process.versions.node)');
  writeFileSync(shim, '@echo off\r\n"%_prog%" "%dp0%\\chosen.cjs" %*\r\n');
  const runtime = path.join(path.dirname(f.stateFile), 'node.exe');
  writeFileSync(runtime, 'selected-runtime');
  const env = { ...f.env, PATH: path.dirname(runtime), PATHEXT: '.EXE;.CMD;.BAT' };
  const command = resolveCommand(shim, ['literal & unchanged'], { env, platform: 'win32' });
  assert.equal(command.bin, runtime);
  assert.deepEqual(command.args, [script, 'literal & unchanged']);
  writeFileSync(shim, '@echo off\r\necho unsafe %*\r\n');
  assert.throws(() => resolveCommand(shim, [], { env, platform: 'win32' }), /unsupported batch shim/);
});

test('aborting a view detaches its own attach subprocess', async () => {
  const f = fixture();
  const signal = new AbortController();
  const attached = new HcClient(f.env).attach('t-view', true, signal.signal);
  const deadline = Date.now() + 5000;
  try {
    while (!f.read().calls.some((args: string[]) => args[1] === 'attach') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    signal.abort();
    assert.equal(await attached, 0);
  } finally { signal.abort(); }
  const calls: string[][] = f.read().calls;
  assert.ok(calls.some(args => args[1] === 'attach' && args.includes('--observe')));
  assert.equal(calls.filter(args => ['kill', 'rm', 'server'].includes(args[1])).length, 0);
});

test('viewer accepts a restarted PID and checks core identity once during healthy polling', { timeout: 20000 }, async () => {
  const f = fixture();
  const previousPath = process.env.PATH;
  const signal = new AbortController();
  process.env.PATH = f.env.PATH;
  // Slow process startup must not consume the polling window. Require a
  // provider check after the attach subprocess actually starts.
  const timer = setTimeout(() => signal.abort(), 15000);
  const polled = (calls: string[][]) => {
    const attached = calls.findIndex(args => args[1] === 'attach');
    return attached >= 0 && calls.slice(attached + 1).some(args => args[1] === 'get');
  };
  const watcher = setInterval(() => { if (polled(f.read().calls)) signal.abort(); }, 50);
  try {
    const context = { kind: 'tui' as const, endpoint: path.join(root, 'private.sock'),
      container: 'workspace-own', caller: 'pane-own' };
    assert.equal(await runViewer({ address: 't-view', instance: 'own', core: 'core-own/pid-7' }, context, true, signal.signal), 0);
    const calls: string[][] = f.read().calls;
    assert.ok(polled(calls), 'viewer polls while attached');
    assert.ok(calls.filter(args => args[1] === 'get').length >= 2, 'viewer polls the provider');
    assert.equal(calls.filter(args => args[1] === 'server').length, 1, 'healthy polling reuses the startup core attestation');
  } finally {
    clearInterval(watcher);
    clearTimeout(timer);
    signal.abort();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test('TUI view absence accepts only the exact missing-pane protocol and preserves failures and foreign panes', async () => {
  const f = fixture();
  const view = { context: { kind: 'tui' as const, endpoint: path.join(root, 'private.sock'),
    session: 'fixture', container: 'workspace-own', caller: 'pane-own' },
    tab: 'tab-own', pane: 'pane-own', terminal: 'term-own', marker: 'own', managed: true,
    argv: ['node', 'viewer'], processId: 101 };
  const base = { ...f.read(), viewerArgv: view.argv };
  for (const scenario of [
    { name: 'missing initial pane', tuiErrorAt: 'get', tuiCode: 'pane_not_found', missing: true },
    { name: 'removed before process query', tuiErrorAt: 'process-info', tuiCode: 'pane_not_found', missing: true },
    { name: 'permission denied', tuiErrorAt: 'get', tuiCode: 'permission_denied' },
    { name: 'communication failure', tuiErrorAt: 'get', tuiCode: 'connection_failed' },
    { name: 'unknown diagnostic', tuiErrorAt: 'get', tuiCode: 'unknown' },
    { name: 'wrong exit code', tuiErrorAt: 'get', tuiCode: 'pane_not_found', tuiExit: 7 },
    { name: 'wrong response identity', tuiErrorAt: 'get', tuiCode: 'pane_not_found', tuiResponseId: 'unrecognized' },
    { name: 'plain-text mention', tuiErrorAt: 'get', tuiRaw: 'pane_not_found' },
    { name: 'conflicting structured streams', tuiErrorAt: 'get', tuiCode: 'pane_not_found', tuiConflict: true },
  ]) {
    writeFileSync(f.stateFile, JSON.stringify({ ...base, ...scenario }));
    if (scenario.missing) assert.equal(await getView(view, f.env), false, scenario.name);
    else await assert.rejects(getView(view, f.env), /Herdr tui operation failed/, scenario.name);
  }
  writeFileSync(f.stateFile, JSON.stringify({ ...base, tuiForeign: true }));
  assert.equal(await getView(view, f.env), false);
  await assert.rejects(closeView(view, f.env), /ownership changed/);
  assert.equal(f.read().calls.filter((args: string[]) => args.includes('close')).length, 0);
});

test('a persistent core receives the new client tool PATH without receiving client credentials', { timeout: 60000 }, async t => {
  if (process.platform === 'win32') { t.skip('Unix shebang regression; Windows shims are exercised separately'); return; }
  const core = resolveExecutable('hc');
  if (!core) {
    assert.notEqual(process.env.DELTASQUAD_REQUIRE_REAL_HC, '1', 'required real hc binary is absent');
    t.skip('hc binary absent'); return;
  }
  const dir = realpathSync(mkdtempSync(path.join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'dsq-env-')));
  const bare = path.join(dir, 'bare');
  mkdirSync(bare);
  writeFileSync(path.join(bare, 'env'), '#!/bin/sh\nexec /usr/bin/env "$@"\n', { mode: 0o700 });
  const systemPath = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter);
  const oldPath = resolveExecutable('node', { PATH: systemPath }) ? bare : systemPath;
  const initial: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, PATH: oldPath, LANG: 'en_US.UTF-8',
    HC_SESSION: `dsq-env-${process.pid}`, HC_SOCKET: path.join(dir, 'core.sock'),
    XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'),
    XDG_DATA_HOME: path.join(dir, 'data'), XDG_RUNTIME_DIR: path.join(dir, 'runtime') };
  for (const key of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR']) mkdirSync(initial[key]!);
  const current = { ...initial, PATH: [path.dirname(process.execPath), path.dirname(core), bare].join(path.delimiter),
    DSQ_CLIENT_SECRET: 'must-stay-in-client' };
  const client = new HcClient(current);
  let address: string | undefined;
  try {
    assert.equal(resolveExecutable('node', initial), undefined, 'The persistent core starts without Node on PATH');
    const started = await execSafe(core, ['server', 'start', '--json'], { env: initial, timeout: 30000 });
    assert.equal(started.ok, true, started.stderr);
    const identity = await client.coreIdentity();
    const vendor = path.join(dir, 'vendor');
    writeFileSync(vendor, '#!/usr/bin/env node\nconsole.log("ENV_RESULT " + JSON.stringify({node:process.version,secret:process.env.DSQ_CLIENT_SECRET}));setInterval(()=>{},1000);\n', { mode: 0o700 });
    const terminal = await client.runRole({ name: 'env-probe', cwd: dir, labels: { ds_probe: 'owned' },
      argv: [vendor], env: { DELTASQUAD_ROLE: 'builder' } });
    address = terminal.address;
    let output = '';
    const deadline = Date.now() + 10000;
    while (!output.includes('ENV_RESULT ') && Date.now() < deadline) {
      output = await client.readOutput(address);
      if (!output.includes('ENV_RESULT ')) await new Promise(resolve => setTimeout(resolve, 50));
    }
    const result = JSON.parse(/^ENV_RESULT (.+)$/m.exec(output)?.[1] || '{}');
    assert.equal(result.node, process.version, JSON.stringify({ output, terminal: await client.getTerminal(address) }));
    assert.equal(result.secret, undefined);
    assert.equal((await client.getTerminal(address)).state, 'live');
    assert.deepEqual(await client.coreIdentity(), identity, 'the existing core is reused');
  } finally {
    if (address) await client.killAndRemove(address);
    const stopped = await execSafe(core, ['server', 'stop'], { env: initial, timeout: 20000 });
    assert.equal(stopped.ok, true, stopped.stderr);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('viewer retries one structured outage on the same Core, never an instance mismatch', async () => {
  const f = fixture();
  const context = { kind: 'tui' as const, endpoint: path.join(path.dirname(f.stateFile), 'private.sock'), container: 'workspace-own', caller: 'pane-own' };
  const target = { address: 't-view', instance: 'own', core: 'core-own/pid-42' };
  const initial = f.read();
  const attempts = () => f.read().calls.filter((args: string[]) => args[1] === 'get' || args[1] === 'server').map((args: string[]) => args[1]);
  const report = (unavailable: number, instance = target.instance) => {
    writeFileSync(f.stateFile, JSON.stringify({ ...initial, unavailable }));
    return startViewerReporting({ ...target, instance }, context, async () => 0);
  };
  const previousPath = process.env.PATH;
  process.env.PATH = f.env.PATH;
  try {
    assert.equal(await report(1), 0);
    assert.deepEqual(attempts(), ['server', 'get', 'server', 'get']);
    await assert.rejects(report(2), /hc get failed/);
    assert.deepEqual(attempts(), ['server', 'get', 'server', 'get']);
    await assert.rejects(report(0, 'other'), /instance mismatch/);
    assert.deepEqual(attempts(), ['server', 'get']);
  } finally { process.env.PATH = previousPath; }
});

test('SC-06: managed TUI readiness and writer survive a long recovery panel before attachment', { timeout: 30000 }, async () => {
  const f = fixture();
  const dir = path.dirname(f.stateFile);
  const env: NodeJS.ProcessEnv = { ...f.env, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'),
    APPDATA: path.join(dir, 'config'), LOCALAPPDATA: path.join(dir, 'state') };
  const role = { cli: 'custom', model: 'node -e "0"' };
  writeGlobalConfig({ version: 1, roles: { advisor: role, builder: role, reviewer: role } }, env);
  const session = initSession(dir, 'recovery', {}, env);
  const hc = new HcClient(env);
  const lease = await claimSessionWriter(session, hc);
  const context = { kind: 'tui' as const, endpoint: path.join(dir, 'private.sock'), container: 'workspace-own', caller: 'pane-own' };
  const target = { address: 't-view', instance: 'own', core: 'core-own/pid-42', observe: false,
    marker: 'dsq-' + lease.id, label: 'α Advisor · recovery' };
  const argv = [process.execPath, 'view.js', '_view-env'];
  writeFileSync(f.stateFile, JSON.stringify({ ...f.read(), viewerArgv: argv }));
  const previousPath = process.env.PATH;
  process.env.PATH = env.PATH;
  try {
    const code = await startViewerReporting(target, context, async (controller, attach) => {
      const ready = f.read();
      assert.equal(ready.agent, 'dsq');
      assert.equal(ready.display, target.label);
      const view = await createView(context, { label: target.label, marker: target.marker, argv }, env);
      assert.equal(view.managed, true);
      await new Promise(resolve => setTimeout(resolve, 11500));
      assert.equal(isSessionWriter(session.dir, lease.id), true);
      assert.equal(f.read().agent, 'dsq');
      const calls: string[][] = f.read().calls;
      assert.ok(calls.filter(args => args[1] === 'get').length > 1);
      assert.ok(!calls.some(args => args[1] === 'attach' || args.includes('release-agent')));
      const running = attach(controller.signal);
      try {
        const deadline = Date.now() + 5000;
        while (!f.read().calls.some((args: string[]) => args[1] === 'attach')) {
          assert.ok(Date.now() < deadline, 'Advisor attach did not start');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      } finally { controller.abort(); }
      return running;
    });
    assert.equal(code, 0);
    const calls: string[][] = f.read().calls;
    assert.deepEqual(calls.filter(args => args[1] === 'attach'), [['hc', 'attach', target.address]]);
    for (const operation of ['report-agent', 'report-metadata', 'release-agent']) {
      assert.equal(calls.filter(args => args.includes(operation)).length, 1);
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await releaseSessionWriter(session, lease.id, hc);
  }
});
