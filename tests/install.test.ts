import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dependencyPlan, installDependencies, prependManagedBinPath, applyToolPaths, type Dependency } from '../src/setup.js';
import { configDir, stateRoot, type GlobalConfig } from '../src/config.js';

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq install '));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'), APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') };
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH' || name === 'DELTASQUAD_EXECUTABLES') delete env[name];
  env.PATH = path.dirname(process.execPath);
  const command = { cli: 'custom', model: '"' + process.execPath.replaceAll('\\', '\\\\') + '" -e ""' };
  const config: GlobalConfig = { version: 1, roles: { advisor: command, builder: command, reviewer: command } };
  return { root, env, config };
}
function executable(directory: string, name: string, body: string): string {
  mkdirSync(directory, { recursive: true });
  const script = '#!/usr/bin/env node\n' + body + '\n';
  if (process.platform === 'win32') {
    writeFileSync(path.join(directory, name + '.js'), script);
    writeFileSync(path.join(directory, name + '.cmd'), '@echo off\r\n"%dp0%' + name + '.js" %*\r\n');
    return path.join(directory, name + '.cmd');
  }
  const entry = path.join(directory, name);
  writeFileSync(entry, script, { mode: 0o755 });
  return entry;
}
function plugin(env: NodeJS.ProcessEnv, install: 'npm' | 'manual' = 'npm', minimumNode = 20): GlobalConfig {
  const directory = path.join(configDir(env), 'adapters');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'fixture-plugin.json'), JSON.stringify({
    version: 1, id: 'fixture-plugin', displayName: 'Fixture plugin', familyHint: 'fixture', isolation: 'prompt-only', binary: 'fixture-plugin',
    install: { kind: install, ...(install === 'npm' ? { package: '@fixture/agent' } : {}), minimumNode,
      hint: 'Install fixture from the official channel', login: 'Run fixture-plugin login', docs: 'https://install.invalid/plugin' },
    auth: { args: ['auth', 'status'], requiredPattern: 'not logged in' }, models: [],
    argv: { base: ['fixture-plugin'], advisor: ['{PROMPT}'], builder: ['{PROMPT}'], reviewer: ['{PROMPT}'] },
  }));
  const selected = { cli: 'fixture-plugin', model: '' };
  return { version: 1, roles: { advisor: selected, builder: selected, reviewer: selected } };
}
function dependency(body: string, binary = 'fixture'): Dependency {
  return {
    id: binary, available: false, installable: true, installKind: 'core', authentication: 'unknown',
    documentation: 'https://install.invalid/help', login: 'No account required', hint: 'Install verified infrastructure',
    recipe: { binary, version: '1.0.0', minimumVersion: '1.0.0', documentation: 'https://install.invalid/help', login: 'No account required', platforms: {} },
    artifact: { kind: 'binary', source: 'https://install.invalid/binary', integrity: 'sha256-' + createHash('sha256').update(body).digest('base64') },
  };
}
const nativeFixture = { skip: process.platform === 'win32' ? 'POSIX executable payload; Windows archive installation is verified by platform acceptance' : false };

