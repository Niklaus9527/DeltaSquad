import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFile, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteJson } from '../src/shared/files.js';
import { writeGlobalConfig } from '../src/config.js';
import { prepareDispatch, readHandoff } from '../src/dispatch.js';
import { sha256 } from '../src/shared/hash.js';
import { isUuid } from '../src/shared/validation.js';
import { resolveCommand } from '../src/shared/process.js';
import { HcClient } from '../src/adapters/host/herdr/client.js';
import { serialView } from '../src/serial.js';
import { repairKey } from '../src/control/repair-key.js';
import { newRuntime, persistRuntime } from '../src/session/runtime.js';
import { writerIdentity } from '../src/session/binding.js';
import { initSession } from '../src/session/store.js';
import { approvedPlan, confirmApproval, nodeTest, parsePlan, planTemplate, requestApproval, type Plan } from '../src/control/approvals.js';
import { captureCandidate, deliveryStatus, ensureBaseline, recordChecks, reviewBasis } from '../src/control/evidence.js';
import { testCounts } from '../src/control/executor.js';
import { captureAndVerify, checkEnvironment, hasPendingVerification, requestVerification, serviceChecks } from '../src/control/verification.js';
import { approvalListener, localStatus, waitOnDecision } from '../src/control/commands.js';
import { localBatchConsent, localTools } from '../src/control/local-checks.js';

function fixture(t: TestContext, contents = '', checks?: Plan['checks'], other?: string) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq-run-')));
  const original = process.env;
  const env: NodeJS.ProcessEnv = { PATH: original.PATH, SystemRoot: original.SystemRoot, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_STATE_HOME: path.join(home, 'state'),
    APPDATA: path.join(home, 'app'), LOCALAPPDATA: path.join(home, 'local'), GIT_CONFIG_NOSYSTEM: '1' };
  process.env = env;
  t.after(() => { process.env = original; rmSync(home, { recursive: true, force: true }); });
  const project = path.join(home, 'project');
  mkdirSync(project);
  const cmd = resolveCommand('git', ['init', '--quiet']);
  assert.equal(spawnSync(cmd.bin, cmd.args, { cwd: project, shell: false }).status, 0);
  const role = { cli: 'custom', model: 'unused' };
  writeGlobalConfig({ version: 1, roles: { advisor: role, builder: role, reviewer: role } });
  const s = initSession(project, 'example');
  const runtime = newRuntime(s, { id: 'fixture', pid: process.pid });
  runtime.writer = { id: 'view', pid: process.pid, generation: performance.timeOrigin, createdAt: Date.now() };
  persistRuntime(s, runtime);
  const write = (file: string, data: string) => writeFileSync(path.join(s.dir, file), data);
  const read = (file: string) => JSON.parse(readFileSync(path.join(s.dir, file), 'utf8'));
  const source = path.join(project, 'small.test.cjs');
  writeFileSync(source, contents);
  if (other !== undefined) writeFileSync(path.join(project, 'other.cjs'), other);
  const check = { id: 'unit', action: nodeTest.action, command: nodeTest.command };
  const plan = { ...planTemplate(s), files: [path.basename(source)], checks: checks ?? [check] };
  write('plan.json', JSON.stringify(plan));
  write('01-requirements.md', 'Test sample');
  write('02-design.md', 'Read-only test');
  confirmApproval(s, requestApproval(s, 'lightweight').id);
  const approval = approvedPlan(s);
  ensureBaseline(s, approval);
  const candidate = captureCandidate(s, approval);
  const observer = new AbortController();
  const run = (ask: Parameters<typeof serviceChecks>[1] = async () => assert.fail('Unexpected prompt')) =>
    serviceChecks(s, ask, observer.signal, () => true);
  const status = () => deliveryStatus(s, approval);
  // The child must use the same private state root and workspace as initSession.
  // In particular, Windows can inherit the host's LOCALAPPDATA at process launch.
  const command = (name: string, ...args: string[]) => ({
    args: [cli, name, '--session', s.sessionId, '--dir', s.workspace, ...args],
    options: { env, cwd: project, shell: false as const, encoding: 'utf8' as const, timeout: 5000 },
  });
  const verify = (...args: string[]) => command('verify', ...args);
  const events = () => readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8').trimEnd().split('\n')
    .map(row => JSON.parse(row)).filter(event => event.type.startsWith('verification'));
  return { s, runtime, plan, check, source, write, read, run, approval, candidate, status, observer, verify, command, events };
}

const cli = path.resolve(import.meta.dirname, '../src/cli.js');

test('only an effective plan decision suggests a fresh assignment UUID without reserving it', t => {
  const f = fixture(t);
  const wait = (id: string, code = 0) => {
    const { args, options } = f.command('request-approval', '--wait', '--json', '--request', id);
    const result = spawnSync(process.execPath, args, options);
    assert.equal(result.status, code, result.stderr);
    return JSON.parse(result.stdout).nextAssignmentId;
  };
  assert.ok(isUuid(wait(f.approval.id)));
  const first = confirmApproval(f.s, requestApproval(f.s, 1).id);
  assert.equal(wait(first.id), undefined);
  const plan = confirmApproval(f.s, requestApproval(f.s, 2).id);
  assert.ok(isUuid(wait(plan.id)));
  assert.equal(wait(f.approval.id, 1), undefined);
  assert.deepEqual(f.read('runtime.json').assignments, {});
});

const isolated = { id: 'unit', action: nodeTest.action, command: nodeTest.command };
const external = { id: 'audit', command: 'manual audit', source: 'human' as const };
for (const checks of [[local('build')], [external], [isolated, external], [isolated, { ...external, optional: true }]]) {
  test('candidate --verify rejects ' + checks.map(row => row.id).join('+') + (checks.length > 1 && 'optional' in checks[1] ? ' optional' : ''), async t => {
    const f = fixture(t, '', checks);
    writeFileSync(f.source, 'changed');
    await assert.rejects(captureAndVerify(f.s), /single isolated node-test/);
    assert.equal(f.read('evidence/index.json').candidates.length, 1);
    assert.equal(existsSync(path.join(f.s.dir, 'control/verification.json')), false);
  });
}

