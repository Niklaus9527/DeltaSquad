import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { writeGlobalConfig } from '../src/config.js';
import { HcClient } from '../src/adapters/host/herdr/client.js';
import { execSafe, resolveExecutable } from '../src/shared/process.js';
import { newRuntime, roleLabels } from '../src/session/runtime.js';
import { writerIdentity } from '../src/session/binding.js';
import { approvedPlan, confirmApproval, parsePlan, pendingApproval, planSummary, planTemplate, requestApproval, setApprovalWait } from '../src/control/approvals.js';
import { deliveryStatus, readAssignments } from '../src/control/evidence.js';
import { serviceChecks } from '../src/control/verification.js';
import { initSession, claimSessionWriter, reconcileRole, stopManagedRoles, isSessionWriter, releaseSessionWriter } from '../src/session.js';
import { repairKey } from '../src/control/repair-key.js';
import { advisorActions } from '../src/control/advisor.js';
import { approvalListener, localStatus, manualDecision, reopenDecision, requestGate, resumeGate, waitOnDecision } from '../src/control/commands.js';
import { advisorChannel, sendAdvisorAction } from '../src/control/advisor-channel.js';
import { localBatchConsent } from '../src/control/local-checks.js';
import { reviewRecheck, serialTools, serialView, requestRepair, waitForSerial } from '../src/serial.js';

function fixture(t: TestContext, advisor = 'codex') {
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
  writeGlobalConfig({ version: 1, roles: { advisor: { ...role, cli: advisor }, builder: role, reviewer: role } });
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
    if (fs.existsSync(path.join(dir, 'block'))) {
      console.log('DSQ_RESULT ' + JSON.stringify({role, slot, assignment_id, status:'blocked', summary:'Contract conflict'}));
      return;
    }
    const finding = fs.existsSync(path.join(dir, 'finding'));
    const ok = finding || body.includes('Remove deliberate failure') || fs.readFileSync(path.join(dir,'02-design.md'),'utf8').includes('Resolve the contract conflict');
    fs.writeFileSync(path.join(process.env.DELTASQUAD_PROJECT_DIR, 'sample.test.cjs'), "require('node:test')('example', () => {" + (ok ? '' : "throw Error('fixture')") + "})" + (body.includes('Address issue') ? '; // fixed' : ''));
  } else {
    const findings = fs.existsSync(path.join(dir, 'finding')) ? [{id:'QA-1',category:'test',severity:'Major',
      status: round === 2 && body.includes('QA-1') ? 'resolved' : 'open',summary:'Review the assertion'}] : [];
    if (round === 1 && fs.existsSync(path.join(dir, 'minor'))) {
      findings.push({id:'N',category:'layout',severity:'Minor',status:'open',summary:'Narrow screens wrap'});
    }
    fs.writeFileSync(path.join(dir, report), 'DSQ_REVIEW ' + JSON.stringify({assignment_id, candidateId, slot, lens, round, findings}) + '\\n');
  }
  console.log('DSQ_RESULT ' + JSON.stringify({role, slot, assignment_id, status: 'completed'}));
});`, { mode: 0o700 });
  if (advisor !== role.cli) writeFileSync(join(bin, advisor), `#!${process.execPath}
