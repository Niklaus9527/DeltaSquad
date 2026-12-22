import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { planTemplate, requestApproval, confirmApproval } from '../src/control/approvals.js';
import { setTimeout as delay } from 'node:timers/promises';
import { join, delimiter, resolve } from 'node:path';
import { execSafe, resolveExecutable } from '../src/shared/process.js';
import { clientOptions, HcClient, workerName } from '../src/adapters/host/herdr/client.js';
import { HcError, HcTargetError } from '../src/adapters/host/herdr/protocol.js';
import { modelFingerprint } from '../src/shared/hash.js';
import { canonicalWorkspace, writeGlobalConfig } from '../src/config.js';
import { dispatchAssignment, initSession, listRuntime, reconcileRole, recoverAssignment, stopManagedRoles } from '../src/session.js';

const scratch = mkdtempSync(join(tmpdir(), 'dsq-real-hc-'));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: scratch, USERPROFILE: scratch,
  HC_SESSION: `dsq-test-${process.pid}-${Date.now()}`, HC_SOCKET: join(scratch, 'hc.sock'),
  HERDR_SOCKET_PATH: join(scratch, 'herdr.sock'), XDG_CONFIG_HOME: join(scratch, 'config'),
  XDG_DATA_HOME: join(scratch, 'data'), XDG_STATE_HOME: join(scratch, 'state'),
  XDG_RUNTIME_DIR: join(scratch, 'runtime'), APPDATA: join(scratch, 'roaming'),
  LOCALAPPDATA: join(scratch, 'local') };
for (const key of ['HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_PARENT', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID',
  'HERDR_SESSION', 'HERDR_APP_HOME', 'DELTASQUAD_ROLE', 'DELTASQUAD_SESSION_DIR', 'DELTASQUAD_ROLE_CONTRACT',
  'DELTASQUAD_SLOT', 'DELTASQUAD_HANDOFF', 'DELTASQUAD_PROJECT_DIR']) delete env[key];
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

