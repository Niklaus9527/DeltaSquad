import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { adapters, adapterErrors, authenticationStatus, buildAdapterCommand, getAdapter, launchDirectory, listAdapters, loadUserAdapters, validateRoleConfig, type BuildRequest } from '../src/adapters/agent/index.js';
import { roleIds, type DeclarativeAdapterManifest } from '../src/core/ports/agent.js';
import { canonicalWorkspace, configDir, ROLE_DEFS, writeGlobalConfig } from '../src/config.js';
import { catalogReader, diagnostics, modelWarnings, roleModelWarning } from '../src/doctor.js';
import { initSession, resolveRole } from '../src/session.js';
import { approvalStatus, confirmApproval, planTemplate, requestApproval } from '../src/control/approvals.js';
import { sha256 } from '../src/shared/hash.js';
import { tokenizeCommand } from '../src/adapters/agent/custom.js';
import { tomlQuote } from '../src/adapters/agent/codex.js';
const req = (changes: Partial<BuildRequest> = {}): BuildRequest => ({ role: 'reviewer', mode: 'worker', writeScope: 'report_dir', model: 'selected model', prompt: 'read source; report only', cwd: '/work tree', workspaceDir: '/work tree', sessionId: 'session-1', sessionDir: '/state/session-1', reportDir: '/state/session-1/reports', contractPath: '/roles/reviewer.md', dsqCommand: 'node /tool/cli.js', ...changes });
const valueAfter = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

