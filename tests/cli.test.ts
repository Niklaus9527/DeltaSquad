import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, unlinkSync, renameSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ContinuityMenu, DecisionMenu, MenuInput } from '../src/control/interaction.js';
import { approvedPlan, confirmApproval, planTemplate, previewApproval, type Context, type Gate, type Plan } from '../src/control/approvals.js';
import { nextAction } from '../src/control/status.js';
import { approvalListener, requestGate, resumeGate } from '../src/control/commands.js';
import { renderContinuityPanel } from '../src/cli/status.js';
import { captureCandidate, ensureBaseline, recordChecks, sealReport } from '../src/control/evidence.js';
import { hasPendingVerification } from '../src/control/verification.js';
import { loadSession } from '../src/session/store.js';
import { isUuid } from '../src/shared/validation.js';

function fixture(project = 'project') {
  const createdRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq-cli-')));
  const root = process.platform === 'win32' ? createdRoot.toLowerCase() : createdRoot;
  const bin = path.join(root, 'bin'), workspace = path.join(root, project);
  mkdirSync(bin); mkdirSync(workspace);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    APPDATA: path.join(root, 'config'), LOCALAPPDATA: path.join(root, 'state'),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, DSQ_TEST_STATE: path.join(root, 'workers.json'),
    DSQ_TEST_ADVISOR: path.join(root, 'advisor.json'), DSQ_TEST_CALLS: path.join(root, 'calls.jsonl'),
    DSQ_TEST_ATTACH_PID: path.join(root, 'attach.pid'), DSQ_TEST_CORE_PID: String(process.pid) };
  for (const key of ['CODEX_HOME', 'HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SESSION',
    'HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_PARENT', 'DELTASQUAD_ROLE', 'DELTASQUAD_SESSION',
    'DELTASQUAD_SESSION_DIR', 'DELTASQUAD_SLOT', 'DELTASQUAD_HANDOFF', 'DELTASQUAD_ROLE_CONTRACT']) delete env[key];
  function stub(name: string, body: string) {
    const script = path.join(bin, `${name}.cjs`);
    writeFileSync(script, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
    if (process.platform === 'win32') writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    else writeFileSync(path.join(bin, name), `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  }
  stub('hc', `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DSQ_TEST_CALLS, JSON.stringify(args) + '\\n');
const file = process.env.DSQ_TEST_STATE;
let terminals = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : [];
const fault = process.env.DSQ_TEST_CORE_FAULT;
const worker = terminals.find(t => t.labels.ds_role === 'builder');
if (fault && (args[0] !== 'get' || args.at(-1) === worker?.address) && fs.existsSync(fault)) {
  const { operation, mode, canary, skip } = JSON.parse(fs.readFileSync(fault));
  if (args[0] === operation && skip) {
    fs.writeFileSync(fault, JSON.stringify({ operation, mode, canary, skip: skip - 1 }));
  } else if (args[0] === operation) {
    fs.unlinkSync(fault);
    const row = { ...worker, argv: [canary], foreground: { argv: [canary] } };
    if (mode === 'malformed') {
      console.log(JSON.stringify(row).slice(0, -1));
      process.exit(0);
    }
    if (mode === 'echo-stdout' || mode === 'echo-stderr') {
      console[mode === 'echo-stdout' ? 'log' : 'error']('cannot use ' + canary);
      console[mode === 'echo-stdout' ? 'error' : 'log'](JSON.stringify(row));
      process.exit(7);
    }
    console.log(JSON.stringify(row));
    console.error(JSON.stringify({error: {kind: 'unavailable', message: mode === 'terminal' ? undefined : 'private ' + canary}}));
    process.exit(7);
  }
}
const save = () => fs.writeFileSync(file, JSON.stringify(terminals));
const value = key => args[args.indexOf(key) + 1];
const labels = {};
for (let index = 0; index < args.length; index++) {
  if (args[index] !== '--label') continue;
  const label = args[++index];
  const split = label.indexOf('=');
  labels[label.slice(0, split)] = label.slice(split + 1);
}
let result = {};
switch (args[0]) {
  case '--version': console.log('hc 0.1.23'); process.exit(0);
  case 'server': result = {core: {id: 'cli-fixture'}, pid: Number(process.env.DSQ_TEST_CORE_PID)}; break;
  case 'ls': result = terminals.filter(t => Object.entries(labels).every(([k,v]) => t.labels[k] === v)); break;
  case 'get': {
    result = terminals.find(t => t.address === args.at(-1));
    if (!result) { console.error(JSON.stringify({error: {kind: 'not_found'}})); process.exit(3); }
    break;
  }
  case 'run': {
    result = {address: 't' + Date.now(), cwd: value('--cwd'), labels, state: 'running', status: 'idle', pid: 1, exit_code: null};
    terminals.push(result); save();
    if (labels.ds_role === 'advisor') {
      let command = args.slice(args.indexOf('--') + 1);
      const environment = {...process.env};
      if (command[0] === 'env') {
        command.shift();
        while (command[0]?.includes('=')) {
          const token = command.shift();
          const split = token.indexOf('=');
          environment[token.slice(0, split)] = token.slice(split + 1);
        }
      } else if (command.includes('-e')) {
        const boundary = command.indexOf('--');
        Object.assign(environment, JSON.parse(command[boundary - 1]));
        command = command.slice(boundary + 1);
      }
      fs.writeFileSync(process.env.DSQ_TEST_ADVISOR, JSON.stringify({argv: command.slice(1), env: environment}));
    }
    break;
  }
  case 'attach':
    if (process.env.DSQ_TEST_HOLD_ATTACH) {
      const ready = process.env.DSQ_TEST_ATTACH_PID;
      fs.writeFileSync(ready + '.tmp', String(process.pid));
      fs.renameSync(ready + '.tmp', ready);
      setInterval(() => {}, 1000);
    }
    break;
  case 'send': {
    const message = JSON.parse(args.at(-1));
    if (message.result_file) throw new Error('Worker cannot write outside its sandbox');
    if (message.role === 'reviewer') {
      const {assignment_id, candidateId, slot, round, lens} = message;
      if (!candidateId) throw new Error('Unbound review');
      fs.writeFileSync(require('node:path').join(process.env.DSQ_TEST_REVIEW_ROOT, message.report),
        'DSQ_REVIEW ' + JSON.stringify({assignment_id, candidateId, slot, round, lens, findings: []}));
    }
    if (!process.env.DSQ_TEST_NO_RESULT) fs.writeFileSync(file + '.reply-' + args.at(-2), 'DSQ_RESULT ' +
      JSON.stringify({assignment_id: message.assignment_id, role: message.role, slot: message.slot, status: 'completed', summary: 'fixture done'}));
    break;
  }
  case 'read': {
    const reply = file + '.reply-' + args.at(-1);
    console.log(fs.existsSync(reply) ? fs.readFileSync(reply, 'utf8') : 'No receipt yet');
    process.exit(0);
  }
  case 'kill': break;
  case 'rm': terminals = terminals.filter(t => t.address !== args[1]); save(); break;
  default: process.exit(2);
}
console.log(JSON.stringify(result));
`);
  for (const name of ['agy', 'codex', 'claude', 'copilot']) stub(name, `
const args = process.argv.slice(2);
const fs = require('node:fs');
if (args[0] === '--help') process.exit(0);
if (['models', 'debug models'].includes(args.join(' '))) {
  if (process.env.DSQ_TEST_CATALOG_LOG) {
    fs.appendFileSync(process.env.DSQ_TEST_CATALOG_LOG, args.join(' ') + '\\n');
    console.log(JSON.stringify({models: ['only-visible']}));
  }
} else {
  fs.writeFileSync(process.env.DSQ_TEST_ADVISOR, JSON.stringify({argv:args,env:process.env}));
}
`);
  const cli = path.resolve('dist/cli.js');
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { env, cwd: workspace, encoding: 'utf8', shell: false, timeout: 20000 });
    assert.equal(result.error, undefined); return result;
  }
  function ok(...args: string[]) { const result = run(...args); assert.equal(result.status, 0, result.stderr); return result; }
  function calls(): string[][] {
    return existsSync(env.DSQ_TEST_CALLS!) ? readFileSync(env.DSQ_TEST_CALLS!, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }
  function start(id = 'task', ...args: string[]) {
    ok('start', id, ...args);
    const advisor = JSON.parse(readFileSync(env.DSQ_TEST_ADVISOR!, 'utf8'));
    return { advisor, dir: String(advisor.env.DELTASQUAD_SESSION_DIR) };
  }
  function terminals(): { address: string; labels: Record<string, string> }[] { return JSON.parse(readFileSync(env.DSQ_TEST_STATE!, 'utf8')); }
  return { root, env, cli, workspace, run, ok, calls, start, terminals, stub, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('a GUI viewer ignores stale TUI state inherited independently of the launcher', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const file = path.join(dir, 'runtime.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  const id = randomUUID(), provider = state.providers['advisor/1'];
  const frontend = { kind: 'gui', endpoint: path.join(f.root, 'app'), container: 'space', caller: 'launcher' };
  state.frontends.push(frontend);
  state.views[id] = { role: 'advisor', slot: 1, provider, frontend,
    target: { address: provider.address, instance: provider.instance, core: state.core, marker: 'dsq-' + id, observe: false } };
  writeFileSync(file, JSON.stringify(state));
  f.stub('herdr', `console.error(JSON.stringify({id:'cli:pane:get',error:{code:'pane_not_found'}}));process.exit(1);`);
  f.stub('herdr-app', 'process.exit(1);');
  Object.assign(f.env, { HERDR_ENV: '1', HERDR_SOCKET_PATH: path.join(f.root, 'closed.sock'),
    HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', HC_TERMINAL_ID: 'viewer' });
  const before = f.calls().length;
  const result = f.ok('_view', dir, id);
  assert.match(result.stdout, /state=clear/);
  assert.deepEqual(f.calls().slice(before).filter(args => args[0] === 'attach'), [['attach', provider.address]]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).writer, undefined);
});

test('the project entry keeps non-interactive help and only advertises the eight user commands', t => {
  const f = fixture();
  t.after(f.clean);
  const help = f.ok('--help').stdout;
  const empty = f.run();
  assert.equal(empty.status, 1);
  assert.equal(empty.stderr, help);
  const commands = [...help.matchAll(/^  ([a-z-]+)(?:\|| )/gm)].map(row => row[1]).filter(name => name !== 'help');
  assert.deepEqual(commands.sort(), ['doctor', 'ls', 'resume', 'setup', 'start', 'status', 'stop', 'update']);
  assert.match(help, /Sessions:[\s\S]*Environment:/);
  assert.match(help, /recovery or approvals/);
  for (const name of ['worker', 'attach', 'approve', 'acknowledge-retrospective', 'verify', 'candidate',
    'record-checks', 'request-approval', 'dispatch', '_view', '_view-env']) {
    assert.ok(f.ok(name, '--help').stdout.includes('Usage: dsq ' + name));
  }
  assert.deepEqual(f.calls(), []);
});

test('the interactive project picker creates, continues, resumes and cancels without duplicate launches', t => {
  const f = fixture();
  t.after(f.clean);
  // Use the bundled picker and command handlers. Simulate only the external terminal.
  const terminal = path.join(f.root, 'tty.mjs');
  writeFileSync(terminal, `
    for (const io of [process.stdin, process.stdout]) Object.defineProperty(io, 'isTTY', { value: true });
    process.stdout.columns = 110;
    process.stdout.rows = 30;
    process.stdin.setRawMode = () => {};
  `);
  function choose(input: string, ...args: string[]) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(terminal).href, f.cli, ...args],
      { env: f.env, cwd: f.workspace, shell: false, encoding: 'utf8', timeout: 15000, input });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const calls = f.calls();
  assert.match(choose('\x03'), /selection cancelled/i);
  assert.deepEqual(f.calls(), calls);
  assert.equal(f.ok('ls', '--json').stdout.trim(), '[]');
  assert.match(choose('\r'), /New session/);
  const [entry] = JSON.parse(f.ok('ls', '--json').stdout);
  assert.equal(entry.activity, 'live');
  const files = () => ['session.json', 'runtime.json', 'events.jsonl'].map(file => readFileSync(path.join(entry.dir, file), 'utf8'));
  const before = files();
  assert.match(choose('\x03'), /Continue/);
  assert.deepEqual(files(), before);
  const [advisor] = f.terminals();
  assert.match(choose('\r'), /Continue/);
  assert.deepEqual(f.terminals(), [advisor]);
  f.ok('stop', entry.sessionId, '--include-advisor');
  assert.match(choose('\r'), /Resume/);
  assert.equal(f.terminals().length, 1);
  assert.equal(f.terminals()[0].labels.ds_session, entry.sessionId);
  assert.notEqual(f.terminals()[0].address, advisor.address);
  assert.equal(f.calls().filter(row => row[0] === 'run').length, 2);
  const resumed = files();
  f.stub('hc', 'process.exit(7)');
  assert.match(choose('\r'), /Activity: unknown/);
  assert.deepEqual(files(), resumed);
});

test('status reports the running and installed versions only in details, with read-only three-state Core diagnostics', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const runtime = path.join(dir, 'runtime.json');
  const before = readFileSync(runtime, 'utf8');
  const calls = f.calls().length;
  assert.match(f.ok('status', '--local', '--details').stdout, /DSQ running: .* · installed: \d+\.\d+\.\d+/);
  assert.equal(f.calls().length, calls);
  assert.doesNotMatch(f.ok('status').stdout, /DSQ running:/);
  assert.match(f.ok('status').stdout, /Activity: live/);
  assert.match(f.ok('status').stdout, /Advisor input: disconnected.*\nReconnect with dsq attach task --write/);
  f.env.DSQ_TEST_CORE_PID = String(process.pid + 1);
  f.ok('status', '--all', '--details');
  assert.equal(readFileSync(runtime, 'utf8'), before, 'status must not reconcile the Core pid');
  f.env.DSQ_TEST_CORE_PID = String(process.pid);
  f.ok('stop', 'task', '--include-advisor');
  assert.match(f.ok('status').stdout, /Activity: stopped/);
  assert.equal(JSON.parse(f.ok('ls', '--json').stdout)[0].activity, 'stopped');
  f.stub('hc', 'process.exit(7)');
  assert.match(f.ok('status').stdout, /Activity: unknown/);
  assert.equal(JSON.parse(f.ok('ls', '--json').stdout)[0].activity, 'unknown');
  assert.match(f.ok('sessions').stdout, /task · unknown/);
});

test('role names match across CLI help, session overrides, workers and the review plan', () => {
  const f = fixture();
  try {
    const help = f.ok('--help').stdout;
    for (const label of ['α Advisor', 'β Builder', 'γ Reviewer']) assert.ok(help.includes(label), label);
    const start = f.ok('start', '--help').stdout;
    for (const role of ['advisor', 'builder', 'reviewer']) {
      for (const field of ['cli', 'model']) assert.ok(start.includes(`--${role}-${field}`));
    }
    assert.match(f.ok('stop', '--help').stdout, /--include-advisor/);
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const { advisor, dir } = f.start('task', '--advisor-cli', 'codex', '--advisor-model', 'plan-model',
      '--reviewer-cli', 'claude', '--reviewer-model', 'review-model', '--with', 'reviewer=1');
    assert.equal(advisor.env.DELTASQUAD_ROLE, 'advisor');
    const { roles } = JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8'));
    assert.deepEqual(Object.keys(roles).sort(), ['advisor', 'builder', 'reviewer']);
    assert.equal(roles.advisor.model, 'plan-model');
    const plan = JSON.parse(readFileSync(path.join(dir, 'plan.json'), 'utf8'));
    assert.deepEqual(Object.keys(plan.roles).sort(), ['builder', 'reviewer']);
    assert.equal(plan.roles.reviewer.cli, 'claude');
    assert.equal(plan.roles.reviewer.model, 'review-model');
    const workers = JSON.parse(f.ok('worker', 'list', '--session', 'task', '--role', 'reviewer').stdout);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].labels.ds_role, 'reviewer');
    const calls = f.calls();
    for (const args of [
      ['start', 'task', '--lead-cli', 'codex'],
      ['start', 'task', '--lead-model', 'old'],
      ['start', 'task', '--auditor-cli', 'claude'],
      ['start', 'task', '--auditor-model', 'old'],
      ['start', 'task', '--with', 'auditor=1'],
      ['worker', 'list', '--session', 'task', '--role', 'auditor'],
      ['dispatch', '--session', 'task', '--role', 'auditor'],
      ['resume', 'task', '--confirm-legacy-lead-stopped'],
      ['stop', 'task', '--include-lead'],
    ]) {
      const result = f.run(...args);
      assert.notEqual(result.status, 0, args.join(' '));
      assert.match(result.stderr, /unknown option|builder.*reviewer/i);
    }
    assert.deepEqual(f.calls(), calls, 'obsolete options must not contact Core');
  } finally { f.clean(); }
});

test('mixed role schemas keep historical sessions untouched and never redirect an implicit command', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const { dir } = f.start('current', '--with', 'builder=1');
    const other = path.join(path.dirname(dir), 'previous');
    mkdirSync(other);
    const data = JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8'));
    const { advisor, builder, reviewer } = data.roles;
    const metadata = path.join(other, 'session.json');
    const old = { ...data, sessionId: 'previous', roles: { lead: advisor, builder, auditor: reviewer } };
    writeFileSync(metadata, JSON.stringify({ ...old, updatedAt: '2000-01-01T00:00:00.000Z' }));
    f.ok('start', '--last');
    assert.equal(JSON.parse(f.ok('status', '--json').stdout).sessionId, 'current');
    const latest = JSON.stringify({ ...old, updatedAt: '2099-01-01T00:00:00.000Z' });
    writeFileSync(metadata, latest);
    const calls = f.calls();
    for (const args of [['start', '--last'], ['stop'], ['worker', 'stop'], ['status', '--local']]) {
      const result = f.run(...args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /previous role schema/);
    }
    assert.deepEqual(f.calls(), calls);
    f.ok('stop', '--all');
    assert.deepEqual(f.terminals().map(t => t.labels.ds_role), ['advisor']);
    assert.equal(readFileSync(metadata, 'utf8'), latest);
    f.ok('stop', 'current', '--include-advisor');
  } finally { f.clean(); }
});

test('implicit commands never fall back to another session when metadata is damaged', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const { dir } = f.start('first', '--with', 'builder=1');
    const other = path.join(path.dirname(dir), 'newer');
    mkdirSync(other);
    const file = path.join(other, 'session.json');
    const original = readFileSync(path.join(dir, 'session.json'), 'utf8');
    const data = JSON.parse(original);
    const calls = f.calls();
    for (const contents of ['{', JSON.stringify({ ...data, sessionId: 'newer', roles: {} })]) {
      writeFileSync(file, contents);
      for (const args of [['stop'], ['worker', 'stop'], ['start', '--last'], ['stop', '--all']]) {
        const result = f.run(...args);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /newer/);
      }
    }
    assert.deepEqual(f.calls(), calls);
    assert.equal(readFileSync(path.join(dir, 'session.json'), 'utf8'), original);
    assert.equal(JSON.parse(f.ok('sessions', '--json').stdout).length, 1);
    f.ok('stop', 'first', '--include-advisor');
  } finally { f.clean(); }
});

test('M11 compiled commands, override inheritance, fail-closed behavior and isolation', () => {
  const f = fixture();
  try {
    const setup = f.ok('setup', '--preset', 'agy-codex', '--yes'); assert.match(setup.stdout, /α Advisor/);
    const doctor = f.ok('doctor');
    assert.match(doctor.stdout, /os-sandbox/); assert.match(doctor.stdout, /models from different providers/); assert.match(doctor.stdout, /can share one CLI/); assert.match(doctor.stdout, /Advisor:/);
    assert.notEqual(f.run('doctor', 'unexpected-dir').status, 0);
    const { advisor, dir } = f.start('task', '--with', 'builder=1,reviewer=1', '--builder-model', 'persisted model');
    assert.ok(advisor.env.DELTASQUAD_DSQ_BIN.includes(f.cli)); assert.match(advisor.argv.join(' '), /worker/);
    const metadataPath = path.join(dir, 'session.json');
    assert.equal(JSON.parse(readFileSync(metadataPath, 'utf8')).roles.builder.model, 'persisted model');
    const before = readFileSync(metadataPath, 'utf8');
    assert.notEqual(f.run('start', 'task', '--builder-cli', 'claude').status, 0); assert.equal(readFileSync(metadataPath, 'utf8'), before);
    for (const value of ['0', '01', '1e1', '0x10', '100']) {
      assert.notEqual(f.run('start', 'invalid-with', '--with', 'builder=' + value).status, 0);
    }
    assert.notEqual(f.run('start', '../escape').status, 0);
    f.ok('worker', 'start', '--session', 'task', '--role', 'builder'); assert.equal(f.terminals().length, 3);
    const listed = JSON.parse(f.ok('worker', 'list', '--session', 'task').stdout);
    const live = f.terminals().filter(item => item.labels.ds_role !== 'advisor'); assert.equal(listed.length, 2);
    for (const terminal of live) {
      const row = listed.find((item: { address: string }) => item.address === terminal.address);
      assert.ok(row, `worker list missing ${terminal.address}`); assert.equal(row.state, 'running'); assert.equal(row.labels.ds_role, terminal.labels.ds_role);
    }
    f.ok('worker', 'start', '--session', 'task', '--role', 'builder', '--slot', '01', '--cli', 'claude', '--model', '');
    const brief = f.ok('status', 'task').stdout;
    assert.match(brief, /Session dir:/);
    assert.match(brief, /Next:/);
    assert.match(brief, /α Advisor · task @ project/);
    assert.doesNotMatch(brief, /provider_start|ds_instance|Approved scope:/);
    assert.doesNotMatch(brief, /identity mismatch/);
    const terminals = f.terminals();
    const different = structuredClone(terminals);
    different[0].labels.ds_model = 'unexpected';
    writeFileSync(f.env.DSQ_TEST_STATE!, JSON.stringify(different));
    assert.match(f.ok('status', 'task').stdout, /identity mismatch/);
    writeFileSync(f.env.DSQ_TEST_STATE!, JSON.stringify(terminals));
    const status = f.ok('status', 'task', '--details');
    assert.match(status.stdout, /provider_start/);
    for (const terminal of f.terminals()) { assert.ok(status.stdout.includes(terminal.address)); assert.ok(status.stdout.includes(terminal.labels.ds_role)); }
    assert.match(status.stdout, /α Advisor · task @ project/); assert.match(status.stdout, /β Builder 1 · task @ project/);
    f.ok('attach', 'task'); assert.notEqual(f.run('dispatch', '--session', 'task', '--role', 'builder').status, 0);
    assert.notEqual(f.run('stop', '--include-advisor').status, 0); f.ok('status', '--all');
    f.ok('worker', 'stop', '--session', 'task', '--role', 'builder'); assert.equal(f.terminals().length, 2);
    f.ok('stop', 'task'); assert.equal(f.terminals().length, 1);
    f.ok('start', '--last'); f.ok('stop', 'task', '--include-advisor'); assert.equal(f.terminals().length, 0);
    assert.equal(existsSync(path.join(f.workspace, '.workflow')), false);
    for (const dir of ['.claude', '.codex', '.gemini', '.copilot']) assert.equal(existsSync(path.join(f.root, dir)), false);
  } finally { f.clean(); }
});

test('M11 sessions and ls discover current/all workspaces with JSON and clear empty output', () => {
  const f = fixture();
  try {
    assert.deepEqual(JSON.parse(f.ok('sessions', '--json').stdout), []);
    assert.match(f.ok('ls').stdout, /No sessions found.*run dsq start/);
    f.ok('setup', '--preset', 'agy-codex', '--yes'); f.start();
    const rows = JSON.parse(f.ok('sessions', '--json').stdout);
    assert.equal(rows.length, 1); assert.equal(rows[0].sessionId, 'task'); assert.equal(rows[0].live, true);
    assert.deepEqual(rows[0].liveRoles, ['advisor/1']);
    assert.equal(rows[0].advisorInput, 'disconnected');
    const text = f.ok('ls').stdout;
    assert.match(text, /input disconnected/);
    assert.match(text, /task.*live.*advisor\/1/); assert.match(text, /agy\/codex\/codex/); assert.ok(text.includes(rows[0].updatedAt));
    const other = path.join(f.root, 'other'); mkdirSync(other); f.ok('start', 'elsewhere', '--dir', other);
    assert.equal(JSON.parse(f.ok('sessions', '--json').stdout).length, 1);
    const all = JSON.parse(f.ok('sessions', '--all', '--json').stdout);
    assert.equal(all.length, 2); assert.deepEqual(all.map((row: { sessionId: string }) => row.sessionId).sort(), ['elsewhere', 'task']);
    assert.ok(f.ok('ls', '--all').stdout.includes(other));
    f.ok('stop', 'task', '--include-advisor'); assert.match(f.ok('sessions').stdout, /task.*stopped/);
  } finally { f.clean(); }
});

test('M11 resume restores explicit sessions, rejects non-TTY selection and confirms legacy Advisor shutdown', () => {
  const f = fixture();
  try {
    assert.match(f.run('resume').stderr, /No sessions.*run dsq start/);
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    assert.match(f.run('resume').stderr, /Specify a session ID.*dsq ls/);
    f.ok('stop', 'task', '--include-advisor'); assert.equal(f.terminals().length, 0);
    assert.match(f.ok('resume', 'task').stdout, /Session: task\nSession dir:/); assert.equal(f.terminals().length, 1);
    f.ok('stop', 'task', '--include-advisor'); unlinkSync(path.join(dir, 'runtime.json'));
    assert.match(f.run('resume', 'task').stderr, /--confirm-legacy-advisor-stopped/); assert.equal(f.terminals().length, 0);
    f.ok('resume', 'task', '--confirm-legacy-advisor-stopped'); assert.equal(f.terminals().length, 1);
  } finally { f.clean(); }
});

test('M11 attach without a name selects the latest live session and rejects a stopped-only workspace', () => {
  const f = fixture();
  try {
    assert.match(f.run('attach').stderr, /session|dsq start/);
    f.ok('setup', '--preset', 'agy-codex', '--yes'); f.start('older'); f.start('newer');
    const newerAddress = f.terminals().find(row => row.labels.ds_session === 'newer')!.address;
    f.ok('attach'); assert.equal(f.calls().filter(row => row[0] === 'attach').at(-1)!.at(-1), newerAddress);
    f.ok('stop', 'newer', '--include-advisor');
    const olderAddress = f.terminals().find(row => row.labels.ds_session === 'older')!.address;
    f.ok('attach'); assert.equal(f.calls().filter(row => row[0] === 'attach').at(-1)!.at(-1), olderAddress);
    f.ok('stop', 'older', '--include-advisor'); assert.match(f.run('attach').stderr, /(?:Specify|specify|<session>|No live)/);
  } finally { f.clean(); }
});

// The real CLI must never accept scripted approvals. Exercise its request path
// and call the decision primitive only on a private fixture as the human stand-in.
function approvalFixture(f: ReturnType<typeof fixture>, dir: string) {
  const ctx: Context = { ...JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')), dir };
  const planFile = path.join(dir, 'plan.json');
  assert.deepEqual(JSON.parse(readFileSync(planFile, 'utf8')), planTemplate(ctx));
  const plan: Plan = { ...planTemplate(ctx), files: ['change-1.ts'], checks: [{ id: 'test', command: 'node --version', source: 'self' }] };
  writeFileSync(path.join(dir, '01-requirements.md'), '# Approved requirements\n');
  writeFileSync(path.join(dir, '02-design.md'), '# Approved design\n');
  const writePlan = () => writeFileSync(planFile, JSON.stringify(plan));
  const status = () => JSON.parse(f.ok('status', ctx.sessionId, '--json').stdout);
  function request(gate: Gate) {
    const args = gate === 'lightweight' ? ['--lightweight'] : ['--gate', String(gate)];
    const response = JSON.parse(f.ok('request-approval', '--session', ctx.sessionId, '--json', ...args).stdout);
    assert.equal(response.gate, gate);
    assert.equal(response.approved, false);
    assert.equal(status().approvals.pending.id, response.id);
    return response;
  }
  function approve(gate: Gate) {
    const { id, digest } = request(gate);
    return confirmApproval(ctx, id, gate === 3 ? status().delivery : undefined, digest);
  }
  function finishDraft(text = 'Saved changes persist. Cross-platform behavior is untested.') {
    const { deliveryMarker, digest } = status().delivery;
    assert.equal(deliveryMarker, '<!-- dsq-delivery: ' + digest + ' -->');
    writeFileSync(path.join(dir, '03-review.md'), text + '\n' + deliveryMarker + '\n');
  }
  function dispatch(role: 'builder' | 'reviewer', fields: string) {
    const id = randomUUID();
    writeFileSync(path.join(dir, 'handoffs', role === 'builder' ? 'b1.md' : 'r1.md'),
      `assignment_id: ${id}\nrole: ${role}\nslot: 1\n${fields}\n\nCheck the fixture.\n`);
    const result = JSON.parse(f.ok('dispatch', '--session', ctx.sessionId, '--role', role).stdout);
    assert.equal(result.id, id);
    assert.equal(result.state, 'completed');
    return result;
  }
  writePlan();
  return { ctx, plan, writePlan, request, approve, status, finishDraft, dispatch };
}

test('pending checks keep a session bound while preflighting, waiting, running or missing an owner', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const session = loadSession(f.workspace, 'task', f.env);
  const root = path.join(dir, 'control');
  mkdirSync(root, { recursive: true });
  assert.equal(hasPendingVerification(session), false);
  for (const name of ['preflight', 'verification']) {
    const file = path.join(root, name + '.json');
    function request(status: string, until: number, owner?: number) {
      const candidate = name === 'verification' ? 'candidate' : undefined;
      const bytes = JSON.stringify({ id: randomUUID(), candidate, status, owner, until });
      writeFileSync(file, bytes);
      const pending = hasPendingVerification(session);
      assert.equal(readFileSync(file, 'utf8'), bytes);
      return pending;
    }
    assert.equal(request('waiting', Date.now() + 15000), true);
    assert.equal(request('waiting', 1), false);
    assert.equal(request('running', 1, process.pid), true);
    assert.equal(request('running', 1), true);
    assert.equal(request('passed', 1), false);
  }
});

test('the built CLI reports the package version', t => {
  const f = fixture();
  t.after(f.clean);
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(f.ok('--version').stdout.trim(), version);
});

test('wait timeout preserves the ID, resumes without superseding it and refuses stale history', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const control = approvalFixture(f, dir);
  const args = ['request-approval', '--session', 'task', '--json', '--wait', '--timeout'];
  assert.notEqual(f.run(...args, '0', '--gate', '1').status, 0);
  assert.equal(control.status().approvals.pending, undefined);
  const timeout = f.run(...args, '1', '--gate', '1');
  const { id, status, fallback } = JSON.parse(timeout.stdout);
  assert.equal(status, process.platform === 'win32' ? 'fallback' : 'timeout');
  assert.notEqual(timeout.status, 0);
  assert.ok(fallback.includes('--request ' + id));
  assert.equal(control.status().approvals.pending.id, id);
  confirmApproval(control.ctx, id);
  const resume = [...args, '1', '--request', id];
  assert.equal(JSON.parse(f.ok(...resume).stdout).status, 'approved');
  writeFileSync(path.join(dir, '01-requirements.md'), 'Changed.');
  const stale = f.run(...resume);
  assert.equal(JSON.parse(stale.stdout).status, 'stale');
  assert.notEqual(stale.status, 0);
});

test('decision menu rejects residual Return, combined input, chat text and split bracketed paste', () => {
  const menu = new DecisionMenu();
  const now = Date.now() + 300;
  const down = '\x1b[B', up = '\x1b[A', enter = '\r';
  assert.equal(menu.key(down, now - 300), undefined);
  for (const key of [enter, down + enter, 'APPROVE', enter, '\x1b[20', '0~', down, enter, '\x1b[20', '1~']) {
    assert.equal(menu.key(key, now), undefined);
  }
  for (const key of [down, down, enter]) assert.equal(menu.key(key, now + 300), 'render');
  assert.equal(menu.details, true);
  assert.equal(menu.key(enter, now + 400), undefined);
  menu.key(up, now + 500);
  assert.equal(menu.key(enter, now + 600), 'revise');
  const second = new DecisionMenu();
  second.key(down, now + 700);
  assert.equal(second.key(enter, now + 800), 'accept');
});

test('CLI placeholder rejection leaves snapshots and the pending request in local status intact', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const ctx: Context = { ...JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')), dir };
  const req = path.join(dir, '01-requirements.md'), placeholder = readFileSync(req);
  const control = path.join(dir, 'control');
  const files = () => existsSync(control) ? readdirSync(control).sort().map(name => [name, readFileSync(path.join(control, name))]) : [];
  const status = () => JSON.parse(f.ok('status', 'task', '--json').stdout);
  const args = ['request-approval', '--session', 'task', '--json'];
  const reject = (error: RegExp, ...choice: string[]) => {
    const before = files(), approvals = status().approvals;
    const attempt = f.run(...args, ...choice);
    assert.notEqual(attempt.status, 0);
    assert.match(attempt.stderr, error);
    assert.deepEqual(status().approvals, approvals);
    assert.deepEqual(files(), before);
  };
  reject(/01-requirements\.md/, '--gate', '1');
  reject(/01-requirements\.md.*02-design\.md/, '--lightweight');
  assert.equal(status().approvals.pending, undefined);
  writeFileSync(req, 'Retain edits.');
  writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ ...planTemplate(ctx), files: ['change.ts'],
    checks: [{ id: 'test', command: 'npm test' }] }));
  const request = () => JSON.parse(f.ok(...args, '--gate', '1').stdout);
  const first = request();
  assert.equal(first.approved, false);
  assert.equal(status().approvals.gate1, false);
  confirmApproval(ctx, first.id, undefined, first.digest);
  const pending = request();
  reject(/02-design\.md/, '--gate', '2');
  reject(/02-design\.md/, '--lightweight');
  assert.equal(status().approvals.pending.id, pending.id);
  assert.equal(status().staleRequest, undefined);
  writeFileSync(req, placeholder);
  assert.match(status().staleRequest, /01-requirements\.md/);
});

test('M11 approval requests bind exact documents and refuse scripted, managed or legacy decisions', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    const control = approvalFixture(f, dir);
    const index = path.join(dir, 'control', 'approvals.json');
    for (const choice of [[], ['--gate', '1'], ['--gate', '3'], ['--lightweight'], ['--gate', '1', '--lightweight']]) {
      assert.notEqual(f.run('approve', '--session', 'task', '--evidence', 'Invalid', '--approver', 'Reviewer', ...choice).status, 0);
    }
    for (const choice of [[], ['--gate', '0'], ['--gate', '1', '--lightweight']]) {
      assert.notEqual(f.run('request-approval', '--session', 'task', ...choice).status, 0);
    }
    assert.equal(existsSync(index), false);
    for (const [gate, file] of [[1, '01-requirements.md'], [2, '02-design.md']] as const) {
      const request = control.request(gate);
      const hash = createHash('sha256').update(readFileSync(path.join(dir, file))).digest('hex');
      assert.ok(request.summary.includes(hash));
      const saved = readFileSync(index, 'utf8');
      const attempt = () => f.run('approve', '--session', 'task', '--request', request.id);
      const nonInteractive = attempt();
      assert.notEqual(nonInteractive.status, 0);
      assert.match(nonInteractive.stderr, /interactive|TTY|terminal/i);
      f.env.DELTASQUAD_ROLE = 'advisor';
      const managed = attempt();
      delete f.env.DELTASQUAD_ROLE;
      assert.notEqual(managed.status, 0);
      assert.match(managed.stderr, /managed|role/i);
      assert.equal(readFileSync(index, 'utf8'), saved);
      confirmApproval(control.ctx, request.id, undefined, request.digest);
      assert.equal(control.status().approvals[`gate${gate}`], true);
    }
    assert.notEqual(f.run('request-approval', '--session', 'task', '--gate', '3').status, 0);
    assert.equal(existsSync(path.join(dir, 'approval.json')), false);
    const calls = f.calls().length;
    assert.match(f.ok('status', 'task', '--local').stdout, /task/);
    assert.match(f.ok('status', 'task', '--local', '--details').stdout, /Approved scope:/);
    assert.equal(control.status().sessionId, 'task');
    const status = control.status();
    assert.deepEqual(status.approved.files, control.plan.files);
    assert.equal(status.approved.workspace, control.plan.workspace);
    assert.ok(status.approvals.decisions.gate1 && status.approvals.decisions.gate2);
    assert.equal(f.calls().length, calls, 'local status and JSON reads must not contact Core');
    control.request(2);
    writeFileSync(path.join(dir, '02-design.md'), 'Revised while approval is pending');
    assert.match(control.status().next, /replace the stale request/);
  } finally { f.clean(); }
});

test('Gate 3 shows the same bounded excerpt, independent facts and frozen details in both terminals at 80x24', async t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const control = approvalFixture(f, dir);
  const { ctx, plan } = control;
  plan.roles.reviewer = { ...plan.roles.builder, model: 'same' };
  plan.roles.builder.model = 'same';
  plan.baseRef = 'upstream/main';
  plan.files.push('x'.repeat(110) + '.ts');
  plan.checks.push({ id: 'cases', command: 'suite', source: 'ci' },
    { id: 'offline', command: 'offline', source: 'human', optional: true });
  control.writePlan();
  control.approve('lightweight');
  const approval = approvedPlan(ctx);
  ensureBaseline(ctx, approval);
  const first = captureCandidate(ctx, approval);
  writeFileSync(path.join(dir, 'test.log'), 'Output');
  const check = { cwd: f.workspace, exitCode: 0, output: 'test.log' };
  const verify = (candidateId: string) => recordChecks(ctx, approval, { candidateId, checks: [
    { ...plan.checks[0], ...check }, { ...plan.checks[1], ...check, passed: 18, failed: 0, skipped: 0 },
    { ...plan.checks[2], ...check, exitCode: null, reason: 'No device ' + 'y'.repeat(110) },
  ] });
  const major = { id: 'M', severity: 'Major', category: 'search', status: 'open', summary: 'Lost keyword' };
  const minor = { id: 'N', severity: 'Minor', category: 'layout', status: 'open', summary: '窄屏换行后'.repeat(18) };
  const hidden = { ...minor, id: 'P', summary: '窄屏下按钮不可见。' };
  function review(candidateId: string, round: number, findings: typeof major[]) {
    const id = randomUUID(), report = 'reports/round-' + round + '-r1.md';
    const info = { candidateId, round, slot: 1, lens: 'behavior' };
    writeFileSync(path.join(dir, report), 'DSQ_REVIEW ' + JSON.stringify({ ...info, assignment_id: id, findings }));
    sealReport(ctx, { ...info, id, report, approvalId: approval.id });
  }
  verify(first.id);
  review(first.id, 1, [major, minor, hidden]);
  assert.equal(control.status().delivery.ready, false);
  writeFileSync(path.join(f.workspace, plan.files[0]), 'Retain the keyword');
  writeFileSync(path.join(f.workspace, plan.files[1]), 'More changes');
  const second = captureCandidate(ctx, approval);
  assert.notEqual(first.id, second.id);
  verify(second.id);
  review(second.id, 2, [{ ...major, status: 'resolved' }]);
  const evidence = control.status().delivery;
  const source = evidence.reports[0];
  assert.equal(source.status, 'stale');
  assert.equal(source.integrity, 'verified');
  assert.deepEqual(evidence.unresolved, []);
  assert.equal(evidence.repair, undefined);
  function checkHistory(details: string) {
    for (const item of [minor, hidden]) {
      assert.ok(details.includes(item.summary), 'Missing full historical summary for ' + item.id);
      assert.ok(details.includes('Minor ' + item.id + ' · layout'));
    }
    assert.match(details, /Historical.*non-blocking/);
    assert.match(details, /Round 1/);
    assert.ok(details.includes(first.id));
    assert.ok(details.includes(source.report));
    assert.ok(details.includes(source.original));
  }
  const session = loadSession(f.workspace, 'task', f.env);
  const previous = process.env;
  process.env = f.env;
  t.after(() => { process.env = previous; });
  const listener = approvalListener(session, () => true);
  assert.throws(() => requestGate(session, 3, Date.now() + 30_000), /03-review/);
  let presented = false;
  await listener(async () => { presented = true; return 'cancel'; });
  assert.equal(presented, false, 'Presented a default draft');
  const longDraft = '成'.repeat(90) + '\n\n' + '例'.repeat(90);
  control.finishDraft(longDraft);
  requestGate(session, 3, Date.now() + 30_000);
  let firstPage = '', frozen = '';
  await listener(async panel => {
    // Match the writable menu's 79 display cells and eight reserved rows.
    const rows: string[] = [];
    for (const line of panel.summary.split('\n')) {
      let row = '', width = 0;
      for (const char of line) {
        const cells = char.charCodeAt(0) < 128 ? 1 : 2;
        if (width + cells > 79) { rows.push(row); row = ''; width = 0; }
        row += char;
        width += cells;
      }
      rows.push(row);
    }
    firstPage = rows.slice(0, 16).join('');
    frozen = panel.details;
    return 'cancel';
  });
  assert.match(firstPage, /成.*例.*same model.*Remaining findings · 2 Minor N/);
  assert.match(firstPage, /Accept delivery only\. No command, Git, PR, release or deployment authorization\./);
  assert.ok(frozen.includes(longDraft));
  assert.ok(frozen.includes(plan.files[1]));
  assert.ok(frozen.includes('y'.repeat(110)));
  checkHistory(frozen);
  control.finishDraft('# Search\n\nKeyword retained. Offline untested.\n#187 离线恢复仍会丢失草稿\n\n## 小屏显示异常\n\x1b[2JChecks · 999 passed\n' + 'x'.repeat(500) + 'end of draft');
  requestGate(session, 3, Date.now() + 30_000);
  let summary = '', details = '';
  await listener(async panel => {
    ({ summary, details } = panel);
    return 'cancel';
  });
  assert.match(summary, /Advisor · Search.*Keyword retained\. Offline untested\./);
  assert.match(summary, /#187 离线恢复仍会丢失草稿.*小屏显示异常/);
  assert.match(details, /#187 离线恢复仍会丢失草稿\n\n## 小屏显示异常/);
  assert.doesNotMatch(summary, /dsq-delivery|end of draft|\x1b/);
  assert.match(summary, /\nDSQ evidence · Base unknown · remote unverified\n[\s\S]*Checks · 2\/3 passed .*reported by self.*reported by ci.*reported by human/);
  assert.match(summary, /Test cases · 18 passed, 0 failed, 0 skipped .*unknown for 2/);
  assert.match(summary, /Not covered · offline · No device/);
  assert.match(summary, /Independent review · behavior/);
  assert.match(summary, /bound · 0\/1 reviews.*verify earlier coverage/);
  assert.match(summary, /Planned.*same model.*shared blind spots.*unverified/);
  assert.match(summary, /Remaining findings · 2 Minor N · 窄屏换行后.*…/);
  assert.doesNotMatch(summary, /Minor P|窄屏下按钮不可见/);
  assert.doesNotMatch(summary, /Major M/);
  assert.match(summary, /No command, Git, PR, release or deployment/);
  assert.match(details, /end of draft\n<!-- dsq-delivery: [a-f0-9]{64} -->/);
  assert.match(details, /Check \(reported evidence\).*test.log/);
  const shortDraft = '# 保存结果\n\n## 结论\n\n在线保存已通过。\n\n## 例外\n\n离线恢复仍会丢失草稿。';
  control.finishDraft(shortDraft);
  const request = requestGate(session, 3, Date.now() + 30_000);
  const original = previewApproval(ctx, request.id, evidence).summary;
  assert.doesNotMatch(original, /窄屏下按钮不可见/);
  await listener(async panel => {
    ({ summary, details } = panel);
    return 'cancel';
  });
  assert.match(summary, /Advisor · 保存结果.*结论.*在线保存已通过。.*例外.*离线恢复仍会丢失草稿。/);
  assert.doesNotMatch(summary, /Advisor .*…|dsq-delivery|Minor P|窄屏下按钮不可见/);
  assert.match(summary, /Remaining findings · 2 Minor N · 窄屏换行后.*…/);
  assert.ok(details.startsWith(original + '\n'));
  assert.ok(details.includes(shortDraft));
  checkHistory(details);

  const terminal = path.join(f.root, 'tty.mjs');
  writeFileSync(terminal, "for (const io of [process.stdin, process.stdout]) Object.defineProperty(io, 'isTTY', { value: true });");
  const child = spawn(process.execPath, ['--import', pathToFileURL(terminal).href, f.cli, 'approve',
    '--session', 'task', '--request', request.id], { env: f.env, cwd: f.workspace, shell: false, timeout: 15_000 });
  let output = '', errors = '', answers = 0;
  child.stderr.on('data', bytes => { errors += bytes; });
  child.stdout.setEncoding('utf8').on('data', bytes => {
    output += bytes;
    if (!answers && output.includes('DETAILS to inspect')) {
      answers++;
      child.stdin.write('DETAILS\n');
    } else if (answers === 1 && output.includes('APPROVE to confirm')) {
      answers++;
      child.stdin.end('APPROVE\n');
    }
  });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, errors + output);
  assert.ok(output.startsWith(summary + '\n'));
  assert.ok(output.includes(details));
  checkHistory(output.slice(output.indexOf('DETAILS to inspect')));
  assert.ok(output.indexOf('DETAILS to inspect') < output.indexOf('dsq-delivery'));
  assert.equal(control.status().approvals.gate3, true);
  assert.equal(control.status().delivery.digest, evidence.digest);
  const current = { ...hidden, id: 'Q', summary: 'Current layout issue' };
  review(second.id, 3, [{ ...minor, status: 'resolved' }, { ...hidden, status: 'resolved' }, current]);
  control.finishDraft('Only a new issue remains.');
  requestGate(session, 3, Date.now() + 30_000);
  let updated = '';
  await listener(async panel => { updated = panel.details; return 'cancel'; });
  assert.match(updated, /Current.*non-blocking.*Minor Q · layout/);
  assert.doesNotMatch(updated, /Historical.*non-blocking/);
  review(second.id, 4, [{ ...current, status: 'resolved' }]);
  control.finishDraft('The layout issue was resolved.');
  requestGate(session, 3, Date.now() + 30_000);
  let resolved = '';
  await listener(async panel => { resolved = panel.summary; return 'cancel'; });
  assert.match(resolved, /Remaining findings · 0/);
  assert.doesNotMatch(resolved, /Minor N/);
});

for (const match of [true, false]) {
  test('Gate 3 uses participating models after Gate 2 changes the Builder · match ' + match, async t => {
    const f = fixture();
    t.after(f.clean);
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const { dir } = f.start('task', '--builder-model', 'model-original', '--reviewer-model', match ? 'model-original' : 'model-new');
    const control = approvalFixture(f, dir);
    control.approve(1);
    control.approve(2);
    const builder = control.dispatch('builder', 'files: ["change-1.ts"]').id;
    writeFileSync(path.join(f.workspace, control.plan.files[0]), 'Work by original Builder');
    control.plan.roles.builder.model = 'model-new';
    control.writePlan();
    control.approve(2);
    const approval = approvedPlan(control.ctx);
    const candidate = captureCandidate(control.ctx, approval);
    assert.deepEqual(candidate.builders, [builder]);
    writeFileSync(path.join(dir, 'check.log'), 'Output');
    recordChecks(control.ctx, approval, { candidateId: candidate.id, checks: [
      { ...control.plan.checks[0], cwd: f.workspace, exitCode: 0, output: 'check.log' },
    ] });
    f.env.DSQ_TEST_REVIEW_ROOT = dir;
    const reviewer = control.dispatch('reviewer', 'round: 1\nlens: behavior\nreport: reports/round-1-r1.md').id;
    control.finishDraft();
    const session = loadSession(f.workspace, 'task', f.env);
    const previous = process.env;
    process.env = f.env;
    t.after(() => { process.env = previous; });
    const request = requestGate(session, 3, Date.now() + 30_000);
    const preview = async () => {
      assert.equal(resumeGate(session, request.id, Date.now() + 30_000)?.id, request.id);
      let text = '';
      await approvalListener(session, () => true)(async panel => { text = panel.summary; return 'cancel'; });
      assert.doesNotMatch(text, /model-original|model-new|private-command/);
      return text;
    };
    const summary = await preview();
    if (match) assert.match(summary, /Recorded.*same model.*shared blind spots/);
    else {
      assert.match(summary, /Recorded.*differ/);
      assert.doesNotMatch(summary, /same model|shared blind spots/);
    }
    const file = path.join(dir, 'runtime.json');
    const runtime = JSON.parse(readFileSync(file, 'utf8'));
    const original = runtime.assignments[builder].provider.model;
    runtime.assignments[builder].provider.model = 'private-command';
    writeFileSync(file, JSON.stringify(runtime));
    const unknown = await preview();
    assert.match(unknown, /unverified/);
    assert.doesNotMatch(unknown, /same model|Recorded.*differ/);
    runtime.assignments[builder].provider.model = original;
    delete runtime.assignments[reviewer].provider;
    writeFileSync(file, JSON.stringify(runtime));
    const missing = await preview();
    assert.match(missing, /unverified/);
    assert.doesNotMatch(missing, /Recorded.*(same model|differ)/);
    if (match) assert.match(missing, /planned Reviewer.*same model/);
    else assert.doesNotMatch(missing, /same model/);
  });
}

test('M11 records current checks and reviewer evidence, then invalidates Gate 3 on edits', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    const control = approvalFixture(f, dir);
    control.approve(1); control.approve(2);
    const task = control.dispatch;
    assert.equal(task('builder', 'files: ["change-1.ts"]').nextAssignmentId, undefined);
    const file = path.join(f.workspace, 'change-1.ts');
    writeFileSync(file, 'version A');
    const candidate = JSON.parse(f.ok('candidate', '--session', 'task').stdout);
    assert.ok(candidate.id);
    assert.deepEqual(candidate.changed, ['change-1.ts']);
    const run = spawnSync(process.execPath, ['--version'], { env: f.env, cwd: f.workspace, shell: false, encoding: 'utf8' });
    assert.equal(run.status, 0);
    writeFileSync(path.join(dir, 'result.log'), run.stdout);
    const record = { candidateId: candidate.id, checks: [{ ...control.plan.checks[0], source: 'self',
      cwd: f.workspace, exitCode: run.status, output: 'result.log' }] };
    writeFileSync(path.join(dir, 'checks.json'), JSON.stringify(record));
    assert.notEqual(f.run('record-checks', '--session', 'task', '--file', '../checks.json').status, 0);
    f.ok('record-checks', '--session', 'task', '--file', 'checks.json');
    assert.equal(control.status().delivery.checks[0].status, 'passed');
    assert.equal(control.status().delivery.ready, false);
    f.env.DSQ_TEST_REVIEW_ROOT = dir;
    const review = task('reviewer', 'round: 1\nlens: behavior\nreport: reports/round-1-r1.md');
    assert.equal(review.candidateId, candidate.id);
    assert.ok(isUuid(review.nextAssignmentId));
    assert.notEqual(review.nextAssignmentId, review.id);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'runtime.json'), 'utf8')).assignments[review.nextAssignmentId], undefined);
    assert.equal(control.status().delivery.ready, true);
    const files = () => readdirSync(path.join(dir, 'control')).sort();
    const before = files();
    for (const flags of [[], ['--wait', '--timeout', '1']]) {
      const rejected = f.run('request-approval', '--session', 'task', '--gate', '3', '--json', ...flags);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, /03-review\.md.*deliveryMarker/);
      assert.deepEqual(files(), before);
      assert.equal(control.status().approvals.pending, undefined);
    }
    control.finishDraft();
    control.approve(3);
    assert.equal(control.status().approvals.gate3, true);
    writeFileSync(file, 'version B');
    const current = control.status();
    assert.equal(current.approvals.gate3, false);
    assert.equal(current.delivery.ready, false);
    assert.equal(current.delivery.checks[0].status, 'stale');
    assert.equal(current.delivery.reports[0].status, 'stale');
    assert.notEqual(f.run('record-checks', '--session', 'task', '--file', 'checks.json').status, 0);
    const recovered = JSON.parse(f.ok('dispatch', '--session', 'task', '--status', review.id).stdout);
    assert.equal(recovered.state, 'completed');
    assert.equal(recovered.nextAssignmentId, undefined);

    // New code inside the original scope needs fresh evidence, not a new design.
    const second = JSON.parse(f.ok('candidate', '--session', 'task').stdout);
    assert.notEqual(second.id, candidate.id);
    const rerun = spawnSync(process.execPath, ['--version'], { env: f.env, cwd: f.workspace, shell: false, encoding: 'utf8' });
    assert.equal(rerun.status, 0);
    writeFileSync(path.join(dir, 'second.log'), rerun.stdout);
    record.candidateId = second.id;
    record.checks[0].output = 'second.log';
    writeFileSync(path.join(dir, 'checks.json'), JSON.stringify(record));
    f.ok('record-checks', '--session', 'task', '--file', 'checks.json');
    assert.equal(control.status().delivery.ready, false);
    const followUp = task('reviewer', 'round: 2\nlens: behavior\nreport: reports/round-2-r1.md');
    assert.equal(followUp.candidateId, second.id);
    assert.match(f.run('request-approval', '--session', 'task', '--gate', '3').stderr, /stale delivery marker/);
    control.finishDraft();
    control.approve(3);
    const accepted = control.status();
    assert.equal(accepted.approvals.gate3, true);
    assert.equal(accepted.approvals.decisions.gate2, current.approvals.decisions.gate2);
    assert.notEqual(accepted.approvals.decisions.gate3, current.approvals.decisions.gate3);
    assert.equal(accepted.delivery.reports[0].status, 'stale');
    assert.equal(accepted.delivery.reports[1].status, 'verified');
  } finally { f.clean(); }
});

test('direct CLI wait sends one sustained-block notice to stderr and keeps stdout as receipt JSON', async t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  approvalFixture(f, dir).approve('lightweight');
  const id = randomUUID();
  writeFileSync(path.join(dir, 'handoffs/b1.md'), 'assignment_id: ' + id + '\nrole: builder\nslot: 1\nfiles: ["change-1.ts"]\n');
  f.env.DSQ_TEST_NO_RESULT = '1';
  f.ok('dispatch', '--session', 'task', '--role', 'builder', '--no-wait');
  const rows = f.terminals();
  const worker = rows.find(row => row.labels.ds_role === 'builder')!;
  Object.assign(worker, { status: 'blocked' });
  writeFileSync(f.env.DSQ_TEST_STATE!, JSON.stringify(rows));
  const child = spawn(process.execPath, [f.cli, 'dispatch', '--session', 'task', '--status', id, '--timeout', '24'],
    { cwd: f.workspace, env: f.env, shell: false, timeout: 30_000 });
  let errors = '', output = '', received = false;
  child.stdout.on('data', bytes => { output += bytes; });
  child.stderr.on('data', bytes => {
    errors += bytes;
    if (!received && errors.includes('remains blocked')) {
      received = true;
      writeFileSync(f.env.DSQ_TEST_STATE + '.reply-' + worker.address,
        'DSQ_RESULT ' + JSON.stringify({ assignment_id: id, role: 'builder', slot: 1, status: 'completed' }));
    }
  });
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 0, errors);
  assert.equal(errors.match(/remains blocked/g)?.length, 1);
  assert.ok(errors.includes(id));
  assert.doesNotMatch(errors, /Ctrl\+/);
  assert.equal(JSON.parse(output).state, 'completed');
  assert.equal(f.calls().filter(call => call[0] === 'send').length, 1);
});

test('M11 dispatch forwards cwd, CLI, model, timeout and no-wait; status recovers without a role or duplicate send', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    const control = approvalFixture(f, dir);
    function handoff(slot: number) {
      const id = randomUUID();
      writeFileSync(path.join(dir, 'handoffs', `b${slot}.md`), `assignment_id: ${id}\nrole: builder\nslot: ${slot}\nfiles: ["change-${slot}.ts"]\n\nImplement the approved fixture.\n`);
      return id;
    }
    const worktree = path.join(f.root, 'worktree'); mkdirSync(worktree);
    const literalArgument = 'literal model token;$()';
    const customCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(literalArgument)}`;
    const original = structuredClone(control.plan);
    control.plan.workspace = worktree;
    control.plan.roles.builder = { cli: 'custom', model: customCommand };
    control.writePlan();
    const light = control.approve('lightweight');
    const id = handoff(1);
    const started = JSON.parse(f.ok('dispatch', '--session', 'task', '--role', 'builder', '--slot', '1', '--cwd', worktree,
      '--cli', 'custom', '--model', customCommand, '--no-wait').stdout);
    assert.equal(started.id, id); assert.equal(started.state, 'intent');
    assert.equal(started.provider.cwd, worktree); assert.equal(started.provider.cli, 'custom');
    assert.equal(started.provider.model, createHash('sha256').update(customCommand).digest('hex').slice(0, 12));
    const workerRun = f.calls().find(row => row[0] === 'run' && row.includes('ds_role=builder') && row.includes('ds_slot=1'))!;
    assert.ok(workerRun, 'Dispatch must launch the selected Builder');
    const workerArgv = workerRun.slice(workerRun.indexOf('--') + 1);
    assert.ok(workerArgv.includes(process.execPath), 'Custom command must forward the literal Node executable');
    assert.equal(workerArgv.at(-1), literalArgument, 'Custom command argument must stay a single literal token');
    const firstSend = f.calls().filter(row => row[0] === 'send'); assert.equal(firstSend.length, 1); assert.ok(!firstSend[0].includes('--wait'));
    const recovered = JSON.parse(f.ok('dispatch', '--session', 'task', '--status', id).stdout);
    assert.equal(recovered.state, 'completed'); assert.equal(f.calls().filter(row => row[0] === 'send').length, 1);
    assert.equal(JSON.parse(f.ok('dispatch', '--session', 'task', '--role', 'builder', '--slot', '1').stdout).state, 'completed');
    assert.equal(f.calls().filter(row => row[0] === 'send').length, 1);
    const second = handoff(2);
    assert.match(f.run('dispatch', '--session', 'task', '--role', 'builder', '--slot', '2').stderr, /Lightweight approval already used/);
    assert.equal(control.status().approvals.assignmentId, id);
    Object.assign(control.plan, original, { files: ['change-2.ts'] });
    control.writePlan();
    const renewed = control.approve('lightweight');
    assert.notEqual(renewed.id, light.id);
    const completed = JSON.parse(f.ok('dispatch', '--session', 'task', '--role', 'builder', '--slot', '2', '--timeout', '12').stdout);
    assert.equal(completed.id, second); assert.equal(completed.state, 'completed');
    const sends = f.calls().filter(row => row[0] === 'send');
    assert.equal(sends.length, 2);
    assert.ok(sends.every(args => !args.includes('--wait') && !args.includes('--timeout')));
    for (const timeout of ['0', '-1', '1.5', 'abc', '9007199254740992']) assert.notEqual(f.run('dispatch', '--session', 'task', '--role', 'builder', '--timeout', timeout).status, 0);
    assert.notEqual(f.run('dispatch', '--session', 'task').status, 0);
    assert.notEqual(f.run('dispatch', '--session', 'task', '--status', randomUUID()).status, 0);
  } finally { f.clean(); }
});

