import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { currentInstallation, getInstallation, pinBuild, resolveBuild, sessionProtocol, withInstallationLock } from '../src/installation.js';

import { writeGlobalConfig } from '../src/config.js';
import { HcClient } from '../src/adapters/host/herdr/client.js';
import { HcError } from '../src/adapters/host/herdr/protocol.js';
import { pendingApproval, requestApproval } from '../src/control/approvals.js';
import { withinSession } from '../src/session/binding.js';
import { checkUpdate, prepareLaunch, resumeSession } from '../src/session/continuity.js';
import { newRuntime, persistRuntime, prepareTransition, readRuntime, roleLabels } from '../src/session/runtime.js';
import { initSession, withCurrentSession } from '../src/session/store.js';
import { releaseSessionWriter } from '../src/session/views.js';

const latest = '999.0.0';
const current = JSON.parse(readFileSync('package.json', 'utf8')).version;
const metadata = { tag_name: 'v' + latest, draft: false, prerelease: false };
const name = `deltasquad-${latest}.tgz`;
const checksum = (archive: string) => createHash('sha256').update(readFileSync(archive)).digest('hex') + '  ' + name;

// Exercise the actual bundled command. Only the terminal and remote release service are simulated.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq-update-check-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = path.join(root, 'original prefix');
  const windows = process.platform === 'win32';
  const pkg = path.join(prefix, windows ? '' : 'lib', 'node_modules', 'deltasquad');
  const bin = windows ? prefix : path.join(prefix, 'bin');
  const cli = path.join(pkg, 'dist', 'cli.js');
  const archive = path.join(root, name);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root,
    TMPDIR: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'),
    LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming'), npm_config_cache: path.join(root, 'cache'),
    npm_config_userconfig: path.join(root, 'npmrc'), npm_config_offline: 'true', npm_config_prefix: path.join(root, 'other'),
  };
  mkdirSync(path.dirname(cli), { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
  copyFileSync('dist/cli.js', cli);
  copyFileSync('package.json', path.join(pkg, 'package.json'));
  for (const alias of ['dsq', 'deltasquad']) {
    if (windows) writeFileSync(path.join(bin, alias + '.cmd'), '"%_prog%" "%dp0%\\node_modules\\deltasquad\\dist\\cli.js" %*\r\n');
    else symlinkSync(cli, path.join(bin, alias));
  }
  const hook = path.join(root, 'release.mjs');
  writeFileSync(hook, `
    import { readFileSync } from 'node:fs';
    if (!process.env.PIPE) {
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
    }
    globalThis.fetch = async (url, options) => {
      console.log('GET', url);
      if (!options.signal || options.redirect !== 'manual') throw Error('Expected bounded fetch');
      if (url === 'https://api.github.com/repos/Niklaus9527/DeltaSquad/releases/latest') return new Response(process.env.META);
      const base = 'https://github.com/Niklaus9527/DeltaSquad/releases/download/v${latest}/';
      if (url === base + 'SHA256SUMS') return new Response(process.env.SUMS);
      if (url === base + '${name}') return new Response(null, {status:302, headers:{location:process.env.REDIRECT || 'https://release-assets.githubusercontent.com/test'}});
      if (url === 'https://release-assets.githubusercontent.com/test') return new Response(readFileSync('${name}'));
      throw Error('Unexpected URL');
    };
  `);
  function run(args: string[], extra: NodeJS.ProcessEnv = {}, target = cli) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, target, ...args],
      { env: { ...env, META: JSON.stringify(metadata), ...extra }, cwd: root, input: '', encoding: 'utf8', shell: false, timeout: 30000 });
    assert.ifError(result.error);
    return result;
  }
  return { run, env, root, archive, pkg, prefix, cli };
}

test('version checks are opt-in, stable-only and never download packages or downgrade', t => {
  const { run } = fixture(t);
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(lock.version, current);
  assert.equal(lock.packages[''].version, current);
  assert.deepEqual(JSON.parse(readFileSync(sessionProtocol, 'utf8')), { version: 1 });
  const version = run(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), current);
  assert.doesNotMatch(version.stdout, /GET/);
  const check = run(['update', '--check'], { PIPE: '1' });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /update available/);
  assert.doesNotMatch(check.stdout, /SHA256SUMS/);
  for (const tag_name of ['v0.0.1', 'v' + current]) {
    const same = run(['update'], { META: JSON.stringify({ ...metadata, tag_name }) });
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /no update needed/);
  }
  for (const fields of [{ prerelease: true }, { draft: true }, { tag_name: 'v1.0.0-alpha' }, { tag_name: 'v1.2.3/other' }]) {
    const invalid = run(['update', '--check'], { META: JSON.stringify({ ...metadata, ...fields }) });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /stable DeltaSquad release/);
  }
});

