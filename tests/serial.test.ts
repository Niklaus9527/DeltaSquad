import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { writeGlobalConfig } from '../src/config.js';
import { HcClient, execSafe, resolveExecutable } from '../src/hc.js';
import { approvedPlan, confirmApproval, parsePlan, pendingApproval, planSummary, planTemplate, requestApproval, setApprovalWait } from '../src/control/approvals.js';
import { deliveryStatus, readAssignments } from '../src/control/evidence.js';
import { serviceChecks } from '../src/control/verification.js';
import { initSession, claimSessionWriter, reconcileRole, stopManagedRoles, isSessionWriter, releaseSessionWriter } from '../src/session.js';
import { repairKey } from '../src/control/repair-key.js';
import { advisorActions } from '../src/control/advisor.js';
import { requestGate, waitOnDecision } from '../src/control/commands.js';
import { advisorChannel, sendAdvisorAction } from '../src/control/advisor-channel.js';
import { localBatchConsent } from '../src/control/local-checks.js';
import { serialTools, serialView, requestRepair, waitForSerial } from '../src/serial.js';

function fixture(t: TestContext) {
  const original = process.env;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsq-series-')));
  const project = join(root, 'work'), bin = join(root, 'tools');
  const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root, SystemRoot: original.SystemRoot,
    PATH: [bin, original.PATH].join(delimiter), HC_SESSION: 'dsq-' + randomUUID(), HC_SOCKET: join(root, 'hc.sock'),
    HERDR_SOCKET_PATH: join(root, 'herdr.sock'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
    XDG_RUNTIME_DIR: join(root, 'runtime'), XDG_DATA_HOME: join(root, 'data'), LOCALAPPDATA: join(root, 'local'),
    APPDATA: join(root, 'app'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const dir of [project, bin, env.XDG_RUNTIME_DIR!]) mkdirSync(dir, { mode: 0o700 });
  process.env = env;
  const hc = new HcClient(env);
  let started = false;
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    try {
      if (started) {
        await stopManagedRoles(s, hc, true).catch(() => {});
        await execSafe('hc', ['server', 'stop'], { env, timeout: 5000 });
      }
    } finally { process.env = original; rmSync(root, { recursive: true, force: true }); }
  });
  const role = { cli: 'codex', model: 'fixture' };
  writeGlobalConfig({ version: 1, roles: { advisor: role, builder: role, reviewer: role } });
  const s = initSession(project, 'serial');
  env.DELTASQUAD_ROLE = 'advisor';
  env.DELTASQUAD_SESSION_DIR = s.dir;
  const key = repairKey(s);
  const write = (name: string, text: string) => writeFileSync(join(s.dir, name), text);
  const plan = planTemplate(s);
  plan.execution = 'serial';
  plan.files = ['sample.test.cjs'];
  plan.checks = [{ id: 'unit', action: 'local', counts: true, argv: ['node', '--test', '--test-reporter=tap'], command: 'node --test --test-reporter=tap' }];
  write('plan.json', JSON.stringify(plan));
  write('01-requirements.md', 'Implement a passing test');
  write('02-design.md', 'One file, one check, one independent review');
  const executable = join(bin, role.cli);
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const dir = process.env.DELTASQUAD_SESSION_DIR;
require('node:readline').createInterface({input: process.stdin, terminal: false}).on('line', text => {
  const {role, slot, assignment_id, report, candidateId, lens, round, handoff} = JSON.parse(text);
  const body = fs.readFileSync(path.join(dir, handoff), 'utf8');
  if (role === 'builder') {
    const finding = fs.existsSync(path.join(dir, 'finding'));
    const ok = finding || body.includes('Remove deliberate failure');
    fs.writeFileSync(path.join(process.env.DELTASQUAD_PROJECT_DIR, 'sample.test.cjs'), "require('node:test')('example', () => {" + (ok ? '' : "throw Error('fixture')") + "})" + (body.includes('Address issue') ? '; // fixed' : ''));
  } else {
    const findings = fs.existsSync(path.join(dir, 'finding')) ? [{id:'QA-1',category:'test',severity:'Major',
      status: round === 2 && body.includes('QA-1') ? 'resolved' : 'open',summary:'Review the assertion'}] : [];
    fs.writeFileSync(path.join(dir, report), 'DSQ_REVIEW ' + JSON.stringify({assignment_id, candidateId, slot, lens, round, findings}) + '\\n');
  }
  console.log('DSQ_RESULT ' + JSON.stringify({role, slot, assignment_id, status: 'completed'}));
});`, { mode: 0o700 });
  const launch = async (git = true) => {
    if (git) assert.equal((await execSafe('git', ['init', '--quiet'], { cwd: project, env })).ok, true);
    started = true;
    const options = { env, viewerArgv: () => [], dsqCommand: 'dsq' };
    await reconcileRole(s, 'advisor', 1, options, hc);
    const lease = await claimSessionWriter(s, hc);
    const owns = () => isSessionWriter(s.dir, lease.id);
    const view = serialView(s, options, hc, controller.signal, owns);
    const consent = localBatchConsent();
    const channel = advisorChannel(s, owns, advisorActions(s, options, hc, controller.signal, owns));
    const request = requestApproval(s, 'lightweight', undefined, Date.now() + 30000, key.publicKey);
    const grant = request.automaticLocal ? consent.preview(s, plan, request.id) : undefined;
    const start = await view.prepare(request.id);
    confirmApproval(s, request.id);
    grant?.accept();
    const checks: string[] = [];
    const drive = async (response: Promise<unknown>, choice: 'accept' | 'revise' = 'accept') => {
      let result: unknown;
      const done = response.then(value => { result = value; });
      const end = Date.now() + 30000;
      while (!result && Date.now() < end) {
        channel.poll();
        await view.poll();
        await serviceChecks(s, async panel => { checks.push(panel.summary); return choice; }, controller.signal, owns, serialTools, consent);
        await delay(50);
      }
      assert.ok(result, JSON.stringify(readAssignments(s)));
      await done;
      return result as { status: string; repairToken: string };
    };
    return { view, start, key, owns, signal: controller.signal, request, checks, drive, lease, hc };
  };
  return { s, key, write, plan, env, project, executable, launch };
}

test('serial is opt-in, visible, and requires managed checks with review', t => {
  const { s, key, plan } = fixture(t);
  const parse = (changes: object) => parsePlan(JSON.stringify({ ...plan, ...changes }));
  assert.equal(parse({ execution: undefined }).execution, undefined);
  assert.throws(() => parse({ execution: 'parallel' }), /execution/);
  assert.throws(() => parse({ review: { required: false } }), /independent/);
  assert.throws(() => parse({ checks: [{ id: 'a', command: 'manual' }] }), /managed/);
  assert.throws(() => requestApproval(s, 1, undefined, Date.now() + 10000, key.publicKey), /--start/);
  const request = requestApproval(s, 'lightweight', undefined, Date.now() + 10000, key.publicKey);
  assert.match(planSummary(s, request), /Serial .*Builder 1.*Reviewer 1/);
  assert.equal(pendingApproval(s)?.start, key.publicKey);
  const active = pendingApproval(s);
  assert.deepEqual(setApprovalWait(s, request.id, Date.now() + 20000), active);
  assert.throws(() => requestGate(s, 'lightweight', Date.now() + 20000, key.publicKey), /pending/);
  setApprovalWait(s, request.id);
  setApprovalWait(s, request.id, Date.now() + 20000);
  assert.equal(pendingApproval(s)?.start, undefined);
  confirmApproval(s, request.id);
  assert.equal(approvedPlan(s).plan.execution, 'serial');
  assert.equal(existsSync(join(s.dir, 'control/serial.json')), false);
});

test('joining a Gate wait respects the original deadline and leaves the start key alone', async t => {
  const { s, key } = fixture(t);
  const request = requestApproval(s, 'lightweight', undefined, Date.now() + 100, key.publicKey);
  const joined = await waitOnDecision(s, request, Date.now() + 300000, 'dsq', AbortSignal.timeout(5000));
  assert.equal(joined.status, 'timeout');
  assert.equal(pendingApproval(s)?.start, key.publicKey);
});

test('a resumed serial decision can request one fresh start only before any execution', t => {
  const { s, key, write } = fixture(t);
  const request = requestApproval(s, 'lightweight', undefined, Date.now() - 1, key.publicKey);
  const until = Date.now() + 20000;
  assert.equal(setApprovalWait(s, request.id, until)?.id, request.id);
  assert.equal(pendingApproval(s)?.start, undefined);
  confirmApproval(s, request.id);
  assert.equal(requestGate(s, 'lightweight', until).id, request.id);
  const fresh = repairKey(s);
  const next = requestGate(s, 'lightweight', until, fresh.publicKey);
  assert.notEqual(next.id, request.id);
  assert.equal(pendingApproval(s)?.start, fresh.publicKey);
  assert.equal(existsSync(join(s.dir, 'control/serial.json')), false);
  confirmApproval(s, next.id);
  write('control/serial.json', JSON.stringify({ approval: next.id, id: next.id, status: 'running' }));
  assert.throws(() => requestGate(s, 'lightweight', until, key.publicKey), /Recover the original/);
  assert.equal(pendingApproval(s), undefined);
});

test('serial preparation checks the frozen role selection even if the draft changes', { skip: process.platform === 'win32' }, async t => {
  const { s, plan, env, write, key } = fixture(t);
  const original = JSON.stringify(plan);
  plan.roles.builder.model = 'override';
  write('plan.json', JSON.stringify(plan));
  const request = requestApproval(s, 'lightweight', undefined, Date.now() + 30000, key.publicKey);
  write('plan.json', original);
  const options = { env, viewerArgv: () => [], dsqCommand: 'dsq' };
  const view = serialView(s, options, new HcClient(env), new AbortController().signal, () => true);
  await assert.rejects(view.prepare(request.id), /built-in session role selections/);
  assert.deepEqual(readAssignments(s), []);
  assert.equal(existsSync(join(s.dir, 'control/serial.json')), false);
});

test('serial launch is pinned outside the worktree and rejects overrides', { skip: process.platform === 'win32' }, t => {
  const { s, plan, env, executable, project } = fixture(t);
  const pin = serialTools(s, plan)!;
  assert.equal(pin('codex'), executable);
  assert.throws(() => pin('node'), /Unexpected/);
  writeFileSync(executable, 'changed');
  assert.throws(() => pin('codex'), /changed/);
  writeFileSync(join(project, 'codex'), 'project tool', { mode: 0o700 });
  assert.throws(() => serialTools(s, plan, { PATH: project + delimiter + env.PATH }), /Project-local/);
  plan.roles.builder.model = 'other';
  assert.throws(() => serialTools(s, plan), /built-in/);
  plan.roles.builder = { cli: 'custom', model: 'node' };
  assert.throws(() => serialTools(s, plan), /built-in/);
});

const live = { skip: process.platform === 'win32', timeout: 90_000 };
function available(t: TestContext) {
  if (resolveExecutable('hc')) return true;
  assert.notEqual(process.env.DELTASQUAD_REQUIRE_REAL_HC, '1');
  t.skip('hc binary absent');
}

test('real Core serial round trip: failing check, one explicit repair, verified independent review', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  write('handoffs/b1.md', 'unrelated draft');
  const { start, key, request, checks, drive } = await launch();
  start();
  assert.throws(start, /already consumed/);
  const first = await drive(waitForSerial(s, request.id, key));
  assert.equal(first.status, 'diagnose', JSON.stringify(first));
  assert.deepEqual(readAssignments(s).map(a => a.role), ['builder']);
  await assert.rejects(requestRepair(s, repairKey(s).token, 'Stale'), /current serial/);
  process.env.DELTASQUAD_ROLE = 'builder';
  await assert.rejects(requestRepair(s, first.repairToken, 'Wrong role'), /Advisor of this session/);
  process.env.DELTASQUAD_ROLE = 'advisor';
  const result = await drive(requestRepair(s, first.repairToken, 'Remove deliberate failure'));
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.equal(checks.length, 0);
  const tasks = readAssignments(s);
  assert.deepEqual(tasks.map(a => a.role), ['builder', 'builder', 'reviewer']);
  assert.ok(tasks[1].repairOf);
  assert.equal(tasks[0].provider!.instance, tasks[1].provider!.instance);
  assert.notEqual(tasks[0].provider!.instance, tasks[2].provider!.instance);
  assert.equal(readFileSync(join(s.dir, 'handoffs/b1.md'), 'utf8'), 'unrelated draft');
  assert.equal(deliveryStatus(s, approvedPlan(s)).ready, true);
  assert.equal(approvedPlan(s).accepted, undefined);
  await assert.rejects(requestRepair(s, first.repairToken, 'Do not repeat'), /current serial/);
});

test('real Core serial refuses an edited design before first send', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  const { start, key, request } = await launch();
  write('02-design.md', 'Edited');
  start();
  assert.match(JSON.stringify(await waitForSerial(s, request.id, key)), /stale/i);
  assert.deepEqual(readAssignments(s), []);
});

test('real Core gate-authorized batch and signed Advisor repair reach review with no further approval', live, async t => {
  if (!available(t)) return;
  const { s, plan, write, launch } = fixture(t);
  plan.localApproval = 'gate';
  write('plan.json', JSON.stringify(plan));
  const { start, key, request, drive, checks } = await launch();
  start();
  const first = await drive(waitForSerial(s, request.id, key));
  assert.equal(first.status, 'diagnose', JSON.stringify(first));
  const result = await drive(requestRepair(s, first.repairToken, 'Remove deliberate failure',
    value => sendAdvisorAction(s, { action: 'signed-repair', ...value })));
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(checks, []);
  assert.deepEqual(readAssignments(s).map(row => row.role), ['builder', 'builder', 'reviewer']);
  assert.equal(approvedPlan(s).accepted, undefined);
});

test('real Core: one finding triggers one repair and a new evidence-bound review', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  write('finding', 'major');
  const { start, key, request, drive } = await launch();
  start();
  const first = await drive(waitForSerial(s, request.id, key));
  assert.equal(first.status, 'diagnose', JSON.stringify(first));
  const repair = requestRepair(s, first.repairToken, 'Address issue QA-1');
  await delay(100);
  await assert.rejects(requestRepair(s, first.repairToken, 'Duplicate'), /current serial/);
  const result = await drive(repair);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  const reviews = readAssignments(s).filter(task => task.role === 'reviewer');
  assert.deepEqual(reviews.map(a => a.round), [1, 2]);
  assert.notEqual(reviews[0].candidateId, reviews[1].candidateId);
  assert.notEqual(reviews[0].documents?.evidence, reviews[1].documents?.evidence);
  assert.equal(reviews[0].provider?.instance, reviews[1].provider?.instance);
  assert.deepEqual(deliveryStatus(s, approvedPlan(s)).unresolved, []);
});

test('real Core: declining the local batch neither starts review nor grants a repair', live, async t => {
  if (!available(t)) return;
  const { s, launch, plan, write } = fixture(t);
  plan.localApproval = 'candidate';
  write('plan.json', JSON.stringify(plan));
  const { start, key, request, checks, drive } = await launch();
  start();
  const result = await drive(waitForSerial(s, request.id, key), 'revise');
  assert.equal(result.status, 'paused', JSON.stringify(result));
  assert.equal(result.repairToken, undefined);
  assert.equal(checks.length, 1);
  assert.deepEqual(readAssignments(s).map(a => a.role), ['builder']);
  assert.equal(deliveryStatus(s, approvedPlan(s)).ready, false);
});

test('real Core: a replacement writer cannot start the old continuation', live, async t => {
  if (!available(t)) return;
  const { s, launch } = fixture(t);
  const { start, lease, hc, view, request } = await launch();
  await releaseSessionWriter(s, lease.id, hc);
  await claimSessionWriter(s, hc);
  assert.throws(start, /writer changed/);
  await assert.rejects(view.prepare(request.id), /outstanding/);
  assert.deepEqual(readAssignments(s), []);
});

test('real Core: unclaimed, forged or stale repair requests cannot send', live, async t => {
  if (!available(t)) return;
  const { s, write, project, launch } = fixture(t);
  const { start, key, request, view, drive } = await launch();
  start();
  const first = await drive(waitForSerial(s, request.id, key));
  const slot = JSON.parse(readFileSync(join(s.dir, 'control/serial.json'), 'utf8'));
  const submit = (digest: string, until: number) => write('control/serial.json', JSON.stringify({ ...slot,
    nextKey: key.publicKey, signature: 'a'.repeat(86),
    id: randomUUID(), status: 'waiting', repair: { digest, note: 'Do not send', until } }));
  assert.ok(first.repairToken);
  assert.ok(!JSON.stringify(slot).includes(first.repairToken));
  submit(slot.result.repairDigest, Date.now() + 10000);
  await view.poll();
  submit(slot.result.repairDigest, Date.now() - 100);
  await view.poll();
  submit('f'.repeat(64), Date.now() + 10000);
  await view.poll();
  assert.equal(readAssignments(s).length, 1);
  write('control/serial.json', JSON.stringify(slot));
  const original = requestRepair(s, first.repairToken, 'Original note');
  const queued = () => JSON.parse(readFileSync(join(s.dir, 'control/serial.json'), 'utf8'));
  for (let i = 0; i < 100 && queued().status !== 'waiting'; i++) await delay(20);
  const valid = queued();
  assert.equal(valid.status, 'waiting');
  write('control/serial.json', JSON.stringify({ ...valid, repair: { ...valid.repair, note: 'Changed after signing' } }));
  await view.poll();
  assert.equal(queued().status, 'waiting');
  writeFileSync(join(project, 'sample.test.cjs'), 'changed');
  write('control/serial.json', JSON.stringify(valid));
  await view.poll();
  assert.match(JSON.stringify(await original), /Stale repair/);
  assert.equal(readAssignments(s).length, 1);
  assert.equal(deliveryStatus(s, approvedPlan(s)).ready, false);
});

test('real Core: skipping preflight cannot send work into an unverifiable workspace', live, async t => {
  if (!available(t)) return;
  const { s, launch } = fixture(t);
  await assert.rejects(launch(false), /Git worktree/);
  assert.deepEqual(readAssignments(s), []);
});

test('real Core: worktree eligibility is rechecked after the approval panel', live, async t => {
  if (!available(t)) return;
  const { s, project, launch } = fixture(t);
  const { start, key, request } = await launch();
  writeFileSync(join(project, '.env'), 'fixture');
  start();
  assert.match(JSON.stringify(await waitForSerial(s, request.id, key)), /Unsafe or unsupported/);
  assert.deepEqual(readAssignments(s), []);
});