if (process.argv.includes('--help')) console.log('  --settings JSON or file path');
else setInterval(() => {}, 1000);`, { mode: 0o700 });
  const open = async (git = true) => {
    if (git) assert.equal((await execSafe('git', ['init', '--quiet'], { cwd: project, env })).ok, true);
    started = true;
    const options = { env, viewerArgv: () => [], dsqCommand: 'dsq' };
    await reconcileRole(s, 'advisor', 1, options, hc);
    const lease = await claimSessionWriter(s, hc);
    const owns = () => isSessionWriter(s.dir, lease.id);
    const makeView = () => serialView(s, options, hc, controller.signal, owns);
    const view = makeView();
    const consent = localBatchConsent();
    const actions = (owner = view) => advisorActions(s, options, hc, controller.signal, owns, owner.files);
    const channel = advisorChannel(s, owns, actions());
    return { view, consent, channel, owns, lease, actions, makeView, signal: controller.signal };
  };
  const launch = async (git = true) => {
    const { view, consent, channel, owns, lease } = await open(git);
    const request = requestApproval(s, 'lightweight', undefined, Date.now() + 30000, key.publicKey);
    const grant = request.automaticLocal ? consent.preview(s, plan, request.id) : undefined;
    const { start } = await view.prepare(request.id);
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
      return result as { status: string; repairToken: string; deliveryMarker?: string };
    };
    return { view, start, key, owns, consent, signal: controller.signal, request, checks, drive, lease, hc };
  };
  return { s, key, write, plan, env, project, executable, launch, open };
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

test('a repeated request during a visible decision joins the same card without a second prompt', async t => {
  const { s } = fixture(t);
  const until = Date.now() + 30_000;
  const first = requestGate(s, 1, until);
  const poll = approvalListener(s, () => true);
  const prompts: string[] = [];
  await poll(async panel => {
    prompts.push(panel.summary);
    assert.equal(requestGate(s, 1, until + 5000).id, first.id);
    await poll(async () => assert.fail('duplicated the active prompt'));
    return 'cancel';
  });
  assert.equal(prompts.length, 1);
  assert.equal(pendingApproval(s)?.id, first.id);
  assert.equal(pendingApproval(s)?.until, undefined);
  await poll(async () => assert.fail('reopened a dismissed prompt'));
  assert.throws(() => requestGate(s, 1, until), /wait for the user/i);
  assert.equal(resumeGate(s, first.id, until)?.id, first.id);
});

test('#24: reconnect explicitly reopens only the original, still-valid ordinary decision', async t => {
  const { s, write } = fixture(t);
  const expired = () => requestApproval(s, 1, undefined, Date.now() - 1);
  const original = expired();
  assert.equal(await reopenDecision(s, original.id, () => false), undefined);
  write('01-requirements.md', 'New goal');
  assert.equal(await reopenDecision(s, original.id, () => true), undefined);
  const current = expired();
  assert.equal(await reopenDecision(s, original.id, () => true), undefined);
  assert.equal((await reopenDecision(s, current.id, () => true))?.id, current.id);
  assert.equal(await reopenDecision(s, current.id, () => true), undefined);
  const wait = pendingApproval(s)!;
  assert.ok(wait.until! > Date.now());
  assert.equal(wait.start, undefined);
  assert.equal(localStatus(s).approvals.gate1, false);
  assert.equal(existsSync(join(s.dir, 'control/serial.json')), false);
});

test('joining a Gate wait respects the original deadline and leaves the start key alone', async t => {
  const { s, key } = fixture(t);
  const request = requestApproval(s, 'lightweight', undefined, Date.now() + 100, key.publicKey);
  const joined = await waitOnDecision(s, request, Date.now() + 300000, 'dsq', AbortSignal.timeout(5000));
  assert.equal(joined.status, 'timeout');
  assert.equal(pendingApproval(s)?.start, key.publicKey);
});

test('joining a serial wait never renews its deadline while validating inputs', t => {
  const { s, key } = fixture(t);
  const until = Date.now() + 1000;
  const original = requestGate(s, 'lightweight', until, key.publicKey);
  const clock = t.mock.method(Date, 'now', () => until);
  clock.mock.mockImplementationOnce(() => until - 1);
  assert.equal(resumeGate(s, original.id, until + 30_000)?.id, original.id);
  assert.equal(pendingApproval(s)?.until, until);
  assert.equal(pendingApproval(s)?.start, key.publicKey);
});

test('expired and dismissed starts require a fresh decision without repeating Gate 1', async t => {
  const { s, key, write } = fixture(t);
  write('runtime.json', JSON.stringify(newRuntime(s, { id: 'core', pid: process.pid })));
  const first = requestApproval(s, 1, undefined, Date.now() - 1);
  const until = Date.now() + 30000;
  assert.equal(resumeGate(s, first.id, until)?.id, first.id);
  confirmApproval(s, first.id);
  const expired = requestGate(s, 2, Date.now() - 1, key.publicKey);
  const result = await waitOnDecision(s, expired, until, 'dsq');
  assert.equal(result.status, 'timeout');
  assert.equal(result.fallback, undefined);
  assert.match(result.next!, /wait for the user/i);
  assert.match(localStatus(s).next, /Human: .*fresh start/);
  assert.equal(localStatus(s).expiredStart, true);
  assert.equal(pendingApproval(s)?.id, expired.id);
  assert.equal(localStatus(s).approvals.gate2, false);
  await approvalListener(s, () => true)(async () => assert.fail('reopened an expired start'));
  assert.equal(manualDecision(s, localStatus(s), 'dsq'), undefined);
  assert.equal(await reopenDecision(s, expired.id, () => true), undefined);
  assert.throws(() => resumeGate(s, expired.id, until), /expired/);
  assert.throws(() => requestGate(s, 2, until), /expired/);

  for (let i = 0; i < 4; i++) {
    assert.throws(() => requestGate(s, 2, until, repairKey(s).publicKey), /wait for the user/i);
    assert.equal(pendingApproval(s)?.id, expired.id);
  }
  const nextKey = repairKey(s).publicKey;
  assert.throws(() => resumeGate(s, randomUUID(), until, nextKey), /expired request ID/);
  const fresh = resumeGate(s, expired.id, until, nextKey)!;
  assert.throws(() => resumeGate(s, expired.id, until, nextKey), /expired request ID/);
  assert.throws(() => resumeGate(s, fresh.id, until, nextKey), /expired request ID/);
  assert.notEqual(fresh.id, expired.id);
  assert.equal(resumeGate(s, fresh.id, until + 30000)?.id, fresh.id);
  assert.equal(pendingApproval(s)?.until, until);
  setApprovalWait(s, fresh.id);
  assert.equal(pendingApproval(s)?.start, undefined);
  assert.throws(() => resumeGate(s, fresh.id, until), /expired/);
  assert.equal((await waitOnDecision(s, fresh, until, 'dsq')).fallback, undefined);
  confirmApproval(s, fresh.id);
  assert.match(localStatus(s).next, /approved but not started/);
  assert.equal(localStatus(s).approvals.decisions?.gate1, first.id);
  assert.deepEqual(readAssignments(s), []);
  assert.equal(existsSync(join(s.dir, 'control/serial.json')), false);
});

test('an expired start cannot renew edited inputs or an ordinary decision', t => {
  const { s, key, write } = fixture(t);
  const until = Date.now() + 30_000;
  const ordinary = requestGate(s, 1, Date.now() - 1);
  assert.throws(() => resumeGate(s, ordinary.id, until, key.publicKey), /expired request ID/);
  confirmApproval(s, ordinary.id);
  const expired = requestGate(s, 2, Date.now() - 1, key.publicKey);
  write('02-design.md', 'A different contract');
  assert.throws(() => resumeGate(s, expired.id, until, key.publicKey), /changed|stale/i);
  assert.equal(pendingApproval(s)?.id, expired.id);
  assert.notEqual(requestGate(s, 2, until, key.publicKey).id, expired.id);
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

// Simulate only the test terminal. Exercise the actual listener and consent checks.
function interactiveTerminal(t: TestContext) {
  delete process.env.DELTASQUAD_ROLE;
  delete process.env.DELTASQUAD_SESSION_DIR;
  for (const io of [process.stdin, process.stdout]) {
    const prior = Object.getOwnPropertyDescriptor(io, 'isTTY');
    Object.defineProperty(io, 'isTTY', { value: true, configurable: true });
    t.after(() => { if (prior) Object.defineProperty(io, 'isTTY', prior); else Reflect.deleteProperty(io, 'isTTY'); });
  }
}

async function blockedRun(t: TestContext) {
  const { s, write, launch } = fixture(t);
  write('block', 'blocked');
  const { start, key, request, drive, view, owns, consent, hc } = await launch();
  start();
  assert.equal((await drive(waitForSerial(s, request.id, key))).status, 'paused');
  const [blocked] = readAssignments(s);
  assert.equal(blocked.state, 'blocked');
  write('02-design.md', 'Resolve the contract conflict.');
  rmSync(join(s.dir, 'block'));
  interactiveTerminal(t);
  const gate = approvalListener(s, owns, view.prepare, consent);
  return { s, write, key, blocked, drive, gate, owns, hc };
}

test('real Core: a rejected completion drained during stop prevents replacement', live, async t => {
  if (!available(t)) return;
  const { s, write, key, blocked, drive, gate, hc } = await blockedRun(t);
  const kill = hc.killAndRemove.bind(hc);
  hc.killAndRemove = async address => {
    await kill(address);
    if (address !== blocked.provider!.address) return;
    await delay(350); // The Advisor must stay joined during a slow worker stop.
    write('handoffs/dispatch-' + blocked.id + '.md', 'changed input');
    write('handoffs/result-' + blocked.id + '.json', JSON.stringify({
      assignment_id: blocked.id, role: 'builder', slot: 1, status: 'completed',
    }));
  };
  const next = requestGate(s, 'lightweight', Date.now() + 30_000, key.publicKey);
  await gate(async () => 'accept');
  const result = await drive(waitForSerial(s, next.id, key));
  assert.equal(result.status, 'paused');
  assert.match(JSON.stringify(result), /result changed during release/);
  assert.deepEqual(readAssignments(s).map(task => [task.state, task.inputsRejected]), [['interrupted', true]]);
});

test('real Core: replace only a blocked Builder after accepting the revised serial plan', live, async t => {
  if (!available(t)) return;
  const { s, write, key, blocked, drive, gate, owns } = await blockedRun(t);
  const runtime = () => JSON.parse(readFileSync(join(s.dir, 'runtime.json'), 'utf8'));
  const advisor = () => runtime().providers['advisor/1'].instance;
  const original = advisor();
  for (const choice of ['revise', 'takeover', 'accept'] as const) {
    if (choice === 'accept') {
      // A separate terminal can approve the plan, but cannot start or release a worker.
      const offline = requestGate(s, 'lightweight', Date.now() - 1, key.publicKey);
      confirmApproval(s, offline.id);
      assert.deepEqual(readAssignments(s), [blocked]);
    }
    const next = requestGate(s, 'lightweight', Date.now() + 30_000, key.publicKey);
    let shown = '';
    await gate(async panel => {
      shown = panel.summary;
      if (choice !== 'takeover') return choice;
      const inputs = { [blocked.provider!.instance]: { view: randomUUID(), assignment: blocked.id, pid: process.pid } };
      write('runtime.json', JSON.stringify({ ...runtime(), workerInputs: inputs }));
      return 'accept';
    });
    assert.ok(shown.includes(blocked.id), shown);
    if (choice !== 'accept') {
      assert.equal((await waitOnDecision(s, next, undefined, 'dsq')).status, choice === 'revise' ? 'revise' : 'unavailable');
      if (choice === 'takeover') write('runtime.json', JSON.stringify({ ...runtime(), workerInputs: {} }));
      assert.equal(pendingApproval(s), undefined);
      assert.deepEqual(readAssignments(s), [blocked]);
      continue;
    }
    const result = await drive(waitForSerial(s, next.id, key));
    assert.equal(result.status, 'ready', JSON.stringify(result));
  }
  const [old, builder, reviewer] = readAssignments(s);
  assert.equal(old.state, 'interrupted');
  assert.notEqual(old.provider!.instance, builder.provider!.instance);
  assert.equal(builder.state, 'completed');
  assert.equal(reviewer.state, 'completed');
  assert.equal(advisor(), original);
  assert.equal(owns(), true);
  assert.equal(localStatus(s).approvals.gate3, false);
});

for (const cli of ['agy', 'claude', 'copilot']) {
  test(`real Core: ${cli} file Advisor starts, diagnoses and repairs in the approving view`, live, async t => {
    if (!available(t)) return;
    const { s, plan, write, open } = fixture(t, cli);
    plan.localApproval = 'gate';
    write('plan.json', JSON.stringify(plan));
    const finding = cli === 'agy';
    if (finding) write('finding', 'major');
    const { view, channel, actions, makeView, consent, owns, signal } = await open();
    interactiveTerminal(t);
    const gate = approvalListener(s, owns, view.prepare, consent);
    const prompts: string[] = [];
    async function send(input: Record<string, unknown>, choice: 'accept' | 'revise' = 'accept') {
      let settled = false;
      const reply = sendAdvisorAction(s, input);
      void reply.then(() => { settled = true; }, () => { settled = true; });
      const end = Date.now() + 30000;
      while (!settled && Date.now() < end) {
        channel.poll();
        await gate(async panel => { prompts.push(panel.summary); return choice; });
        // Native repairs start in this view without a second polling queue.
        await serviceChecks(s, async () => assert.fail('Unexpected prompt'), signal, owns, serialTools, consent);
        await delay(50);
      }
      assert.ok(settled, JSON.stringify(readAssignments(s)));
      const result = await reply;
      assert.doesNotMatch(JSON.stringify(result), /repairToken|repairDigest/);
      return result as { id: string; approved: boolean; execution?: { status: string; repairId: string }; status: string;
        deliveryMarker?: string; delivery?: { deliveryMarker?: string } };
    }
    const start = { action: 'gate', gate: cli === 'copilot' ? 2 : 'lightweight', start: true };
    for (const extra of [{ gate: 1 }, { gate: 3 }, { request: randomUUID() }, { start: false }]) {
      await assert.rejects(actions()({ ...start, ...extra }), /fresh serial/);
    }
    await assert.rejects(actions()({ action: 'gate', gate: 'lightweight', publicKey: 'x'.repeat(59) }), /Unexpected/);
    await assert.rejects(actions()({ action: 'signed-repair' }), /repairId/);
    assert.equal(pendingApproval(s), undefined);
    if (start.gate === 2) {
      const requirements = await send({ action: 'gate', gate: 1 });
      assert.equal(requirements.approved, true);
      assert.deepEqual(readAssignments(s), []);
      prompts.length = 0;
    }
    if (cli === 'claude') {
      const refused = await send(start, 'revise');
      assert.equal(refused.approved, false);
      assert.equal(refused.execution, undefined);
      assert.deepEqual(readAssignments(s), []);
      prompts.length = 0;
    }
    const prior = requestGate(s, start.gate === 2 ? 2 : 'lightweight', Date.now() - 1, view.files.start);
    await assert.rejects(actions()(start), /wait for the user/i);
    const first = await send({ action: 'gate', request: prior.id, start: true });
    assert.notEqual(first.id, prior.id);
    assert.equal(first.approved, true, JSON.stringify(first));
    assert.equal(first.execution?.status, 'diagnose', JSON.stringify(first));
    assert.equal(first.execution?.repairId, first.id);
    const repair = { action: 'repair', repairId: first.id, note: finding ? 'Address issue QA-1' : 'Remove deliberate failure' };
    await assert.rejects(actions(makeView())(repair), /No current serial repair/);
    await assert.rejects(send({ ...repair, repairId: randomUUID() }), /No current serial repair/);
    await assert.rejects(send({ ...repair, argv: ['other'] }), /Unexpected/);
    if (finding) {
      const path = join(s.workspace, plan.files[0]);
      const before = readFileSync(path);
      writeFileSync(path, '// unrelated candidate');
      await assert.rejects(send(repair), /repair|stale|candidate/i);
      writeFileSync(path, before);
    }
    const last = await send(repair);
    assert.equal(last.status, 'ready', JSON.stringify(last));
    assert.ok(last.deliveryMarker);
    assert.equal((await send({ action: 'status' })).delivery?.deliveryMarker, last.deliveryMarker);
    assert.equal(localStatus(s).delivery?.deliveryMarker, last.deliveryMarker);
    await assert.rejects(send(repair), /No current serial repair/);
    assert.deepEqual(readAssignments(s).map(a => a.role), ['builder', ...(finding ? ['reviewer'] : []), 'builder', 'reviewer']);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Accept to start/);
    assert.equal(deliveryStatus(s, approvedPlan(s)).ready, true);
    await assert.rejects(send({ action: 'gate', gate: 3 }), /03-review\.md/);
    assert.equal(pendingApproval(s), undefined);
    assert.equal(prompts.length, 1);
    await send({ action: 'draft', file: '03-review.md', text: 'Fixture passed. Mock worker only.\n' + last.deliveryMarker });
    const returned = await send({ action: 'gate', gate: 3 }, 'revise');
    assert.equal(returned.approved, false);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /DSQ local user \(no sandbox\)/);
    assert.match(prompts[1], /Test cases · 1 passed, 0 failed, 0 skipped/);
    assert.match(prompts[1], /Check evidence bound · 1\/1 reviews/);
    assert.doesNotMatch(prompts[1], /dsq-delivery|Accept to start/);
    assert.equal(approvedPlan(s).accepted, undefined);
  });
}

test('real Core: replacing the file Advisor view before approval requires a fresh start', live, async t => {
  if (!available(t)) return;
  const { open, s } = fixture(t, 'agy');
  const { view, makeView } = await open();
  const pending = requestApproval(s, 'lightweight', undefined, Date.now() + 30000, view.files.start);
  await assert.rejects(makeView().prepare(pending.id), /view changed/);
  assert.deepEqual(readAssignments(s), []);
});

test('real Core: a coordinate client cannot switch to native file custody', live, async t => {
  if (!available(t)) return;
  const { open, s } = fixture(t);
  const { actions } = await open();
  await assert.rejects(actions()({ action: 'gate', gate: 'lightweight', start: true }), /Unexpected/);
  assert.equal(pendingApproval(s), undefined);
});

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

test('a serial client keeps its original response across the 30 minute boundary', async t => {
  const { s, write } = fixture(t);
  const runtime = newRuntime(s, { id: 'core', pid: process.pid });
  runtime.writer = { id: randomUUID(), pid: process.pid, createdAt: Date.now(), generation: 1 };
  write('runtime.json', JSON.stringify(runtime));
  const id = randomUUID(), run = { id, approval: id, writer: writerIdentity(runtime) };
  mkdirSync(join(s.dir, 'control'), { recursive: true });
  write('control/serial.json', JSON.stringify({ ...run, status: 'running' }));
  const now = Date.now();
  let polls = 0;
  t.mock.method(Date, 'now', () => now + polls * 1_800_001);
  const result = await waitForSerial(s, id, undefined, () => {
    if (++polls === 2) write('control/serial.json', JSON.stringify({ ...run, status: 'finished', result: { status: 'ready' } }));
    return polls <= 2;
  });
  assert.equal(result?.status, 'ready');
});

test('real Core serial keeps one run through late Builder and Reviewer receipts', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  write('finding', 'pass checks, request review');
  const { start, key, request, drive, hc } = await launch();
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  const read = hc.readOutput.bind(hc);
  const reads = new Map<string, number>();
  t.mock.method(hc, 'waitForOutput', async () => { offset += 100; });
  t.mock.method(hc, 'readOutput', async (address: string) => {
    const count = reads.get(address) ?? 0;
    reads.set(address, count + 1);
    // Hold each real worker's output until two observation windows have elapsed.
    const jump = [599_000, 1_000, 1_000, 1_201_000][count];
    if (!jump) return read(address);
    offset += jump;
    return '';
  });
  start();
  const result = await drive(waitForSerial(s, request.id, key));
  assert.equal(result.status, 'diagnose', JSON.stringify(result));
  assert.equal((await drive(waitForSerial(s, request.id, key))).status, 'diagnose');
  assert.deepEqual(readAssignments(s).map(row => [row.role, row.state]),
    [['builder', 'completed'], ['reviewer', 'completed']]);
  assert.equal(reads.size, 2);
  const events = readFileSync(join(s.dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.type === 'verification_started').length, 1);
  assert.equal(events.filter(event => event.type === 'dispatch_result' && event.state === 'completed').length, 2);
  assert.deepEqual(new Set(events.filter(event => event.type === 'dispatch_wait').map(event => event.role)),
    new Set(['builder', 'reviewer']));
});

test('real Core serial cannot extend a wait after the approved inputs change', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  const { start, key, request, drive, hc } = await launch();
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  t.mock.method(hc, 'readOutput', async () => {
    write('02-design.md', 'Changed during implementation');
    offset += 601_000;
    return '';
  });
  start();
  const result = await drive(waitForSerial(s, request.id, key));
  assert.equal(result.status, 'paused');
  assert.match(JSON.stringify(result), /stale/i);
  assert.deepEqual(readAssignments(s).map(row => row.role), ['builder']);
  assert.ok(!existsSync(join(s.dir, 'control/verification.json')));
});

test('real Core serial retries a failed final publication without sending work again', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  const { start, view } = await launch();
  write('02-design.md', 'Changed before first dispatch');
  const dir = join(s.dir, 'control');
  const slot = () => JSON.parse(readFileSync(join(dir, 'serial.json'), 'utf8'));
  start();
  // The synchronous stale-input rejection will be published on the next microtask.
  chmodSync(dir, 0o500);
  try {
    await delay(25);
    if (process.getuid?.() !== 0) assert.equal(slot().status, 'running');
  } finally { chmodSync(dir, 0o700); }
  await view.poll();
  assert.match(slot().result.error, /stale/i);
  assert.deepEqual(readAssignments(s), []);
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
  assert.ok(result.deliveryMarker);
  assert.equal(result.deliveryMarker, localStatus(s).delivery?.deliveryMarker);
  assert.deepEqual(checks, []);
  assert.deepEqual(readAssignments(s).map(row => row.role), ['builder', 'builder', 'reviewer']);
  assert.equal(approvedPlan(s).accepted, undefined);
});

test('serial recheck names the prior sources of findings omitted by the latest review', () => {
  const minor = { id: 'N', severity: 'Minor', status: 'open', category: 'layout', summary: 'Narrow screen' } as const;
  const major = { ...minor, id: 'M', severity: 'Major' } as const;
  const resolved = { ...minor, id: 'P' };
  const reports = [1, 2, 3].map(round => ({
    round, assignmentId: randomUUID(), candidateId: 'candidate-' + round, slot: 1, lens: 'behavior',
    report: 'reports/round-' + round + '-r1.md', original: 'evidence/' + round + '.md',
    digest: String(round).repeat(64), evidence: undefined, integrity: 'verified', status: round === 3 ? 'verified' : 'stale',
    findings: round === 1 ? [minor, resolved] : round === 2 ? [major] : [{ ...resolved, status: 'resolved' as const }],
  }));
  const [line] = reviewRecheck({ reports, unresolved: [major] });
  const data = JSON.parse(line.slice('Recheck prior findings: '.length));
  assert.deepEqual(data.ids, ['M', 'N']);
  assert.equal(data.report, reports[2].original);
  for (const [id, source] of [['N', reports[0]], ['M', reports[1]]] as const) {
    assert.ok(line.includes(source.original), 'Missing original evidence for ' + id);
    assert.ok(line.includes(source.report), 'Missing source report for ' + id);
  }
});

test('real Core: one finding triggers one repair and a new evidence-bound review', live, async t => {
  if (!available(t)) return;
  const { s, write, launch } = fixture(t);
  write('finding', 'major');
  write('minor', 'recheck');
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
  const followup = readFileSync(join(s.dir, 'handoffs/dispatch-' + reviews[1].id + '.md'), 'utf8');
  assert.match(followup, /Recheck prior findings: .*"ids":\["QA-1","N"\]/);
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

test('an older finished run cannot hide an approved but unstarted replacement plan', t => {
  const { s, key, write } = fixture(t);
  write('runtime.json', JSON.stringify(newRuntime(s, { id: 'core', pid: process.pid })));
  const old = requestGate(s, 'lightweight', Date.now() + 30000, key.publicKey);
  confirmApproval(s, old.id);
  const slot = { id: old.id, writer: 'old', approval: old.id, status: 'finished', result: { status: 'paused' } };
  write('control/serial.json', JSON.stringify(slot));
  write('02-design.md', 'Updated plan with the same scope');
  const current = requestGate(s, 'lightweight', Date.now() + 30000, repairKey(s).publicKey);
  confirmApproval(s, current.id);
  assert.match(localStatus(s).next, /approved but not started/);
  const retry = () => requestGate(s, 'lightweight', Date.now() + 30000, repairKey(s).publicKey);
  for (const bad of [{ ...slot, status: 'running' }, { ...slot, approval: current.id }, {}]) {
    write('control/serial.json', JSON.stringify(bad));
    assert.match(localStatus(s).next, /verify original/);
    assert.throws(retry);
  }
  write('control/serial.json', JSON.stringify(slot));
  assert.notEqual(retry().id, current.id);
  assert.deepEqual(readAssignments(s), []);
});

test('damaged assignment history takes priority over requesting a plan', t => {
  const { s, write } = fixture(t);
  const runtime = newRuntime(s, { id: 'core', pid: process.pid });
  requestApproval(s, 1);
  const id = randomUUID(), task = { id, state: 'intent', slot: 1, role: 'builder' };
  for (const assignments of [null, [], { broken: null }, { broken: { state: 'intent' } }, { broken: { state: 'completed' } },
    { [id]: { ...task, state: 'other' } }, { [randomUUID()]: task }, { [id]: { ...task, slot: 0 } }, { [id]: { ...task, role: 'advisor' } }]) {
    write('runtime.json', JSON.stringify({ ...runtime, assignments }));
    const status = localStatus(s);
    assert.match(status.next, /verify.*runtime/i);
    assert.equal(manualDecision(s, status, 'dsq'), undefined);
  }
});

test('explicit work surfaces the blocked slot regardless of assignment order', t => {
  const { s, write, plan } = fixture(t);
  write('plan.json', JSON.stringify({ ...plan, execution: undefined, files: ['a.ts', 'b.ts'] }));
  for (const number of [1, 2] as const) confirmApproval(s, requestApproval(s, number).id);
  const runtime = newRuntime(s, { id: 'core', pid: process.pid });
  for (const [slot, state] of [[1, 'intent'], [2, 'blocked']] as const) {
    const id = randomUUID();
    runtime.assignments[id] = { id, state, slot, role: 'builder', scope: [slot === 1 ? 'a.ts' : 'b.ts'],
      approvalId: approvedPlan(s).id, digest: 'fixture', owner: process.pid };
  }
  for (const assignments of [runtime.assignments, Object.fromEntries(Object.entries(runtime.assignments).reverse())]) {
    write('runtime.json', JSON.stringify({ ...runtime, assignments }));
    assert.match(localStatus(s).next, /resolve builder\/2/);
  }
  const provider = { address: 't1', instance: randomUUID(), cli: 'codex', model: 'fixture', cwd: s.workspace, phase: 'running' as const };
  Object.values(runtime.assignments)[0].provider = provider;
  runtime.providers['builder/1'] = { ...provider, instance: randomUUID() };
  write('runtime.json', JSON.stringify(runtime));
  assert.match(localStatus(s).next, /verify original/);
});

test('live worker observations correct serial advice without changing the original task', async t => {
  const { s, key, write, env } = fixture(t);
  const request = requestGate(s, 'lightweight', Date.now() + 30000, key.publicKey);
  confirmApproval(s, request.id);
  const id = randomUUID(), core = { id: 'core', pid: process.pid }, runtime = newRuntime(s, core);
  const provider = runtime.providers['builder/1'] = { address: 't1', instance: randomUUID(), cli: 'codex',
    model: 'fixture', cwd: s.workspace, phase: 'running' };
  runtime.assignments[id] = { id, owner: process.pid, state: 'intent', role: 'builder', slot: 1,
    provider, approvalId: request.id, scope: [], digest: 'fixture' };
  runtime.writer = { id: randomUUID(), pid: process.pid, createdAt: Date.now(), generation: 1 };
  write('runtime.json', JSON.stringify(runtime));
  write('control/serial.json', JSON.stringify({ id: request.id, writer: writerIdentity(runtime), approval: request.id, status: 'running' }));
  const hc = new HcClient(env);
  const action = advisorActions(s, { env, dsqCommand: 'dsq', viewerArgv: () => [] }, hc, new AbortController().signal, () => true);
  const terminal = { address: 't1', state: 'running', cwd: s.workspace, labels: roleLabels(s, runtime, 'builder/1', provider) };
  hc.coreIdentity = async () => core;
  const trust = { 'startup/trust': { kind: 'permission', state: 'blocked', text: 'private-prompt-body' } };
  for (const [change, expected] of [
    [{}, /Automatic execution/], [{ labels: {} }, /verify original/], [{ state: 'finished' }, /receipt/],
    [{ records: trust }, /folder trust/i], [{ status: 'idle' }, /Automatic execution/],
    [{ status: 'blocked' }, /resolve builder.1 blocker/], [{ status: 'error' }, /resolve builder.1 CLI error/],
  ] as const) {
    hc.getTerminal = async () => ({ ...terminal, ...change });
    const result = await action({ action: 'status' }) as ReturnType<typeof localStatus>;
    assert.match(result.next, expected);
    assert.equal(result.continuity.next, result.next);
    assert.doesNotMatch(JSON.stringify(result), /private-prompt-body/);
  }
  assert.match(localStatus(s).next, /Automatic execution/);
  assert.equal(readFileSync(join(s.dir, 'runtime.json'), 'utf8'), JSON.stringify(runtime));
  const paused = { id: request.id, writer: writerIdentity(runtime), approval: request.id, status: 'finished' };
  runtime.assignments[id].state = 'dispatch_unknown';
  write('runtime.json', JSON.stringify(runtime));
  for (const hint of ['cliBlocked', 'cliError']) {
    write('control/serial.json', JSON.stringify({ ...paused, result: { assignment: id, [hint]: true } }));
    assert.match(localStatus(s).next, /resolve/);
    for (const status of ['working', 'idle']) {
      hc.getTerminal = async () => ({ ...terminal, status });
      const recovered = await action({ action: 'status' }) as ReturnType<typeof localStatus>;
      assert.ok(recovered.next.includes('collect ' + id));
    }
  }
  hc.getTerminal = async () => {
    runtime.providers['builder/1'] = { ...provider, instance: randomUUID() };
    write('runtime.json', JSON.stringify(runtime));
    return { ...terminal, records: trust };
  };
  const changed = await action({ action: 'status' }) as ReturnType<typeof localStatus>;
  assert.match(changed.next, /verify original/);
  assert.doesNotMatch(JSON.stringify(changed), /folder trust|"folderTrust":true/i);
  assert.match(localStatus(s).next, /verify original/);
});

test('serial status matches the original writer without trusting or exposing the response', t => {
  const { s, key, write } = fixture(t);
  const request = requestApproval(s, 'lightweight', undefined, Date.now() + 30000, key.publicKey);
  confirmApproval(s, request.id);
  const id = randomUUID();
  const runtime = newRuntime(s, { id: 'core', pid: process.pid });
  const provider = runtime.providers['builder/1'] = { address: 't1', instance: randomUUID(), cli: 'codex',
    model: 'fixture', cwd: s.workspace, phase: 'running' };
  runtime.assignments[id] = { id, owner: process.pid, state: 'intent', role: 'builder', slot: 1,
    provider, approvalId: request.id, scope: [], digest: 'fixture', error: 'need access' };
  runtime.writer = { id: randomUUID(), pid: process.pid, createdAt: Date.now(), generation: 1 };
  const writer = writerIdentity(runtime);
  write('runtime.json', JSON.stringify(runtime));
  const slot = { id: request.id, writer, approval: request.id, status: 'running', signature: 'never-publish-this' };
  for (const [change, expected] of [
    [{}, /Automatic execution.*builder/], [{ writer: 'replacement' }, /verify original/],
    [{ approval: randomUUID() }, /verify original/],
    [{ status: 'finished', result: { assignment: id, cliBlocked: true } }, /resolve builder/],
    [{ status: 'finished', result: { assignment: id } }, /collect/],
  ] as const) {
    const body = JSON.stringify({ ...slot, ...change });
    write('control/serial.json', body);
    const status = localStatus(s);
    assert.match(status.next, expected);
    if (status.next.includes('resolve builder')) assert.ok(status.next.includes(id));
    assert.doesNotMatch(JSON.stringify(status.delivery), /Recover outstanding/);
    assert.equal(status.continuity.next, status.next);
    assert.ok(!JSON.stringify(status).includes(slot.signature));
    assert.equal(readFileSync(join(s.dir, 'control/serial.json'), 'utf8'), body);
    assert.equal(readFileSync(join(s.dir, 'runtime.json'), 'utf8'), JSON.stringify(runtime));
  }
  write('control/serial.json', JSON.stringify(slot));
  write('02-design.md', 'Changed after send');
  assert.match(localStatus(s).next, /Automatic execution.*builder/);
  runtime.providers['builder/1'] = { ...provider, instance: randomUUID() };
  write('runtime.json', JSON.stringify(runtime));
  assert.match(localStatus(s).next, /verify original/);
  write('control/serial.json', 'broken');
  assert.match(localStatus(s).next, /verify original/);
});