test('updates require an independent terminal and a regular global npm installation', t => {
  const { run } = fixture(t);
  for (const input of [{ PIPE: '1' }, { DELTASQUAD_ROLE: 'advisor' }, { DELTASQUAD_SESSION_DIR: 'session' }, { DELTASQUAD_ROLE_CONTRACT: 'role' }]) {
    const blocked = run(['update'], input);
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.stdout, /GET/);
  }
  const source = run(['update'], {}, path.resolve('dist/cli.js'));
  assert.notEqual(source.status, 0);
  assert.match(source.stderr, /global npm installation/);
});

test('updates reject missing, duplicate and incorrect checksums and untrusted redirects before installation', t => {
  const { run, archive, pkg } = fixture(t);
  writeFileSync(archive, 'mismatch');
  const row = '1'.repeat(64) + '  ' + name;
  for (const SUMS of [row + '.bak', 'invalid  ' + name, row + '\n' + row]) {
    const result = run(['update'], { SUMS });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SHA256SUMS/);
    assert.doesNotMatch(result.stdout, /\.tgz/);
  }
  assert.match(run(['update'], { SUMS: row, REDIRECT: 'https://example.org/elsewhere' }).stderr, /Unexpected release download host/);
  assert.match(run(['update'], { SUMS: row }).stderr, /checksum mismatch/);
  assert.equal(JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, current);
});

async function pack(f: ReturnType<typeof fixture>, fields: object = {}) {
  const { root, env, archive } = f;
  const { resolveNpmCli } = await import(pathToFileURL(path.resolve('tests/package-smoke.mjs')).href);
  const src = path.join(root, 'new');
  mkdirSync(path.join(src, 'dist'), { recursive: true });
  const manifest = {
    name: 'deltasquad', version: latest, bin: { dsq: 'dist/cli.js', deltasquad: 'dist/cli.js' }, type: 'module',
    scripts: { postinstall: 'node -e "process.exit(1)"' },
    ...fields,
  };
  writeFileSync(path.join(src, 'package.json'), JSON.stringify(manifest));
  writeFileSync(path.join(src, 'dist/cli.js'), `#!/usr/bin/env node\nconsole.log('${latest}');\n`);
  const pack = spawnSync(process.execPath, [resolveNpmCli(), 'pack', '--pack-destination', root, '--ignore-scripts'],
    { cwd: src, env, encoding: 'utf8', shell: false, timeout: 30000 });
  assert.equal(pack.status, 0, pack.stderr);
  const packed = path.join(root, `deltasquad-${manifest.version}.tgz`);
  if (packed !== archive) copyFileSync(packed, archive);
}

test('a redirected alias never authorizes installation', t => {
  const { prefix, run } = fixture(t);
  if (process.platform === 'win32') writeFileSync(path.join(prefix, 'dsq.cmd'), '@echo off');
  else {
    const launcher = path.join(prefix, 'bin', 'dsq');
    unlinkSync(launcher);
    symlinkSync(process.execPath, launcher);
  }
  const result = run(['update']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /SHA256SUMS/);
});

