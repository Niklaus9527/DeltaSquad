// After npm run build, run: node tests/upgrade-continuity.mjs
// A and B are real offline npm packages. GitHub, the agent CLIs and test
// decisions are fixtures. The updater runs in a real Core PTY without input.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { A, B, stage } from './upgrade-fixture.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const windows = process.platform === 'win32';


function isolated(root) {
  const keep = ['PATH', 'PATHEXT', 'LANG', 'LC_ALL', 'SHELL', 'TERM', 'SystemRoot', 'COMSPEC', 'USER', 'LOGNAME'];
  const env = { ...Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]])),
    HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
    HC_SESSION: 'dsq-upgrade-' + path.basename(root), HC_SOCKET: path.join(root, 'hc.sock'),
    npm_config_offline: 'true', npm_config_cache: path.join(root, 'npm-cache'), npm_config_userconfig: path.join(root, 'npmrc'),
  };
  for (const key of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'APPDATA', 'LOCALAPPDATA', 'HERDR_APP_HOME']) {
    env[key] = path.join(root, key);
    mkdirSync(env[key], { mode: 0o700 });
  }
  return env;
}

test('updating from A to B preserves the live squad and the pending task on A', { timeout: 180000 }, async t => {
  const root = realpathSync(mkdtempSync(path.join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'dsq-up-')));
  let shutdown;
  t.after(async () => {
    try {
      await shutdown?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const env = isolated(root);
  const project = path.join(root, 'project');
  mkdirSync(project);
  const run = (args, cwd = project) => execFileSync(process.execPath, args, {
    cwd, env, shell: false, encoding: 'utf8', timeout: 60000, stdio: 'pipe',
  }).trim();
  const { cli, release } = stage(root, run);
  const [valid, missing, conflict] = ['valid', 'missing', 'conflict'].map(release);
  const dsq = (...args) => run([cli, ...args]);
  const config = path.join(windows ? env.APPDATA : env.XDG_CONFIG_HOME, 'deltasquad');
  mkdirSync(config);
  const model = [process.execPath, path.join(repo, 'tests/upgrade-agent.mjs')].map(value => JSON.stringify(value)).join(' ');
  const roles = Object.fromEntries(['advisor', 'builder', 'reviewer'].map(role => [role, { cli: 'custom', model }]));
  writeFileSync(path.join(config, 'config.json'), JSON.stringify({ version: 1, roles }));

  // Use the same Core client and isolated fixture decisions as herdr-e2e.
  const compiled = path.join(root, 'compiled');
  run([path.join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--noEmit', 'false', '--outDir', compiled], repo);
  writeFileSync(path.join(compiled, 'package.json'), '{"type":"module"}');
  const module = file => import(pathToFileURL(path.join(compiled, 'src', file)).href);
  const { HcClient } = await module('adapters/host/herdr/client.js');
  const { execSafe } = await module('shared/process.js');
  const { stateRoot, ws6 } = await module('config.js');
  const { confirmApproval, previewApproval } = await module('control/approvals.js');
  const hc = new HcClient(env);
  const core = await hc.coreIdentity();
  shutdown = async () => {
    assert.deepEqual(await hc.coreIdentity(), core);
    try {
      for (const row of await hc.listTerminals({})) await hc.killAndRemove(row.address);
    } finally {
      const result = await execSafe('hc', ['server', 'stop'], { env });
      assert.ok(result.ok, result.stderr);
    }
  };
  const dir = id => path.join(stateRoot(env), ws6(project), id);
  const runtime = id => json(path.join(dir(id), 'runtime.json'));
  const session = id => ({ ...json(path.join(dir(id), 'session.json')), dir: dir(id) });
  let serial = 0;
  const terminal = (...args) => hc.runRole({ name: 'upgrade-' + ++serial, cwd: project, labels: {}, argv: [process.execPath, ...args], env });
  async function waitFor(row, condition) {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      if ((await hc.getTerminal(row.address)).state === 'finished') {
        if (await condition()) return;
        break;
      }
      await delay(60);
    }
    assert.fail(row.address + ' did not reach expected state: ' + await hc.readOutput(row.address));
  }
  async function role(id, key, version) {
    const state = runtime(id);
    const provider = state.providers[key + '/1'];
    const row = await hc.getTerminal(provider.address);
    assert.equal(row.state, 'live');
    assert.equal(row.labels.ds_instance, provider.instance);
    const file = path.join(dir(id), key + '-startup.json');
    await waitFor(row, () => existsSync(file) && read(file).length);
    const { command, contract, marker, pid } = json(file);
    const entry = path.resolve(contract, '../../../dist/cli.js');
    assert.ok(command.includes(entry));
    assert.equal(run([entry, '--version']), version);
    assert.equal(marker, 'fixture-' + version);
    assert.equal(read(contract).trim().split('\n').at(-1), marker);
    assert.equal(state.execution?.version, version, 'The role should have a pinned runtime');
    return { address: row.address, instance: provider.instance, pid, entry };
  }
  async function open(id, version, action = 'start', ...options) {
    const file = path.join(dir(id), 'advisor-startup.json');
    const last = existsSync(file) && json(file).pid;
    const row = await terminal(cli, action, id, ...options);
    await waitFor(row, () => {
      if (!existsSync(file) || !read(file).length || json(file).pid === last) return false;
      const state = runtime(id);
      return state.writer && !state.writer.revoked && state.providers['advisor/1']?.phase === 'running';
    });
    return role(id, 'advisor', version);
  }
  function request(id, gate) {
    return JSON.parse(dsq('request-approval', '--session', id, '--gate', gate, '--json'));
  }
  function prepare(id) {
    const ctx = session(id);
    const plan = json(path.join(ctx.dir, 'plan.json'));
    plan.files = ['sample.txt'];
    plan.checks = [{ id: 'runtime', command: 'node --version', source: 'self' }];
    writeFileSync(path.join(ctx.dir, '01-requirements.md'), 'Isolated assignment');
    writeFileSync(path.join(ctx.dir, '02-design.md'), 'Exercise scope and receipt handling');
    writeFileSync(path.join(ctx.dir, 'plan.json'), JSON.stringify(plan));
    for (const gate of ['1', '2']) {
      const decision = request(id, gate);
      assert.equal(confirmApproval(ctx, decision.id, undefined, decision.digest).approved, true);
    }
    const uuid = randomUUID();
    writeFileSync(path.join(ctx.dir, 'handoffs/b1.md'), `assignment_id: ${uuid}\nrole: builder\nslot: 1\nfiles: ["sample.txt"]\n`);
    return uuid;
  }

  const advisor = await open('ongoing', A, 'start', '--with', 'builder=1');
  const builder = await role('ongoing', 'builder', A);
  assert.equal(builder.entry, advisor.entry);
  const task = prepare('ongoing');
  const dispatch = id => JSON.parse(dsq('dispatch', '--session', id, '--role', 'builder', '--no-wait'));
  assert.equal(dispatch('ongoing').state, 'intent');
  const received = path.join(dir('ongoing'), 'received');
  await waitFor(builder, () => existsSync(received));
  const pending = await open('pending', A, 'start', '--with', 'reviewer=1');
  const reviewer = await role('pending', 'reviewer', A);
  assert.equal(pending.entry, advisor.entry, 'All sessions on A share one complete build');
  writeFileSync(path.join(dir('pending'), '01-requirements.md'), 'Pending human decision');
  const gate = request('pending', '1');
  const before = runtime('ongoing');
  // A pre-pinning Advisor blocks replacement while live. Its unchanged
  // record must stop blocking once the original Core confirms its exit.
  const { initSession } = await module('session/store.js');
  const { newRuntime, persistRuntime, roleLabels } = await module('session/runtime.js');
  const old = initSession(project, 'legacy', {}, env);
  const saved = newRuntime(old, core);
  const provider = { ...roles.advisor, instance: randomUUID(), phase: 'running', cwd: project };
  const legacy = await hc.runRole({ name: 'legacy', cwd: project, env,
    labels: roleLabels(old, saved, 'advisor/1', provider),
    argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] });
  saved.providers['advisor/1'] = { ...provider, address: legacy.address };
  persistRuntime(old, saved);
  const blocked = await terminal('--import', valid, cli, 'update');
  await waitFor(blocked, async () => (await hc.getTerminal(blocked.address)).state === 'finished');
  assert.equal((await hc.getTerminal(blocked.address)).exit_code, 2);
  assert.match(await hc.readOutput(blocked.address), /Unpinned session/);
  assert.equal(dsq('--version'), A);
  await hc.killAndRemove(legacy.address);
  for (const hook of [missing, conflict, valid]) {
    const update = await terminal('--import', hook, cli, 'update');
    await waitFor(update, async () => (await hc.getTerminal(update.address)).state === 'finished');
    const output = await hc.readOutput(update.address);
    assert.equal((await hc.getTerminal(update.address)).exit_code, hook === valid ? 0 : 2, output);
    if (hook !== valid) assert.match(output, /Incompatible session protocol/);
    else assert.match(output, /Active sessions continuing on their original builds: 2/);
    assert.equal(dsq('--version'), hook === valid ? B : A);
  }
  assert.deepEqual(runtime('legacy'), saved);
  t.diagnostic('A live unpinned Advisor deferred installation. Its stale record remained unchanged across the update.');
  assert.deepEqual(await hc.coreIdentity(), core);
  assert.deepEqual(await role('ongoing', 'advisor', A), advisor);
  assert.deepEqual(await role('ongoing', 'builder', A), builder);
  assert.deepEqual(await role('pending', 'advisor', A), pending);
  assert.deepEqual(await role('pending', 'reviewer', A), reviewer);
  const after = runtime('ongoing');
  for (const field of ['execution', 'writer', 'assignments']) assert.deepEqual(after[field], before[field]);
  assert.deepEqual(previewApproval(session('pending'), gate.id), gate);
  const fallback = dsq('status', 'pending', '--local', '--details');
  assert.ok(fallback.includes(pending.entry) && fallback.includes(gate.id), fallback);
  assert.ok(fallback.includes('running: ' + A) && fallback.includes('installed: ' + B), fallback);
  t.diagnostic(`${A} -> ${B} preserved Core, active providers, writer, pending Gate and assignment ${task}`);

  // Reproduce the gap during npm replacement deterministically. An existing
  // Advisor can still use its own absolute command without the global entry.
  renameSync(cli, cli + '.held');
  try {
    const workers = JSON.parse(run([advisor.entry, 'worker', 'list', '--session', 'ongoing']));
    assert.ok(workers.some(row => row.address === builder.address));
  } finally {
    renameSync(cli + '.held', cli);
  }

  await open('fresh', B);
  prepare('fresh');
  assert.throws(() => dispatch('fresh'), /Workspace busy in session ongoing/);
  dsq('worker', 'start', '--session', 'ongoing', '--role', 'reviewer');
  assert.equal((await role('ongoing', 'reviewer', A)).entry, advisor.entry);
  const observer = await terminal(cli, 'attach', 'ongoing');
  await waitFor(observer, async () => (await hc.readOutput(observer.address)).includes('Persisted (offline)'));
  assert.deepEqual(runtime('ongoing').writer, before.writer);
  await hc.killAndRemove(observer.address);

  // Only after proving the upgrade kept both roles alive, simulate an Advisor crash.
  await hc.killAndRemove(advisor.address);
  const resumed = await open('ongoing', A, 'resume');
  assert.notEqual(resumed.instance, advisor.instance);
  assert.deepEqual(runtime('ongoing').execution, before.execution);
  assert.deepEqual(await role('ongoing', 'builder', A), builder);
  writeFileSync(path.join(dir('ongoing'), 'release'), '');
  const result = JSON.parse(dsq('dispatch', '--session', 'ongoing', '--status', task, '--timeout', '15'));
  assert.equal(result.state, 'completed');
  assert.equal(result.id, task);
  assert.equal(read(received), task + '\n');
  assert.ok((await hc.readOutput(builder.address)).includes('FINISH fixture-' + A));
  t.diagnostic('B respected the A workspace claim. A recovered its Advisor and collected the original Builder receipt once.');

  dsq('stop', 'ongoing', '--include-advisor');
  await open('ongoing', B, 'resume');
  assert.notEqual(runtime('ongoing').execution.generation, before.execution.generation);
  assert.equal(runtime('ongoing').assignments[task].state, 'completed');
  assert.deepEqual(previewApproval(session('pending'), gate.id), gate);
  dsq('stop', '--all');
  assert.equal(runtime('pending').providers['reviewer/1'], undefined);
  assert.deepEqual(await role('pending', 'advisor', A), pending);
  dsq('stop', 'pending', '--include-advisor');
  await open('pending', A, 'resume');
  assert.deepEqual(previewApproval(session('pending'), gate.id), gate);
  t.diagnostic('Mixed-version worker stop preserved Advisors. The unresolved Gate kept its original A binding after stop and resume.');

  const current = session('ongoing');
  assert.throws(() => run([advisor.entry, 'resume', 'ongoing']), /Stale|changed|original/i);
  assert.deepEqual(session('ongoing'), current, 'A stale command must fail before rewriting metadata');
  t.diagnostic('After a full stop, B resumed the completed history and rejected a stale A command before any write.');
});
