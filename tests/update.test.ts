import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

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
  function run(args: string[], extra: NodeJS.ProcessEnv = {}, input = 'UPDATE\n', target = cli) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, target, ...args],
      { env: { ...env, META: JSON.stringify(metadata), ...extra }, cwd: root, input, encoding: 'utf8', shell: false, timeout: 30000 });
    assert.ifError(result.error);
    return result;
  }
  return { run, env, root, archive, pkg, prefix };
}

test('version checks are opt-in, stable-only and never download packages or downgrade', t => {
  const { run } = fixture(t);
  assert.doesNotMatch(run(['--version']).stdout, /GET/);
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

test('updates require a human, a global package and explicit confirmation', t => {
  const { run } = fixture(t);
  for (const input of [{ PIPE: '1' }, { DELTASQUAD_ROLE: 'advisor' }]) {
    const blocked = run(['update'], input);
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.stdout, /GET/);
  }
  const source = run(['update'], {}, 'UPDATE\n', path.resolve('dist/cli.js'));
  assert.notEqual(source.status, 0);
  assert.match(source.stderr, /global npm installation/);
  const cancelled = run(['update'], {}, 'no\n');
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /cancelled/);
  assert.doesNotMatch(cancelled.stdout, /SHA256SUMS/);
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
  assert.equal(JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, latest);
  assert.equal(existsSync(path.join(prefix, '.deltasquad-update.lock')), false);
  assert.equal(existsSync(env.npm_config_prefix!), false);
  assert.equal(readFileSync(config, 'utf8'), 'preserve me');
});