test('an invalid archive or a matching checksum for a mislabeled old package cannot overwrite the current version', async t => {
  const f = fixture(t);
  writeFileSync(f.archive, 'invalid package');
  for (const wrongVersion of [false, true]) {
    if (wrongVersion) await pack(f, { version: '0.0.1' });
    const result = f.run(['update'], { SUMS: checksum(f.archive) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid DeltaSquad archive/);
    assert.doesNotMatch(result.stderr, /reinstall/);
    assert.equal(JSON.parse(readFileSync(path.join(f.pkg, 'package.json'), 'utf8')).version, current);
  }
});

test('npm failure reports the old release and prefix for recovery and releases the lock', async t => {
  const f = fixture(t);
  await pack(f, { engines: { node: '<1' } });
  const { run, archive, prefix } = f;
  const result = run(['update'], { SUMS: checksum(archive) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /npm install failed/);
  assert.ok(result.stderr.includes('/releases/tag/v' + current));
  assert.ok(result.stderr.includes(JSON.stringify(prefix)));
  assert.equal(existsSync(path.join(prefix, '.deltasquad-update.lock')), false);
});

test('verified offline npm update replaces only the executing prefix and preserves user files', async t => {
  const f = fixture(t);
  await pack(f);
  const { run, archive, env, pkg, prefix } = f;
  const config = path.join(env.XDG_CONFIG_HOME!, 'deltasquad', 'config.json');
  mkdirSync(path.dirname(config), { recursive: true });
  writeFileSync(config, 'preserve me');
  const result = run(['update'], { SUMS: checksum(archive) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Updated DeltaSquad/);
  assert.doesNotMatch(result.stdout, /Type UPDATE|stop active roles/);
  assert.equal(JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, latest);
  assert.equal(existsSync(path.join(prefix, '.deltasquad-update.lock')), false);
  assert.equal(existsSync(env.npm_config_prefix!), false);
  assert.equal(readFileSync(config, 'utf8'), 'preserve me');
});

function installedRuntime(t: TestContext) {
  const f = fixture(t);
  cpSync('assets', path.join(f.pkg, 'assets'), { recursive: true });
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  for (const [dir, dep] of Object.entries<{ dev?: boolean }>(lock.packages)) {
    if (dir && !dep.dev) cpSync(dir, path.join(f.pkg, dir), { recursive: true });
  }
  const installation = getInstallation(f.cli, current)!;
  const prepare = () => withInstallationLock(installation, async () => pinBuild(installation));
  return { ...f, installation, prepare };
}

test('concurrent starts share a self-contained build even while npm removes the original', async t => {
  const f = installedRuntime(t);
  const [first, second] = await Promise.all([f.prepare(), f.prepare()]);
  assert.deepEqual(first, second);
  const entry = resolveBuild(f.installation, first);
  assert.notEqual(entry, f.cli);
  const runtime = getInstallation(entry, current)!;
  assert.deepEqual(runtime.pinned, first);
  assert.deepEqual(currentInstallation(runtime), f.installation);
  assert.deepEqual(readdirSync(path.resolve(entry, '../../..')), [first.digest]);
  const denied = f.run(['update'], {}, entry);
  assert.notEqual(denied.status, 0);
  assert.doesNotMatch(denied.stdout, /SHA256SUMS/);
  renameSync(f.pkg, f.pkg + '-old');
  renameSync(path.join(f.root, 'node_modules'), path.join(f.root, 'unused'));
  assert.deepEqual(getInstallation(entry, current), runtime);
  const result = f.run(['setup', '--preset', 'agy-codex', '--yes'], {}, entry);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Saved:/);
  await assert.rejects(f.prepare());
});

test('a queued start revalidates the actual installation after an update releases its lock', async t => {
  const f = installedRuntime(t);
  let delayed: ReturnType<typeof f.prepare>;
  await withInstallationLock(f.installation, async () => {
    delayed = f.prepare();
    const file = path.join(f.pkg, 'package.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), version: latest }));
  });
  await assert.rejects(delayed!, /identity changed/);
  assert.equal(existsSync(path.join(f.prefix, '.deltasquad-runtimes')), false);
});

test('pinning refuses external dependencies, redirects and incomplete assets without publishing partial copies', async t => {
  const f = installedRuntime(t);
  const store = path.join(f.prefix, '.deltasquad-runtimes');
  const marker = path.join(f.pkg, sessionProtocol);
  unlinkSync(marker);
  await assert.rejects(f.prepare(), /Incomplete DeltaSquad package/);
  copyFileSync(sessionProtocol, marker);
  rmSync(path.join(f.pkg, 'node_modules', 'picocolors'), { recursive: true });
  await assert.rejects(f.prepare(), /Missing runtime dependency/);
  symlinkSync(path.resolve('node_modules/picocolors'), path.join(f.pkg, 'node_modules/picocolors'), 'junction');
  await assert.rejects(f.prepare(), /regular files/);
  assert.deepEqual(readdirSync(store), []);
});

test('pinning requires the dispatch guide without invalidating pre-0.14 runtimes', async t => {
  const f = installedRuntime(t);
  const guide = 'assets/guides/dispatch.md';
  unlinkSync(path.join(f.pkg, guide));
  await assert.rejects(f.prepare(), /Incomplete DeltaSquad package/);
  assert.deepEqual(readdirSync(path.join(f.prefix, '.deltasquad-runtimes')), []);

  const manifest = path.join(f.pkg, 'package.json');
  const original = readFileSync(manifest, 'utf8');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), version: '0.13.3' }));
  const legacy = currentInstallation(f.installation);
  const saved = await withInstallationLock(legacy, async () => pinBuild(legacy));
  writeFileSync(manifest, original);
  copyFileSync(guide, path.join(f.pkg, guide));
  const installed = await f.prepare();
  assert.ok(existsSync(path.resolve(resolveBuild(f.installation, installed), '../..', guide)));
  assert.ok(existsSync(resolveBuild(f.installation, saved)));
});