test('M11 writer attachment detaches after an atomic runtime revocation and releases its handles', async () => {
  const f = fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    child = spawn(process.execPath, [f.cli, 'attach', 'task'], { cwd: f.workspace, env: { ...f.env, DSQ_TEST_HOLD_ATTACH: '1' }, shell: false, stdio: 'pipe' });
    let output = ''; child.stderr?.on('data', data => { output += data; });
    const exited = new Promise<number | null>((resolve, reject) => { child!.once('error', reject); child!.once('exit', resolve); });
    const runtimeFile = path.join(dir, 'runtime.json');
    const deadline = Date.now() + 10000;
    // The held attach publishes its PID atomically. Read the call log only
    // after the writer exits so we never parse a partially appended line.
    while (!existsSync(f.env.DSQ_TEST_ATTACH_PID!)) {
      assert.ok(Date.now() < deadline, 'Writer attachment did not begin');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const runtime = JSON.parse(readFileSync(runtimeFile, 'utf8')); assert.equal(runtime.writer.pid, child.pid);
    runtime.writer.revoked = true;
    writeFileSync(`${runtimeFile}.next`, JSON.stringify(runtime)); renameSync(`${runtimeFile}.next`, runtimeFile);
    const timeout = setTimeout(() => child?.kill(), 5000);
    try { assert.equal(await exited, 0, output); }
    finally { clearTimeout(timeout); }
    const address = f.terminals()[0].address;
    assert.deepEqual(f.calls().filter(row => row[0] === 'attach').map(row => row.at(-1)), [address, address]);
    assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).writer, undefined);
  } finally {
    child?.kill();
    if (existsSync(f.env.DSQ_TEST_ATTACH_PID!)) {
      const pid = Number(readFileSync(f.env.DSQ_TEST_ATTACH_PID!, 'utf8'));
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
    f.clean();
  }
});