test('Advisor fallback validates the target of a Windows hc shim outside the project', async () => {
  const workspace = join(scratch, 'shim-project'), shim = join(scratch, 'hc.cmd');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'client.cjs'), 'console.log("workspace")');
  writeFileSync(shim, '@echo off\r\n"%_prog%" "%dp0%\\shim-project\\client.cjs" %*\r\n');
  const nested = { ...env, PATH: '', PATHEXT: '.CMD', DELTASQUAD_ROLE: 'advisor',
    DELTASQUAD_PROJECT_DIR: workspace, DELTASQUAD_HC_BIN: shim };
  const result = await execSafe('hc', [], { ...clientOptions(nested), platform: 'win32' });
  assert.equal(result.ok, false);
  assert.equal(result.stdout, '');
  writeFileSync(join(scratch, 'external.cjs'), 'console.log("external")');
  writeFileSync(shim, '@echo off\r\n"%_prog%" "%dp0%\\external.cjs" %*\r\n');
  assert.equal((await execSafe('hc', [], { ...clientOptions(nested), platform: 'win32' })).stdout.trim(), 'external');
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
  const project = join(scratch, 'advisor-workspace');
  mkdirSync(project);
  const launched = await stub.runWorker({ name: 'unit-worker', cwd: project, labels: { ds_ws: 'abcdef' },
    argv: [process.execPath, '-e', '0'], env: { LITERAL: 'a b="c"', DELTASQUAD_ROLE: 'advisor', DELTASQUAD_PROJECT_DIR: project } });
  assert.equal(launched.address, 't-stub');
  const calls: string[][] = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const run = calls.find(args => args[0] === 'run')!;
  assert.ok(run.includes('--outlive-parent'));
  const launch = run.slice(run.indexOf('--') + 1);
  const forwarded = process.platform === 'win32' ? JSON.parse(launch[3])
    : Object.fromEntries(launch.slice(1, launch.indexOf(process.execPath)).map(item => {
      const split = item.indexOf('=');
      return [item.slice(0, split), item.slice(split + 1)];
    }));
  assert.equal(forwarded.LITERAL, 'a b="c"');
  const nested = { ...env, ...forwarded, PATH: '' };
  assert.equal(nested.DELTASQUAD_HC_BIN, resolveExecutable('hc', stub.env));
  assert.equal((await new HcClient(nested).getTerminal('t-stub')).address, 't-stub');
  assert.equal(resolveExecutable('hc.cjs', nested), undefined);
  assert.equal(resolveExecutable('hc', { ...nested, DELTASQUAD_ROLE: 'builder' }), undefined);
  assert.equal(resolveExecutable('hc', { ...nested, DELTASQUAD_PROJECT_DIR: scratch }), undefined);
  assert.equal(resolveExecutable('hc', { ...nested, DELTASQUAD_HC_BIN: process.execPath }), undefined);
  const selected = join(project, process.platform === 'win32' ? 'hc.exe' : 'hc');
  writeFileSync(selected, 'alternate', { mode: 0o700 });
  assert.equal(resolveExecutable('hc', { ...nested, PATH: project }), selected);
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
    const activity = state => process.stdout.write('\\x1b]7501;state=' + state + ':app=dsq-test\\x1b\\\\');
    const signal = name => require('node:fs').existsSync(require('node:path').join(__dirname, name));
    activity('error');
    let blocked = false;
    const pending = setInterval(() => {
      if (!blocked && signal('resume')) { blocked = true; activity('blocked'); }
      if (!signal('continue')) return;
      clearInterval(pending);
      console.log('• DSQ_RESULT ' + receipt.replace('-', '-\\n  '));
    }, 50);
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
  plan.checks = [{ id: 'fixture', command: 'node --version', source: 'self' }];
  writeFileSync(join(session.dir, '01-requirements.md'), 'Dispatch to the alternate worktree.');
  writeFileSync(join(session.dir, '02-design.md'), 'Reuse the Builder running in the approved directory.');
  writeFileSync(join(session.dir, 'plan.json'), JSON.stringify(plan));
  for (const gate of [1, 2] as const) confirmApproval(session, requestApproval(session, gate).id);
  writeFileSync(join(session.dir, 'handoffs/b1.md'), 'assignment_id: ' + randomUUID() + '\nrole: builder\nslot: 1\nfiles: ["change.ts"]\n');
  const assignment = await dispatchAssignment(session, 'builder', 1, { ...options, noWait: true }, client);
  assert.equal(assignment.provider!.address, drifted.address);
  assert.deepEqual(assignment.scope, [join(plan.workspace, 'change.ts')]);
  assert.equal(assignment.state, 'intent');
  const saved = async () => (await listRuntime(session, client))!.assignments[assignment.id];
  const interrupted = await recoverAssignment(session, assignment.id, client, 15000);
  assert.equal(interrupted.cliError, true);
  assert.equal(interrupted.state, 'dispatch_unknown');
  assert.ok(!('cliError' in (await saved())));
  writeFileSync(join(scratch, 'resume'), '');
  const beforeWait = await saved();
  const deadline = Date.now() + 10000;
  while ((await client.getTerminal(drifted.address)).status !== 'blocked') {
    assert.ok(Date.now() < deadline, 'Fixture did not enter the blocked state');
    await delay(50);
  }
  const waiting = recoverAssignment(session, assignment.id, client, 10000, {
    notifyBlocked: () => assert.fail('A brief block cannot trigger a sustained-block warning'),
  });
  await delay(500);
  assert.deepEqual(await saved(), beforeWait);
  // The same wait must collect a wrapped reply, even if Core still reports blocked.
  writeFileSync(join(scratch, 'continue'), '');
  const recovered = await waiting;
  assert.equal(recovered.id, assignment.id);
  assert.equal(recovered.provider?.instance, assignment.provider?.instance);
  assert.equal(recovered.cliBlocked, undefined);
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

test('real Core worker screen closes on provider exit without opening the input menu', { timeout: 15000 }, async t => {
  if (process.platform === 'win32' || !resolveExecutable('hc')) return t.skip('Requires a POSIX Core terminal');
  attempted = true;
  const screen = new URL('../src/session/worker-screen.js', import.meta.url).href;
  const interaction = new URL('../src/control/interaction.js', import.meta.url).href;
  const script = join(scratch, 'observer-exit.mjs');
  writeFileSync(script, `import { observeScreen } from ${JSON.stringify(screen)};
    import { MenuInput } from ${JSON.stringify(interaction)};
    const result = await observeScreen(new MenuInput(), new AbortController().signal, async () => undefined);
    console.log('RESULT', result, process.stdin.isRaw);
    setInterval(() => {}, 1000);`);
  const terminal = await client.runWorker({ name: 'observer-exit', cwd: scratch, env: {}, labels: {},
    argv: [process.execPath, script] });
  addresses.add(terminal.address);
  const deadline = Date.now() + 8000;
  let text = '';
  while (Date.now() < deadline && !text.includes('RESULT')) {
    await delay(80);
    text = await client.readScreen(terminal.address, AbortSignal.timeout(3000));
  }
  assert.match(text, /RESULT closed false/);
  await client.killAndRemove(terminal.address);
  addresses.delete(terminal.address);
});

