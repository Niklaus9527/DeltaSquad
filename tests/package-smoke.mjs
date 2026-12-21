import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const metadata = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8'));
const archive = `${metadata.name}-${metadata.version}.tgz`;
const installers = ['install.sh', 'install.ps1'];
const checksum = contents => createHash('sha256').update(contents).digest('hex');

function withTemp(prefix, run) {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function npmEnvironment(directory) {
  return {
    ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory,
    npm_config_cache: path.join(directory, 'npm-cache'), npm_config_userconfig: path.join(directory, 'npmrc'),
  };
}

export function resolveNpmCli(env = process.env) {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    env.npm_execpath,
    path.join(nodeDir, 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(nodeDir, '../lib/node_modules/npm/bin/npm-cli.js'),
    ...(env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => path.join(directory, process.platform === 'win32' ? 'npm.cmd' : 'npm')),
  ];
  for (const candidate of candidates.filter(Boolean)) {
    if (!existsSync(candidate)) continue;
    const resolved = realpathSync(candidate);
    if (path.basename(resolved) === 'npm-cli.js') return resolved;
    const besideShim = path.join(path.dirname(resolved), 'node_modules/npm/bin/npm-cli.js');
    if (path.basename(resolved).toLowerCase() === 'npm.cmd' && existsSync(besideShim)) return besideShim;
  }
  throw new Error('Cannot locate npm-cli.js for the selected Node.js runtime');
}

export function resolveEntry(entry, installedCli, platform = process.platform) {
  assert.ok(existsSync(entry), `Missing installed command ${entry}`);
  if (platform !== 'win32') {
    assert.equal(realpathSync(entry), realpathSync(installedCli), 'Installed command points to a different CLI');
    return { binary: entry, args: [] };
  }
  const wrapper = readFileSync(entry, 'utf8');
  const targets = [...wrapper.matchAll(/"((?:%dp0%|%~dp0)[^"\r\n]*\.js)"\s+%\*\s*$/gim)]
    .map(match => match[1].replace(/^%dp0%|^%~dp0/i, '').replace(/^[/\\]+/, ''));
  assert.equal(new Set(targets).size, 1, 'Unsupported or ambiguous Windows command wrapper');
  assert.ok(!/[%\0\r\n]/.test(targets[0]), 'Unsafe Windows command target');
  const target = path.resolve(path.dirname(entry), ...targets[0].split(/[/\\]/));
  assert.equal(realpathSync(target), realpathSync(installedCli), 'Installed wrapper points to a different CLI');
  return { binary: process.execPath, args: [target] };
}

function execute(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: 'utf8', shell: false, timeout: 180000, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${path.basename(binary)} failed (${result.status})\n${result.stderr}`);
  return result.stdout;
}

export function verifyArtifact(tarball, { release = false } = {}) {
  assert.equal(path.basename(tarball), archive, 'Unexpected package name or version');
  const directory = path.dirname(tarball);
  const sums = readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/);
  function verify(name) {
    const contents = readFileSync(path.join(directory, name));
    const digest = checksum(contents);
    const matching = sums.filter(line => line.endsWith(`  ${name}`));
    assert.deepEqual(matching, [`${digest}  ${name}`], `Invalid or duplicate ${name} checksum`);
    if (name !== archive) assert.doesNotMatch(contents.toString(), /@[A-Z0-9_]+@/, `Unexpanded ${name} token`);
    return digest;
  }
  const digest = verify(archive);
  if (release) installers.forEach(verify);
  return digest;
}

export function packCandidate(directory) {
  const destination = path.resolve(directory);
  mkdirSync(destination, { recursive: true });
  assert.equal(readdirSync(destination).length, 0, 'Candidate output directory must be empty');
  return withTemp('dsq-pack-', temporary => {
    const env = npmEnvironment(temporary);
    const output = execute(process.execPath, [resolveNpmCli(), 'pack', '--json', '--pack-destination', destination], { cwd: source, env });
    const entries = JSON.parse(output);
    assert.equal(entries.length, 1, 'Expected exactly one package');
    assert.equal(entries[0].filename, archive, 'Unexpected npm pack output');
    const tarball = path.join(destination, archive);
    const digest = checksum(readFileSync(tarball));
    const sums = [`${digest}  ${archive}`];
    const runtime = JSON.parse(readFileSync(path.join(source, 'assets/install/node.json'), 'utf8'));
    const values = { DSQ_VERSION: metadata.version, DSQ_SHA256: digest, NODE_VERSION: runtime.version };
    for (const [platform, target] of Object.entries(runtime.targets)) values[`NODE_${platform.replaceAll('-', '_').toUpperCase()}_SHA`] = target.sha256;
    for (const name of installers) {
      const template = readFileSync(path.join(source, 'assets/install', name), 'utf8');
      const text = template.replace(/@([A-Z0-9_]+)@/g, (token, key) => {
        assert.ok(Object.hasOwn(values, key), `Unknown installer token ${token}`);
        return values[key];
      });
      writeFileSync(path.join(destination, name), text, { flag: 'wx' });
      sums.push(`${checksum(text)}  ${name}`);
    }
    writeFileSync(path.join(destination, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx' });
    return { tarball, sha256: verifyArtifact(tarball, { release: true }) };
  });
}

export function candidatePath(input) {
  const requested = path.resolve(input);
  return statSync(requested).isDirectory() ? path.join(requested, archive) : requested;
}

export function smokeCandidate(input, options) {
  const tarball = candidatePath(input);
  const sha256 = verifyArtifact(tarball, options);
  const npmCli = resolveNpmCli();
  return withTemp('dsq-package-smoke-', temporary => {
    const prefix = path.join(temporary, 'prefix');
    const work = path.join(temporary, 'outside-source');
    mkdirSync(work);
    const bin = process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
    const env = {
      ...npmEnvironment(temporary), HOME: temporary, USERPROFILE: temporary,
      XDG_CONFIG_HOME: path.join(temporary, 'config'), XDG_STATE_HOME: path.join(temporary, 'state'),
      XDG_DATA_HOME: path.join(temporary, 'data'), XDG_RUNTIME_DIR: path.join(temporary, 'runtime'),
      APPDATA: path.join(temporary, 'roaming'), LOCALAPPDATA: path.join(temporary, 'local'),
      PATH: [bin, path.dirname(process.execPath), process.env.PATH || ''].join(path.delimiter),
    };
    execute(process.execPath, [npmCli, 'install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', tarball], { cwd: work, env });
    const packageDir = process.platform === 'win32' ? path.join(prefix, 'node_modules', metadata.name) : path.join(prefix, 'lib/node_modules', metadata.name);
    const installed = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    assert.equal(installed.name, metadata.name);
    assert.equal(installed.version, metadata.version);
    const cli = path.join(packageDir, 'dist/cli.js');
    let command;
    for (const alias of ['dsq', 'deltasquad']) {
      const entry = path.join(bin, alias + (process.platform === 'win32' ? '.cmd' : ''));
      command = resolveEntry(entry, cli);
      assert.equal(execute(command.binary, [...command.args, '--version'], { cwd: work, env }).trim(), metadata.version);
    }
    for (const role of ['advisor', 'builder', 'reviewer']) assert.ok(readFileSync(path.join(packageDir, 'assets/roles', `${role}.md`), 'utf8').length > 0);
    assert.ok(readFileSync(path.join(packageDir, 'assets/guides/dispatch.md'), 'utf8').includes('Explicit dispatch'));
    const preset = readdirSync(path.join(packageDir, 'assets/presets')).find(name => name.endsWith('.json'));
    assert.ok(preset, 'Installed presets are missing');
    const name = JSON.parse(readFileSync(path.join(packageDir, 'assets/presets', preset), 'utf8')).name;
    const setup = execute(command.binary, [...command.args, 'setup', '--preset', name, '--yes'], { cwd: work, env });
    assert.match(setup, /Saved:/);
    assert.equal(existsSync(path.join(work, '.workflow')), false);
    return { tarball, sha256, platform: process.platform, node: process.version, version: metadata.version, checks: 6, failedChecks: 0 };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , first, directory] = process.argv;
  assert.ok(first, 'Usage: node tests/package-smoke.mjs <tarball or directory> | --pack <empty directory> | --roundtrip');
  if (first === '--pack') {
    assert.ok(directory, 'Packing requires an output directory');
    console.log(JSON.stringify(packCandidate(directory)));
  } else if (first === '--roundtrip') {
    const { tarball, ...result } = withTemp('dsq-roundtrip-', output => smokeCandidate(packCandidate(output).tarball));
    console.log(JSON.stringify({ archive: path.basename(tarball), ...result, passed: result.checks, failed: result.failedChecks, skipped: 0 }));
  } else {
    console.log(JSON.stringify(smokeCandidate(first)));
  }
}