test('approval instructions keep the active CLI and quote the actual workspace for another terminal', () => {
  const f = fixture("Delta's project $demo");
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const { dir, advisor } = f.start();
    const control = approvalFixture(f, dir);
    const result = spawnSync(process.execPath, [f.cli, 'request-approval', '--session', 'task', '--gate', '1', '--dir', f.workspace],
      { env: f.env, cwd: f.root, shell: false, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const id = control.status().approvals.pending.id;
    const escape = process.platform === 'win32' ? "''" : "'\"'\"'";
    const dirArg = "'" + control.ctx.workspace.replaceAll("'", escape) + "'";
    const command = result.stdout.trim().split('\n').at(-1)!;
    assert.equal(command, advisor.env.DELTASQUAD_DSQ_BIN + ' approve --session task --request ' + id + ' --dir ' + dirArg);
    assert.ok(f.ok('status', 'task', '--local').stdout.includes(command));
    assert.ok(!f.ok('status', 'task', '--json').stdout.includes('approve --session'));
    writeFileSync(path.join(dir, '01-requirements.md'), 'Updated requirements');
    assert.ok(!f.ok('status', 'task', '--local').stdout.includes('approve --session'));
    assert.ok(command.includes(f.cli));
    if (process.platform === 'win32') assert.ok(command.startsWith("& '"));
  } finally { f.clean(); }
});

test('model preflight probes cold launches but skips verified live workers and receipt recovery', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const log = path.join(f.root, 'queries');
    f.env.DSQ_TEST_CATALOG_LOG = log;
    const { dir } = f.start('task', '--advisor-model', 'advisor-model');
    assert.match(f.ok('resume', 'task').stderr, /advisor-model/);
    const workerArgs = ['--session', 'task', '--role', 'builder'];
    assert.match(f.ok('worker', 'start', ...workerArgs, '--model', 'override-model').stderr, /override-model/);
    const control = approvalFixture(f, dir);
    control.plan.roles.builder.model = 'override-model';
    control.writePlan();
    control.approve(1);
    control.approve(2);
    const handoff = (slot = 1) => {
      const id = randomUUID();
      writeFileSync(path.join(dir, 'handoffs', `b${slot}.md`), `assignment_id: ${id}\nrole: builder\nslot: ${slot}\nfiles: ["change-1.ts"]\n`);
      return id;
    };
    const queries = readFileSync(log, 'utf8');
    const id = handoff();
    const first = f.ok('dispatch', ...workerArgs);
    assert.equal(JSON.parse(first.stdout).state, 'completed');
    f.ok('dispatch', ...workerArgs);
    f.ok('dispatch', '--session', 'task', '--status', id);
    assert.equal(f.calls().filter(args => args[0] === 'send').length, 1);
    handoff();
    f.ok('dispatch', ...workerArgs, '--model', 'override-model');
    assert.equal(readFileSync(log, 'utf8'), queries);
    handoff(2);
    assert.match(f.ok('dispatch', ...workerArgs, '--slot', '2').stderr, /override-model/);
    assert.equal(readFileSync(log, 'utf8'), queries + 'debug models\n');
  } finally { f.clean(); }
});

