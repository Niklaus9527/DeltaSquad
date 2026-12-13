import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, unlinkSync, renameSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DecisionMenu } from '../src/control/interaction.js';
import { confirmApproval, planTemplate, type Context, type Gate, type Plan } from '../src/control/approvals.js';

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
      fs.writeFileSync(process.env.DSQ_TEST_ATTACH_PID, String(process.pid));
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
  return { root, env, cli, workspace, run, ok, calls, start, terminals, clean: () => rmSync(root, { recursive: true, force: true }) };
}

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
    const text = f.ok('ls').stdout;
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
    assert.match(f.run('resume').stderr, /Specify a session ID.*dsq sessions/);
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
  const plan: Plan = { ...planTemplate(ctx), files: ['change-1.ts'], checks: [{ id: 'test', command: 'node --version' }] };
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
  writePlan();
  return { ctx, plan, writePlan, request, approve, status };
}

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

test('M11 records current checks and reviewer evidence, then invalidates Gate 3 on edits', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    const control = approvalFixture(f, dir);
    control.approve(1); control.approve(2);
    const task = (role: 'builder' | 'reviewer', fields: string) => {
      const id = randomUUID();
      writeFileSync(path.join(dir, 'handoffs', role === 'builder' ? 'b1.md' : 'r1.md'),
        `assignment_id: ${id}\nrole: ${role}\nslot: 1\n${fields}\n\nCheck the fixture.\n`);
      const result = JSON.parse(f.ok('dispatch', '--session', 'task', '--role', role).stdout);
      assert.equal(result.id, id);
      assert.equal(result.state, 'completed');
      return result;
    };
    task('builder', 'files: ["change-1.ts"]');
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
    assert.equal(control.status().delivery.ready, true);
    control.approve(3);
    assert.equal(control.status().approvals.gate3, true);
    writeFileSync(file, 'version B');
    const current = control.status();
    assert.equal(current.approvals.gate3, false);
    assert.equal(current.delivery.ready, false);
    assert.equal(current.delivery.checks[0].status, 'stale');
    assert.equal(current.delivery.reports[0].status, 'stale');
    assert.notEqual(f.run('record-checks', '--session', 'task', '--file', 'checks.json').status, 0);
    assert.equal(JSON.parse(f.ok('dispatch', '--session', 'task', '--status', review.id).stdout).state, 'completed');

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
    control.approve(3);
    const accepted = control.status();
    assert.equal(accepted.approvals.gate3, true);
    assert.equal(accepted.approvals.decisions.gate2, current.approvals.decisions.gate2);
    assert.notEqual(accepted.approvals.decisions.gate3, current.approvals.decisions.gate3);
    assert.equal(accepted.delivery.reports[0].status, 'stale');
    assert.equal(accepted.delivery.reports[1].status, 'verified');
  } finally { f.clean(); }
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
    while (!f.calls().some(row => row[0] === 'attach' && row.at(-1) === f.terminals()[0].address && f.calls().filter(call => call[0] === 'attach').length >= 2)) {
      assert.ok(Date.now() < deadline, 'Writer attachment did not begin');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const runtime = JSON.parse(readFileSync(runtimeFile, 'utf8')); assert.equal(runtime.writer.pid, child.pid);
    runtime.writer.revoked = true;
    writeFileSync(`${runtimeFile}.next`, JSON.stringify(runtime)); renameSync(`${runtimeFile}.next`, runtimeFile);
    const timeout = setTimeout(() => child?.kill(), 5000);
    try { assert.equal(await exited, 0, output); }
    finally { clearTimeout(timeout); }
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
    assert.ok(command.includes(f.cli));
    if (process.platform === 'win32') assert.ok(command.startsWith("& '"));
  } finally { f.clean(); }
});

test('model preflight covers resume, prewarm and effective dispatch without probing receipt recovery', () => {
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
    const handoff = () => {
      const id = randomUUID();
      writeFileSync(path.join(dir, 'handoffs', 'b1.md'), 'assignment_id: ' + id + '\nrole: builder\nslot: 1\nfiles: ["change-1.ts"]\n');
      return id;
    };
    const id = handoff();
    const first = f.ok('dispatch', ...workerArgs);
    assert.match(first.stderr, /override-model/);
    assert.equal(JSON.parse(first.stdout).state, 'completed');
    const queries = readFileSync(log, 'utf8');
    f.ok('dispatch', ...workerArgs);
    f.ok('dispatch', '--session', 'task', '--status', id);
    assert.equal(readFileSync(log, 'utf8'), queries);
    assert.equal(f.calls().filter(args => args[0] === 'send').length, 1);
    handoff();
    assert.match(f.ok('dispatch', ...workerArgs, '--model', 'override-model').stderr, /override-model/);
    assert.equal(readFileSync(log, 'utf8'), queries + 'debug models\n');
  } finally { f.clean(); }
});