test('M1/M3 real hc: Advisor continuity is visible before writable, observer, transferred and restarted attachments',
  { timeout: 120000 }, async t => {
    if (process.platform === 'win32') { t.skip('Windows uses the text brief'); return; }
    if (!resolveExecutable('hc')) {
      assert.notEqual(process.env.DELTASQUAD_REQUIRE_REAL_HC, '1', 'required real hc binary is absent');
      t.skip('hc binary absent'); return;
    }
    attempted = true;
    const workspace = join(scratch, 'continuity');
    mkdirSync(workspace);
    const app = join(scratch, 'full-screen.cjs');
    writeFileSync(app, `process.stdout.write('\\x1b[?1049h');
      setInterval(() => process.stdout.write('\\x1b[2J\\x1b[HREADY advisor/1'), 100);`);
    const advisorRole = { cli: 'custom', model: JSON.stringify(process.execPath) + ' ' + JSON.stringify(app) };
    // Workers must accept input without emitting a receipt before removal.
    const worker = { cli: 'custom', model: JSON.stringify(process.execPath) + ' -e "process.stdin.resume();setInterval(()=>{},1000)"' };
    writeGlobalConfig({ version: 1, roles: { advisor: advisorRole, builder: worker, reviewer: worker } }, env);
    const session = initSession(workspace, 'continuity', {}, env);
    const options = { dsqCommand: 'dsq', env };
    const advisor = await reconcileRole(session, 'advisor', 1, options, client);
    addresses.add(advisor.address);
    const plan = planTemplate(session);
    plan.files = ['app.ts'];
    plan.checks = [{ id: 'unit', command: 'npm test', source: 'ci' }];
    const files = ['01-requirements.md', '02-design.md', 'plan.json'];
    for (const [index, body] of ['Restore search', 'Test before release', JSON.stringify(plan)].entries()) {
      writeFileSync(join(session.dir, files[index]), body);
    }
    for (const gate of [1, 2] as const) {
      const decision = confirmApproval(session, requestApproval(session, gate).id);
      files.push('control/request-' + decision.id + '.json');
    }
    files.push('control/approvals.json');
    const saved = () => files.map(file => readFileSync(join(session.dir, file)));
    const original = saved();
    const cli = resolve('dist/cli.js');
    let serial = 0;
    const open = async (...args: string[]) => {
      const terminal = await client.runRole({ name: 'continuity-view-' + ++serial, cwd: workspace,
        labels: {}, argv: [process.execPath, cli, ...args], env: {
          HOME: scratch, HC_SESSION: env.HC_SESSION!, HC_SOCKET: env.HC_SOCKET!, HERDR_APP_HOME: join(scratch, 'app'),
          XDG_CONFIG_HOME: env.XDG_CONFIG_HOME!, XDG_STATE_HOME: env.XDG_STATE_HOME!, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR!,
          XDG_DATA_HOME: env.XDG_DATA_HOME!,
        } });
      const { address } = terminal;
      addresses.add(address);
      const visible = async (expected: string) => {
        let screen = '';
        const deadline = Date.now() + 10000;
        do {
          const read = await execSafe('hc', ['read', address], { env });
          assert.ok(read.ok, read.stderr);
          screen = read.stdout;
          if (screen.includes(expected)) return screen;
          await delay(100);
        } while (Date.now() < deadline);
        assert.fail('Missing ' + expected + ' in ' + screen);
      };
      const key = async (name: string) => {
        const result = await execSafe('hc', ['keys', address, name], { env });
        assert.ok(result.ok, result.stderr);
      };
      await visible('Continue to Advisor');
      await delay(350);
      const summary = await visible('View details');
      for (const text of ['Persisted (offline)', 'Restore search', 'Assignments:', 'Changes:', 'Next:', 'Live (Core)', 'live']) {
        assert.ok(summary.includes(text), summary);
      }
      assert.doesNotMatch(summary, /READY advisor|Approve and continue/);
      return { terminal, summary, visible, key, async enter() { await key('enter'); await visible('READY advisor/1'); } };
    };
    const writable = await open('attach', session.sessionId);
    const writer = (await listRuntime(session, client))!.writer!;
    assert.ok(writer && !writer.revoked);
    await writable.key('down');
    await writable.visible('▸ View details');
    await writable.key('enter');
    await writable.visible('Show summary');
    await writable.enter();
    const observer = await open('attach', session.sessionId);
    assert.equal((await listRuntime(session, client))!.writer?.id, writer.id);
    await observer.enter();
    const transfer = await open('attach', session.sessionId, '--write');
    assert.notEqual((await listRuntime(session, client))!.writer?.id, writer.id);
    await transfer.enter();
    for (const { terminal } of [writable, observer, transfer]) {
      await client.killAndRemove(terminal.address);
      addresses.delete(terminal.address);
    }
    const before = await client.coreIdentity();
    const restarted = await execSafe('hc', ['server', 'restart', '--json'], { env, timeout: 30000 });
    assert.ok(restarted.ok, restarted.stderr);
    assert.notEqual((await client.coreIdentity()).pid, before.pid);
    const resumed = await open('resume', session.sessionId);
    assert.match(resumed.summary, /Core restarted/);
    await resumed.enter();
    assert.deepEqual(saved(), original);
    await client.killAndRemove(resumed.terminal.address);
    addresses.delete(resumed.terminal.address);
    const id = randomUUID();
    writeFileSync(join(session.dir, 'handoffs/b1.md'), `assignment_id: ${id}\nrole: builder\nslot: 1\nfiles: ["app.ts"]\n`);
    const task = await dispatchAssignment(session, 'builder', 1, { ...options, noWait: true }, client);
    assert.equal(task.state, 'intent');
    await client.killAndRemove(task.provider!.address);
    const started = performance.now();
    const unknown = await recoverAssignment(session, id, client, 60000);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 10000, `Recovery of a gone terminal took ${elapsed} ms with a 60 s timeout`);
    assert.equal(unknown.state, 'dispatch_unknown');
    assert.match(unknown.error!, /gone/);
    await stopManagedRoles(session, client, true);
    assert.equal((await listRuntime(session, client))!.assignments[id].state, 'interrupted');
    addresses.delete(advisor.address);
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

test('SC-08: malformed Core JSON errors identify the operation without quoting the response', async () => {
  const fixture = externalHcFixture(`const argv = ['private-argument'];
    console.log(JSON.stringify({argv, foreground:{argv}}).slice(0,-1));`);
  await assert.rejects(new HcClient(fixture.env).getTerminal('t1'), { message: 'hc get returned invalid JSON' });
});

test('SC-12: Core decoding rejects conflicting addresses and non-string cwd values', async () => {
  const f = externalHcFixture(`console.log(JSON.stringify({address:'t2',terminal:{address:process.argv.at(-1),cwd:[process.cwd()]}}));`);
  const hc = new HcClient(f.env);
  await assert.rejects(hc.getTerminal('t1'), /unverifiable terminal identity/);
  const row = await hc.getTerminal('t2');
  assert.equal(row.address, 't2');
  assert.equal(row.cwd, '');
});

test('Core validates label maps before matching terminals or confirming absence', async () => {
  const f = externalHcFixture(`const row = JSON.parse(process.env.DSQ_REPLY);
    console.log(JSON.stringify(process.argv[2] === 'get' && Array.isArray(row) ? { address: 't1' } : row));`);
  const reply = (row: unknown) => new HcClient({ ...f.env, DSQ_REPLY: JSON.stringify(row) });
  const address = 't1';
  for (const labels of [null, 42, [], 'text', { ds_instance: 17 }, { ds_slot: null }, { ds_role: {} }]) {
    const row = { address, labels };
    await assert.rejects(reply(row).getTerminal(address), HcTargetError);
    await assert.rejects(reply([{ terminal: row }]).listTerminals({}, true, { confirmAbsence: true }), HcTargetError);
  }
  const labels = { ds_slot: '1', ds_role: 'builder' };
  const terminal = { address, labels };
  await assert.rejects(reply({ labels: { ds_slot: 1 }, terminal }).getTerminal(address), HcTargetError);
  assert.deepEqual((await reply({ labels, terminal }).getTerminal(address)).labels, labels);
  assert.deepEqual((await reply({ address }).getTerminal(address)).labels, {});
});

test('SC-12: only an omitted address can fall back to the terminal id', async () => {
  const f = externalHcFixture(`const row = { id: 't2' };
    console.log(JSON.stringify(process.argv[2] === 'ls' ? [{...row, address:null}] : row));`);
  const hc = new HcClient(f.env);
  assert.equal((await hc.getTerminal('t2')).address, 't2');
  await assert.rejects(hc.listTerminals({}, true, { confirmAbsence: true }), /unverifiable terminal identity/);
});

test('SC-12: losing a listed instance during enrichment cannot confirm absence', async () => {
  const f = externalHcFixture(`const address = 't2';
    if (process.argv[2] === 'ls') console.log(JSON.stringify([{address,labels:{ds_instance:'saved'}}]));
    else if (process.env.DSQ_TEST_LOST) {
      console.error(JSON.stringify({error:{kind:'not_found'}}));
      process.exitCode = 3;
    } else console.log(JSON.stringify({address,labels:{ds_instance:'different'}}));`);
  for (const lost of ['', '1']) {
    const hc = new HcClient({ ...f.env, DSQ_TEST_LOST: lost });
    const filter = { ds_instance: 'saved' };
    assert.deepEqual(await hc.listTerminals(filter, true), []);
    await assert.rejects(hc.listTerminals(filter, true, { confirmAbsence: true }), /unverifiable terminal identity/);
  }
});

test('SC-08: Core cleanup and protocol errors keep reasons without terminal payloads', async () => {
  const canary = 'private-' + randomUUID();
  const f = externalHcFixture(`const argv = [${JSON.stringify(canary)}];
    const row = { argv, foreground: { argv }, env: { SECRET: argv[0] } };
    console.error(JSON.stringify({ error: { kind: 'permission_denied', message: 'cannot use ' + JSON.stringify(row) } }));
    if (process.argv[2] === 'rm') console.log('partial ' + JSON.stringify(row).slice(0, -1));
    else console.log(JSON.stringify(row));
    process.exitCode = 7;`);
  const hc = new HcClient(f.env);
  await assert.rejects(hc.getTerminal('t1'), (error: Error & { result?: { stdout: string } }) => {
    assert.match(error.message, /get failed \(7\).*permission_denied/);
    assert.equal(error.message.includes(canary), false);
    assert.ok(error.result?.stdout.includes(canary), 'raw protocol data remains available to the client');
    return true;
  });
  await assert.rejects(hc.killAndRemove('t1'), (error: Error) => {
    assert.match(error.message, /kill.*permission_denied[\s\S]*rm.*permission_denied/);
    assert.equal(error.message.includes(canary), false);
    return true;
  });
});

test('SC-08: silent failures cannot reconstruct a command from the child arguments', async () => {
  const argument = 'private-' + randomUUID();
  const result = await execSafe(process.execPath, ['-e', 'process.exit(7)', argument]);
  assert.equal(result.code, 7);
  assert.equal(result.ok, false);
  assert.equal(result.stderr.includes(argument), false);
  const error = new HcError('run', result);
  assert.match(error.message, /hc run failed \(7\)/);
  assert.equal(error.message.includes(argument), false);
});

test('SC-08: launch errors expose only known categories, including when serialized', () => {
  const privateValue = 'secret_argument';
  for (const kind of ['unavailable', privateValue]) {
    const echo = JSON.stringify({ error: { kind, message: privateValue } });
    for (const [stdout, stderr] of [[echo, privateValue], [privateValue, echo]]) {
      const error = new HcError('run', { ok: false, code: 7, stdout, stderr });
      assert.ok(!(String(error) + JSON.stringify(error)).includes(privateValue));
      assert.equal(error.message.includes('unavailable'), kind === 'unavailable');
    }
  }
});

test('SC-08: diagnostics consider both streams before retaining any free text', () => {
  const argument = 'private-' + randomUUID();
  const echo = 'cannot use ' + argument;
  for (const payload of [
    JSON.stringify({ argv: [argument] }),
    JSON.stringify({ terminal: { foreground: { argv: [argument] } } }),
    'truncated {"env":{"SECRET":"' + argument,
    JSON.stringify({ error: { kind: 'unavailable', message: JSON.stringify({ argv: [argument] }) } }),
  ]) {
    for (const [stdout, stderr] of [[payload, echo], [echo, payload]]) {
      const error = new HcError('get', { ok: false, code: 7, stdout, stderr });
      assert.equal(error.message.includes(argument), false);
      if (payload.includes('unavailable')) assert.match(error.message, /unavailable/);
    }
  }
  const result = { ok: false, code: 7, stdout: 'check transport', stderr: 'socket unavailable' };
  assert.match(new HcError('get', result).message, /socket unavailable[\s\S]*check transport/);
});