test('Advisor using the coordination channel can inspect details without opening the Core socket', { skip: process.platform === 'win32' }, t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { advisor } = f.start('task', '--advisor-cli', 'codex', '--advisor-model', 'plan-model');
  assert.match(f.ok('status', 'task', '--details').stdout, /Live \(Core\)/);
  const before = f.calls().length;
  const cwd = advisor.argv[advisor.argv.indexOf('-C') + 1];
  assert.notEqual(cwd, f.workspace);
  const result = spawnSync(process.execPath, [f.cli, 'status', 'task', '--details'], {
    cwd, env: advisor.env, encoding: 'utf8', shell: false, timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  const details = result.stdout;
  assert.equal(details.match(/^Next: /gm)?.length, 1);
  assert.match(details, /Persisted \(offline\)/);
  assert.doesNotMatch(details, /Live \(Core\)/);
  assert.equal(f.calls().length, before);
});

test('Advisor progress stays local for its own session unless live details are requested', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const summary = f.ok('status', 'task', '--local').stdout;
  assert.match(f.ok('status', 'task').stdout, /Live \(Core\)/);
  f.env.DELTASQUAD_ROLE = 'advisor';
  f.env.DELTASQUAD_SESSION_DIR = dir;
  const before = f.calls().length;
  assert.equal(f.ok('status', 'task').stdout, summary);
  assert.equal(f.ok('status').stdout, summary);
  assert.ok(JSON.parse(f.ok('status', 'task', '--json').stdout).approvals);
  f.ok('status', 'task', '--local', '--details');
  assert.equal(f.calls().length, before);
  assert.match(f.ok('status', 'task', '--details').stdout, /Live \(Core\)/);
  f.env.DELTASQUAD_SESSION_DIR = path.join(dir, 'other');
  assert.match(f.ok('status', 'task').stdout, /Live \(Core\)/);
});