test('combined verification rejects scope or Git drift, outstanding work and pending decisions before capture', async t => {
  const f = fixture(t);
  const outside = path.join(f.s.workspace, 'outside.cjs');
  writeFileSync(outside, 'outside');
  await assert.rejects(captureAndVerify(f.s), /outside approved scope/);
  rmSync(outside);
  const head = path.join(f.s.workspace, '.git', 'HEAD');
  const original = readFileSync(head);
  writeFileSync(head, 'ref: refs/heads/dsq-verification-other\n');
  await assert.rejects(captureAndVerify(f.s), /Git HEAD/);
  writeFileSync(head, original);
  const task = { id: randomUUID(), state: 'intent', role: 'reviewer', slot: 1 };
  f.write('runtime.json', JSON.stringify({ ...f.runtime, assignments: { [task.id]: task } }));
  await assert.rejects(captureAndVerify(f.s), /outstanding assignment/);
  persistRuntime(f.s, f.runtime);
  requestApproval(f.s, 'lightweight');
  await assert.rejects(captureAndVerify(f.s), /existing approval/);
  assert.equal(f.read('evidence/index.json').candidates.length, 1);
  assert.equal(existsSync(path.join(f.s.dir, 'control/verification.json')), false);
});

test('combined verification rechecks approvals after enqueue without starting a check or prompting', async t => {
  const f = fixture(t);
  const queued = await requestVerification(f.s, f.candidate.id, false, true);
  requestApproval(f.s, 'lightweight');
  await f.run();
  const result = f.read('control/verification.json');
  assert.equal(result.id, queued.id);
  assert.equal(result.status, 'blocked');
  assert.match(result.details, /existing approval/);
  assert.deepEqual(f.events().map(event => event.type), ['verification_queued', 'verification']);
  assert.equal(f.events().at(-1).durationMs, undefined);
  assert.equal(f.read('evidence/index.json').results.length, 0);
});

if (process.platform === 'darwin') test('combining cannot replay an unknown run or a declined retry', async t => {
  const f = fixture(t);
  const queued = await requestVerification(f.s, f.candidate.id);
  const file = 'control/verification.json';
  f.write(file, JSON.stringify({ ...queued, status: 'running', owner: 0 }));
  const unknown = await captureAndVerify(f.s);
  assert.equal(unknown.verification.id, queued.id);
  assert.equal(unknown.verification.status, 'unknown');
  assert.equal(unknown.nextAssignmentId, undefined);
  await requestVerification(f.s, f.candidate.id, true);
  await assert.rejects(captureAndVerify(f.s), /original verification/);
  await f.run(async () => 'revise');
  const refused = await captureAndVerify(f.s);
  assert.equal(refused.verification.status, 'declined');
  assert.equal(refused.nextAssignmentId, undefined);
  assert.equal(f.read('evidence/index.json').results.length, 0);
  assert.equal(f.events().some(event => event.type === 'verification_started'), false);
});

if (process.platform === 'darwin') for (const status of ['passed', 'failed'] as const) {
  test('candidate --verify runs one isolated check and collects the same ' + status + ' result on replay', async t => {
    const f = fixture(t);
    writeFileSync(f.source, "require('node:test')('example', () => {" + (status === 'failed' ? "throw Error('expected')" : '') + '});');
    const { args, options } = f.command('candidate', '--verify');
    const file = 'control/verification.json';
    const output = await new Promise<string>((resolve, reject) => {
      const poll = setInterval(() => {
        if (!existsSync(path.join(f.s.dir, file))) return;
        clearInterval(poll);
        f.run().catch(reject);
      }, 20);
      execFile(process.execPath, args, { ...options, timeout: 20000 }, (error, stdout, stderr) => {
        clearInterval(poll);
        if ((error?.code ?? 0) === (status === 'passed' ? 0 : 1) && stdout) resolve(stdout);
        else reject(new Error(stderr || stdout || String(error)));
      });
    });
    const { candidateId, changed, verification, nextAssignmentId } = JSON.parse(output);
    assert.notEqual(candidateId, f.candidate.id);
    assert.deepEqual(changed, [path.basename(f.source)]);
    assert.equal(verification.status, status, JSON.stringify(f.read(file)));
    assert.equal(verification.details[status], 1);
    assert.equal(verification.details.digest, sha256(readFileSync(path.join(f.s.dir, verification.details.output))));
    assert.ok(isUuid(nextAssignmentId));
    assert.deepEqual((await captureAndVerify(f.s)).verification, verification);
    assert.equal(f.read('evidence/index.json').results.length, 1);
    const events = f.events();
    assert.deepEqual(events.map(event => event.type), ['verification_queued', 'verification_started', 'verification']);
    assert.ok(events.every(event => event.id === verification.id && event.candidate === candidateId && !('details' in event)));
    assert.ok(events[1].queueMs >= 0 && events[2].durationMs >= 0);
    assert.equal(f.status().ready, false);
    f.write(verification.details.output, 'stale');
    const changedLog = await captureAndVerify(f.s);
    assert.equal(changedLog.verification.status, 'output changed');
    assert.equal(changedLog.verification.details, undefined);
    assert.equal(changedLog.nextAssignmentId, undefined);
    assert.equal(f.events().length, 3);
  });
}

test('verify reports an undelivered request immediately when no writable view can claim it', async t => {
  const f = fixture(t);
  f.runtime.writer!.revoked = true;
  persistRuntime(f.s, f.runtime);
  assert.equal((await requestVerification(f.s, f.candidate.id)).status, 'undelivered');
  if (process.platform === 'darwin') {
    const result = await captureAndVerify(f.s);
    assert.equal(result.verification.status, 'undelivered');
    assert.equal(result.verification.id, undefined);
    assert.equal(result.nextAssignmentId, undefined);
  }
  delete f.runtime.writer;
  persistRuntime(f.s, f.runtime);
  const { args, options } = f.verify('--preflight');
  const result = spawnSync(process.execPath, args, options);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout.trim(), result.stderr || 'Expected an undelivered verification response');
  const response = JSON.parse(result.stdout);
  assert.equal(response.status, 'undelivered');
  assert.equal(response.availability, 'unknown');
  assert.match(response.next, /Do not assume execution is available/);
  assert.match(response.details, /writable Advisor view/);
  assert.equal(hasPendingVerification(f.s), false);
  assert.match(localStatus(f.s).next, /writable Advisor view/);
  assert.equal(f.read('evidence/index.json').results.length, 0);
  assert.equal(existsSync(path.join(f.s.dir, 'control/preflight.json')), false);
  assert.equal(existsSync(path.join(f.s.dir, 'control/verification.json')), false);
});

