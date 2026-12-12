import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, unlinkSync, renameSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

function fixture() {
  const createdRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq-cli-')));
  const root = process.platform === 'win32' ? createdRoot.toLowerCase() : createdRoot;
  const bin = path.join(root, 'bin'), workspace = path.join(root, 'project');
  mkdirSync(bin); mkdirSync(workspace);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    APPDATA: path.join(root, 'config'), LOCALAPPDATA: path.join(root, 'state'),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, DSQ_TEST_STATE: path.join(root, 'workers.json'),
    DSQ_TEST_LEAD: path.join(root, 'lead.json'), DSQ_TEST_CALLS: path.join(root, 'calls.jsonl'),
    DSQ_TEST_ATTACH_PID: path.join(root, 'attach.pid'), DSQ_TEST_CORE_PID: String(process.pid) };
  for (const key of ['HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SESSION',
    'HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_PARENT']) delete env[key];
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
    if (labels.ds_role === 'lead') {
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
      fs.writeFileSync(process.env.DSQ_TEST_LEAD, JSON.stringify({argv: command.slice(1), env: environment}));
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
  for (const name of ['agy', 'codex', 'claude', 'copilot']) stub(name, `require('node:fs').writeFileSync(process.env.DSQ_TEST_LEAD,JSON.stringify({argv:process.argv.slice(2),env:process.env}));`);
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
    const lead = JSON.parse(readFileSync(env.DSQ_TEST_LEAD!, 'utf8'));
    return { lead, dir: String(lead.env.DELTASQUAD_SESSION_DIR) };
  }
  function terminals(): { address: string; labels: Record<string, string> }[] { return JSON.parse(readFileSync(env.DSQ_TEST_STATE!, 'utf8')); }
  return { root, env, cli, workspace, run, ok, calls, start, terminals, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('M11 compiled commands, override inheritance, fail-closed behavior and isolation', () => {
  const f = fixture();
  try {
    const setup = f.ok('setup', '--preset', 'agy-codex', '--yes'); assert.match(setup.stdout, /α Lead/);
    const doctor = f.ok('doctor');
    assert.match(doctor.stdout, /os-sandbox/); assert.match(doctor.stdout, /models from different providers/); assert.match(doctor.stdout, /can share one CLI/); assert.match(doctor.stdout, /Lead:/);
    assert.notEqual(f.run('doctor', 'unexpected-dir').status, 0);
    const { lead, dir } = f.start('task', '--with', 'builder=1,auditor=1', '--builder-model', 'persisted model');
    assert.ok(lead.env.DELTASQUAD_DSQ_BIN.includes(f.cli)); assert.match(lead.argv.join(' '), /worker/);
    const metadataPath = path.join(dir, 'session.json');
    assert.equal(JSON.parse(readFileSync(metadataPath, 'utf8')).roles.builder.model, 'persisted model');
    const before = readFileSync(metadataPath, 'utf8');
    assert.notEqual(f.run('start', 'task', '--builder-cli', 'claude').status, 0); assert.equal(readFileSync(metadataPath, 'utf8'), before);
    assert.notEqual(f.run('start', 'invalid-with', '--with', 'builder=0').status, 0);
    assert.notEqual(f.run('start', '../escape').status, 0);
    f.ok('worker', 'start', '--session', 'task', '--role', 'builder'); assert.equal(f.terminals().length, 3);
    const listed = JSON.parse(f.ok('worker', 'list', '--session', 'task').stdout);
    const live = f.terminals().filter(item => item.labels.ds_role !== 'lead'); assert.equal(listed.length, 2);
    for (const terminal of live) {
      const row = listed.find((item: { address: string }) => item.address === terminal.address);
      assert.ok(row, `worker list missing ${terminal.address}`); assert.equal(row.state, 'running'); assert.equal(row.labels.ds_role, terminal.labels.ds_role);
    }
    f.ok('worker', 'start', '--session', 'task', '--role', 'builder', '--cli', 'claude', '--model', '');
    const status = f.ok('status', 'task'); assert.match(status.stdout, /Session dir:/); assert.match(status.stdout, /provider_start/);
    for (const terminal of f.terminals()) { assert.ok(status.stdout.includes(terminal.address)); assert.ok(status.stdout.includes(terminal.labels.ds_role)); }
    assert.match(status.stdout, /α Lead · task @ project/); assert.match(status.stdout, /β Builder 1 · task @ project/);
    f.ok('attach', 'task'); assert.notEqual(f.run('dispatch', '--session', 'task', '--role', 'builder').status, 0);
    assert.notEqual(f.run('stop', '--include-lead').status, 0); f.ok('status', '--all');
    f.ok('worker', 'stop', '--session', 'task', '--role', 'builder'); assert.equal(f.terminals().length, 2);
    f.ok('stop', 'task'); assert.equal(f.terminals().length, 1);
    f.ok('start', '--last'); f.ok('stop', 'task', '--include-lead'); assert.equal(f.terminals().length, 0);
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
    assert.deepEqual(rows[0].liveRoles, ['lead/1']);
    const text = f.ok('ls').stdout;
    assert.match(text, /task.*live.*lead\/1/); assert.match(text, /agy\/codex\/codex/); assert.ok(text.includes(rows[0].updatedAt));
    const other = path.join(f.root, 'other'); mkdirSync(other); f.ok('start', 'elsewhere', '--dir', other);
    assert.equal(JSON.parse(f.ok('sessions', '--json').stdout).length, 1);
    const all = JSON.parse(f.ok('sessions', '--all', '--json').stdout);
    assert.equal(all.length, 2); assert.deepEqual(all.map((row: { sessionId: string }) => row.sessionId).sort(), ['elsewhere', 'task']);
    assert.ok(f.ok('ls', '--all').stdout.includes(other));
    f.ok('stop', 'task', '--include-lead'); assert.match(f.ok('sessions').stdout, /task.*stopped/);
  } finally { f.clean(); }
});

test('M11 resume restores explicit sessions, rejects non-TTY selection and confirms legacy Lead shutdown', () => {
  const f = fixture();
  try {
    assert.match(f.run('resume').stderr, /No sessions.*run dsq start/);
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    assert.match(f.run('resume').stderr, /Specify a session ID.*dsq sessions/);
    f.ok('stop', 'task', '--include-lead'); assert.equal(f.terminals().length, 0);
    assert.match(f.ok('resume', 'task').stdout, /Session: task\nSession dir:/); assert.equal(f.terminals().length, 1);
    f.ok('stop', 'task', '--include-lead'); unlinkSync(path.join(dir, 'runtime.json'));
    assert.match(f.run('resume', 'task').stderr, /--confirm-legacy-lead-stopped/); assert.equal(f.terminals().length, 0);
    f.ok('resume', 'task', '--confirm-legacy-lead-stopped'); assert.equal(f.terminals().length, 1);
  } finally { f.clean(); }
});

test('M11 attach without a name selects the latest live session and rejects a stopped-only workspace', () => {
  const f = fixture();
  try {
    assert.match(f.run('attach').stderr, /session|dsq start/);
    f.ok('setup', '--preset', 'agy-codex', '--yes'); f.start('older'); f.start('newer');
    const newerAddress = f.terminals().find(row => row.labels.ds_session === 'newer')!.address;
    f.ok('attach'); assert.equal(f.calls().filter(row => row[0] === 'attach').at(-1)!.at(-1), newerAddress);
    f.ok('stop', 'newer', '--include-lead');
    const olderAddress = f.terminals().find(row => row.labels.ds_session === 'older')!.address;
    f.ok('attach'); assert.equal(f.calls().filter(row => row[0] === 'attach').at(-1)!.at(-1), olderAddress);
    f.ok('stop', 'older', '--include-lead'); assert.match(f.run('attach').stderr, /(?:Specify|specify|<session>|No live)/);
  } finally { f.clean(); }
});

test('M11 approve records exact document digests, lightweight evidence and rejects invalid choices', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    for (const [gate, name, text] of [['1', '01-requirements.md', '# Approved requirements\n'], ['2', '02-design.md', '# Approved design\n']]) {
      writeFileSync(path.join(dir, name), text);
      const approval = JSON.parse(f.ok('approve', '--session', 'task', '--gate', gate, '--evidence', `Approved Gate ${gate}`, '--approver', 'Reviewer').stdout);
      assert.equal(approval[`gate${gate}`], 'approved'); assert.equal(approval.approver, 'Reviewer');
      assert.equal(approval.documents[name], createHash('sha256').update(text).digest('hex'));
      assert.equal(approval.evidence, `Approved Gate ${gate}`);
    }
    const lightweight = JSON.parse(f.ok('approve', '--session', 'task', '--lightweight', '--evidence', 'Small change approved').stdout);
    assert.equal(lightweight.lightweight, true); assert.equal(lightweight.evidence, 'Small change approved');
    const saved = readFileSync(path.join(dir, 'approval.json'), 'utf8');
    for (const choice of [[], ['--gate', '3'], ['--gate', '1', '--lightweight']]) {
      assert.notEqual(f.run('approve', '--session', 'task', '--evidence', 'Invalid', ...choice).status, 0);
      assert.equal(readFileSync(path.join(dir, 'approval.json'), 'utf8'), saved);
    }
    assert.notEqual(f.run('approve', '--session', 'task', '--gate', '1').status, 0);
    assert.notEqual(f.run('approve', '--session', 'task', '--lightweight', '--evidence', ' ').status, 0);
  } finally { f.clean(); }
});