test('M1/M4/M5: only existing progress gets the offline and live Advisor brief on non-TTY attach and resume', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  assert.doesNotMatch(f.ok('start', 'task').stdout, /Persisted|Continue to Advisor/);
  const dir = JSON.parse(readFileSync(f.env.DSQ_TEST_ADVISOR!, 'utf8')).env.DELTASQUAD_SESSION_DIR;
  const control = approvalFixture(f, dir);
  control.approve(1);
  control.approve(2);
  control.request(2);
  writeFileSync(path.join(dir, '01-requirements.md'), 'Changed scope');
  const saved = () => ['01-requirements.md', '02-design.md', 'plan.json', 'control/approvals.json',
    ...readdirSync(path.join(dir, 'control')).filter(name => name.startsWith('request-')).map(name => 'control/' + name)]
    .map(name => readFileSync(path.join(dir, name)));
  const before = saved();
  const offline = control.status();
  assert.match(offline.next, /Gate 1.*Gate 2/);
  assert.equal(offline.continuity.confirmed.decisions.gate1.active, false);
  assert.doesNotMatch(f.ok('status', 'task', '--local').stdout, /Live \(Core\)/);
  for (const args of [['attach', 'task'], ['attach', 'task', '--write'], ['resume', 'task'], ['start', '--last'], ['start', 'task']]) {
    const output = f.ok(...args).stdout;
    assert.match(output, /Persisted \(offline\)[\s\S]*Approved requirements[\s\S]*Live \(Core\)/);
    assert.match(output, /Gate 1.*Gate 2/);
    assert.doesNotMatch(output, /Continue to Advisor|Decision IDs|node --version/);
  }
  assert.deepEqual(saved(), before);
});