test('plans select plain/TUI/GUI infrastructure and deduplicate CLI plugins', async () => {
  const { root, env, config } = fixture();
  try {
    assert.deepEqual((await dependencyPlan(config, 'plain', env)).map(item => item.id), ['hc', 'custom']);
    assert.deepEqual((await dependencyPlan(config, 'tui', env)).map(item => item.id), ['hc', 'herdr', 'custom']);
    for (const [platform, arch] of [['darwin', 'x64'], ['win32', 'arm64']] as const) {
      const plan = await dependencyPlan(config, 'gui', env, platform, arch);
      assert.deepEqual(plan.map(item => item.id), ['hc', 'herdr-app', 'custom']);
      assert.equal(plan[1].installable, false);
      assert.equal(plan[1].installKind, 'manual');
      assert.equal(plan[1].documentation, 'https://herdr.dev/download/');
      assert.match(plan[1].login, /grant host permissions/);
    }
    await assert.rejects(dependencyPlan(config, 'wrong' as 'plain', env), /Unsupported interface/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('core manifest contains exactly hc and herdr with verified platform metadata', () => {
  const assets = path.resolve('assets/install');
  const core = JSON.parse(readFileSync(path.join(assets, 'core.json'), 'utf8'));
  assert.deepEqual(Object.keys(core).sort(), ['hc', 'herdr']);
  assert.equal(existsSync(path.join(assets, 'components.json')), false);
  for (const recipe of Object.values(core) as Array<{ platforms: Record<string, { source: string; integrity: string }> }>) {
    for (const artifact of Object.values(recipe.platforms)) {
      assert.equal(new URL(artifact.source).protocol, 'https:');
      assert.match(artifact.integrity, /^sha256-[A-Za-z0-9+/]{43}=$/);
    }
  }
});

test('custom dependency checks every distinct role command and reports missing commands without throwing', async () => {
  const { root, env, config } = fixture();
  config.roles.builder = { cli: 'custom', model: 'definitely-missing-fixture-binary --literal' };
  try {
    const custom = (await dependencyPlan(config, 'plain', env)).find(item => item.id === 'custom')!;
    assert.equal(custom.available, false);
    assert.equal(custom.installable, false);
    assert.equal(custom.authentication, 'unknown');
    assert.match(custom.hint, /executable|command|PATH/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('declarative plugins propagate verified, required and unknown authentication and deduplicate CLI selection', async () => {
  const { root, env } = fixture();
  const config = plugin(env);
  const bin = path.join(root, 'bin');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    for (const [body, expected] of [
      ['process.exit(0)', 'verified'],
      ['console.error("Not logged in"); process.exit(1)', 'required'],
      ['console.error("network unavailable"); process.exit(1)', 'unknown'],
    ]) {
      executable(bin, 'fixture-plugin', body);
      const selected = (await dependencyPlan(config, 'plain', env)).filter(item => item.id === 'fixture-plugin');
      assert.equal(selected.length, 1);
      assert.equal(selected[0].available, true);
      assert.equal(selected[0].authentication, expected);
      assert.equal(selected[0].installKind, 'npm');
      assert.equal(selected[0].package, '@fixture/agent');
    }
    rmSync(bin, { recursive: true, force: true });
    const missing = (await dependencyPlan(config, 'plain', env)).find(item => item.id === 'fixture-plugin')!;
    assert.equal(missing.available, false);
    assert.equal(missing.authentication, 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('outdated infrastructure remains untouched while replacement enters plan', async () => {
  const { root, env, config } = fixture();
  const bin = path.join(root, 'bin');
  const entry = executable(bin, 'hc', 'console.log("hc 0.0.1")');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    const [item] = await dependencyPlan(config, 'plain', env);
    assert.equal(item.detectedVersion, '0.0.1');
    assert.equal(item.available, false);
    assert.equal(item.installable, true);
    assert.ok(existsSync(entry));
    executable(bin, 'hc', 'console.log("hc 99.0.0")');
    assert.equal((await dependencyPlan(config, 'plain', env))[0].available, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('managed PATH ignores corrupt legacy metadata, absent directories and empty segments', () => {
  const { root, env } = fixture();
  try {
    mkdirSync(configDir(env), { recursive: true });
    writeFileSync(path.join(configDir(env), 'tools.json'), '{invalid');
    delete env.PATH;
    env.Path = '';
    assert.doesNotThrow(() => prependManagedBinPath(env));
    assert.equal(env.Path, '');
    assert.equal(env.PATH, undefined);
    const bin = path.join(stateRoot(env), 'bin');
    const npmBin = path.join(stateRoot(env), 'npm', ...(process.platform === 'win32' ? [] : ['bin']));
    mkdirSync(bin, { recursive: true });
    mkdirSync(npmBin, { recursive: true });
    env.Path = [bin, '', path.dirname(process.execPath), bin, ''].join(path.delimiter);
    applyToolPaths(env);
    assert.deepEqual(env.Path.split(path.delimiter), [bin, npmBin, path.dirname(process.execPath)]);
    assert.equal(env.DELTASQUAD_EXECUTABLES, undefined);
    assert.equal(applyToolPaths, prependManagedBinPath);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('authorization, HTTPS and digest validation precede downloading or disk writes', async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return new Response('changed'); };
  try {
    await assert.rejects(installDependencies([], false, env), /explicit authorization/);
    const item = dependency('expected');
    item.artifact!.source = 'http://install.invalid/binary';
    await assert.rejects(installDependencies([item], true, env), /HTTPS|Unverified/);
    assert.equal(fetched, 0);
    item.artifact!.source = 'https://install.invalid/binary';
    item.artifact!.integrity = 'sha256-bad';
    await assert.rejects(installDependencies([item], true, env), /integrity/i);
    assert.equal(fetched, 0);
    item.artifact!.integrity = dependency('expected').artifact!.integrity;
    await assert.rejects(installDependencies([item], true, env), /checksum mismatch/);
    assert.equal(existsSync(stateRoot(env)), false);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('HTTPS redirects reject downgrade and stop after five redirects', async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async () => { calls++; return new Response(null, { status: 302, headers: { location: 'http://install.invalid/untrusted' } }); };
    await assert.rejects(installDependencies([dependency('expected')], true, env), /HTTPS/);
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(null, { status: 302, headers: { location: '/next' } }); };
    await assert.rejects(installDependencies([dependency('expected')], true, env), /redirects/i);
    assert.equal(calls, 6);
    assert.equal(existsSync(stateRoot(env)), false);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('verified native installation commits directly to managed bin and reuses an available item', nativeFixture, async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  const body = '#!/usr/bin/env node\nconsole.log("fixture 1.0.0");\n';
  const item = dependency(body);
  globalThis.fetch = async () => new Response(body);
  try {
    await installDependencies([item], true, env);
    assert.equal(item.available, true);
    assert.equal(item.path, path.join(stateRoot(env), 'bin', 'fixture'));
    assert.equal(readFileSync(item.path!, 'utf8'), body);
    assert.deepEqual(readdirSync(path.join(stateRoot(env), 'bin')), ['fixture']);
    assert.equal(existsSync(path.join(configDir(env), 'tools.json')), false);
    assert.equal(env.PATH!.split(path.delimiter)[0], path.dirname(item.path!));
    globalThis.fetch = async () => { throw new Error('must reuse'); };
    await installDependencies([item], true, env);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('SHA-512 and relative HTTPS redirects install verified payloads', nativeFixture, async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  const body = '#!/usr/bin/env node\nconsole.log("fixture 1.0.0");\n';
  const item = dependency(body);
  item.artifact!.integrity = 'sha512-' + createHash('sha512').update(body).digest('base64');
  let calls = 0;
  globalThis.fetch = async url => {
    calls++;
    if (calls === 1) return new Response(null, { status: 307, headers: { location: '/verified' } });
    assert.equal(String(url), 'https://install.invalid/verified');
    return new Response(body);
  };
  try {
    await installDependencies([item], true, env);
    assert.equal(item.available, true);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('archive aliases commit as the canonical executable name', nativeFixture, async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  const payload = path.join(root, 'archive');
  mkdirSync(payload);
  executable(payload, 'herdr-core', 'console.log("hc 1.0.0")');
  const archive = path.join(root, 'payload.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', payload, 'herdr-core'], { shell: false });
  const data = readFileSync(archive);
  const item = dependency('', 'hc');
  item.artifact = { kind: 'tar', source: 'https://install.invalid/core', integrity: 'sha256-' + createHash('sha256').update(data).digest('base64'), executable: 'herdr-core', alias: true };
  env.PATH = [env.PATH, '/usr/bin', '/bin'].join(path.delimiter);
  globalThis.fetch = async () => new Response(data);
  try {
    await installDependencies([item], true, env);
    assert.equal(item.path, path.join(stateRoot(env), 'bin', 'hc'));
    assert.deepEqual(readdirSync(path.dirname(item.path!)), ['hc']);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('incompatible staged executable preserves committed target and cleans only staging', nativeFixture, async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  const bin = path.join(stateRoot(env), 'bin');
  const entry = executable(bin, 'fixture', 'console.log("fixture 1.0.0")');
  const original = readFileSync(entry, 'utf8');
  const body = '#!/usr/bin/env node\nconsole.log("fixture 0.0.1");\n';
  globalThis.fetch = async () => new Response(body);
  try {
    await assert.rejects(installDependencies([dependency(body)], true, env), /compatible|version/i);
    assert.equal(readFileSync(entry, 'utf8'), original);
    assert.deepEqual(readdirSync(bin), ['fixture']);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('concurrent successful and failed installs preserve successful commit for the same binary', nativeFixture, async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  const goodBody = '#!/usr/bin/env node\nconsole.log("fixture 1.0.0");\n';
  const badBody = '#!/usr/bin/env node\nconst fs=require("node:fs");const end=Date.now()+5000;const timer=setInterval(()=>{if(fs.existsSync(process.env.FIXTURE_COMMITTED_TARGET)){clearInterval(timer);console.log("fixture 0.0.1")}else if(Date.now()>end){clearInterval(timer);process.exit(3)}},10);\n';
  const good = dependency(goodBody);
  const bad = dependency(badBody);
  bad.artifact!.source += '-bad';
  globalThis.fetch = async url => new Response(String(url).endsWith('-bad') ? badBody : goodBody);
  try {
    const outcomes = await Promise.allSettled([installDependencies([good], true, { ...env }), installDependencies([bad], true, { ...env, FIXTURE_COMMITTED_TARGET: path.join(stateRoot(env), 'bin', 'fixture') })]);
    assert.equal(outcomes[0].status, 'fulfilled');
    assert.equal(outcomes[1].status, 'rejected');
    assert.equal(readFileSync(path.join(stateRoot(env), 'bin', 'fixture'), 'utf8'), goodBody);
    assert.deepEqual(readdirSync(path.join(stateRoot(env), 'bin')), ['fixture']);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('failed download preserves configuration and creates no workflow directory', async () => {
  const { root, env } = fixture();
  const previous = globalThis.fetch;
  mkdirSync(configDir(env), { recursive: true });
  const existing = path.join(configDir(env), 'config.json');
  writeFileSync(existing, 'user original');
  globalThis.fetch = async () => { throw new Error('network unavailable'); };
  try {
    await assert.rejects(installDependencies([dependency('expected')], true, env), /network unavailable/);
    assert.equal(readFileSync(existing, 'utf8'), 'user original');
    assert.equal(existsSync(path.join(root, '.workflow')), false);
  } finally { globalThis.fetch = previous; rmSync(root, { recursive: true, force: true }); }
});

test('npm plugin installation enforces minimum Node before invoking npm', async () => {
  const { root, env } = fixture();
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node')!;
  const config = plugin(env, 'npm', 22);
  try {
    Object.defineProperty(process.versions, 'node', { ...descriptor, value: '20.20.0' });
    const plan = await dependencyPlan(config, 'plain', env);
    assert.equal(plan.some(item => item.id === 'node'), false);
    const item = plan.find(item => item.id === 'fixture-plugin')!;
    await assert.rejects(installDependencies([item], true, env), /Node.*22|22.*Node/i);
    assert.equal(existsSync(stateRoot(env)), false);
  } finally { Object.defineProperty(process.versions, 'node', descriptor); rmSync(root, { recursive: true, force: true }); }
});

test('npm plugins use managed prefix and literal package arguments and recheck availability', async () => {
  const { root, env } = fixture();
  const config = plugin(env);
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'npm-args.json');
  env.PATH = bin + path.delimiter + env.PATH;
  env.FIXTURE_ARGS = log;
  executable(bin, 'npm', [
    "const fs = require('node:fs'), path = require('node:path');",
    "const args = process.argv.slice(2); fs.writeFileSync(process.env.FIXTURE_ARGS, JSON.stringify(args));",
    "const prefix = args[args.indexOf('--prefix') + 1];",
    "const bin = path.join(prefix, ...(process.platform === 'win32' ? [] : ['bin'])); fs.mkdirSync(bin, {recursive: true});",
    "const body = '#!/usr/bin/env node\\nprocess.exit(0)\\n';",
    "if (process.platform === 'win32') {",
    "fs.writeFileSync(path.join(bin,'fixture-plugin.js'), body);",
    "fs.writeFileSync(path.join(bin,'fixture-plugin.cmd'), '@echo off\\r\\n\"%dp0%fixture-plugin.js\" %*\\r\\n');",
    "} else fs.writeFileSync(path.join(bin,'fixture-plugin'), body, {mode:0o755});",
  ].join('\n'));
  try {
    const item = (await dependencyPlan(config, 'plain', env)).find(item => item.id === 'fixture-plugin')!;
    for (const invalid of ['--global', '--prefix', 'file:other', 'name@latest', '../local']) {
      await assert.rejects(installDependencies([{ ...item, package: invalid }], true, env), /Invalid npm package/);
      assert.equal(existsSync(log), false);
    }
    await installDependencies([item], true, env);
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), ['install', '--global', '--prefix', path.join(stateRoot(env), 'npm'), '--no-audit', '--no-fund', '@fixture/agent']);
    assert.equal(item.available, true);
    assert.ok(item.path?.startsWith(path.join(stateRoot(env), 'npm')));
    assert.equal(item.authentication, 'verified');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('npm success without executable is rejected and manual items need no installation', async () => {
  const { root, env } = fixture();
  const config = plugin(env);
  const bin = path.join(root, 'bin');
  executable(bin, 'npm', 'process.exit(0)');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    const item = (await dependencyPlan(config, 'plain', env)).find(item => item.id === 'fixture-plugin')!;
    await assert.rejects(installDependencies([item], true, env), /available|verify|verified|found|installed/i);
    const manualConfig = plugin(env, 'manual');
    const manual = (await dependencyPlan(manualConfig, 'plain', env)).find(item => item.id === 'fixture-plugin')!;
    assert.equal(manual.installable, false);
    await installDependencies([manual], true, env);
    assert.equal(manual.available, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('unattended setup keeps diagnostics and config but fails when an explicitly requested install fails', () => {
  const { root, env } = fixture();
  const bin = path.join(root, 'bin');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const run = (...extra: string[]) => spawnSync(process.execPath, [cli, 'setup', '--preset', 'agy-codex', '--ui', 'plain', '--yes', ...extra],
    { cwd: root, env, encoding: 'utf8', timeout: 20000, shell: false });
  try {
    executable(bin, 'hc', 'console.log("hc 99.0.0")');
    executable(bin, 'npm', 'console.error("fixture install failure"); process.exit(9)');
    // Hide real provider CLIs even if they share the Node installation directory.
    if (process.platform !== 'win32') symlinkSync(process.execPath, path.join(bin, 'node'));
    env.PATH = bin;
    const failed = run('--install-deps');
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /Installation incomplete:.*fixture install failure/);
    assert.match(failed.stdout, /MISSING/);
    assert.match(failed.stdout, /Saved:/);
    assert.equal(JSON.parse(readFileSync(path.join(configDir(env), 'config.json'), 'utf8')).roles.builder.cli, 'codex');

    const diagnosticsOnly = run();
    assert.equal(diagnosticsOnly.status, 0, diagnosticsOnly.stderr);
    assert.doesNotMatch(diagnosticsOnly.stderr, /fixture install failure/);
    executable(bin, 'codex', 'process.exit(0)');
    const manualOnly = run('--install-deps');
    assert.equal(manualOnly.status, 0, manualOnly.stderr);
    assert.match(manualOnly.stdout, /agy: missing/);
    assert.doesNotMatch(manualOnly.stderr, /fixture install failure/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function runInteractive(root: string, env: NodeJS.ProcessEnv): { events: Array<{ message: string; options?: string[] }>; output: string } {
  const log = path.join(root, 'prompt-log.jsonl');
  const prompts = path.join(root, 'prompts.mjs');
  const loader = path.join(root, 'loader.mjs');
  writeFileSync(prompts, [
    "import { appendFileSync } from 'node:fs';",
    "const record = value => appendFileSync(process.env.FIXTURE_PROMPT_LOG, JSON.stringify(value)+'\\n');",
    "export const isCancel = () => false;",
    "export const intro = message => record({message});",
    "export const outro = message => record({message});",
    "export const note = () => {}; export const cancel = () => {};",
    "export const spinner = () => ({start(){},stop(){}});",
    "export async function select({message,options}) {",
    "record({message,options:options.map(o=>o.value)});",
    "if (message === 'Interface') return 'plain';",
    "if (message === 'Choose setup mode') return 'custom';",
    "const adapter = process.env.FIXTURE_ADAPTER || 'fixture-plugin';",
    "if (options.some(o=>o.value===adapter)) return adapter;",
    "return options[0].value; }",
    "export async function text() { return ''; }",
    "export async function confirm({message}) { record({message}); return false; }",
  ].join('\n'));
  writeFileSync(loader, "export async function resolve(specifier, context, next) {\n" +
    "return specifier === '@clack/prompts' ? {url:" + JSON.stringify(pathToFileURL(prompts).href) + ",shortCircuit:true} : next(specifier,context);\n}");
  const source = new URL('../src/setup.js', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--no-warnings', '--experimental-loader', pathToFileURL(loader).href, '--input-type=module', '-e',
    'import {setup} from ' + JSON.stringify(source) + '; await setup({}, process.env);'],
    { env: { ...env, FIXTURE_PROMPT_LOG: log }, encoding: 'utf8', timeout: 20000, shell: false });
  return { events: readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)), output };
}

test('interactive setup selects interface first, includes user plugins and skips prompt when tools exist', () => {
  const { root, env } = fixture();
  plugin(env);
  const bin = path.join(root, 'bin');
  executable(bin, 'hc', 'console.log("hc 99.0.0")');
  executable(bin, 'fixture-plugin', 'process.exit(0)');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    const { events } = runInteractive(root, env);
    const selections = events.filter(event => event.options);
    assert.equal(selections[0].message, 'Interface');
    assert.equal(events.some(event => /Install the missing tools/.test(event.message)), false);
    assert.equal(selections.filter(event => event.options!.includes('fixture-plugin')).length, 3);
    assert.equal(JSON.parse(readFileSync(path.join(configDir(env), 'config.json'), 'utf8')).roles.advisor.cli, 'fixture-plugin');
    assert.equal(existsSync(path.join(root, '.workflow')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('interactive setup uses one current catalog for three roles and final diagnostics', () => {
  const { root, env } = fixture();
  const bin = path.join(root, 'bin');
  env.FIXTURE_ADAPTER = 'codex';
  env.CODEX_HOME = path.join(root, 'profile');
  env.CALLS = path.join(root, 'calls.log');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    mkdirSync(env.CODEX_HOME);
    const cache = path.join(env.CODEX_HOME, 'models_cache.json');
    writeFileSync(cache, '[{"slug":"stale"}]');
    executable(bin, 'hc', 'console.log("hc 99.0.0")');
    executable(bin, 'codex', `
      const action = process.argv.slice(2).join(' ');
      require('node:fs').appendFileSync(process.env.CALLS, action + '\\n');
      if (action === 'debug models') console.log('[{"slug":"hidden","visibility":"hide"},{"slug":"listed","visibility":"list"}]');
      else if (action !== 'login status') process.exit(1);
    `);
    const { events } = runInteractive(root, env);
    const picks = events.filter(e => e.message.endsWith(' model'));
    assert.equal(picks.length, 3);
    for (const pick of picks) assert.deepEqual(pick.options, [0, -1, -2]);
    const saved: GlobalConfig = JSON.parse(readFileSync(path.join(configDir(env), 'config.json'), 'utf8'));
    for (const role of Object.values(saved.roles)) assert.deepEqual(role, { cli: 'codex', model: 'listed' });
    assert.equal(readFileSync(env.CALLS, 'utf8').split('\n').filter(line => line === 'debug models').length, 1);
    assert.equal(readFileSync(cache, 'utf8'), '[{"slug":"stale"}]');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('interactive setup saves configuration when installation is declined', () => {
  const { root, env } = fixture();
  plugin(env);
  const bin = path.join(root, 'bin');
  executable(bin, 'hc', 'console.log("hc 99.0.0")');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    const { events } = runInteractive(root, env);
    assert.equal(events.filter(event => /Install the missing tools/.test(event.message)).length, 1);
    assert.ok(existsSync(path.join(configDir(env), 'config.json')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('manual missing plugin gets guidance and config is saved without install prompt', () => {
  const { root, env } = fixture();
  plugin(env, 'manual');
  const bin = path.join(root, 'bin');
  executable(bin, 'hc', 'console.log("hc 99.0.0")');
  env.PATH = bin + path.delimiter + env.PATH;
  try {
    const { events, output } = runInteractive(root, env);
    assert.equal(events.some(event => /Install the missing tools/.test(event.message)), false);
    assert.match(output, /official channel/);
    assert.ok(existsSync(path.join(configDir(env), 'config.json')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