test('only verified builds under the same prefix may be resolved or reused', async t => {
  const f = installedRuntime(t);
  const build = await f.prepare();
  const entry = resolveBuild(f.installation, build);
  const root = path.resolve(entry, '../..');
  for (const patch of [{ digest: '../escape' }, { installation: '0'.repeat(64) }, { version: latest }]) {
    assert.throws(() => resolveBuild(f.installation, { ...build, ...patch }));
  }
  writeFileSync(path.join(root, 'assets/roles/advisor.md'), 'changed');
  assert.throws(() => resolveBuild(f.installation, build), /integrity mismatch/);
  await assert.rejects(f.prepare(), /integrity mismatch/);
  renameSync(root, root + '-changed');
  symlinkSync(f.pkg, root, 'junction');
  assert.throws(() => resolveBuild(f.installation, build), /integrity mismatch/);
  await assert.rejects(f.prepare(), /integrity mismatch/);
});

function isolatedSession(t: TestContext) {
  const f = installedRuntime(t);
  for (const key of ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA']) {
    const original = process.env[key];
    process.env[key] = f.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const role = { cli: 'custom', model: 'node --version' };
  writeGlobalConfig({ version: 1, roles: { advisor: role, builder: role, reviewer: role } });
  const core = { id: 'isolated', pid: process.pid };
  const hc = new class extends HcClient { async coreIdentity() { return core; } }();
  const s = initSession(f.root, 'pinned');
  const state = newRuntime(s, core);
  const open = () => prepareLaunch(s.workspace, s.sessionId, {}, f.installation, hc);
  const update = (compatible = true) => checkUpdate(f.installation, compatible, hc);
  return { ...f, hc, s, state, open, update };
}

test('an active launch is protected before it has a provider, and a delayed writer can finish a stop', async t => {
  const { hc, s, open, update } = isolatedSession(t);
  const { execution } = await open();
  assert.ok(execution);
  await assert.rejects(update(false), /Incompatible/);
  const recheck = await update();
  assert.equal(recheck().active, 1);
  const runtime = readRuntime(s)!;
  delete runtime.execution!.launching;
  runtime.writer = { id: randomUUID(), pid: process.pid, createdAt: Date.now(), generation: performance.timeOrigin, revoked: true };
  persistRuntime(s, runtime);
  assert.equal(recheck().active, 1);
  await withinSession({ dir: s.dir, execution }, () => releaseSessionWriter(s, runtime.writer!.id, hc));
  assert.equal(readRuntime(s)?.execution, undefined);
  assert.equal((await update(false))().active, 0);
});

test('no delayed control, metadata or runtime write survives a same-build restart or a cutover', async t => {
  const { hc, s, open, update } = isolatedSession(t);
  const { execution } = await open();
  const recheck = await update();
  const commit = await prepareTransition(s, hc);
  const runtime = readRuntime(s)!;
  const metadata = path.join(s.dir, 'session.json');
  const prior = readFileSync(metadata);
  for (const digest of [execution!.digest, '2'.repeat(64)]) {
    runtime.execution = { ...execution!, digest, generation: randomUUID() };
    persistRuntime(s, runtime);
    assert.throws(recheck, /session changed/i);
    await withinSession({ dir: s.dir, execution }, async () => {
      await assert.rejects(commit(async state => { state.stopping = true; }), /execution changed/i);
      await assert.rejects(withCurrentSession(s, () => assert.fail('stale approval')), /execution changed/i);
      await assert.rejects(resumeSession(s, {}), /execution changed/i);
    });
    assert.deepEqual(readRuntime(s), runtime);
    assert.deepEqual(readFileSync(metadata), prior);
  }
});

const missingTerminal = async (): Promise<never> => {
  throw new HcError('get', { ok: false, code: 3, stdout: '', stderr: '{"error":{"kind":"not_found"}}' });
};

function unpinnedSession(t: TestContext) {
  const f = isolatedSession(t);
  const { hc, s, state } = f;
  const provider = state.providers['advisor/1'] = { address: 't1', instance: randomUUID(), phase: 'running',
    cli: 'custom', model: 'node --version', cwd: s.workspace };
  const terminal = { address: provider.address, cwd: s.workspace, state: 'finished',
    labels: roleLabels(s, state, 'advisor/1', provider) };
  hc.getTerminal = async () => terminal;
  persistRuntime(s, state);
  return { ...f, provider, terminal };
}

test('update ignores a confirmed finished unpinned Advisor without modifying the session', async t => {
  const { hc, s, state, update } = unpinnedSession(t);
  const recheck = await update(false);
  hc.getTerminal = async () => assert.fail('no Core calls under the installation lock');
  assert.equal(recheck().active, 0);
  assert.deepEqual(readRuntime(s), state);
});

test('update requires proof of absence when an unpinned terminal disappears', async t => {
  const { hc, update, terminal, provider } = unpinnedSession(t);
  hc.getTerminal = missingTerminal;
  hc.listTerminals = async (filters, all, options) => {
    assert.deepEqual(filters, { ds_instance: provider.instance });
    assert.ok(all && options?.confirmAbsence);
    return [];
  };
  assert.equal((await update())().active, 0);
  hc.listTerminals = async () => [terminal];
  await assert.rejects(update(), /Cannot verify/);
  hc.listTerminals = async () => { throw new Error('Core unavailable'); };
  await assert.rejects(update(), /Core unavailable/);
});

test('an absent unpinned role on a replacement Core cannot prove the original session idle', async t => {
  const { hc, update } = unpinnedSession(t);
  hc.getTerminal = missingTerminal;
  hc.listTerminals = async () => {
    hc.coreIdentity = async () => ({ id: 'replacement', pid: process.pid });
    return [];
  };
  await assert.rejects(update(), /Core changed/);
});

test('an unpinned session still blocks update on a live role, uncertain ownership or a different Core', async t => {
  const { hc, terminal, update } = unpinnedSession(t);
  terminal.state = 'live';
  await assert.rejects(update(), /Unpinned/);
  terminal.state = 'finished';
  terminal.labels.ds_instance = randomUUID();
  await assert.rejects(update(), /pinned.*Cannot verify/);
  hc.coreIdentity = async () => ({ id: 'other', pid: process.pid });
  await assert.rejects(update(), /original Core/);
});

test('a finished unpinned role cannot hide unfinished work or a change before installation', async t => {
  const { s, state, update, provider } = unpinnedSession(t);
  const recheck = await update();
  persistRuntime(s, { ...state, providers: { 'advisor/1': { ...provider, instance: randomUUID() } } });
  assert.throws(recheck, /session changed/i);
  for (const change of [
    { writer: { pid: process.pid } },
    { stopping: true },
    { assignments: { one: { state: 'dispatch_unknown' } } },
    { providers: { 'advisor/1': { ...provider, phase: 'starting' } } },
  ]) {
    persistRuntime(s, { ...state, ...change } as typeof state);
    await assert.rejects(update(), /Unpinned/);
    assert.throws(recheck, /Unpinned|session changed/);
  }
  persistRuntime(s, { ...state, providers: { 'advisor/1': { ...provider, instance: '' } } });
  await assert.rejects(update(), /Cannot verify/);
  persistRuntime(s, state);
  mkdirSync(path.join(s.dir, 'control'), { recursive: true });
  writeFileSync(path.join(s.dir, 'control/preflight.json'),
    JSON.stringify({ id: randomUUID(), status: 'waiting', until: Date.now() + 60000 }));
  assert.throws(recheck, /Unpinned/);
});

test('legacy stopped sessions keep the original Gate on adoption, running or malformed records defer updates', async t => {
  const { s, state, open, update } = isolatedSession(t);
  writeFileSync(path.join(s.dir, '01-requirements.md'), 'Test the first upgrade.');
  const gate = requestApproval(s, 1);
  const original = pendingApproval(s);
  assert.equal(original?.id, gate.id);
  persistRuntime(s, { ...state, stopping: true });
  await assert.rejects(update(), /Unpinned/);
  await assert.rejects(open(), /Unpinned/);
  for (const damage of [{ providers: undefined }, { assignments: { task: { state: 'future' } } }, { coreId: '' }]) {
    persistRuntime(s, { ...state, ...damage } as typeof state);
    await assert.rejects(update(), /Cannot establish/);
    await assert.rejects(open(), /Cannot establish/);
  }
  persistRuntime(s, state);
  assert.equal((await update())().active, 0);
  assert.ok((await open()).execution);
  assert.deepEqual(pendingApproval(s), original);
  assert.equal((await update())().active, 1);
});