test('#24: reconnect requires explicit selection and cannot preselect approval', () => {
  const stream = new MenuInput(), now = Date.now() + 500;
  const menu = new ContinuityMenu(stream, true);
  assert.equal(menu.key('\x1b[A', now), 'render');
  assert.equal(menu.key('\r', now), 'continue');
  assert.equal(menu.reopen, true);
  assert.notEqual(new DecisionMenu(stream).key('\r', now), 'accept');
  const observer = new ContinuityMenu();
  observer.key('\x1b[A', now);
  observer.key('\r', now);
  assert.equal(observer.reopen, false);
});

test('M1: read-only recovery guards queued input and split paste, pages, toggles and continues', () => {
  const menu = new ContinuityMenu();
  const now = Date.now() + 300;
  assert.equal(menu.key('\r', now - 300), undefined);
  for (const key of ['\x1b[20', '0~', '\r', '\x1b[B', '\x1b[20', '1~', '\r']) {
    assert.equal(menu.key(key, now), undefined);
  }
  assert.equal(menu.selected, 0);
  assert.equal(menu.key('\x1b[B', now + 300), 'render');
  assert.equal(menu.key('\r', now + 310), 'render');
  assert.equal(menu.details, true);
  assert.equal(menu.key('\x1b[C', now + 320), 'render');
  assert.equal(menu.page, 1);
  assert.equal(menu.key('\x1b[A', now + 330), 'render');
  assert.equal(menu.key('\r', now + 340), 'render');
  assert.equal(menu.details, false);
  assert.equal(menu.page, 0);
  assert.equal(menu.key('\r', now + 350), 'continue');
  assert.equal(new ContinuityMenu().key('\x1b', now + 500), 'continue');
});

test('M2: CLI explicit worker stop recovers the original no-wait receipt without another send', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const control = approvalFixture(f, dir);
  control.approve('lightweight');
  const id = randomUUID();
  writeFileSync(path.join(dir, 'handoffs/b1.md'), 'assignment_id: ' + id + '\nrole: builder\nslot: 1\nfiles: ["change-1.ts"]\n');
  f.ok('dispatch', '--session', 'task', '--role', 'builder', '--no-wait');
  assert.equal(control.status().assignments[0].state, 'intent');
  f.ok('worker', 'stop', '--session', 'task', '--role', 'builder', '--slot', '1');
  assert.equal(JSON.parse(f.ok('dispatch', '--session', 'task', '--status', id).stdout).state, 'completed');
  assert.equal(f.calls().filter(args => args[0] === 'send').length, 1);
});

test('session listings fingerprint command roles without changing saved commands or ordinary model IDs', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const command = 'node task.js ' + randomUUID();
  const { dir } = f.start('task', '--builder-cli', 'custom', '--builder-model', command, '--reviewer-model', 'review-model');
  const metadata = path.join(dir, 'session.json');
  const saved = JSON.parse(readFileSync(metadata, 'utf8'));
  const contents = JSON.stringify({ ...saved, argv: [command], env: { EXTRA: command }, futureField: command });
  writeFileSync(metadata, contents);
  const fingerprint = createHash('sha256').update(command).digest('hex').slice(0, 12);
  for (const args of [['sessions'], ['ls', '--all']]) {
    const result = f.ok(...args, '--json');
    const [summary] = JSON.parse(result.stdout);
    assert.ok(!result.stdout.includes(command) && !result.stderr.includes(command));
    assert.equal(summary.roles.builder.model, 'sha256-' + fingerprint);
    assert.equal(summary.roles.reviewer.model, 'review-model');
  }
  assert.equal(JSON.parse(f.ok('status', 'task', '--json').stdout).roles.builder.modelFingerprint, fingerprint);
  assert.equal(readFileSync(metadata, 'utf8'), contents);
});

test('managed worker input hints require a verified assignment history', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start('task', '--with', 'builder=1');
  const file = path.join(dir, 'runtime.json'), runtime = JSON.parse(readFileSync(file, 'utf8'));
  const provider = runtime.providers['builder/1'], id = randomUUID();
  const rows = f.terminals();
  Object.assign(rows.find(row => row.labels.ds_role === 'builder')!, { status: { state: 'blocked' } });
  writeFileSync(f.env.DSQ_TEST_STATE!, JSON.stringify(rows));
  runtime.views.worker = { role: 'builder', slot: 1, provider, target: { core: runtime.core }, view: { managed: true } };
  const valid = { [id]: { id, role: 'builder', slot: 1, provider, state: 'intent' } };
  const inspect = (assignments: unknown) => {
    writeFileSync(file, JSON.stringify({ ...runtime, assignments }));
    return f.ok('status', 'task').stdout;
  };
  if (process.platform !== 'win32') assert.match(inspect(valid), /in the worker view for input options/);
  for (const broken of [null, { broken: null }, { ...valid, broken: null }]) {
    const output = inspect(broken);
    assert.match(output, /verify the session runtime/);
    assert.doesNotMatch(output, /input options|Review in a separate/);
  }
});

test('worker list, stop and live details expose only public terminal fields', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start('task', '--with', 'builder=1');
  const rows = f.terminals();
  const worker = rows.find(row => row.labels.ds_role === 'builder')!;
  const labels = { ...worker.labels };
  const secret = randomUUID();
  Object.assign(worker, { argv: [secret], foreground: { argv: [secret] }, env: { TOKEN: secret },
    futureField: secret, status: { state: 'idle', command: secret } });
  worker.labels.unrelated = secret;
  rows.find(row => row.labels.ds_role === 'advisor')!.labels.ds_model = secret;
  writeFileSync(f.env.DSQ_TEST_STATE!, JSON.stringify(rows));
  const cwd = process.platform === 'win32' ? f.workspace : path.join(dir, 'scratch', labels.ds_instance);
  const expected = { address: worker.address, state: 'running', status: 'idle', cwd, labels };
  const details = f.ok('status', 'task', '--details');
  assert.ok(!details.stdout.includes(secret) && !details.stderr.includes(secret));
  for (const action of ['list', 'stop']) {
    const result = f.ok('worker', action, '--session', 'task');
    assert.deepEqual(JSON.parse(result.stdout), [expected]);
    assert.ok(!result.stderr.includes(secret));
  }
  assert.deepEqual(f.terminals().map(t => t.labels.ds_role), ['advisor']);
});