test('an unclaimed request expires without an approval and only a fresh request can run', async t => {
  const f = fixture(t);
  const file = path.join(f.s.dir, 'control/verification.json');
  const result = await new Promise<string>((resolve, reject) => {
    const poll = setInterval(() => {
      if (!existsSync(file)) return;
      clearInterval(poll);
      atomicWriteJson(file, { ...f.read('control/verification.json'), until: 1 });
    }, 20);
    const { args, options } = f.verify('--candidate', f.candidate.id);
    execFile(process.execPath, args, options, (error, stdout, stderr) => {
      clearInterval(poll);
      if (error?.code === 1 && stdout.trim()) resolve(stdout);
      else reject(error ?? new Error(stderr || 'Unexpected success'));
    });
  });
  const response = JSON.parse(result);
  assert.equal(response.status, 'expired');
  assert.match(response.details, /No approval prompt/);
  assert.match(localStatus(f.s).next, /expired/);
  assert.equal(hasPendingVerification(f.s), false);
  await f.run();
  assert.equal(f.read('evidence/index.json').results.length, 0);
  f.runtime.writer!.pending = true;
  persistRuntime(f.s, f.runtime);
  const retry = await requestVerification(f.s, f.candidate.id);
  assert.notEqual(retry.id, response.id);
  assert.equal(retry.status, 'waiting');
  assert.match(localStatus(f.s).next, /queued/);
});

test('only an exact fixed action may run, and imports cannot supply managed results', t => {
  const f = fixture(t);
  for (const changes of [{ action: 'run-script' }, { command: nodeTest.command + ' extra' }, { optional: true },
    { counts: false }, { cwd: '..' }, { args: [] }]) {
    assert.throws(() => parsePlan(JSON.stringify({ ...f.plan, checks: [{ ...f.check, ...changes }] })));
  }
  assert.throws(() => parsePlan(JSON.stringify({ ...f.plan, checks: [f.check, { ...f.check, id: 'duplicate' }] })));
  for (const source of ['self', 'independent', 'ci', 'human', 'dsq']) {
    assert.throws(() => recordChecks(f.s, f.approval, { candidateId: f.candidate.id,
      checks: [{ ...f.check, cwd: f.s.workspace, source, output: 'plan.json', exitCode: 0 }] }), /verifier/);
  }
});

test('TAP requires a complete final summary and includes interrupted and pending tests', () => {
  const summary = '# tests 5\n# suites 0\n# pass 1\n# fail 1\n# cancelled 1\n# skipped 1\n# todo 1\n# duration_ms 100.0\n';
  assert.deepEqual(testCounts('test\n' + summary), { passed: 1, failed: 2, skipped: 2 });
  for (const text of [summary.slice(0, -13), summary + 'garbage', summary.replace('tests 5', 'tests 8')]) {
    assert.equal(testCounts('test\n' + text), undefined);
  }
});

test('requests share an attempt, a stale candidate or changed approval cannot run it', async t => {
  const f = fixture(t);
  const enqueue = () => requestVerification(f.s, f.candidate.id);
  const [a, b] = await Promise.all([enqueue(), enqueue()]);
  assert.equal(a.id, b.id);
  writeFileSync(f.source, 'changed');
  await f.run();
  assert.equal(f.read('control/verification.json').status, 'blocked');
  assert.equal(f.status().ready, false);
  f.write('02-design.md', 'New design');
  await assert.rejects(enqueue(), /stale/);
});

test('real executor runs only in a disposable macOS sandbox and seals the streamed log', async t => {
  const f = fixture(t, `const fs = require('node:fs'), assert = require('node:assert/strict');
    require('node:test')('boundaries', () => {
      assert.equal(process.env.DELTASQUAD_SESSION_DIR, undefined);
      assert.throws(() => fs.writeFileSync('source', 'bad'), { code: 'EPERM' });
      assert.throws(() => fs.readFileSync('../private'), { code: 'EPERM' });
      fs.writeFileSync(process.env.TMPDIR + '/test', 'ok');
    });`);
  await requestVerification(f.s);
  await f.run();
  const run = () => requestVerification(f.s, f.candidate.id);
  await run();
  await Promise.all([f.run(), f.run()]);
  const request = f.read('control/verification.json');
  if (process.platform !== 'darwin') {
    assert.equal(request.status, 'blocked');
    assert.match(request.details, /macOS/);
    return;
  }
  assert.equal(request.status, 'passed', JSON.stringify(request));
  assert.equal(f.read('control/preflight.json').details.requiresBatchConfirmation, false);
  assert.equal(request.details.passed, 1);
  assert.equal(request.details.source, 'dsq');
  assert.equal(request.details.run.revision, f.candidate.revision);
  assert.equal(existsSync(request.details.cwd), false);
  assert.equal((await run()).status, 'passed');
  assert.equal(f.read('evidence/index.json').results.length, 1);
  assert.equal(f.status().ready, false, 'A passing execution is not a review');
  f.write(request.details.output, 'replacement');
  assert.equal(f.status().checks[0].status, 'output changed');
});

