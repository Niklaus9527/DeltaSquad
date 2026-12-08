import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { adapters, getAdapter, validateRoleConfig, type BuildRequest } from '../src/adapters/index.js';
import { tokenizeCommand } from '../src/adapters/custom.js';
import { tomlQuote } from '../src/adapters/codex.js';
const req = (changes: Partial<BuildRequest> = {}): BuildRequest => ({ role: 'auditor', mode: 'worker', writeScope: 'report_dir', model: 'selected model', prompt: 'read source; report only', cwd: '/work tree', workspaceDir: '/work tree', sessionId: 'session-1', sessionDir: '/state/session-1', reportDir: '/state/session-1/reports', contractPath: '/roles/auditor.md', dsqCommand: 'node /tool/cli.js', ...changes });
const valueAfter = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

test('registry rejects unknown CLI and exposes orthogonal capabilities', () => {
  assert.throws(() => getAdapter('unknown'), /Unsupported/);
  assert.equal(Object.keys(adapters).length, 5);
  for (const adapter of Object.values(adapters)) {
    assert.ok(adapter.installHint);
    const built = adapter.build(req(adapter.id === 'custom' ? { model: 'node -e ""' } : {}));
    assert.equal(built.env.DELTASQUAD_PROJECT_DIR, '/work tree');
    assert.equal(built.env.DELTASQUAD_SESSION, 'session-1');
    assert.equal(built.env.DELTASQUAD_DSQ_BIN, 'node /tool/cli.js');
    assert.equal(built.env.DELTASQUAD_ROLE_CONTRACT, '/roles/auditor.md');
  }
});
for (const role of ['lead', 'builder', 'auditor'] as const) test(`agy ${role} uses only CLI flags with auditor plan mode`, () => {
  const built = adapters.agy.build(req({ role, mode: role === 'lead' ? 'lead' : 'worker', writeScope: role === 'auditor' ? 'report_dir' : 'workspace' }));
  assert.equal(built.argv[0], 'agy');
  assert.equal(valueAfter(built.argv, '--model'), 'selected model');
  assert.equal(built.argv.includes('--mode'), role === 'auditor');
  if (role === 'auditor') assert.equal(valueAfter(built.argv, '--mode'), 'plan');
  assert.equal(valueAfter(built.argv, '--prompt-interactive'), req().prompt);
  assert.ok(!built.argv.some(v => /settings/.test(v)));
});
test('agy builds across all roles create no files in isolated HOME or XDG directories', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-agy-build-'));
  const isolated = {
    HOME: root, USERPROFILE: root,
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local'),
  };
  const original = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, isolated);
    assert.deepEqual(readdirSync(root), []);
    for (const role of ['lead', 'builder', 'auditor'] as const) {
      adapters.agy.build(req({
        role, mode: role === 'lead' ? 'lead' : 'worker',
        writeScope: role === 'lead' ? 'session_dir' : role === 'builder' ? 'workspace' : 'report_dir',
        cwd: root, workspaceDir: root, sessionDir: path.join(root, 'session'),
        reportDir: path.join(root, 'session', 'reports'),
      }));
      assert.deepEqual(readdirSync(root), [], `${role} build must not create settings or directories`);
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
test('agy model discovery deduplicates and pins recommendations, failing gracefully', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-adapter-'));
  const oldPath = process.env.PATH;
  try {
    const shim = process.platform === 'win32' ? 'agy.cmd' : 'agy';
    const script = path.join(root, 'models.cjs');
    writeFileSync(script, 'console.log("Gemini 4 Neon (High)\\nDiscovered model\\nDiscovered model");');
    writeFileSync(path.join(root, shim), process.platform === 'win32' ? '@ECHO off\r\n"%dp0%\\models.cjs" %*\r\n' : `#!/usr/bin/env node\nconsole.log("Gemini 4 Neon (High)\\nDiscovered model\\nDiscovered model");\n`, { mode: 0o755 });
    process.env.PATH = root + path.delimiter + path.dirname(process.execPath);
    const models = await adapters.agy.listModels('lead');
    assert.equal(models[0].value, 'Gemini 4 Neon (High)');
    assert.equal(models.filter(m => m.value === 'Discovered model').length, 1);
    assert.equal(models.filter(m => m.value === models[0].value).length, 1);
    process.env.PATH = root + path.sep + 'absent';
    assert.equal((await adapters.agy.listModels('lead'))[0].value, 'Gemini 4 Neon (High)');
  } finally { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
});
for (const role of ['lead', 'builder', 'auditor'] as const) test(`codex ${role} has explicit sandbox, prompt injection and cwd`, () => {
  const built = adapters.codex.build(req({ role, mode: role === 'lead' ? 'lead' : 'worker', writeScope: role === 'auditor' ? 'report_dir' : 'workspace' }));
  assert.deepEqual(built.argv.slice(0, 3), ['codex', '--no-daemon', '--no-alt-screen']);
  assert.equal(valueAfter(built.argv, '-s'), 'workspace-write');
  assert.equal(valueAfter(built.argv, '-a'), 'on-request');
  assert.ok(built.argv.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(built.argv.includes('check_for_update_on_startup=false'));
  assert.ok(built.argv.includes(`developer_instructions=${tomlQuote(req().prompt)}`));
  assert.equal(valueAfter(built.argv, '-m'), 'selected model');
  assert.equal(built.cwd, role === 'auditor' ? req().reportDir : req().cwd);
  if (role === 'auditor') assert.equal(valueAfter(built.argv, '-C'), req().reportDir);
  if (role === 'lead') assert.equal(built.argv.at(-1), req().prompt);
});
test('codex readonly and empty model remain explicit without empty model argv', () => {
  const built = adapters.codex.build(req({ writeScope: 'readonly', model: '' }));
  assert.equal(valueAfter(built.argv, '-s'), 'read-only');
  assert.ok(!built.argv.includes('-m'));
  assert.equal(built.cwd, req().cwd);
});
test('TOML injection escapes quotes, slashes, control characters without line breaks', () => {
  assert.equal(tomlQuote('a"\\\n\r\t\x00\x07\x7f'), '"a\\"\\\\\\n\\r\\t\\u0000\\u0007\\u007f"');
  assert.equal(tomlQuote('Unicode Δ'), '"Unicode Δ"');
});
test('codex cache lookup is read only, handles both schemas and malformed files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-cache-')); const oldHome = process.env.HOME; const oldProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = root; process.env.USERPROFILE = root;
    mkdirSync(path.join(root, '.codex'));
    const cache = path.join(root, '.codex', 'models_cache.json');
    const content = JSON.stringify({ models: [{ slug: 'cached-model' }, { id: 'other-model' }, { slug: 'gpt-6.1-sol' }, {}] });
    writeFileSync(cache, content);
    const builder = await adapters.codex.listModels('builder');
    assert.equal(builder[0].value, 'gpt-6.1-sol');
    assert.equal((await adapters.codex.listModels('auditor'))[0].value, 'gpt-6.1-terra');
    assert.equal(builder.filter(m => m.value === 'gpt-6.1-sol').length, 1);
    assert.ok(builder.some(m => m.value === 'cached-model'));
    assert.equal(readFileSync(cache, 'utf8'), content);
    writeFileSync(cache, JSON.stringify([{ id: 'top-level' }]));
    assert.ok((await adapters.codex.listModels('lead')).some(m => m.value === 'top-level'));
    writeFileSync(cache, '{');
    assert.ok((await adapters.codex.listModels('lead')).length >= 2);
    rmSync(cache);
    assert.ok((await adapters.codex.listModels('lead')).length >= 2);
  } finally { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile; rmSync(root, { recursive: true, force: true }); }
});
for (const role of ['lead', 'builder', 'auditor'] as const) test(`claude ${role} has scope-specific tool policy`, () => {
  const built = adapters.claude.build(req({ role, mode: role === 'lead' ? 'lead' : 'worker', writeScope: role === 'auditor' ? 'report_dir' : role === 'lead' ? 'session_dir' : 'workspace', reportDir: 'C:\\state\\reports' }));
  assert.equal(valueAfter(built.argv, '--append-system-prompt'), req().prompt);
  if (role === 'auditor') {
    assert.equal(valueAfter(built.argv, '--disallowedTools'), 'NotebookEdit');
    const tools = valueAfter(built.argv, '--allowedTools');
    assert.ok(tools.includes('Write(C:/state/reports/**)'));
    assert.ok(tools.includes('Edit(C:/state/reports/**)'));
    assert.ok(!tools.includes('Bash(*)'));
  }
  if (role === 'lead') {
    const tools = valueAfter(built.argv, '--allowedTools');
    assert.ok(tools.includes('Bash(hc *)'));
    assert.ok(tools.includes(`Write(${req().sessionDir}/**)`));
  }
  if (role === 'builder') assert.ok(!built.argv.includes('--allowedTools'));
});
test('claude readonly denies every write tool', () => {
  const built = adapters.claude.build(req({ writeScope: 'readonly', model: '' }));
  assert.equal(valueAfter(built.argv, '--disallowedTools'), 'Edit,Write,NotebookEdit');
  assert.ok(!valueAfter(built.argv, '--allowedTools').includes('Write('));
  assert.ok(!built.argv.includes('--model'));
});
for (const parent of [undefined, 't12', 'remote/t12', 'bad id', '*', 't1;rm', '']) test(`copilot auditor parent policy ${String(parent)}`, () => {
  const built = adapters.copilot.build(req({ parentTerminalId: parent }));
  assert.equal(valueAfter(built.argv, '--mode'), 'interactive');
  assert.equal(valueAfter(built.argv, '--add-dir'), req().reportDir);
  assert.ok(built.argv.includes(`--allow-tool=write(${req().reportDir})`));
  const permissions = built.argv.filter(v => v.includes('shell(hc send'));
  assert.equal(permissions.length, parent && /^[a-zA-Z0-9/_-]+$/.test(parent) ? 1 : 0);
  if (permissions.length) assert.equal(permissions[0], `--allow-tool=shell(hc send ${parent}:*)`);
  assert.ok(!built.argv.some(v => v.includes('hc send:*')));
  assert.equal(valueAfter(built.argv, '-i'), req().prompt);
});
test('copilot builder does not receive auditor grants', () => {
  const built = adapters.copilot.build(req({ role: 'builder', writeScope: 'workspace', model: '' }));
  assert.ok(!built.argv.some(v => v.startsWith('--allow-tool')));
  assert.ok(!built.argv.includes('--model'));
});
test('custom tokenization preserves quotes, escapes, empty tokens and literal shell syntax', () => {
  assert.deepEqual(tokenizeCommand('tool "two words" \'single words\' escaped\\ space "" \'\' $HOME `cmd` *.ts | >'), ['tool', 'two words', 'single words', 'escaped space', '', '', '$HOME', '`cmd`', '*.ts', '|', '>']);
  assert.deepEqual(tokenizeCommand('  \t\n '), []);
  assert.deepEqual(tokenizeCommand('tool "a\\\"b" x\\\\y'), ['tool', 'a"b', 'x\\y']);
  assert.throws(() => tokenizeCommand('tool "broken'), /quote/i);
  assert.throws(() => tokenizeCommand("tool 'broken"), /quote/i);
  assert.throws(() => tokenizeCommand('tool trailing\\'), /backslash/i);
});
test('custom replaces prompt in each token without resplitting or evaluating', () => {
  const built = adapters.custom.build(req({ model: 'runner --prompt="before{PROMPT}after" "{PROMPT}"', prompt: 'quoted "text" ; $HOME\nnext' }));
  assert.deepEqual(built.argv, ['runner', '--prompt=beforequoted "text" ; $HOME\nnextafter', 'quoted "text" ; $HOME\nnext']);
  assert.equal(built.cwd, req().cwd);
  assert.throws(() => adapters.custom.build(req({ model: ' ' })), /command/i);
});
test('custom checks tokenized executable and handles invalid/absent commands', async () => {
  const command = JSON.stringify(process.execPath) + ' --version';
  assert.equal((await adapters.custom.checkBinary(command)).ok, true);
  assert.equal((await adapters.custom.checkBinary(command)).bin, process.execPath);
  assert.equal((await adapters.custom.checkBinary('surely-not-installed-dsq-test --flag')).ok, false);
  assert.equal((await adapters.custom.checkBinary('')).ok, false);
  assert.equal((await adapters.custom.checkBinary('"unclosed')).ok, false);
  assert.deepEqual(await adapters.custom.listModels('builder'), []);
});
test('custom binary check resolves the first token on PATH without executing arguments', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-custom-')); const oldPath = process.env.PATH;
  try {
    const name = process.platform === 'win32' ? 'safe-command.cmd' : 'safe-command';
    writeFileSync(path.join(root, 'safe-command.cjs'), 'throw Error("must not execute while checking");');
    writeFileSync(path.join(root, name), process.platform === 'win32' ? '@ECHO off\r\nSET "dp0=%~dp0"\r\n"%dp0%\\node.exe" "%dp0%\\safe-command.cjs" %*\r\n' : '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    process.env.PATH = root;
    const result = await adapters.custom.checkBinary('safe-command --prompt "do not run"');
    assert.equal(result.ok, true);
    assert.equal(result.bin, 'safe-command');
    assert.equal(result.path, path.join(root, name));
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
test('tool-policy adapters refuse paths that would inject extra permission rules', () => {
  assert.throws(() => adapters.claude.build(req({ reportDir: '/reports),Write(/**' })), /safely/);
  assert.throws(() => adapters.copilot.build(req({ reportDir: '/reports)\n--allow-tool=shell(*)' })), /safely/);
});
test('role validation rejects unsupported CLI and malformed custom commands before launch', () => {
  assert.throws(() => validateRoleConfig({ cli: 'missing', model: '' }), /Unsupported/);
  for (const model of ['', '  ', '"" --flag', 'runner "unclosed', 'runner trailing\\']) {
    assert.throws(() => validateRoleConfig({ cli: 'custom', model }));
  }
  assert.doesNotThrow(() => validateRoleConfig({ cli: 'custom', model: 'not-installed --flag ""' }));
  assert.doesNotThrow(() => validateRoleConfig({ cli: 'codex', model: '' }));
});