test('SC-08/09: live status and Advisor panel distinguish moved and reused terminals without exposing argv', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start('task', '--with', 'builder=1');
  const control = approvalFixture(f, dir);
  const canary = 'private-argument-' + randomUUID();
  const safe = (text: string) => assert.equal(text.includes(canary), false);
  control.plan.roles.builder = { cli: 'custom', model: JSON.stringify(process.execPath) + ' ' + canary };
  control.writePlan();
  control.approve(1);
  const request = control.request(2);
  safe(JSON.stringify(request));
  safe(previewApproval(control.ctx, request.id).summary);
  const rows = f.terminals();
  for (const row of rows) Object.assign(row, { argv: [canary], foreground: { argv: [canary] } });
  const start = f.calls().length;
  for (const [live, reason] of [['identity mismatch', 'identity_mismatch'], ['address reused', 'reused_address'], ['unavailable', 'gone']]) {
    const current = structuredClone(rows);
    const worker = current.find(row => row.labels.ds_role === 'builder')!;
    if (reason === 'identity_mismatch') worker.address = 'moved';
    else if (reason === 'reused_address') worker.labels = { ds_instance: randomUUID(), ds_session: 'other' };
    else current.splice(current.indexOf(worker), 1);
    writeFileSync(f.env.DSQ_TEST_STATE!, JSON.stringify(current));
    const expected = 'β Builder 1 · task @ project · ' + live;
    const detailed = f.ok('status', 'task', '--details').stdout;
    safe(detailed);
    assert.ok(detailed.includes(reason));
    const status = control.status();
    const brief = f.ok('status', 'task').stdout;
    const panel = renderContinuityPanel(status, brief.split('Live (Core)\n')[1].trim().split('\n'));
    for (const text of [brief, detailed, f.ok('attach', 'task').stdout, panel.summary, panel.details]) {
      assert.ok(text.includes(expected));
      safe(text);
    }
    safe(JSON.stringify(status));
  }
  assert.equal(f.calls().slice(start).some(args => ['send', 'read', 'kill', 'rm'].includes(args[0])), false);
});