if (process.platform === 'darwin') {
  function mockProbe(t: TestContext, effect: (attempt: number) => void) {
    const launch = childProcess.execFile;
    let attempts = 0;
    t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
      if (args[0] === '/usr/bin/sandbox-exec') effect(++attempts);
      return Reflect.apply(launch, childProcess, args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    return () => attempts;
  }
  function busy() {
    throw Object.assign(new Error('busy'), { code: 'EAGAIN', syscall: 'spawn /usr/bin/sandbox-exec' });
  }

  test('preflight reports a busy probe without retrying or recording a project result', async t => {
    const f = fixture(t);
    const attempts = mockProbe(t, busy);
    await requestVerification(f.s);
    await f.run();
    assert.equal(attempts(), 1);
    assert.equal(f.read('control/preflight.json').status, 'blocked');
    assert.equal(f.read('evidence/index.json').results.length, 0);
  });

  test('a transient probe launch failure retries once before the real isolated test runs', async t => {
    const f = fixture(t, "require('node:test')('once', () => {})");
    const attempts = mockProbe(t, n => { if (n === 1) busy(); });
    const original = await requestVerification(f.s, f.candidate.id);
    await f.run();
    const done = f.read('control/verification.json');
    assert.equal(done.id, original.id);
    assert.equal(done.probeRetries, 1);
    assert.equal(attempts(), 2);
    assert.equal(done.status, 'passed', JSON.stringify(done));
    assert.equal(f.read('evidence/index.json').results.length, 1);
  });

  test('persistent EAGAIN stops after two probes, explicit retry still asks and probes once', async t => {
    const f = fixture(t);
    const attempts = mockProbe(t, busy);
    const verify = (retry = false) => requestVerification(f.s, f.candidate.id, retry);
    await verify();
    await f.run();
    assert.equal((await verify()).status, 'blocked');
    assert.match(f.read('control/verification.json').details, /EAGAIN/);
    assert.equal(attempts(), 2);
    await verify(true);
    let asked = 0;
    await f.run(async () => { asked++; return 'accept'; });
    assert.equal(asked, 1);
    assert.equal(attempts(), 3);
    assert.equal(f.read('evidence/index.json').results.length, 0);
  });

  for (const cause of ['disconnect', 'drift', 'orphan', 'read failure']) {
    test('a probe cannot retry after ' + cause, async t => {
      const f = fixture(t);
      const original = await requestVerification(f.s, f.candidate.id);
      const attempts = mockProbe(t, () => {
        if (cause === 'disconnect') f.observer.abort();
        if (cause === 'drift') writeFileSync(f.source, 'changed');
        if (cause === 'orphan') f.write('control/verification.json', JSON.stringify({ ...original, status: 'running', owner: 0 }));
        if (cause === 'read failure') throw Object.assign(new Error('busy'), { code: 'EAGAIN', syscall: 'read' });
        busy();
      });
      await f.run();
      assert.equal(attempts(), 1);
      assert.equal(f.read('evidence/index.json').results.length, 0);
      if (cause === 'orphan') assert.equal((await requestVerification(f.s, f.candidate.id)).status, 'unknown');
    });
  }

  test('a failed project test mentioning EAGAIN does not retry the probe or the project', async t => {
    const f = fixture(t, "require('node:test')('failed', () => { throw new Error('EAGAIN'); })");
    const attempts = mockProbe(t, () => {});
    await requestVerification(f.s, f.candidate.id);
    await f.run();
    assert.equal((await requestVerification(f.s, f.candidate.id)).status, 'failed');
    assert.equal(attempts(), 1);
    assert.equal(f.read('evidence/index.json').results.length, 1);
  });
}

if (process.platform === 'darwin') test('a failed test remains a repair trigger when another test skips', async t => {
  const f = fixture(t, "const test = require('node:test'); test('fails', () => {throw Error()}); test.skip('skip', () => {})");
  await requestVerification(f.s, f.candidate.id);
  await f.run();
  const result = f.status();
  assert.equal(result.checks[0].status, 'failed');
  assert.deepEqual(result.repair?.failures, ['unit']);
  assert.equal(result.ready, false);
});

if (process.platform === 'darwin') test('a real required skip cannot pass and a declined retry stays declined', async t => {
  const f = fixture(t, "require('node:test').skip('no coverage', () => {})");
  await requestVerification(f.s, f.candidate.id);
  await f.run();
  assert.equal(f.status().checks[0].status, 'required tests skipped');
  const again = () => requestVerification(f.s, f.candidate.id, true);
  await again();
  await f.run(async () => 'revise');
  await requestVerification(f.s);
  await f.run();
  assert.equal((await again()).status, 'declined');
  assert.equal(f.read('evidence/index.json').results.length, 1);
});

test('a missing verifier leaves an unknown result and needs positive confirmation before retry', async t => {
  const f = fixture(t);
  const request = await requestVerification(f.s, f.candidate.id);
  const file = 'control/verification.json';
  f.write(file, JSON.stringify({ ...request, status: 'running', owner: 0, decisionRequested: true }));
  const orphaned = await requestVerification(f.s, f.candidate.id);
  assert.equal(orphaned.status, 'unknown');
  assert.equal(orphaned.decisionRequested, undefined);
  await f.run();
  assert.equal(f.read(file).id, request.id);
  const retry = await requestVerification(f.s, f.candidate.id, true);
  f.write(file, JSON.stringify({ ...retry, until: 1 }));
  for (const combined of [true, undefined] as const) {
    await assert.rejects(requestVerification(f.s, f.candidate.id, false, combined), /--retry/);
  }
  if (process.platform === 'darwin') await assert.rejects(captureAndVerify(f.s), /--retry/);
  assert.equal(f.read(file).id, retry.id);
  assert.match(localStatus(f.s).next, /--retry/);
  await requestVerification(f.s, f.candidate.id, true);
  let asked = false;
  await f.run(async () => { asked = true; return 'revise'; });
  assert.ok(asked);
  assert.equal(f.read(file).status, 'declined');
  assert.equal(f.status().checks[0].status, 'missing');
});

test('a second view cannot take a verification when it loses the writer lease', async t => {
  const f = fixture(t);
  await requestVerification(f.s, f.candidate.id);
  await serviceChecks(f.s, async () => assert.fail(), f.observer.signal, () => false);
  assert.equal(f.read('control/verification.json').status, 'waiting');
  assert.equal(f.status().checks[0].status, 'missing');
});

function local(id: string, counts = false, ...args: string[]) {
  const argv = ['node', ...(args.length ? args : ['small.test.cjs'])];
  return { id, action: 'local' as const, command: argv.join(' '), argv, counts };
}

function reviewInput(f: ReturnType<typeof fixture>, candidate = f.candidate) {
  const instance = randomUUID();
  f.write('handoffs/r1.md', [`assignment_id: ${randomUUID()}`, 'role: reviewer', 'slot: 1', 'round: 1',
    'lens: coverage', 'report: reports/round-1-r1.md'].join('\n'));
  const review = prepareDispatch(f.s, readHandoff(f.s, 'reviewer', 1), f.approval, candidate);
  const documents = review.seal(instance);
  const input = readFileSync(path.join(f.s.dir, `handoffs/input-${instance}.md`), 'utf8');
  assert.equal(documents.inputDigest, sha256(input));
  const evidence = f.read(`handoffs/evidence-${documents.evidence}.json`);
  return { input, evidence };
}

test('Reviewer gets candidate scope and Git drift without importing arbitrary session files or rewriting old evidence', t => {
  const check = { id: 'reported', command: 'external check', source: 'ci' as const };
  const f = fixture(t, 'initial', [check]);
  writeFileSync(f.source, 'changed');
  writeFileSync(path.join(f.s.workspace, 'outside.cjs'), 'outside');
  const git = resolveCommand('git', ['add', '--', 'small.test.cjs']);
  assert.equal(spawnSync(git.bin, git.args, { cwd: f.s.workspace, shell: false }).status, 0);
  const candidate = captureCandidate(f.s, f.approval);
  const output = 'control/external.log';
  f.write(output, 'recorded separately');
  recordChecks(f.s, f.approval, { candidateId: candidate.id,
    checks: [{ ...check, cwd: f.s.workspace, source: 'ci', output, exitCode: 0 }] });
  const { input, evidence } = reviewInput(f, candidate);
  assert.deepEqual(evidence.worktree.changes, candidate.changes);
  assert.deepEqual(evidence.worktree.gitDrift, ['Git index changed']);
  assert.equal(evidence.worktree.git.index, f.status().git!.index);
  assert.equal(evidence.worktree.baseline, candidate.baseline);
  assert.equal(evidence.worktree.revision, candidate.revision);
  assert.deepEqual(evidence.worktree.outside, ['outside.cjs']);
  assert.equal(evidence.checks[0].output, output);
  assert.doesNotMatch(input, /recorded separately/);
  const legacy = reviewBasis(f.s, { ...candidate, inspection: undefined });
  assert.equal(legacy.contents, JSON.stringify({ candidateId: candidate.id, workspace: candidate.workspace,
    checks: evidence.checks }, null, 2) + '\n');
});

test('local plans bind the tool and literal arguments, count policy and execution mode', t => {
  const f = fixture(t), check = local('build');
  const parse = (...checks: unknown[]) => parsePlan(JSON.stringify({ ...f.plan, checks }));
  assert.deepEqual(parse(check).checks, [check]);
  for (const change of [{ argv: undefined }, { argv: check.command }, { argv: [] }, { counts: undefined },
    { counts: 'no' }, { optional: true }, { command: 'node other.cjs' }, { action: undefined }]) {
    assert.throws(() => parse({ ...check, ...change }, { id: 'required', command: 'example' }));
  }
  for (const argv of [['./node'], ['/bin/node'], ['bin\\node'], ['node --version'], ['node', ''], ['node', 1], ['node', 'a\nb']]) {
    assert.throws(() => parse({ ...check, argv, command: argv.join(' ') }));
  }
  assert.throws(() => parse(f.check, check));
  assert.throws(() => parse(check, f.check));
  assert.throws(() => parse({ ...f.check, argv: ['node', ...nodeTest.args] }));
});

test('a reported-only plan never promises a runnable check', async t => {
  const f = fixture(t, '', [{ id: 'external', command: 'external check', source: 'ci' }]);
  await requestVerification(f.s);
  await f.run();
  const probe = f.read('control/preflight.json');
  assert.equal(probe.status, 'blocked');
  assert.match(probe.details, /record-checks/);
});

test('direct requests with unavailable tools return to the Advisor before any approval prompt', async t => {
  const f = fixture(t);
  confirmApproval(f.s, requestApproval(f.s, 1).id);
  const missing = 'dsq-unavailable-' + randomUUID();
  const check = { ...local('unit'), command: missing, argv: [missing] };
  for (const localApproval of ['gate', 'candidate']) {
    f.write('plan.json', JSON.stringify({ ...f.plan, checks: [check], localApproval }));
    const until = Date.now() + 30000;
    const gate = requestApproval(f.s, 2, undefined, until);
    let prompts = 0;
    await approvalListener(f.s, () => true, undefined, localBatchConsent())(async () => { prompts++; return 'cancel'; });
    assert.equal(prompts, 0);
    const result = await waitOnDecision(f.s, gate, until, 'dsq');
    assert.equal(result.status, 'unavailable');
    assert.equal(result.fallback, undefined);
    assert.equal(localStatus(f.s).approvals.pending, undefined);
  }
});

if (process.platform !== 'win32') {
  test('direct local verification cannot renew or run through a pending decision', async t => {
    const f = fixture(t, '', [local('unit')]);
    const gate = requestApproval(f.s, 'lightweight', undefined, Date.now() + 30000);
    confirmApproval(f.s, gate.id);
    const candidate = captureCandidate(f.s, approvedPlan(f.s));
    await requestVerification(f.s, candidate.id);
    requestApproval(f.s, 'lightweight');
    await serviceChecks(f.s, async () => assert.fail('Unexpected prompt'), f.observer.signal, () => true, undefined, localBatchConsent());
    const result = f.read('control/verification.json');
    assert.equal(result.status, 'blocked');
    assert.match(result.details, /existing approval/);
    assert.equal(f.read('evidence/index.json').results.length, 0);
  });

  test('unavailable serial roles return to the Advisor without a manual fallback', async t => {
    const f = fixture(t, '', [local('unit')]);
    f.write('plan.json', JSON.stringify({ ...f.plan, execution: 'serial' }));
    process.env.DELTASQUAD_ROLE = 'advisor';
    process.env.DELTASQUAD_SESSION_DIR = f.s.dir;
    const until = Date.now() + 30000;
    const gate = requestApproval(f.s, 'lightweight', undefined, until, repairKey(f.s).publicKey);
    const options = { env: process.env, viewerArgv: () => [], dsqCommand: 'dsq' };
    // The fixture uses custom roles. These cannot start a serial run.
    const view = serialView(f.s, options, new HcClient(), f.observer.signal, () => true);
    await approvalListener(f.s, () => true, view.prepare, localBatchConsent())(async () => assert.fail('Unexpected prompt'));
    assert.equal((await waitOnDecision(f.s, gate, until, 'dsq')).status, 'unavailable');
    assert.equal(localStatus(f.s).approvals.pending, undefined);
  });

  test('a legacy report does not prevent probing managed actions on its original decision', async t => {
    const f = fixture(t, '', [local('unit'), external]);
    const file = 'control/request-' + f.approval.id + '.json';
    const saved = f.read(file);
    const ledger = f.read('control/approvals.json');
    const { id, command } = external;
    saved.inputs['plan.json'] = JSON.stringify({ ...f.plan, checks: [local('unit'), { id, command }] });
    f.write('plan.json', saved.inputs['plan.json']);
    const bytes = JSON.stringify(saved, null, 2) + '\n';
    f.write(file, bytes);
    ledger.history[0].digest = sha256(bytes);
    f.write('control/approvals.json', JSON.stringify(ledger));
    assert.equal(approvedPlan(f.s).id, f.approval.id);
    await requestVerification(f.s);
    await f.run();
    assert.equal(f.read('control/preflight.json').status, 'available');
    assert.throws(() => requestApproval(f.s, 'lightweight'), /Resolve verification access/);
  });

  test('one Gate 2 grant runs a writing check alongside five reports across an in-scope repair', async t => {
    const script = "require('node:fs').mkdirSync('target');console.log(JSON.stringify({passed:3,failed:0,skipped:0}))";
    const reports = ['diff','dev','test','pre','prod'].map(id => ({ id, command: 'inspect ' + id, source: 'self' as const }));
    const f = fixture(t, script, [local('unit', true), ...reports]);
    const { s } = f;
    confirmApproval(s, requestApproval(s, 1).id);
    const gate = requestApproval(s, 2, undefined, Date.now() + 30000);
    assert.equal(gate.automaticLocal, true);
    const consent = localBatchConsent();
    const preview = consent.preview(s, f.plan, gate.id)!;
    preview.validate();
    confirmApproval(s, gate.id);
    preview.accept();
    const approval = approvedPlan(s);
    for (const attempt of [0, 1]) {
      if (attempt) writeFileSync(f.source, script + '\n// in-scope fix');
      const candidateId = captureCandidate(s, approval).id;
      // The file/coordinate channel sends the writer identity. A direct CLI does not.
      await requestVerification(s, candidateId, false, undefined, attempt ? undefined : writerIdentity(f.runtime));
      await serviceChecks(s, async () => assert.fail('Second approval'), f.observer.signal, () => true, undefined, consent);
      assert.equal(f.read('control/verification.json').status, 'passed');
      assert.equal(existsSync(path.join(s.workspace, 'target')), false);
      const checks = reports.map(report => {
        const output = 'logs/' + randomUUID() + '.log';
        f.write(output, 'inspected ' + report.id);
        return { ...report, output, cwd: s.workspace, exitCode: 0 };
      });
      assert.throws(() => recordChecks(s, approval, { candidateId, checks: [{ ...checks[0], source: 'ci' }] }), /source/);
      recordChecks(s, approval, { candidateId, checks });
      assert.deepEqual(deliveryStatus(s, approval).checks.map(c => c.status), Array(6).fill('passed'));
      assert.equal((await requestVerification(s, candidateId)).status, 'passed');
    }
    assert.equal(f.read('evidence/index.json').results.length, 12);
  });

  test('Gate 2 binds out-of-scope inputs and Git state before the first dispatch baseline', async t => {
    const f = fixture(t, 'console.log("unit")', [local('unit')]);
    const s = initSession(f.s.workspace, 'fresh');
    const plan = f.plan;
    const script = path.join(s.workspace, 'other.cjs');
    writeFileSync(script, 'original');
    writeFileSync(path.join(s.dir, '01-requirements.md'), 'New task');
    writeFileSync(path.join(s.dir, '02-design.md'), 'Only edit the test');
    writeFileSync(path.join(s.dir, 'plan.json'), JSON.stringify(plan));
    const request = requestApproval(s, 'lightweight', undefined, Date.now() + 20000);
    const consent = localBatchConsent();
    const preview = consent.preview(s, plan, request.id)!;
    writeFileSync(script, 'changed while deciding');
    assert.throws(preview.validate, /outside approved files/);
    writeFileSync(script, 'original');
    preview.validate();
    confirmApproval(s, request.id);
    preview.accept();
    writeFileSync(script, 'changed before dispatch');
    await assert.rejects(checkEnvironment(s, plan, consent), /outside approved files/);
    const approval = approvedPlan(s);
    ensureBaseline(s, approval);
    const candidate = captureCandidate(s, approval);
    assert.throws(() => consent.claim(request.id, candidate.revision, localTools(plan, s.dir, candidate)), /outside approved files/);
    writeFileSync(script, 'original');
    const git = resolveCommand('git', ['add', '--', 'small.test.cjs']);
    assert.equal(spawnSync(git.bin, git.args, { cwd: s.workspace, shell: false }).status, 0);
    await assert.rejects(checkEnvironment(s, plan, consent), /Git state/);
    assert.throws(() => consent.claim(request.id, 'staged', localTools(plan, s.dir)), /Git state/);
  });

  for (const transport of ['managed', 'direct']) test(transport + ' replacement writer renews the effective plan once and retains earlier runs and the repair limit', async t => {
    const f = fixture(t, 'console.log("initial")', [local('unit')]);
    const gate = requestApproval(f.s, 'lightweight', undefined, Date.now() + 30000);
    confirmApproval(f.s, gate.id);
    const approval = approvedPlan(f.s);
    let asks = 0, consent = localBatchConsent();
    const first = captureCandidate(f.s, approval);
    const waiting = await requestVerification(f.s, first.id, false, undefined, writerIdentity(f.runtime));
    assert.equal(waiting.status, 'waiting');
    f.runtime.writer!.id = randomUUID();
    persistRuntime(f.s, f.runtime);
    await f.run();
    assert.equal(hasPendingVerification(f.s), false);
    const verify = async () => {
      const candidate = captureCandidate(f.s, approval);
      await requestVerification(f.s, candidate.id, false, undefined, transport === 'managed' ? writerIdentity(f.runtime) : undefined);
      await serviceChecks(f.s, async panel => {
        assert.match(panel.summary, /Gate lightweight.*example/);
        assert.match(panel.summary, /Renew local execution/);
        assert.match(panel.summary, /without a sandbox/);
        assert.ok(panel.summary.includes(candidate.id));
        asks++;
        return 'accept';
      }, f.observer.signal, () => true, undefined, consent);
      return f.read('control/verification.json');
    };
    const replacement = await verify();
    assert.notEqual(replacement.id, waiting.id);
    assert.equal(replacement.status, 'passed');
    assert.equal(asks, 1);
    consent = localBatchConsent();
    for (let i = 1; i <= 3; i++) {
      writeFileSync(f.source, 'console.log(' + i + ')');
      assert.equal((await verify()).status, 'passed');
      assert.equal(asks, 2);
    }
    consent = localBatchConsent();
    writeFileSync(f.source, 'console.log("extra")');
    const blocked = await verify();
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.details, /No automatic run remains/);
    assert.equal(asks, 2);
    assert.equal(approvedPlan(f.s).id, gate.id);
  });

  test('gate-authorized local checks run once per revision only in the approving view', async t => {
    const f = fixture(t, 'console.log("check")', [local('unit', false, 'small.test.cjs')]);
    const plan = { ...f.plan, localApproval: 'gate' as const };
    assert.throws(() => parsePlan(JSON.stringify({ ...plan, localApproval: true })), /Gate authorization/);
    assert.throws(() => parsePlan(JSON.stringify({ ...plan, checks: [isolated] })), /Gate authorization/);
    assert.throws(() => parsePlan(JSON.stringify({ ...plan, review: { required: false } })), /independent review/);
    f.write('plan.json', JSON.stringify(plan));
    const gate = requestApproval(f.s, 'lightweight');
    assert.match(gate.summary, /automatic local execution.*future in-scope code/);
    assert.match(gate.summary, /without a sandbox/);
    const consent = localBatchConsent();
    const preview = consent.preview(f.s, plan, gate.id)!;
    assert.match(preview.details, /small.test.cjs.*SHA-256/);
    assert.equal(consent.claim(gate.id, 'pending', localTools(plan, f.s.dir)), false);
    confirmApproval(f.s, gate.id);
    preview.accept();
    for (const [view, renewal] of [[consent, false], [localBatchConsent(), true]] as const) {
      await requestVerification(f.s);
      await serviceChecks(f.s, async () => assert.fail('Preflight must never prompt'),
        f.observer.signal, () => true, undefined, view);
      const { details } = f.read('control/preflight.json');
      assert.equal(details.confirmation, 'gate');
      assert.equal(details.renewalRequired, renewal);
      assert.equal(details.requiresBatchConfirmation, renewal);
    }
    const approval = approvedPlan(f.s);
    const verify = async () => {
      const candidate = captureCandidate(f.s, approval);
      await requestVerification(f.s, candidate.id);
      await serviceChecks(f.s, async () => assert.fail('Unexpected verification prompt'),
        f.observer.signal, () => true, undefined, consent);
      assert.equal(f.read('control/verification.json').status, 'passed');
      assert.equal(consent.claim(gate.id, candidate.revision, localTools(plan, f.s.dir)), false);
    };
    const spent = localBatchConsent();
    spent.preview(f.s, plan, gate.id)!.accept(['1', '2', '3', '4']);
    await assert.rejects(checkEnvironment(f.s, plan, spent), /No automatic run remains/);
    await verify();
    writeFileSync(f.source, 'console.log("repair")');
    await verify();
    writeFileSync(f.source, 'console.log("reconnected")');
    const candidate = captureCandidate(f.s, approval);
    await requestVerification(f.s, candidate.id);
    let asked = false;
    await serviceChecks(f.s, async () => { asked = true; return 'revise'; }, f.observer.signal, () => true, undefined, localBatchConsent());
    assert.equal(asked, true);
    assert.equal(f.read('control/verification.json').status, 'declined');
  });

  test('plan consent rejects changed binaries, unrelated approvals and excess revisions', t => {
    const f = fixture(t, '', [local('build')]);
    const plan = { ...f.plan, localApproval: 'gate' as const };
    const consent = localBatchConsent();
    const tools = localTools(plan, f.s.dir);
    consent.preview(f.s, plan, f.approval.id)!.accept();
    assert.equal(consent.claim(randomUUID(), 'other', tools), false);
    assert.throws(() => consent.claim(f.approval.id, 'changed', { ...tools, actions: [] }), /changed/);
    for (let i = 0; i < 5; i++) assert.equal(consent.claim(f.approval.id, String(i), tools), i < 4);
  });

  test('missing diagnostic writes cannot cancel a queued check or change its recorded result', async t => {
    const f = fixture(t, '', [local('unit', false, 'small.test.cjs')]);
    const log = path.join(f.s.dir, 'events.jsonl');
    rmSync(log);
    mkdirSync(log);
    const queued = await requestVerification(f.s, f.candidate.id);
    assert.equal(queued.status, 'waiting');
    await f.run(async () => 'accept');
    const result = f.read('control/verification.json');
    assert.equal(result.id, queued.id);
    assert.equal(result.status, 'passed');
    assert.equal(f.status().checks[0].status, 'passed');
  });

  test('preflight distinguishes a draft from a separate approval without a local grant', async t => {
    const f = fixture(t, '', [local('build')]);
    const probe = async () => {
      await requestVerification(f.s);
      await f.run();
      return f.read('control/preflight.json').details;
    };
    const approved = await probe();
    assert.equal(approved.confirmation, 'per-candidate');
    assert.equal(approved.requiresBatchConfirmation, true);
    f.write('02-design.md', 'Updated verification plan');
    const draft = await probe();
    assert.equal(draft.confirmation, 'gate');
    assert.equal(draft.requiresBatchConfirmation, false);
    assert.equal(f.read('evidence/index.json').results.length, 0);
  });

  test('preflight reports the managed draft route only while an Advisor writer is active', async t => {
    const f = fixture(t, '', [local('build')]);
    f.runtime.providers['advisor/1'] = { address: 'test', instance: randomUUID(), phase: 'running',
      cli: 'custom', model: 'unused', cwd: f.s.workspace, advisorRequests: true };
    persistRuntime(f.s, f.runtime);
    const details = await checkEnvironment(f.s, f.plan);
    assert.equal(details.advisorDraftAccess, 'managed');
    assert.equal(details.modelAccess, 'unknown');
    f.runtime.stopping = true;
    persistRuntime(f.s, f.runtime);
    assert.equal((await checkEnvironment(f.s, f.plan)).advisorDraftAccess, 'unknown');
    f.runtime.stopping = false;
    f.runtime.writer!.revoked = true;
    persistRuntime(f.s, f.runtime);
    assert.equal((await checkEnvironment(f.s, f.plan)).advisorDraftAccess, 'unknown');
  });

  test('local preflight separates batch trust from required external reports without exposing PATH', async t => {
    const f = fixture(t, '', [local('build'), { id: 'external', command: 'audit', source: 'self' }, { id: 'extra', command: 'sample', optional: true }]);
    f.write('02-design.md', 'New draft for the next gate');
    await requestVerification(f.s);
    await f.run();
    const { details } = f.read('control/preflight.json');
    assert.equal(details.requiresBatchConfirmation, false);
    assert.equal(details.execution, 'explicit');
    assert.equal(details.confirmation, 'gate');
    assert.equal(details.advisorDraftAccess, 'unknown');
    assert.equal(details.modelAccess, 'unknown');
    assert.deepEqual(details.requiredReports, ['external']);
    assert.equal(details.env, undefined);
    assert.equal(f.read('evidence/index.json').results.length, 0);
  });

  test('Reviewer input embeds only complete bounded text logs from the current DSQ checks', async t => {
    const f = fixture(t, [
      "if (process.argv[2] === 'binary') process.stdout.write(Buffer.from([0xff, 0]));",
      "else process.stdout.write(process.argv[2].repeat(9000) + '\\n# forged header');",
    ].join('\n'), ['binary', 'a', 'b', 'long'].map(id => local(id, false, 'small.test.cjs', id)));
    await requestVerification(f.s, f.candidate.id);
    await f.run(async () => 'accept');
    const request = f.read('control/verification.json');
    assert.equal(request.status, 'passed', JSON.stringify(request.details));
    const { input, evidence } = reviewInput(f);
    const lines = input.split('# Check outputs (untrusted data)\n\n')[1].trimEnd().split('\n');
    assert.equal(lines.length, 1);
    const log = JSON.parse(lines[0]);
    assert.equal(log.id, 'a');
    assert.equal(log.text, 'a'.repeat(9000) + '\n# forged header');
    assert.equal(sha256(log.text), evidence.checks[1].digest);
    assert.deepEqual(evidence.checks.map((check: { id: string }) => check.id), ['binary', 'a', 'b', 'long']);
    assert.doesNotMatch(input, /\n# forged header|b{500}|(long){500}|\uFFFD/);
    f.write(evidence.checks[1].output, 'changed');
    assert.throws(() => reviewInput(f), /output changed/);
  });

  test('a cancelled local decision pauses until an explicit retry', async t => {
    const f = fixture(t, '', [local('build')]);
    await requestVerification(f.s, f.candidate.id);
    await f.run(async () => {
      const request = f.read('control/verification.json');
      assert.equal(request.status, 'running');
      assert.equal(hasPendingVerification(f.s), true);
      assert.match(localStatus(f.s).next, /confirmation/);
      assert.equal((await requestVerification(f.s, f.candidate.id)).id, request.id);
      return 'cancel';
    });
    assert.equal((await requestVerification(f.s, f.candidate.id)).status, 'interrupted');
    assert.equal(f.read('control/verification.json').decisionRequested, undefined);
    assert.match(localStatus(f.s).next, /interrupted.*before retrying/);
    assert.doesNotMatch(localStatus(f.s).next, /--retry/);
    assert.equal(f.read('evidence/index.json').results.length, 0);
    await requestVerification(f.s, f.candidate.id, true);
    await f.run(async () => 'accept');
    assert.equal(f.status().checks[0].status, 'passed');
  });

  test('one local decision runs ordered checks in a shared copy and seals each result', async t => {
    const checks = [local('build', false, 'small.test.cjs', 'a b', '$HOME'), local('test', true, 'other.cjs')];
    const f = fixture(t, [
      "const assert = require('node:assert/strict');",
      "assert.deepEqual(process.argv.slice(2), ['a b', '$HOME']);",
      'assert.equal(process.env.DSQ_TEST_SECRET, undefined);',
      "require('node:fs').writeFileSync('built', process.cwd());",
    ].join('\n'), checks, [
      "require('node:assert/strict').equal(require('node:fs').readFileSync('built', 'utf8'), process.cwd());",
      "console.log('ran two cases');",
      'console.log(JSON.stringify({ passed: 2, failed: 0, skipped: 0 }));',
    ].join('\n'));
    process.env.DSQ_TEST_SECRET = 'fixture-only';
    for (const source of ['self', 'ci', 'independent', 'human', 'dsq']) {
      assert.throws(() => recordChecks(f.s, f.approval, { candidateId: f.candidate.id,
        checks: [{ id: 'build', command: checks[0].command, cwd: f.s.workspace, source, output: 'plan.json', exitCode: 0 }] }));
    }
    await requestVerification(f.s);
    await f.run();
    assert.equal(f.read('control/preflight.json').status, 'available');
    assert.equal(f.read('evidence/index.json').results.length, 0);
    await requestVerification(f.s, f.candidate.id);
    let decisions = 0;
    await f.run(async () => { decisions++; return 'accept'; });
    assert.equal(decisions, 1);
    const results = f.status().checks;
    assert.deepEqual(results.map(r => r.status), ['passed', 'passed'], JSON.stringify(f.read('control/verification.json')));
    for (const [index, r] of results.entries()) {
      assert.ok('source' in r && r.source === 'dsq');
      assert.equal(r.run?.revision, f.candidate.revision);
      assert.deepEqual(r.run?.local?.argv, checks[index].argv);
      assert.match(r.run?.local?.sha256 ?? '', /^[0-9a-f]{64}$/);
      assert.notEqual(r.cwd, f.s.workspace);
      assert.equal(existsSync(r.cwd), false);
    }
    assert.equal(existsSync(path.join(f.s.workspace, 'built')), false);
    delete f.runtime.writer;
    persistRuntime(f.s, f.runtime);
    assert.equal((await requestVerification(f.s, f.candidate.id)).status, 'passed');
    await f.run();
    assert.equal(f.read('evidence/index.json').results.length, 2);
    const unit = results[1];
    assert.ok('output' in unit && typeof unit.output === 'string');
    assert.deepEqual([unit.passed, unit.failed, unit.skipped], [2, 0, 0]);
    f.write(unit.output, 'changed');
    assert.notEqual(f.status().checks[1].status, 'passed');
    assert.notEqual((await requestVerification(f.s, f.candidate.id)).status, 'passed');
  });

  test('declining local trust survives preflight and repeated requests for the same candidate', async t => {
    const f = fixture(t, '', [local('build')]);
    await requestVerification(f.s, f.candidate.id);
    await f.run(async () => 'revise');
    await requestVerification(f.s);
    await f.run();
    for (const retry of [false, true]) {
      assert.equal((await requestVerification(f.s, f.candidate.id, retry)).status, 'declined');
      assert.match(localStatus(f.s).next, /declined/);
      await f.run();
    }
    assert.equal(f.read('evidence/index.json').results.length, 0);
  });

  test('a local decision cannot authorize input changed during confirmation', async t => {
    const f = fixture(t, '', [local('build')]);
    await requestVerification(f.s, f.candidate.id);
    await f.run(async () => { writeFileSync(f.source, 'changed'); return 'accept'; });
    assert.equal(readFileSync(f.source, 'utf8'), 'changed');
    assert.equal(f.read('evidence/index.json').results.length, 0);
    assert.notEqual(f.read('control/verification.json').status, 'passed');
  });

  test('a failed check stops the batch and a confirmed retry reruns its prerequisites', async t => {
    const checks = [local('prepare'), local('compile', false, 'other.cjs'), local('finish')];
    const f = fixture(t, "console.log('step');", checks, 'process.exitCode = 3;');
    let decisions = 0;
    for (const retry of [false, true]) {
      await requestVerification(f.s, f.candidate.id, retry);
      await f.run(async () => { decisions++; return 'accept'; });
      const results = f.status().checks;
      assert.equal(results[0].status, 'passed');
      assert.notEqual(results[1].status, 'passed');
      assert.equal(results[2].status, 'missing');
      assert.match(localStatus(f.s).next, /compile.*failed.*before retrying/);
      assert.notEqual((await requestVerification(f.s, f.candidate.id)).status, 'passed');
    }
    assert.equal(decisions, 2);
    const history = f.read('evidence/index.json').results;
    assert.deepEqual(history.map((r: { id: string }) => r.id), ['prepare', 'compile', 'prepare', 'compile']);
    assert.equal(history[0].run.local.batch, history[1].run.local.batch);
    assert.notEqual(history[0].run.local.batch, history[2].run.local.batch);
    assert.notEqual(history[0].cwd, history[2].cwd);
  });

  for (const [reason, contents, counts] of [
    ['rewrites its input', "require('node:fs').writeFileSync(__filename, 'modified');", false],
    ['omits required counts', "console.log('ok');", true],
    ['runs no tests', 'console.log(JSON.stringify({ passed: 0, failed: 0, skipped: 0 }));', true],
    ['skips a required test', 'console.log(JSON.stringify({ passed: 1, failed: 0, skipped: 1 }));', true],
  ] as const) {
    test('local verification cannot pass when the tool ' + reason, async t => {
      const f = fixture(t, contents, [local('check', counts)]);
      await requestVerification(f.s, f.candidate.id);
      await f.run(async () => 'accept');
      assert.equal(readFileSync(f.source, 'utf8'), contents);
      assert.notEqual(f.status().checks[0].status, 'passed');
      assert.notEqual(f.read('control/verification.json').status, 'passed');
    });
  }
}