test('M11 dispatch forwards cwd, CLI, model, timeout and no-wait; status recovers without a role or duplicate send', () => {
  const f = fixture();
  try {
    f.ok('setup', '--preset', 'agy-codex', '--yes'); const { dir } = f.start();
    f.ok('approve', '--session', 'task', '--lightweight', '--evidence', 'Fixture approved');
    function handoff(slot: number) {
      const id = randomUUID();
      writeFileSync(path.join(dir, 'handoffs', `b${slot}.md`), `assignment_id: ${id}\nrole: builder\nslot: ${slot}\nfiles: ["change-${slot}.ts"]\n\nImplement the approved fixture.\n`);
      return id;
    }
    const worktree = path.join(f.root, 'worktree'); mkdirSync(worktree);
    const literalArgument = 'literal model token;$()';
    const customCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(literalArgument)}`;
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
    f.ok('approve', '--session', 'task', '--lightweight', '--evidence', 'Second fixture approved');
    const completed = JSON.parse(f.ok('dispatch', '--session', 'task', '--role', 'builder', '--slot', '2', '--timeout', '12').stdout);
    assert.equal(completed.id, second); assert.equal(completed.state, 'completed');
    const timed = f.calls().filter(row => row[0] === 'send').at(-1)!; assert.ok(timed.includes('--wait')); assert.equal(timed[timed.indexOf('--timeout') + 1], '12');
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