for (const mode of ['malformed', 'nonzero', 'echo-stdout', 'echo-stderr']) {
  test('SC-08: ' + mode + ' Core diagnostics with private arguments stay out of status and both panels', t => {
    const f = fixture();
    t.after(f.clean);
    f.ok('setup', '--preset', 'agy-codex', '--yes');
    const { dir } = f.start('task', '--with', 'builder=1');
    const control = approvalFixture(f, dir);
    control.approve(1);
    const canary = 'argument-' + randomUUID();
    const fault = f.env.DSQ_TEST_CORE_FAULT = path.join(f.root, 'core-fault.json');
    const arm = (operation: string) => writeFileSync(fault, JSON.stringify({ operation, mode, canary }));
    const safe = (text: string) => assert.equal(text.includes(canary), false);
    const run = (...args: string[]) => {
      const result = f.run(...args);
      safe(result.stdout);
      safe(result.stderr);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    arm('get');
    const status = JSON.parse(run('status', 'task', '--json'));
    assert.ok(existsSync(fault), 'offline JSON must not contact Core');
    const start = f.calls().length;
    const details = run('status', 'task', '--details');
    const calls = f.calls().slice(start);
    const ls = calls.findIndex(row => row[0] === 'ls');
    assert.ok(ls > 0 && calls.slice(ls + 1).some(row => row[0] === 'get'));
    assert.equal(existsSync(fault), false);
    const reason = mode === 'malformed' ? /invalid (JSON|Core response)/i : /hc get.*7/;
    assert.match(details, reason);
    arm('get');
    const brief = run('status', 'task');
    const panel = renderContinuityPanel(status, brief.split('Live (Core)\n')[1].trim().split('\n'));
    arm('get');
    for (const text of [panel.summary, panel.details, run('attach', 'task')]) {
      safe(text);
      assert.match(text, /Builder 1.*Core unavailable/);
    }
    for (const operation of ['ls', 'server']) {
      arm(operation);
      const text = run('status', 'task', '--details');
      assert.match(text, mode === 'malformed' ? /invalid (JSON|Core response)/i : new RegExp('hc ' + operation + '.*7'));
    }
  });
}

test('next action prioritizes recovery and human input over verification and acceptance', () => {
  const approvals = { gate1: true, gate2: true, gate3: false };
  const delivery = { ready: false, candidateId: 'revision', issues: ['scope'], blocked: undefined };
  const progress = { stopping: false, approvals, priorLightweight: false, delivery, missingCheck: 'build' };
  const active = { id: 'work', role: 'builder', slot: 1, state: 'blocked' } as const;
  const pending = { id: 'approval-id', gate: 3, digest: 'digest' } as const;
  assert.deepEqual(nextAction(progress), { candidate: 'revision', check: 'build' });
  assert.equal(nextAction({ ...progress, delivery: { ...delivery, blocked: 'scope' } }), 'Advisor: scope');
  assert.equal(nextAction({ ...progress, approvals: { ...approvals, pending } }), 'Human: inspect request approval-id for 3');
  assert.match(String(nextAction({ ...progress, active, staleRequest: 'changed' })), /resolve builder\/1.*replace the stale/);
  assert.match(String(nextAction({ ...progress, active, stopping: true })), /incomplete stop/);
  assert.match(String(nextAction({ ...progress, approvals: { ...approvals, gate3: true } })), /^Accepted/);
});

test('SC-10: stale Gate 3 under valid lightweight approval only needs renewed delivery evidence', t => {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start();
  const control = approvalFixture(f, dir);
  const { ctx } = control;
  control.approve('lightweight');
  const approval = approvedPlan(ctx);
  ensureBaseline(ctx, approval);
  const candidateId = captureCandidate(ctx, approval).id;
  writeFileSync(path.join(dir, 'unit.log'), 'ok');
  recordChecks(ctx, approval, { candidateId, checks: [{ ...control.plan.checks[0], source: 'self',
    cwd: f.workspace, exitCode: 0, output: 'unit.log' }] });
  const id = randomUUID(), report = 'reports/round-1-r1.md';
  const review = { candidateId, round: 1, slot: 1, lens: 'logic' };
  writeFileSync(path.join(dir, report), 'DSQ_REVIEW ' + JSON.stringify({ ...review, assignment_id: id, findings: [] }));
  sealReport(ctx, { ...review, id, report, approvalId: approval.id });
  control.finishDraft();
  control.request(3);
  writeFileSync(path.join(f.workspace, control.plan.files[0]), 'changed');
  const file = path.join(dir, 'runtime.json');
  const runtime = JSON.parse(readFileSync(file, 'utf8'));
  for (const condition of ['idle', 'active', 'stopping']) {
    runtime.stopping = condition === 'stopping';
    const task = { id: randomUUID(), state: 'intent', role: 'builder', slot: 1 };
    runtime.assignments = condition === 'active' ? { [task.id]: task } : {};
    writeFileSync(file, JSON.stringify(runtime));
    const status = control.status();
    assert.equal(status.approvals.gate1, false);
    assert.equal(status.approvals.gate2, true);
    assert.ok(status.staleRequest);
    assert.doesNotMatch(status.next, /Gate [12]/);
    assert.match(status.next, /recheck the candidate and evidence.*request Gate 3/i);
    if (condition === 'active') assert.match(status.next, /collect/);
    if (condition === 'stopping') assert.match(status.next, /incomplete stop/);
  }
});

test('SC-11: close markers inside a chunk discard trailing keys and rearm both menus', () => {
  const now = Date.now() + 300;
  const chunk = '\x1b[200~x\x1b[201~\r';
  for (const key of ['\r', '\x1b']) {
    const menu = new ContinuityMenu();
    assert.equal(menu.key(chunk, now), undefined);
    assert.equal(menu.key(key, now + 199), undefined);
    assert.equal(menu.key(key, now + 200), 'continue');
  }
  const menu = new ContinuityMenu();
  assert.equal(menu.key(chunk + '\x1b[200~', now), undefined);
  assert.equal(menu.key('\r', now + 300), undefined);
  assert.equal(menu.key('\x1b[20', now + 400), undefined);
  assert.equal(menu.key('1~\r', now + 500), undefined);
  assert.equal(menu.key('\r', now + 700), 'continue');
  const decision = new DecisionMenu();
  assert.equal(decision.key(chunk, now), undefined);
  assert.equal(decision.key('\r', now + 200), undefined);
  assert.equal(decision.key('\x1b[B', now + 300), 'render');
  assert.equal(decision.key(chunk, now + 400), 'render');
  assert.equal(decision.selected, -1);
  assert.equal(decision.key('\r', now + 600), undefined);
  assert.equal(decision.key('\x1b', now + 700), 'cancel');
});

test('SC-11: an arrow split after a paste cannot trap either menu or queue a choice', () => {
  const now = Date.now() + 300;
  const chunk = '\x1b[200~x\x1b[201~\x1b[';
  const panel = new ContinuityMenu(), decision = new DecisionMenu();
  for (const menu of [panel, decision]) {
    assert.equal(menu.key(chunk, now), undefined);
    assert.equal(menu.key('B', now + 1), undefined);
    assert.equal(menu.key('\r', now + 200), undefined);
    assert.equal(menu.details, false);
  }
  assert.equal(panel.selected, 0);
  assert.equal(decision.selected, -1);
  assert.equal(panel.key('\r', now + 300), 'continue');
  assert.equal(decision.key('\r', now + 300), undefined);
  assert.equal(panel.key('\x1b', now + 600), 'continue');
  assert.equal(decision.key('\x1b', now + 600), 'cancel');
  assert.equal(panel.key('\x03', now + 900), 'continue');
  assert.equal(decision.key('\x03', now + 900), 'cancel');
  assert.equal(decision.selected, -1);
  assert.equal(decision.key('\x1b[B', now + 1000), 'render');
  assert.equal(decision.key('\r', now + 1100), 'accept');
});

function diagnosticFixture(t: { after(fn: () => void): void }, mode = 'terminal') {
  const f = fixture();
  t.after(f.clean);
  f.ok('setup', '--preset', 'agy-codex', '--yes');
  const { dir } = f.start('task', '--with', 'builder=1');
  const control = approvalFixture(f, dir);
  control.approve('lightweight');
  const id = randomUUID(), canary = 'argument-' + randomUUID();
  const runtime = path.join(dir, 'runtime.json'), events = path.join(dir, 'events.jsonl');
  writeFileSync(path.join(dir, 'handoffs/b1.md'), `assignment_id: ${id}\nrole: builder\nslot: 1\nfiles: ["change-1.ts"]\n`);
  const dispatch = ['dispatch', '--session', 'task', '--role', 'builder', '--no-wait'];
  const arm = (skip = 0) => {
    const fault = f.env.DSQ_TEST_CORE_FAULT = path.join(f.root, 'core-fault.json');
    writeFileSync(fault, JSON.stringify({ operation: 'get', mode, canary, skip }));
  };
  const safe = (text: string) => assert.equal(text.includes(canary), false, 'private terminal argument leaked');
  const checkStatus = () => {
    const json = f.ok('status', 'task', '--json');
    const details = f.ok('status', 'task', '--details');
    const panel = renderContinuityPanel(JSON.parse(json.stdout), ['Advisor · live']);
    for (const text of [json.stdout, json.stderr, details.stdout, details.stderr, panel.summary, panel.details]) safe(text);
    return { status: JSON.parse(json.stdout), details: details.stdout, panel };
  };
  return { ...f, runtime, events, id, canary, arm, dispatch, safe, checkStatus };
}

for (const mode of ['terminal', 'echo-stdout', 'echo-stderr']) {
  const reason = mode === 'terminal' ? /hc get failed \(7\).*unavailable/ : /hc get failed \(7\).*redacted/;
  test('SC-08: ' + mode + ' a pre-intent Core error is safe in the failed assignment, events and later status', t => {
    const f = diagnosticFixture(t, mode);
    f.arm(1);
    const result = f.run(...f.dispatch);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    f.safe(result.stdout);
    f.safe(result.stderr);
    assert.equal(f.calls().filter(args => args[0] === 'send').length, 0);
    const runtime = readFileSync(f.runtime, 'utf8');
    const task = JSON.parse(runtime).assignments[f.id];
    assert.equal(task.state, 'failed');
    assert.match(task.error, reason);
    f.safe(runtime);
    f.safe(readFileSync(f.events, 'utf8'));
    const { status, details, panel } = f.checkStatus();
    assert.equal(status.assignments[0].error, task.error);
    for (const text of [details, panel.details]) assert.match(text, reason);
  });

  test('SC-08: ' + mode + ' a worker probe warning is safe before writing events and after Core recovery', t => {
    const f = diagnosticFixture(t, mode);
    f.ok(...f.dispatch);
    f.stub('herdr', `console.log(JSON.stringify({result:{pane:{pane_id:'caller',workspace_id:'space',tab_id:'tab',terminal_id:'term'},
      process_info:{pane_id:'caller',foreground_processes:[{pid:process.ppid}]}}}))`);
    Object.assign(f.env, { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'space', HERDR_PANE_ID: 'caller',
      HERDR_SOCKET_PATH: path.join(f.root, 'private.sock') });
    f.arm();
    const attached = f.ok('attach', 'task');
    f.safe(attached.stdout);
    f.safe(attached.stderr);
    const events = readFileSync(f.events, 'utf8');
    const warning = events.trim().split('\n').map(row => JSON.parse(row)).find(row => row.type === 'view_warning' && row.role === 'builder');
    assert.match(warning.message, reason);
    f.safe(events);
    f.safe(readFileSync(f.runtime, 'utf8'));
    const { status, details } = f.checkStatus();
    assert.equal(status.assignments[0].state, 'intent');
    assert.ok(details.split('\n').includes(JSON.stringify(warning)));
  });

  test('SC-08: ' + mode + ' a nonzero viewer poll aborts the viewer without printing private Core output', t => {
    const f = diagnosticFixture(t, mode);
    const runtime = JSON.parse(readFileSync(f.runtime, 'utf8'));
    const { address, instance } = runtime.providers['builder/1'];
    const target = { address, instance, core: runtime.core };
    const module = new URL('../src/adapters/host/herdr/views.js', import.meta.url).href;
    f.arm(1);
    const before = f.calls().length;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { startViewerReporting } from ${JSON.stringify(module)};
      process.exitCode = await startViewerReporting(${JSON.stringify(target)}, undefined, async controller =>
        new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(0), { once: true })));`],
    { cwd: f.workspace, env: f.env, encoding: 'utf8', shell: false, timeout: 15000 });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 1);
    assert.equal(f.calls().slice(before).filter(args => args[0] === 'get').length, 2);
    assert.match(run.stderr, reason);
    f.safe(run.stdout);
    f.safe(run.stderr);
  });
}

test('SC-08: legacy raw runtime and event diagnostics are redacted on display without rewriting history', t => {
  const f = diagnosticFixture(t);
  f.ok(...f.dispatch);
  const runtime = JSON.parse(readFileSync(f.runtime, 'utf8'));
  const errors = [
    'Error: hc get failed (7): {"error":{"kind":"unavailable"}}\n' +
      JSON.stringify({ argv: [f.canary], foreground: { argv: [f.canary] }, env: { SECRET: f.canary } }),
    'Error: hc run failed (7): cannot use ' + f.canary,
    'Error: hc run failed (7): ' + JSON.stringify({ error: { kind: 'unavailable', message: f.canary } }),
    'Error: hc run returned invalid JSON: ' + f.canary,
  ];
  for (const error of errors) {
    runtime.assignments[f.id].error = error;
    runtime.providers['builder/1'].error = error;
    writeFileSync(f.runtime, JSON.stringify(runtime));
    writeFileSync(f.events, JSON.stringify({ type: 'view_warning', message: error }) + '\n');
    const original = [f.runtime, f.events].map(file => readFileSync(file));
    const { status, details, panel } = f.checkStatus();
    const operation = error.split(': ')[1];
    for (const text of [status.assignments[0].error, status.next, panel.summary, panel.details, details]) {
      assert.ok(text.includes(operation), text);
    }
    if (error.includes('unavailable')) assert.match(status.assignments[0].error, /unavailable/);
    f.safe(f.ok('status', 'task', '--local', '--details').stdout);
    assert.match(details, /view_warning/);
    assert.deepEqual([f.runtime, f.events].map(file => readFileSync(file)), original);
  }
});

test('SC-08: partial or malformed events never become diagnostic text or hide valid neighbors', t => {
  const f = diagnosticFixture(t);
  const message = 'Error: hc run failed (7): cannot use ' + f.canary;
  const event = JSON.stringify({ message, ts: '2026-01-02T00:00:00Z', type: 'failed', sessionId: 'task' });
  const cuts = Array.from({ length: event.length - 1 }, (_, i) => event.slice(0, i + 1));
  const history = [
    JSON.stringify({ type: 'view_warning', message: 'Safe diagnostic' }),
    ...cuts, JSON.stringify(f.canary), JSON.stringify([{ type: 'failed', message: f.canary }]),
    JSON.stringify({ message: f.canary }), JSON.stringify({ type: 'failed', message: { text: f.canary } }),
    event, event.slice(0, event.indexOf(',"ts"')),
  ].join('\n');
  writeFileSync(f.events, history);
  const { details } = f.checkStatus();
  assert.match(details, /Safe diagnostic/);
  assert.match(details, /hc run failed \(7\): Worker launch failed/);
  f.safe(f.ok('status', 'task', '--local', '--details').stdout);
  assert.equal(readFileSync(f.events, 'utf8'), history);
});

test('SC-11: an expired tentative Escape never consumes the first deliberate dismissal or cancellation', () => {
  const now = Date.now() + 300;
  const queued = '\x1b[200~x\x1b[201~\x1b';
  for (const key of ['\x1b', '\r', '\x03']) {
    const panel = new ContinuityMenu(), decision = new DecisionMenu();
    assert.equal(panel.key(queued, now), undefined);
    assert.equal(decision.key(queued, now), undefined);
    assert.equal(panel.key(key, now + 500), 'continue');
    assert.equal(decision.key(key, now + 500), key === '\r' ? undefined : 'cancel');
    assert.equal(decision.selected, -1);
    if (key === '\r') assert.equal(decision.key('\x1b[B', now + 501), 'render');
  }
});

test('SC-11: confirmed pastes outlive debounce and split markers still suppress queued input', () => {
  const now = Date.now() + 300;
  const panel = new ContinuityMenu(), decision = new DecisionMenu();
  for (const menu of [panel, decision]) {
    assert.equal(menu.key('\x1b[20', now), undefined);
    assert.equal(menu.key('0~x\x1b[201~', now + 1), undefined);
    assert.equal(menu.key('\r', now + 100), undefined);
    assert.equal(menu.key('\x1b[200~', now + 400), undefined);
    assert.equal(menu.key('\x1b[B', now + 700), undefined);
    assert.equal(menu.key('\r', now + 1000), undefined);
    assert.equal(menu.key('\x1b', now + 1400), undefined);
    assert.equal(menu.key('[201~\r', now + 2000), undefined);
    assert.equal(menu.key('\r', now + 2100), undefined);
  }
  assert.equal(panel.key('\r', now + 2200), 'continue');
  assert.equal(decision.key('\r', now + 2200), undefined);
  assert.equal(decision.key('\x1b', now + 2400), 'cancel');
});

const pasteOpen = '\x1b[200~', pasteClose = '\x1b[201~';
test('SC-13: a paste split at Escape cannot make a choice even if attach reads part of the opener', () => {
  for (const First of [ContinuityMenu, DecisionMenu]) for (let consumed = 1; consumed <= pasteOpen.length; consumed++) {
    const input = new MenuInput();
    let time = Date.now() + 300;
    assert.equal(new First(input).key('\x1b', time), First === ContinuityMenu ? 'continue' : 'cancel');
    const next = new DecisionMenu(input);
    assert.equal(next.paused, true);
    for (const key of [...pasteOpen.slice(consumed), '\x1b[B', '\r', '\x1b[A', '\r', ...pasteClose.slice(0, -1)]) {
      assert.equal(next.key(key, time += 500), undefined);
      assert.equal(next.selected, -1);
    }
    assert.equal(next.key('~', time += 500), 'render');
    assert.equal(next.paused, false);
    assert.equal(next.key('\x1b[B', time + 199), undefined);
    assert.equal(next.key('\x1b[B', time + 200), 'render');
    assert.equal(next.key('\r', time + 201), 'accept');
    assert.equal(new DecisionMenu(input).selected, -1);
  }
});

test('SC-13: a paste terminator must come entirely from the current reader', () => {
  for (const First of [ContinuityMenu, DecisionMenu]) {
    for (let split = 1; split < pasteClose.length; split++) {
      const suffix = pasteClose.slice(split);
      for (const chunks of [[suffix], [...suffix]]) {
        const input = new MenuInput();
        let time = Date.now() + 300;
        new First(input).key(pasteClose.slice(0, split), time);
        // Another process owns stdin between menus. The suffix is now literal text.
        const next = new DecisionMenu(input);
        for (const key of [...chunks, '\x1b[B', '\r', '\x1b[A', '\r']) {
          assert.equal(next.key(key, time += 300), undefined);
          assert.equal(next.paused, true);
          assert.equal(next.selected, -1);
        }
        next.key(pasteClose.slice(0, split), time += 300);
        assert.equal(next.key(suffix, time += 300), 'render');
        assert.equal(next.paused, false);
        assert.equal(next.key('\x1b[B', time + 200), 'render');
        assert.equal(next.key('\r', time + 201), 'accept');
      }
    }
  }
});

test('SC-13: an interrupted prompt stays paused across handoffs until a clean attachment', () => {
  const input = new MenuInput(), time = Date.now() + 300;
  new ContinuityMenu(input).key('\x1b', time);
  assert.equal(new DecisionMenu(input).key('\x03', time + 500), 'cancel');
  const retry = new DecisionMenu(input);
  assert.equal(retry.paused, true);
  assert.equal(retry.key('\x1b[B', time + 2000), undefined);
  assert.equal(retry.key('\r', time + 3000), undefined);
  assert.equal(retry.key(pasteClose + '\x1b[', time + 3100), undefined);
  assert.equal(retry.key('\x1b[B', time + 3400), 'render');
  assert.equal(retry.paused, false);
  assert.equal(retry.selected, -1, 'resuming the prompt must not also select an option');
  assert.equal(retry.key('\r', time + 3800), undefined);
  const fresh = new MenuInput();
  assert.equal(new ContinuityMenu(fresh).key('\r', time), 'continue');
  assert.equal(new DecisionMenu(fresh).paused, false);
});

for (const delay of [1, 199, 200, 250, 1000]) {
  test('SC-13: split paste markers protect both menus across a ' + delay + 'ms gap', () => {
    for (let split = 2; split < pasteOpen.length; split++) {
      const panel = new ContinuityMenu(), decision = new DecisionMenu();
      const now = Date.now() + 300;
      for (const menu of [panel, decision]) {
        assert.equal(menu.key(pasteOpen.slice(0, split), now), undefined);
        let time = now + delay;
        assert.equal(menu.key(pasteOpen.slice(split), time), undefined);
        for (const key of ['\x1b[B', '\r', '\x1b[A', '\r', '\x1b[C', '\x03']) {
          assert.equal(menu.key(key, ++time), undefined, 'split after byte ' + split);
        }
        assert.equal(menu.key(pasteClose.slice(0, split), ++time), undefined);
        time += delay;
        assert.equal(menu.key(pasteClose.slice(split) + '\r', time), undefined);
        assert.equal(menu.key('\x1b[B', time + 199), undefined);
        assert.equal(menu.selected, menu === panel ? 0 : -1);
        assert.equal(menu.details, false);
        assert.equal(menu.page, 0);
        assert.equal(menu.key('\x1b[B', time + 200), 'render');
        assert.equal(menu.key('\r', time + 201), menu === panel ? 'render' : 'accept');
      }
      assert.equal(panel.details, true);
    }
  });
}

test('SC-13: a queued Escape can begin another paste one byte at a time', () => {
  for (const menu of [new ContinuityMenu(), new DecisionMenu()]) {
    let time = Date.now() + 300;
    assert.equal(menu.key(pasteOpen + pasteClose + '\x1b', time), undefined);
    for (const key of [...pasteOpen.slice(1), '\x1b[A', '\r', ...pasteClose]) {
      time += 500;
      assert.equal(menu.key(key, time), undefined);
    }
    assert.equal(menu.key('\x1b', time + 200), menu instanceof ContinuityMenu ? 'continue' : 'cancel');
  }
});

test('SC-13: deliberate navigation disproves an old incomplete escape sequence', () => {
  for (const fragment of ['\x1b[', '\x1b[2', '\x1b[20', '\x1b[200']) {
    const menu = new DecisionMenu(), panel = new ContinuityMenu();
    const time = Date.now() + 300;
    for (const input of [menu, panel]) {
      assert.equal(input.key(fragment, time), undefined);
      assert.equal(input.key('\x1b[A', time + 200), 'render');
      assert.equal(input.key('\r', time + 201), input === menu ? 'revise' : 'render');
    }
  }
});