function executable(root: string, binary: string, source = 'process.exit(0);'): string {
  const script = path.join(root, `${binary}.cjs`);
  writeFileSync(script, `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  const file = path.join(root, process.platform === 'win32' ? `${binary}.cmd` : binary);
  writeFileSync(file, process.platform === 'win32'
    ? `@ECHO off\r\nSET "dp0=%~dp0"\r\n"%dp0%\\${binary}.cjs" %*\r\n`
    : `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  return file;
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  return {
    HOME: root, USERPROFILE: root, PATH: root, PATHEXT: '.exe;.cmd;.bat;.com',
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'),
    APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local'),
    SystemRoot: process.env.SystemRoot,
  };
}

test('binary checks use the supplied environment without executing commands', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-env-binary-'));
  try {
    const env = isolatedEnv(root);
    for (const adapter of Object.values(adapters)) {
      const binary = adapter.id === 'custom' ? 'custom-tool' : adapter.id;
      const file = executable(root, binary, 'throw Error("binary checks must not execute");');
      const model = adapter.id === 'custom' ? `${binary} --unused` : '';
      const result = await adapter.checkBinary(model, env);
      assert.equal(result.ok, true, adapter.id);
      assert.equal(result.path, file, adapter.id);
      assert.equal((await adapter.checkBinary(model, { ...env, PATH: path.join(root, 'absent') })).ok, false, adapter.id);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('built-in authentication uses supplied env and classifies verified, required and unknown', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-env-auth-'));
  try {
    const env = isolatedEnv(root);
    for (const id of ['codex', 'claude']) {
      executable(root, id, `
        const assert = require('node:assert/strict');
        assert.deepEqual(process.argv.slice(2), ${JSON.stringify(id === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json'])});
        assert.equal(process.env.HOME, ${JSON.stringify(root)});
        console.error(process.env.AUTH_MESSAGE || '');
        process.exit(Number(process.env.AUTH_CODE || 0));
      `);
      for (const [code, message, expected] of [
        [0, '', 'verified'], [1, 'Not logged in', 'required'],
        [1, 'not authenticated', 'required'], [2, 'not logged in', 'unknown'],
        [1, 'network unavailable', 'unknown'],
        [1, '{"loggedIn":false}', id === 'claude' ? 'required' : 'unknown'],
      ] as const) {
        assert.equal(await adapters[id].checkAuth({ ...env, AUTH_CODE: String(code), AUTH_MESSAGE: message }), expected, `${id}: ${code} ${message}`);
      }
      assert.equal(await adapters[id].checkAuth({ ...env, PATH: path.join(root, 'absent') }), 'unknown');
    }
    for (const id of ['agy', 'copilot', 'custom']) {
      assert.equal(await adapters[id].checkAuth(env), 'unknown');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('registry rejects unknown CLI and exposes orthogonal capabilities', () => {
  assert.throws(() => getAdapter('unknown'), /Unsupported/);
  assert.equal(Object.keys(adapters).length, 5);
  for (const adapter of Object.values(adapters)) {
    assert.ok(adapter.install.hint);
    assert.ok(adapter.install.login);
    assert.equal(adapter.builtin, true);
    const built = adapter.build(req(adapter.id === 'custom' ? { model: 'node -e ""' } : {}));
    assert.equal(built.env.DELTASQUAD_PROJECT_DIR, '/work tree');
    assert.equal(built.env.DELTASQUAD_SESSION, 'session-1');
    assert.equal(built.env.DELTASQUAD_DSQ_BIN, 'node /tool/cli.js');
    assert.equal(built.env.DELTASQUAD_ROLE_CONTRACT, '/roles/reviewer.md');
  }
});
for (const role of ['advisor', 'builder', 'reviewer'] as const) test(`agy ${role} uses only CLI flags with reviewer plan mode`, () => {
  const built = adapters.agy.build(req({ role, mode: role === 'advisor' ? 'advisor' : 'worker', writeScope: role === 'reviewer' ? 'report_dir' : 'workspace' }));
  assert.equal(built.argv[0], 'agy');
  assert.equal(valueAfter(built.argv, '--model'), 'selected model');
  assert.equal(built.argv.includes('--mode'), role === 'reviewer');
  if (role === 'reviewer') assert.equal(valueAfter(built.argv, '--mode'), 'plan');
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
    for (const role of ['advisor', 'builder', 'reviewer'] as const) {
      adapters.agy.build(req({
        role, mode: role === 'advisor' ? 'advisor' : 'worker',
        writeScope: role === 'advisor' ? 'session_dir' : role === 'builder' ? 'workspace' : 'report_dir',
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

test('agy uses the model ID from a tabular catalog, including older saved selections', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-agy-tabs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnv(root);
  const model = 'example-high\tExample (High)';
  executable(root, 'agy', 'console.log(' + JSON.stringify(model + '\n' + model) + ')');
  const selected = { cli: 'agy', model };
  const config = { version: 1 as const, roles: { advisor: selected, builder: selected, reviewer: selected } };
  writeGlobalConfig(config, env);
  const options = await adapters.agy.listModels('advisor', env);
  assert.deepEqual(options.map(item => item.value), ['example-high']);
  assert.deepEqual(await modelWarnings(config, env), []);
  const s = initSession(root, 'tabular', {}, env);
  for (const role of roleIds) assert.equal(s.roles[role].model, 'example-high');
  assert.equal(valueAfter(adapters.agy.build(req({ model })).argv, '--model'), 'example-high');
  assert.deepEqual(JSON.parse(readFileSync(path.join(configDir(env), 'config.json'), 'utf8')), config);
});

test('resuming a tabular agy Advisor selection keeps the original roles and approved plan', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-agy-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnv(root);
  const worker = { cli: 'codex', model: 'example' };
  writeGlobalConfig({ version: 1, roles: { advisor: { cli: 'agy', model: 'example-high' }, builder: worker, reviewer: worker } }, env);
  const s = initSession(root, 'legacy', {}, env);
  const metadata = path.join(s.dir, 'session.json');
  s.roles.advisor.model += '\tExample (High)';
  writeFileSync(metadata, JSON.stringify({ ...JSON.parse(readFileSync(metadata, 'utf8')), roles: s.roles }));
  const plan = JSON.stringify({ ...planTemplate(s), files: ['index.js'],
    checks: [{ id: 'unit', action: 'node-test', command: 'node --test --test-reporter=tap' }] });
  writeFileSync(path.join(s.dir, 'plan.json'), plan);
  writeFileSync(path.join(s.dir, '01-requirements.md'), 'Fix the example');
  writeFileSync(path.join(s.dir, '02-design.md'), 'Only change index.js');
  const approval = requestApproval(s, 'lightweight');
  confirmApproval(s, approval.id);
  const resumed = initSession(root, s.sessionId, {}, env);
  assert.deepEqual(resumed.roles, s.roles);
  assert.equal(readFileSync(path.join(s.dir, 'plan.json'), 'utf8'), plan);
  assert.equal(approvalStatus(resumed).decisions?.gate2, approval.id);
  assert.equal(valueAfter(adapters.agy.build(req({ model: resumed.roles.advisor.model })).argv, '--model'), 'example-high');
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
    const models = await adapters.agy.listModels('advisor');
    assert.equal(models[0].value, 'Gemini 4 Neon (High)');
    assert.equal(models.filter(m => m.value === 'Discovered model').length, 1);
    assert.equal(models.filter(m => m.value === models[0].value).length, 1);
    process.env.PATH = root + path.sep + 'absent';
    assert.equal((await adapters.agy.listModels('advisor'))[0].value, 'Gemini 4 Neon (High)');
  } finally { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
});
for (const role of ['advisor', 'builder', 'reviewer'] as const) test(`codex ${role} has explicit sandbox, prompt injection and cwd`, () => {
  const built = adapters.codex.build(req({ role, mode: role === 'advisor' ? 'advisor' : 'worker', writeScope: role === 'reviewer' ? 'report_dir' : 'workspace' }));
  assert.deepEqual(built.argv.slice(0, 3), ['codex', '--no-daemon', '--no-alt-screen']);
  assert.equal(valueAfter(built.argv, '-s'), 'workspace-write');
  assert.equal(valueAfter(built.argv, '-a'), role === 'advisor' ? 'on-request' : 'never');
  assert.equal(built.approvalPolicy, valueAfter(built.argv, '-a'));
  assert.ok(built.argv.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(built.argv.includes('check_for_update_on_startup=false'));
  assert.ok(built.argv.includes(`developer_instructions=${tomlQuote(req().prompt)}`));
  assert.equal(valueAfter(built.argv, '-m'), 'selected model');
  assert.equal(built.cwd, role === 'reviewer' ? req().reportDir : req().cwd);
  if (role === 'reviewer') assert.equal(valueAfter(built.argv, '-C'), req().reportDir);
  if (role === 'advisor') {
    assert.match(built.argv.at(-1)!, /Advisor/);
    assert.equal(built.argv.filter(arg => arg.includes(req().prompt)).length, 1);
  }
});
test('codex readonly and empty model remain explicit without empty model argv', () => {
  const built = adapters.codex.build(req({ writeScope: 'readonly', model: '' }));
  assert.equal(valueAfter(built.argv, '-s'), 'read-only');
  assert.equal(valueAfter(built.argv, '-a'), 'never');
  assert.ok(!built.argv.includes('-m'));
  assert.equal(built.cwd, req().cwd);
});
test('managed Codex Advisor opens only its request inbox with escalation disabled', t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq-auto-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = adapters.codex;
  const advisorInstance = randomUUID();
  const sessionDir = canonicalWorkspace(path.join(root, 'state'));
  const managed = req({ role: 'advisor', mode: 'advisor', writeScope: 'session_dir', advisorInstance,
    sessionDir, reportDir: path.join(sessionDir, 'reports') });
  const { argv, approvalPolicy, cwd } = buildAdapterCommand(adapter, managed);
  assert.equal(cwd, path.join(sessionDir, 'requests', advisorInstance));
  assert.equal(valueAfter(argv, '-C'), cwd);
  assert.equal(approvalPolicy, 'never');
  assert.equal(valueAfter(argv, '-a'), 'never');
  assert.equal(valueAfter(argv, '-s'), 'workspace-write');
  assert.ok(argv.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(!argv.some(arg => /--add-dir|approve-for-me|dangerous|yolo|full-access|trust_level/.test(arg)));
  assert.throws(() => buildAdapterCommand(adapter, { ...managed, reportDir: root }), /permissions/);
  assert.throws(() => buildAdapterCommand({ ...adapter, build: r => ({ ...adapter.build(r), cwd: root }) }, managed), /differs/);
});
test('TOML injection escapes quotes, slashes, control characters without line breaks', () => {
  assert.equal(tomlQuote('a"\\\n\r\t\x00\x07\x7f'), '"a\\"\\\\\\n\\r\\t\\u0000\\u0007\\u007f"');
  assert.equal(tomlQuote('Unicode Δ'), '"Unicode Δ"');
});
test('codex cache lookup is read only, handles both schemas and malformed files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-cache-'));
  try {
    const env = isolatedEnv(root);
    mkdirSync(path.join(root, '.codex'));
    const cache = path.join(root, '.codex', 'models_cache.json');
    const content = JSON.stringify({ models: [{ slug: 'cached-model' }, { id: 'other-model' }, { slug: 'gpt-6.1-sol' }, {}] });
    writeFileSync(cache, content);
    const builder = await adapters.codex.listModels('builder', env);
    assert.equal(builder[0].value, 'gpt-6.1-sol');
    assert.equal((await adapters.codex.listModels('reviewer', env))[0].value, 'gpt-6.1-terra');
    assert.equal(builder.filter(m => m.value === 'gpt-6.1-sol').length, 1);
    assert.ok(builder.some(m => m.value === 'cached-model'));
    assert.equal(readFileSync(cache, 'utf8'), content);
    writeFileSync(cache, JSON.stringify([{ id: 'top-level' }]));
    assert.ok((await adapters.codex.listModels('advisor', env)).some(m => m.value === 'top-level'));
    writeFileSync(cache, '{');
    assert.ok((await adapters.codex.listModels('advisor', env)).length >= 2);
    rmSync(cache);
    assert.ok((await adapters.codex.listModels('advisor', env)).length >= 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
for (const role of ['advisor', 'builder', 'reviewer'] as const) test(`claude ${role} has scope-specific tool policy`, () => {
  const built = adapters.claude.build(req({ role, mode: role === 'advisor' ? 'advisor' : 'worker', writeScope: role === 'reviewer' ? 'report_dir' : role === 'advisor' ? 'session_dir' : 'workspace', reportDir: 'C:\\state\\reports' }));
  assert.equal(valueAfter(built.argv, '--append-system-prompt'), req().prompt);
  if (role === 'reviewer') {
    assert.equal(valueAfter(built.argv, '--disallowedTools'), 'NotebookEdit');
    const tools = valueAfter(built.argv, '--allowedTools');
    assert.doesNotMatch(tools, /Write\(|Edit\(/);
    assert.deepEqual(tools.split(',').filter(tool => tool.startsWith('Bash(')), [
      'Bash(git status)', 'Bash(git diff)', 'Bash(git diff --cached)', 'Bash(git log)',
    ]);
  }
  if (role === 'advisor') {
    const tools = valueAfter(built.argv, '--allowedTools');
    assert.doesNotMatch(tools, /\*|Bash\((?:hc|herdr|dsq|deltasquad)|Write\(|Edit\(/);
  }
  if (role === 'builder') assert.ok(!built.argv.includes('--allowedTools'));
});
test('claude readonly denies every write tool', () => {
  const built = adapters.claude.build(req({ writeScope: 'readonly', model: '' }));
  assert.equal(valueAfter(built.argv, '--disallowedTools'), 'Edit,Write,NotebookEdit');
  assert.doesNotMatch(valueAfter(built.argv, '--allowedTools'), /Write\(|\bhc\b/);
  assert.ok(!built.argv.includes('--model'));
});
test('copilot never substitutes directory access for a missing single-file grant', () => {
  const built = adapters.copilot.build(req());
  assert.equal(valueAfter(built.argv, '--mode'), 'interactive');
  assert.ok(!built.argv.some(v => v.startsWith('--allow-tool') || v === '--add-dir'));
  assert.equal(valueAfter(built.argv, '-i'), req().prompt);
});
test('tool policy is part of role selection and staged grants bind the exact file', t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq policy Δ-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnv(root), workspace = path.join(root, 'project');
  mkdirSync(workspace);
  const defaults = { cli: 'codex', model: '' };
  writeGlobalConfig({ version: 1, roles: { advisor: defaults, builder: defaults, reviewer: defaults } }, env);
  const first = initSession(workspace, 'first', {}, env), second = initSession(workspace, 'second', {}, env);
  for (const adapter of Object.values(adapters)) {
    const cli = adapter.id;
    const model = cli === 'custom' ? 'tool --flag' : 'selected';
    for (const role of roleIds) {
      const current = resolveRole(first, role, { cli, model, env });
      const original = [cli, model, current.workspace, current.cwd];
      const legacy = sha256(JSON.stringify(original));
      if ((role === 'reviewer' && ['claude', 'copilot'].includes(cli)) || (role === 'advisor' && cli === 'claude')) assert.notEqual(current.selection, legacy);
      else assert.equal(current.selection, legacy, cli + ' ' + role);
      if (role === 'reviewer' && adapter.canUseRoleFiles && (cli !== 'agy' || path.sep === '/')) {
        const instance = randomUUID();
        const provider = { cli, model: current.model, instance, cwd: current.cwd, address: '',
          phase: 'starting' as const, reportDraft: true as const };
        const staged = resolveRole(first, role, { cli, model, env }, provider);
        const reportDir = path.join(first.dir, 'reports');
        const reportDraft = path.join(reportDir, '.incoming', instance + '.md');
        const request = req({ reportDir, reportDraft, sessionDir: first.dir, cwd: workspace, workspaceDir: workspace });
        const grants = adapter.toolPolicy!(request)!;
        const { argv } = buildAdapterCommand(adapter, request);
        const from = argv.indexOf(grants[0]);
        assert.deepEqual(argv.slice(from, from + grants.length), grants);
        assert.ok(grants.some(arg => arg.includes(instance)));
        assert.equal(staged.selection, sha256(JSON.stringify([...original, ...grants])));
        assert.notEqual(current.selection, staged.selection);
        assert.notEqual(staged.selection, resolveRole(second, role, { cli, model, env }, provider).selection);
        assert.notEqual(staged.selection, resolveRole(first, role, { cli, model, env }, { ...provider, instance: randomUUID() }).selection);
      }
    }
  }
});
test('copilot builder does not receive reviewer grants', () => {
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
test('unrepresentable paths omit write grants and cannot introduce another tool rule', () => {
  for (const dir of ['/reports),Write(/**', '/reports)\n--allow-tool=shell(*)', '/a{b,c}/reports', '/a[1]/reports']) {
    const tools = valueAfter(adapters.claude.build(req({ reportDir: dir })).argv, '--allowedTools');
    assert.doesNotMatch(tools, /Write\(|Edit\(|--allow/);
    const args = adapters.copilot.build(req({ reportDir: dir })).argv;
    assert.ok(!args.some(arg => /--allow-tool|--add-dir/.test(arg)));
  }
});

test('submission grants use one absolute file, never a report directory or another tool', () => {
  const reportDir = path.resolve('state Δ', 'reports');
  const reportDraft = path.join(reportDir, '.incoming', randomUUID() + '.md');
  const request = req({ reportDir, reportDraft });
  const tools = valueAfter(adapters.claude.build(request).argv, '--allowedTools');
  const absolute = reportDraft.replace(/\\/g, '/').replace(/^([A-Z]):/i, (_, drive: string) => '/' + drive.toLowerCase());
  assert.deepEqual(tools.split(',').filter(x => /^(Edit|Write)/.test(x)), [`Edit(/${absolute})`]);
  const copilot = adapters.copilot.build(request).argv;
  assert.ok(!copilot.includes('--add-dir'));
  assert.deepEqual(copilot.filter(arg => arg.startsWith('--allow-tool')), ['--allow-tool=write(' + reportDraft + ')']);
  for (const adapter of [adapters.agy, adapters.claude, adapters.copilot]) {
    for (const file of [reportDir, reportDraft + '.bak', path.join(reportDir, 'round-1-r1.md'),
      path.join(reportDir, 'other', path.basename(reportDraft))]) {
      assert.throws(() => adapter.build({ ...request, reportDraft: file }), /Invalid Reviewer/);
    }
    const readonly = adapter.build({ ...request, writeScope: 'readonly' });
    assert.ok(!readonly.argv.some(x => x.includes(path.basename(reportDraft)) || x.includes('--settings')));
  }
});

test('a Reviewer can read only its own combined input through the added rule and still writes just the draft', () => {
  const sessionDir = path.resolve('state Δ'), reportDir = path.join(sessionDir, 'reports');
  const instance = randomUUID(), reportDraft = path.join(reportDir, '.incoming', instance + '.md');
  const input = path.join(sessionDir, 'handoffs', 'input-' + instance + '.md');
  const request = req({ sessionDir, reportDir, reportDraft, fileRuleInstance: instance });
  const absolute = (file: string) => file.replace(/\\/g, '/').replace(/^([A-Z]):/i, (_, drive: string) => '/' + drive.toLowerCase());
  const rules = adapters.claude.toolPolicy!(request)!;
  assert.deepEqual(valueAfter(rules, '--allowedTools').split(',').filter(r => /^(Read|Edit)\(/.test(r)),
    [`Edit(/${absolute(reportDraft)})`, `Read(/${absolute(input)})`]);
  assert.deepEqual(adapters.copilot.toolPolicy!(request),
    ['--allow-tool=write(' + reportDraft + ')', '--allow-tool=read(' + input + ')']);
  if (path.sep === '/') {
    const flags = adapters.agy.toolPolicy!(request)!;
    assert.deepEqual(JSON.parse(valueAfter(flags, '--settings')).permissions.allow,
      [`write_file(${reportDraft})`, `read_file(${input})`]);
  }
  for (const adapter of [adapters.claude, adapters.copilot, adapters.agy]) {
    assert.throws(() => adapter.toolPolicy!({ ...request, fileRuleInstance: randomUUID() }), /Invalid Reviewer/);
    assert.throws(() => adapter.toolPolicy!({ ...request, sessionDir: path.dirname(sessionDir) }), /Invalid Reviewer/);
  }
});

test('role boundaries are checked before any adapter can request tools', () => {
  for (const adapter of Object.values(adapters)) {
    for (const request of [
      req({ role: 'advisor', mode: 'advisor' }),
      req({ role: 'builder' }),
      req({ role: 'reviewer', writeScope: 'workspace' }),
      req({ role: 'reviewer', mode: 'advisor' }),
      req({ writeScope: 'readonly', reportDraft: '/untrusted' }),
      req({ fileRuleInstance: randomUUID() }),
      req({ role: 'builder', writeScope: 'readonly', fileRuleInstance: randomUUID() }),
    ]) assert.throws(() => buildAdapterCommand(adapter, request), /permissions do not match/);
  }
});

test('changing model or using the default never changes native role permissions', () => {
  const reportDir = path.resolve('reports');
  const reportDraft = path.join(reportDir, '.incoming', randomUUID() + '.md');
  for (const adapter of [adapters.agy, adapters.codex, adapters.claude, adapters.copilot]) {
    for (const role of roleIds) {
      const files = adapter.canUseRoleFiles && (adapter !== adapters.agy || path.sep === '/');
      const request = req({ role, ...ROLE_DEFS[role], reportDir, sessionDir: path.dirname(reportDir),
        fileRuleInstance: files && role !== 'reviewer' ? randomUUID() : undefined,
        reportDraft: files && role === 'reviewer' ? reportDraft : undefined });
      const baseline = adapter.build({ ...request, model: '' }).argv;
      for (const model of ['one-family', 'new-family']) {
        const { argv } = adapter.build({ ...request, model });
        const index = argv.indexOf(model);
        assert.ok(index > 0);
        assert.ok(['-m', '--model'].includes(argv[index - 1]));
        argv.splice(index - 1, 2);
        assert.deepEqual(argv, baseline, adapter.id + ' ' + role);
      }
      assert.ok(!baseline.some(v => /--allow-all|skip-permissions|bypass-approvals|danger-full-access/.test(v)));
    }
  }
});

test('agy checks advertised capabilities and preserves interactive settings', async t => {
  const root = canonicalWorkspace(mkdtempSync(path.join(tmpdir(), 'dsq-stage-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnv(root);
  executable(root, 'agy', "if (process.argv[2] !== '--help') process.exit(2); console.log(process.env.HELP); process.exitCode = Number(process.env.EXIT || 0);");
  const dir = path.join(root, 'reports');
  const canStage = (target = dir) => adapters.agy.canUseRoleFiles!(target, env, 'reviewer');
  const mode = '  --mode   Choose mode (plan, auto)', settingsFlag = '  --settings   JSON session settings';
  for (env.HELP of [mode, settingsFlag, mode + '\n  --settings-file', mode + '\n use --settings instead',
    settingsFlag + '\n  --mode auto', '1.5.31']) assert.equal(await canStage(), false);
  env.HELP = mode + '\n' + settingsFlag;
  assert.equal(await canStage(), path.sep === '/');
  env.EXIT = '1';
  assert.equal(await canStage(), false);
  delete env.EXIT;
  for (const target of ['C:\\state\\reports', 'relative/reports', dir + ')', dir + '*', dir + '\n', dir + ',other']) {
    assert.equal(await canStage(target), false);
  }
  if (path.sep !== '/') return;
  const settings = path.join(root, '.gemini', 'antigravity-cli', 'settings.json');
  mkdirSync(path.dirname(settings), { recursive: true });
  for (const input of ['{', 'null', '[]', '{"permissions":1}', '{"permissions":{"ask":false}}', '{"permissions":{"deny":"*"}}',
    '{"permissions":{"allow":[null]}}', '{"permissions":{"deny":[""]}}',
    '{"toolPermission":"strict"}', '{"permissions":{"ask":["write_file(*)"]}}']) {
    writeFileSync(settings, input);
    assert.equal(await canStage(), false);
    assert.equal(readFileSync(settings, 'utf8'), input);
  }
  writeFileSync(settings, '{"permissions":{"ask":[],"deny":["command(*)"]}}');
  assert.equal(await canStage(), false);
  env.HELP += ' or file path';
  assert.equal(await canStage(), true);
  env.HELP = settingsFlag;
  for (const role of ['advisor', 'builder'] as const) {
    const supports = () => adapters.agy.canUseRoleFiles!(root, env, role);
    for (const [policy, expected] of [
      [{ permissions: { ask: ['read_file(*)'] } }, false], [{ toolPermission: 'strict' }, false],
      [{ permissions: { allow: ['command(my-tool)'] } }, false], [{ permissions: { allow: [] } }, true],
    ] as const) {
      writeFileSync(settings, JSON.stringify(policy));
      assert.equal(await supports(), expected);
      assert.equal(readFileSync(settings, 'utf8'), JSON.stringify(policy));
    }
  }
});
test('role validation rejects unsupported CLI and malformed custom commands before launch', () => {
  assert.throws(() => validateRoleConfig({ cli: 'missing', model: '' }), /Unsupported/);
  for (const model of ['', '  ', '"" --flag', 'runner "unclosed', 'runner trailing\\']) {
    assert.throws(() => validateRoleConfig({ cli: 'custom', model }));
  }
  assert.doesNotThrow(() => validateRoleConfig({ cli: 'custom', model: 'not-installed --flag ""' }));
  assert.doesNotThrow(() => validateRoleConfig({ cli: 'codex', model: '' }));
});

function manifest(changes: Partial<DeclarativeAdapterManifest> = {}): DeclarativeAdapterManifest {
  return {
    version: 1, id: 'sample-agent', displayName: 'Sample Agent', familyHint: 'sample',
    isolation: 'prompt-only', binary: 'sample-agent',
    install: { kind: 'npm', package: '@sample/agent', minimumNode: 20,
      hint: 'Install the official sample package', login: 'Sign in with sample-agent', docs: 'https://example.com/docs' },
    models: ['sample-1', 'sample-2', 'sample-1'],
    auth: { args: ['auth', 'status'], requiredPattern: 'sign in required' },
    argv: { base: ['sample-agent', '--workspace={WORKSPACE_DIR}', '{CWD}', '{SESSION_DIR}', '{REPORT_DIR}'],
      modelFlag: '--model', advisor: ['--advisor', '{PROMPT}'], builder: ['--build', '{PROMPT}'],
      reviewer: ['--review', '{PROMPT}'], readonly: ['--readonly', '{PROMPT}'] },
    ...changes,
  };
}

function saveManifest(env: NodeJS.ProcessEnv, value: unknown, name = 'sample-agent.json'): string {
  const directory = path.join(configDir(env), 'adapters');
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

test('declarative plugins load from the supplied config directory and preserve literal tokens', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-plugin-'));
  try {
    const env = isolatedEnv(root);
    assert.deepEqual(loadUserAdapters(env), { adapters: {}, errors: [] });
    saveManifest(env, manifest());
    writeFileSync(path.join(configDir(env), 'adapters', 'ignored.txt'), 'not json');
    const loaded = loadUserAdapters(env);
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(Object.keys(loaded.adapters), ['sample-agent']);
    assert.equal(listAdapters(env).length, 6);
    const adapter = getAdapter('sample-agent', env);
    assert.equal(adapter.builtin, false);
    assert.equal(adapter.displayName, 'Sample Agent');
    assert.deepEqual((await adapter.listModels('advisor', env)).map(item => item.value), ['sample-1', 'sample-2']);
    assert.doesNotThrow(() => validateRoleConfig({ cli: adapter.id, model: 'free-form model' }, env));
    const request = req({ prompt: '" ; $(touch injected) `pwd` $HOME\n{MODEL}', model: 'model; $HOME',
      cwd: '/cwd ;', workspaceDir: '/work $HOME', sessionDir: '/session `pwd`', reportDir: '/report $(id)' });
    for (const role of ['advisor', 'builder', 'reviewer'] as const) {
      const built = adapter.build({ ...request, role });
      assert.deepEqual(built.argv, ['sample-agent', '--workspace=/work $HOME', '/cwd ;', '/session `pwd`',
        '/report $(id)', '--model', 'model; $HOME', role === 'advisor' ? '--advisor' : role === 'builder' ? '--build' : '--review', request.prompt]);
      assert.equal(built.cwd, request.cwd);
      assert.equal(built.env.DELTASQUAD_SESSION_DIR, request.sessionDir);
    }
    assert.deepEqual(adapter.build({ ...request, writeScope: 'readonly', model: '' }).argv.slice(-2), ['--readonly', request.prompt]);
    assert.ok(!adapter.build({ ...request, model: '' }).argv.includes('--model'));
    assert.equal(readdirSync(root).includes('injected'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('declarative plugin checks use loader and call environments with read-only authentication', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-plugin-auth-'));
  try {
    const env = isolatedEnv(root);
    saveManifest(env, manifest());
    const adapter = getAdapter('sample-agent', env);
    const bin = executable(root, 'sample-agent', `
      require('node:assert/strict').deepEqual(process.argv.slice(2), ['auth', 'status']);
      console.log(process.env.AUTH_MESSAGE || '');
      process.exit(Number(process.env.AUTH_CODE || 0));
    `);
    assert.equal((await adapter.checkBinary()).path, bin);
    assert.equal((await adapter.checkBinary('', { ...env, PATH: path.join(root, 'missing') })).ok, false);
    assert.equal(await adapter.checkAuth(), 'verified');
    assert.equal(await adapter.checkAuth({ ...env, AUTH_CODE: '1', AUTH_MESSAGE: 'SIGN IN REQUIRED' }), 'required');
    assert.equal(await adapter.checkAuth({ ...env, AUTH_CODE: '2', AUTH_MESSAGE: 'sign in required' }), 'unknown');
    assert.equal(await adapter.checkAuth({ ...env, AUTH_CODE: '1', AUTH_MESSAGE: 'network unavailable' }), 'unknown');
    assert.equal(await authenticationStatus(adapter.id, { ...env, AUTH_CODE: '1', AUTH_MESSAGE: 'sign in required' }), 'required');
    saveManifest(env, manifest({ auth: undefined, models: undefined }));
    const withoutAuth = getAdapter('sample-agent', env);
    assert.equal(await withoutAuth.checkAuth(), 'unknown');
    assert.deepEqual(await withoutAuth.listModels('builder'), []);
    saveManifest(env, manifest({ auth: { args: ['auth', 'status'] } }));
    assert.equal(await getAdapter('sample-agent', env).checkAuth({ ...env, AUTH_CODE: '1', AUTH_MESSAGE: 'not authenticated' }), 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('malformed user plugins stay isolated and report clear validation errors', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-plugin-invalid-'));
  try {
    const env = isolatedEnv(root);
    const cases: Array<[string, unknown]> = [
      ['version', { version: 2 }], ['id', { id: '../bad' }], ['displayName', { displayName: ' ' }],
      ['familyHint', { familyHint: '' }], ['isolation', { isolation: 'unrestricted' }],
      ['isolation', { isolation: ['os-sandbox'] }],
      ['binary', { binary: '../sample-agent' }], ['binary', { binary: 'sample/agent' }],
      ['binary', { binary: '..' }], ['binary', { binary: 'bad\0tool' }],
      ['install', { install: { ...manifest().install, kind: 'script' } }],
      ['install', { install: { kind: ['npm'], hint: 'install', login: 'sign in' } }],
      ['package', { install: { ...manifest().install, package: '--unsafe' } }],
      ['package', { install: { ...manifest().install, package: '@scope/agent;rm' } }],
      ['docs', { install: { ...manifest().install, docs: 'http://example.com' } }],
      ['docs', { install: { ...manifest().install, docs: 'not a url' } }],
      ['minimumNode', { install: { ...manifest().install, minimumNode: 19 } }],
      ['minimumNode', { install: { ...manifest().install, minimumNode: 20.5 } }],
      ['hint', { install: { ...manifest().install, hint: '' } }],
      ['login', { install: { ...manifest().install, login: '' } }],
      ['auth', { auth: { args: [] } }], ['auth', { auth: { args: ['a\0b'] } }],
      ['requiredPattern', { auth: { args: ['auth'], requiredPattern: '[' } }],
      ['requiredPattern', { auth: { args: ['auth'], requiredPattern: 'x'.repeat(201) } }],
      ['models', { models: ['model', 1] }], ['argv', { argv: { base: [] } }],
      ['argv', { argv: { base: ['different-binary'] } }],
      ['argv', { argv: { base: ['sample-agent'], builder: ['bad\0arg'] } }],
      ['Unsupported argv field', { argv: { base: ['sample-agent'], lead: ['--plan', '{PROMPT}'] } }],
      ['Unsupported argv field', { argv: { base: ['sample-agent'], auditor: ['--review', '{PROMPT}'] } }],
      ['modelFlag', { argv: { base: ['sample-agent'], modelFlag: 1 } }],
    ];
    for (const [field, invalid] of cases) {
      saveManifest(env, { ...manifest(), ...(invalid as object) });
      assert.deepEqual(Object.keys(loadUserAdapters(env).adapters), [], field);
      assert.match(adapterErrors(env).join('\n'), new RegExp(field, 'i'), field);
      assert.throws(() => getAdapter('sample-agent', env), /sample-agent/);
      assert.equal(getAdapter('codex', env), adapters.codex);
    }
    saveManifest(env, manifest({ id: 'codex' }));
    assert.match(adapterErrors(env).join('\n'), /built-in|shadow|reserved/i);
    assert.equal(getAdapter('codex', env), adapters.codex);
    const file = saveManifest(env, manifest());
    writeFileSync(file, '{');
    assert.equal(adapterErrors(env).length, 1);
    assert.throws(() => getAdapter('sample-agent', env), /sample-agent\.json/);
    assert.equal(listAdapters(env).length, 5);
    saveManifest(env, manifest());
    saveManifest(env, manifest(), 'duplicate.json');
    assert.match(adapterErrors(env).join('\n'), /duplicate/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('manual manifests and inherited object names remain valid independent plugins', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-plugin-manual-'));
  try {
    const env = isolatedEnv(root);
    saveManifest(env, manifest({ id: 'constructor', install: { kind: 'manual', hint: 'Install manually', login: 'Authenticate directly' } }));
    assert.equal(getAdapter('constructor', env).id, 'constructor');
    assert.equal(getAdapter('constructor', env).install.kind, 'manual');
    assert.equal(listAdapters(env).length, 6);
    assert.deepEqual(adapterErrors(env), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doctor exposes plugin warnings and probes selected plugins in the supplied environment', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-doctor-plugin-'));
  try {
    const env = isolatedEnv(root);
    saveManifest(env, manifest());
    writeFileSync(path.join(configDir(env), 'adapters', 'broken.json'), '{');
    executable(root, 'sample-agent');
    const role = { cli: 'sample-agent', model: 'sample-1' };
    const config = { version: 1 as const, roles: { advisor: role, builder: role, reviewer: role } };
    const lines = await diagnostics(config, env);
    assert.ok(lines.some(line => /warning.*broken\.json/i.test(line)));
    assert.equal(lines.filter(line => line.includes('Sample Agent') && line.endsWith('available')).length, 3);
    assert.equal(lines.filter(line => /Authentication: verified/.test(line)).length, 3);
    assert.doesNotMatch(lines.join('\n'), /share a model family/);
    rmSync(path.join(root, process.platform === 'win32' ? 'sample-agent.cmd' : 'sample-agent'));
    const missing = await diagnostics(config, env);
    assert.equal(missing.filter(line => line.includes('Install the official sample package')).length, 3);
    assert.equal(missing.filter(line => /Authentication: unknown/.test(line)).length, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doctor recommends model diversity without inferring the provider from a shared CLI', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-doctor-models-'));
  try {
    const env = isolatedEnv(root);
    for (const [cli, advisor, builder, reviewer] of [
      ['copilot', 'gemini-2.5-pro', 'gpt-5', 'claude-sonnet-4.5'],
      ['copilot', '', '', ''],
      ['custom', 'run-agent', 'run-agent', 'run-agent'],
    ]) {
      const roles = { advisor: { cli, model: advisor }, builder: { cli, model: builder }, reviewer: { cli, model: reviewer } };
      const output = (await diagnostics({ version: 1, roles }, env)).join('\n');
      assert.doesNotMatch(output, /share a model family|same (model|provider)/i);
      assert.match(output, /consider models from different providers for Advisor, Builder, and Reviewer/);
      assert.match(output, /can share one CLI/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('model discovery honors explicit home and environment without writing provider files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-model-env-'));
  try {
    const env = isolatedEnv(root);
    mkdirSync(path.join(root, '.codex'));
    const file = path.join(root, '.codex', 'models_cache.json');
    writeFileSync(file, JSON.stringify([{ id: 'isolated-cache-model' }]));
    assert.ok((await adapters.codex.listModels('builder', env)).some(model => model.value === 'isolated-cache-model'));
    executable(root, 'agy', 'console.log(JSON.stringify({models: [{id: "isolated-discovery"}]}));');
    assert.ok((await adapters.agy.listModels('advisor', env)).some(model => model.value === 'isolated-discovery'));
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify([{ id: 'isolated-cache-model' }]));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('live CLI catalog supersedes conflicting cache, suppresses hidden models and does not mix in recommendations', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-live-catalog-'));
  try {
    const env = isolatedEnv(root);
    env.CODEX_HOME = path.join(root, 'profile');
    mkdirSync(env.CODEX_HOME);
    const cache = path.join(env.CODEX_HOME, 'models_cache.json');
    const cached = JSON.stringify({ models: [{ slug: 'other-client' }] });
    writeFileSync(cache, cached);
    executable(root, 'codex', `
      require('node:assert/strict').deepEqual(process.argv.slice(2), ['debug', 'models']);
      console.log(process.env.MODELS);
    `);
    env.MODELS = JSON.stringify({ models: [
      { slug: 'listed', visibility: 'list' }, { id: 'listed' }, { slug: 'gpt-6.1-sol', visibility: 'hide' },
      { id: 'inconsistent' }, { id: 'inconsistent', hidden: true }, null, {}, { id: '\x1b[2J' },
    ] });
    const choices = await adapters.codex.listModels('builder', env);
    assert.deepEqual(choices.map(c => c.value), ['listed']);
    assert.equal(choices[0].hint, 'Listed by CLI');
    for (const items of [[], [{ slug: 'hidden', visibility: 'hide' }]]) {
      env.MODELS = JSON.stringify(items);
      assert.deepEqual(await adapters.codex.listModels('advisor', env), []);
    }
    assert.equal(readFileSync(cache, 'utf8'), cached);
    assert.deepEqual(readdirSync(env.CODEX_HOME), ['models_cache.json']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an inaccessible catalog keeps cache and static suggestions separate from actual model access', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-model-fallback-'));
  try {
    const env = isolatedEnv(root);
    env.CODEX_HOME = path.join(root, 'alternate');
    mkdirSync(env.CODEX_HOME);
    writeFileSync(path.join(env.CODEX_HOME, 'models_cache.json'), JSON.stringify([
      { slug: 'cached' }, { slug: 'cached' }, { id: 'gpt-6.1-sol', visibility: 'hide' },
    ]));
    executable(root, 'codex', 'console.log("malformed"); process.exit(Number(process.env.EXIT_CODE));');
    for (const code of ['0', '1']) {
      env.EXIT_CODE = code;
      const choices = await adapters.codex.listModels('advisor', env);
      assert.equal(choices.filter(m => m.value === 'cached').length, 1);
      assert.match(choices.find(m => m.value === 'cached')!.hint!, /cached.*unverified/i);
      assert.ok(choices.some(m => m.hint?.includes('Static suggestion')));
      assert.ok(!choices.some(m => m.value === 'gpt-6.1-sol'));
    }
    const roles = { advisor: { cli: 'codex', model: 'cached' }, builder: { cli: 'codex', model: 'manual' }, reviewer: { cli: 'codex', model: '' } };
    assert.deepEqual(await modelWarnings({ version: 1, roles }, env), []);
    const output = (await diagnostics({ version: 1, roles }, env)).join('\n');
    assert.match(output, /Cached only.*visibility unknown/);
    assert.match(output, /Explicitly configured.*visibility unknown/);
    assert.match(output, /CLI default.*model unknown/);
    assert.doesNotMatch(output, /not listed by the current CLI/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doctor probes each CLI once, explains an unlisted model and never substitutes it or tests inference', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-model-doctor-'));
  try {
    const env = isolatedEnv(root);
    const log = path.join(root, 'calls');
    env.ARGS_LOG = log;
    executable(root, 'codex', `
      const action = process.argv.slice(2).join(' ');
      require('node:fs').appendFileSync(process.env.ARGS_LOG, action + '\\n');
      if (action === 'debug models') console.log(JSON.stringify({ models: [process.env.VISIBLE] }));
      else if (action !== 'login status') process.exit(1);
    `);
    env.VISIBLE = 'usable';
    const selection = { cli: 'codex', model: 'usable' };
    const roles = { advisor: selection, builder: { cli: 'codex', model: 'formerly-listed' }, reviewer: selection };
    const output = (await diagnostics({ version: 1, roles }, env)).join('\n');
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ['debug models', 'login status']);
    assert.match(output, /Authentication: verified/);
    assert.match(output, /Listed by current CLI/);
    assert.match(output, /formerly-listed.*not listed.*dsq start <session> --builder-model <id>/);
    assert.match(output, /do not verify model access/);
    assert.equal(roles.builder.model, 'formerly-listed');
    assert.equal((await modelWarnings({ version: 1, roles }, env)).length, 1);
    env.VISIBLE = 'formerly-listed';
    const changed = await modelWarnings({ version: 1, roles }, env);
    assert.equal(changed.length, 2);
    assert.match(changed[0], /--advisor-model/);
    assert.match(changed[1], /--reviewer-model/);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').slice(2), ['debug models', 'debug models']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('single-role preflight uses the selected CLI and explicit model without running defaults or custom commands', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-preflight-'));
  try {
    const env = isolatedEnv(root);
    env.LOG = path.join(root, 'calls');
    for (const cli of ['agy', 'codex']) executable(root, cli, `
      const action = process.argv.slice(2).join(' ');
      require('node:fs').appendFileSync(process.env.LOG, action + '\\n');
      console.log(JSON.stringify(['visible']));
    `);
    const selected = Object.freeze({ cli: 'codex', model: 'selected-override' });
    // This checks which executables run. Allow for concurrent Node startup
    // without changing the interactive preflight deadline.
    const issue = await roleModelWarning('builder', selected, env, catalogReader(env, 10000));
    assert.match(issue!, /Builder.*selected-override.*not listed/);
    assert.match(issue!, /--builder-model/);
    assert.equal(await roleModelWarning('reviewer', { cli: 'agy', model: 'visible' }, env, catalogReader(env, 10000)), undefined);
    assert.equal(await roleModelWarning('builder', { cli: 'codex', model: '' }, env), undefined);
    assert.equal(await roleModelWarning('reviewer', { cli: 'custom', model: 'agy private' }, env), undefined);
    assert.deepEqual(readFileSync(env.LOG, 'utf8').trim().split('\n'), ['debug models', 'models']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('custom commands are not model identifiers and do not appear in diagnostics', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-custom-diagnostics-'));
  try {
    const env = isolatedEnv(root);
    const selection = { cli: 'custom', model: 'manual-tool --arg PRIVATE-ARGUMENT' };
    const config = { version: 1 as const, roles: { advisor: selection, builder: selection, reviewer: selection } };
    assert.deepEqual(await modelWarnings(config, env), []);
    const output = (await diagnostics(config, env)).join('\n');
    assert.match(output, /Custom command.*model unknown/);
    assert.doesNotMatch(output, /PRIVATE-ARGUMENT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('adapter launch directory uses the resolved worktree or a declared report directory only', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-launch-'));
  try {
    const env = isolatedEnv(root);
    const reportDir = path.join(root, 'reports'), cwd = path.join(root, 'worktree');
    mkdirSync(reportDir);
    mkdirSync(cwd);
    saveManifest(env, manifest());
    assert.throws(() => buildAdapterCommand(adapters.codex, req({ cwd, workspaceDir: cwd, reportDir: cwd, sessionDir: root })),
      /report directory/);
    for (const adapter of listAdapters(env)) {
      for (const role of ['advisor', 'builder', 'reviewer'] as const) {
        const writeScope = role === 'advisor' ? 'session_dir' : role === 'reviewer' ? 'report_dir' : 'workspace';
        const request = req({ role, mode: role === 'advisor' ? 'advisor' : 'worker', writeScope, cwd, workspaceDir: cwd,
          reportDir, sessionDir: root, model: adapter.id === 'custom' ? 'tool --flag' : '' });
        const expected = canonicalWorkspace(adapter.id === 'codex' && role === 'reviewer' ? reportDir : cwd);
        assert.equal(launchDirectory(adapter, role, cwd, reportDir), expected);
        const command = buildAdapterCommand(adapter, request);
        assert.equal(command.cwd, expected);
        assert.equal(command.env.DELTASQUAD_PROJECT_DIR, cwd);
        assert.equal(command.env.DELTASQUAD_REPORT_DIR, reportDir);
        assert.throws(() => buildAdapterCommand({ ...adapter, build: r => ({ ...adapter.build(r), cwd: root }) }, request),
          /launch directory/);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
