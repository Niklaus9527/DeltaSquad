import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalWorkspace } from '../src/config.js';
import { sha256 } from '../src/shared/hash.js';
import { resolveCommand } from '../src/shared/process.js';
import { approvedPlan, confirmApproval, previewApproval, requestApproval, type Context, type Plan } from '../src/control/approvals.js';
import { renderStatus } from '../src/cli/status.js';
import { localStatus } from '../src/control/commands.js';
import { prepareDispatch, readHandoff } from '../src/dispatch.js';
import { reportMatches } from '../src/receipts.js';
import { reviewDecision, type Finding } from '../src/control/decisions.js';
import { remainingFindings, remainingFindingSources } from '../src/core/progress.js';
import { reviewRecheck } from '../src/serial.js';
import {
  assertCanBuild, ensureBaseline, captureCandidate, recordChecks, sealReport, deliveryStatus,
  retrospectiveRequest, acknowledgeRetrospective, reviewBasis, legacyAcceptance,
} from '../src/control/evidence.js';

const major: Finding = { id: 'F1', category: 'ownership', severity: 'Major', status: 'open', summary: 'Two writers got the lock.' };
function fixture(t: { after(fn: () => void): void }, git = false) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dsq-evidence-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['state/reports', 'state/logs', 'project', 'other']) mkdirSync(path.join(root, dir), { recursive: true });
  const dir = path.join(root, 'state'), workspace = canonicalWorkspace(path.join(root, 'project'));
  const role = { cli: 'custom', model: 'unused' };
  // Session and approved worktree deliberately differ.
  const ctx: Context = { dir, workspace: canonicalWorkspace(path.join(root, 'other')), sessionId: 'local',
    roles: { builder: role, reviewer: role, advisor: role } };
  const plan: Plan = { workspace, files: ['x.ts'], roles: { builder: role, reviewer: role },
    checks: [{ id: 'unit', command: 'npm test', source: 'independent' }], review: { required: true } };
  const approval: { id: string; plan: Plan } = { id: randomUUID(), plan };
  const file = (name: string) => path.join(workspace, name);
  const session = (name: string) => path.join(dir, name);
  const gitCommand = (...args: string[]) => {
    const command = resolveCommand('git', args);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const result = spawnSync(command.bin, command.args, { cwd: workspace, shell: false, encoding: 'utf8',
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: file('.empty-gitconfig'), HOME: root, USERPROFILE: root } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  if (git) gitCommand('init', '--quiet');
  const runtime = (tasks: Record<string, unknown>[]) => writeFileSync(session('runtime.json'),
    JSON.stringify({ assignments: Object.fromEntries(tasks.map(item => {
      const task = { id: randomUUID(), slot: 1, workspace, approvalId: approval.id, ...item };
      return [task.id, task];
    })) }));
  const before = () => ensureBaseline(ctx, approval);
  const candidate = () => captureCandidate(ctx, approval);
  const status = () => deliveryStatus(ctx, approval);
  const check = { id: 'unit', command: 'npm test', cwd: workspace, source: 'independent', exitCode: 0, output: 'logs/unit.log' };
  writeFileSync(session(check.output), 'fixture\n');
  const record = (candidateId: string, ...checks: unknown[]) => recordChecks(ctx, approval, {
    candidateId, checks: checks.length ? checks : [check],
  });
  let round = 0;
  const review = (candidateId: string, findings: Finding[] = []) => {
    const id = randomUUID();
    const task = { id, approvalId: approval.id, slot: 1, round: ++round, lens: 'logic', candidateId, report: 'reports/round-' + round + '-r1.md' };
    const line = { assignment_id: id, candidateId, slot: task.slot, round, lens: task.lens, findings };
    const body = 'Review\nDSQ_REVIEW ' + JSON.stringify(line) + '\n';
    const report = session(task.report);
    writeFileSync(report, body);
    return { task, report, body, line, seal: () => sealReport(ctx, task) };
  };
  return { root, workspace, ctx, plan, approval, file, session, before, candidate, status, check, record, review, runtime, gitCommand };
}

test('Gate 3 carries historical Minor warnings until verified resolution without authorizing repairs', t => {
  const f = fixture(t);
  f.before();
  const a = f.candidate();
  f.record(a.id);
  const minor: Finding = { id: 'N', severity: 'Minor', category: 'layout', status: 'open', summary: 'Narrow screens wrap' };
  f.review(a.id, [major, minor]).seal();
  assert.match(reviewRecheck(f.status())[0], /Recheck prior findings: .*"ids":\["F1","N"\]/);
  writeFileSync(f.file('x.ts'), 'B');
  const b = f.candidate();
  f.record(b.id);
  f.review(b.id, [{ ...major, status: 'resolved' }]).seal();
  const status = f.status();
  assert.equal(status.ready, true);
  assert.equal(status.repair, undefined);
  assert.deepEqual(status.unresolved, []);
  assert.equal(status.reports[0].status, 'stale');
  assert.deepEqual(remainingFindings(status.reports), [minor]);
  assert.deepEqual(remainingFindingSources(status.reports), [
    { finding: minor, source: status.reports[0], historical: true },
  ]);
  const recheck = JSON.parse(reviewRecheck(status)[0].slice('Recheck prior findings: '.length));
  assert.deepEqual(recheck.ids, ['N']);
  assert.equal(recheck.report, status.reports[1].original);
  assert.deepEqual(recheck.sources, [{ id: 'N', report: status.reports[0].report, original: status.reports[0].original }]);
  assert.equal(f.status().digest, status.digest);
  const resolution = f.review(b.id, [{ ...minor, status: 'resolved' }]);
  resolution.seal();
  assert.deepEqual(remainingFindings(f.status().reports), []);
  assert.deepEqual(reviewRecheck(f.status()), []);
  writeFileSync(resolution.report, 'replaced');
  assert.deepEqual(remainingFindings(f.status().reports), [minor]);
  assert.equal(remainingFindingSources(f.status().reports)[0].source.original, status.reports[0].original);
  writeFileSync(resolution.report, resolution.body);
  const recurred = { ...minor, status: 'recurred' as const, summary: 'Narrow screens wrap again' };
  f.review(b.id, [recurred]).seal();
  const { reports } = f.status();
  assert.deepEqual(remainingFindings(reports), [recurred]);
  assert.deepEqual(remainingFindingSources(reports), [
    { finding: recurred, source: reports.at(-1), historical: false },
  ]);
});

test('Builder can repair missing or broken delivery evidence only with a valid baseline', t => {
  const f = fixture(t);
  const build = () => assertCanBuild(f.ctx, f.approval);
  assert.throws(build, /baseline/);
  f.before();
  assert.doesNotThrow(build);
  const { id } = f.candidate();
  f.record(id);
  f.review(id, [major]).seal();
  writeFileSync(f.session(f.check.output), 'changed');
  assert.deepEqual(f.status().issues, ['Check unit: output changed', 'Unresolved Blocker/Major: F1']);
  assert.doesNotThrow(build);
  f.plan.files.push('new.ts');
  assert.throws(build, /baseline/);
});

function approve(f: ReturnType<typeof fixture>) {
  writeFileSync(f.session('01-requirements.md'), 'Requirements');
  writeFileSync(f.session('02-design.md'), 'Design');
  writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
  for (const gate of [1, 2] as const) {
    f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, gate).id).id;
  }
}

function nextPlan(f: ReturnType<typeof fixture>, files: string[], workspace = f.workspace) {
  Object.assign(f.plan, { files, workspace });
  writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
  f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, 2).id).id;
  const current = approvedPlan(f.ctx);
  ensureBaseline(f.ctx, current);
  return current;
}

function accept(f: ReturnType<typeof fixture>) {
  const plan = approvedPlan(f.ctx);
  const candidate = captureCandidate(f.ctx, plan);
  recordChecks(f.ctx, plan, { candidateId: candidate.id, checks: [{ ...f.check, cwd: plan.plan.workspace }] });
  f.review(candidate.id).seal();
  const delivery = deliveryStatus(f.ctx, plan);
  assert.equal(delivery.ready, true, delivery.summary);
  writeFileSync(f.session('03-review.md'), 'Reviewed.\n' + delivery.deliveryMarker);
  confirmApproval(f.ctx, requestApproval(f.ctx, 3, delivery).id, delivery);
  const status = localStatus(continuitySession(f));
  assert.equal(status.approvals.gate3, true, status.problem ?? status.approvals.reason);
  assert.equal(status.delivery?.digest, delivery.digest);
  return candidate;
}

test('#23: seven uncommitted accepted files do not enlarge the next six-file grant', t => {
  const f = fixture(t, true);
  const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + i + '.ts');
  const first = names('a', 7), second = names('b', 6);
  f.plan.files = first;
  approve(f);
  f.before();
  for (const file of first) writeFileSync(f.file(file), 'accepted');
  const a = accept(f);
  const current = nextPlan(f, second);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, current));
  for (const file of second) writeFileSync(f.file(file), 'next');
  const b = captureCandidate(f.ctx, current);
  assert.notEqual(b.id, a.id);
  assert.equal(deliveryStatus(f.ctx, current).ready, false);
  assert.deepEqual(b.changed, second);
  assert.deepEqual(b.cumulative?.changed, [...first, ...second]);
  const accepted = accept(f);
  assert.equal(accepted.id, b.id);
  const third = nextPlan(f, ['c.ts']);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, third));
  rmSync(f.file(first[0]));
  assert.deepEqual(deliveryStatus(f.ctx, third).outside, [first[0]]);
  assert.throws(() => assertCanBuild(f.ctx, third), /outside approved scope/);
});

test('#23: earlier dispatch grants and damaged evidence cannot authorize later work', t => {
  const f = fixture(t, true);
  approve(f);
  f.before();
  f.runtime([{ role: 'builder', state: 'completed', provider: {}, scope: [f.file('x.ts')] }]);
  writeFileSync(f.file('x.ts'), 'accepted');
  accept(f);
  const current = nextPlan(f, ['x.ts', 'y.ts']);
  writeFileSync(f.file('x.ts'), 'external edit');
  assert.throws(() => assertCanBuild(f.ctx, current), /unattributed/);
  writeFileSync(f.file('x.ts'), 'accepted');
  writeFileSync(f.session(f.check.output), 'damaged');
  assert.throws(() => assertCanBuild(f.ctx, current), /accept|evidence/i);
});

for (const extra of ['check', 'review']) {
  test('#23: appended ' + extra + ' leaves the historical Gate 3 evidence verifiable', t => {
    const f = fixture(t);
    approve(f);
    f.before();
    writeFileSync(f.file('x.ts'), 'accepted');
    const first = accept(f);
    if (extra === 'check') {
      const output = 'logs/second.log';
      writeFileSync(f.session(output), 'new run');
      f.record(first.id, { ...f.check, output, exitCode: 1 });
    } else f.review(first.id, [major]).seal();
    const session = continuitySession(f);
    assert.equal(localStatus(session).approvals.gate3, false);
    nextPlan(f, ['z.ts'], f.ctx.workspace);
    assert.equal(localStatus(session).continuity.workspaces[0].acceptance, 'in_progress');
    const plan = nextPlan(f, ['y.ts']);
    assert.doesNotThrow(() => assertCanBuild(f.ctx, plan));
    writeFileSync(f.file('y.ts'), 'follow-up');
    const second = captureCandidate(f.ctx, plan);
    assert.equal(second.acceptedCandidate, first.id);
    assert.deepEqual(second.changed, ['y.ts']);
    const status = deliveryStatus(f.ctx, plan);
    assert.equal(status.ready, false);
    if (extra === 'review') assert.deepEqual(status.unresolved, [major]);
    writeFileSync(f.session(extra === 'check' ? f.check.output : 'reports/round-1-r1.md'), 'tampered');
    assert.throws(() => assertCanBuild(f.ctx, plan), /Accepted.*evidence changed/);
  });
}

test('capturing another worktree does not age a pending review of unchanged files', t => {
  const f = fixture(t);
  approve(f);
  f.before();
  const first = f.candidate();
  f.record(first.id);
  const pending = f.review(first.id, [major]);
  const other = nextPlan(f, ['other.ts'], f.ctx.workspace);
  captureCandidate(f.ctx, other);
  pending.seal();
  const current = nextPlan(f, ['x.ts']);
  const status = deliveryStatus(f.ctx, current);
  assert.equal(status.reports[0].integrity, 'verified');
  assert.deepEqual(status.unresolved.map(item => item.id), ['F1']);
});

test('#23: acceptance and scope survive A → B → A in one session', t => {
  const f = fixture(t, true);
  approve(f);
  f.before();
  writeFileSync(f.file('x.ts'), 'first');
  accept(f);
  nextPlan(f, ['x.ts'], f.ctx.workspace);
  writeFileSync(path.join(f.ctx.workspace, 'x.ts'), 'second');
  accept(f);
  const current = nextPlan(f, ['next.ts']);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, current));
  const status = localStatus(continuitySession(f));
  assert.deepEqual(status.continuity.workspaces.map(v => v.acceptance), ['in_progress', 'accepted']);
  assert.match(renderStatus(status), /cross-repository/i);
  writeFileSync(path.join(f.ctx.workspace, 'x.ts'), 'changed');
  const detailed = localStatus(continuitySession(f), [], undefined, true);
  assert.equal(detailed.continuity.workspaces[1].acceptance, 'in_progress');
  assert.equal(detailed.continuity.workspaces[1].incremental, 1);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, current));
});

test('#23: restoring accepted bytes after a newer candidate does not revive acceptance when switching trees', t => {
  const f = fixture(t);
  approve(f);
  f.before();
  writeFileSync(f.file('x.ts'), 'accepted');
  accept(f);
  writeFileSync(f.file('x.ts'), 'changed');
  const newer = f.candidate();
  f.record(newer.id);
  f.review(newer.id, [major]).seal();
  writeFileSync(f.file('x.ts'), 'accepted');
  const session = continuitySession(f);
  assert.equal(localStatus(session).approvals.gate3, false);
  nextPlan(f, ['z.ts'], f.ctx.workspace);
  assert.equal(localStatus(session, [], undefined, true).continuity.workspaces[0].acceptance, 'in_progress');
});

test('#23: a newer plan with the same bytes and open findings supersedes recorded acceptance only in that tree', t => {
  const f = fixture(t);
  approve(f);
  f.before();
  accept(f);
  const plan = nextPlan(f, ['x.ts']);
  const a = captureCandidate(f.ctx, plan);
  f.review(a.id, [major]).seal();
  nextPlan(f, ['x.ts'], f.ctx.workspace);
  accept(f);
  const status = localStatus(continuitySession(f), [], undefined, true);
  assert.deepEqual(status.continuity.workspaces.map(row => row.acceptance), ['in_progress', 'accepted']);
  assert.deepEqual(status.delivery?.unresolved, []);
});

test('#23: repair identities are per tree but the second recurrence stops the entire session', () => {
  const reviews = ['a', 'b'].flatMap(workspace => (['open', 'resolved', 'recurred'] as const).map(status => ({
    assignmentId: randomUUID(), workspace, revision: workspace, builders: [workspace], findings: [{ ...major, status }],
  })));
  const result = reviewDecision(reviews, undefined, 'a');
  assert.match(result.blocked!, /Invariant audit/);
  assert.equal(result.rounds, 0);
  assert.equal(reviewDecision(reviews.slice(0, 5), undefined, 'a').unresolved.length, 1);
  assert.equal(reviewDecision(reviews.slice(0, 5), undefined, 'b').unresolved.length, 0);
});

test('#23: pre-checkpoint Gate 3 digests include stale reports from other trees and still require intact evidence', t => {
  const f = fixture(t);
  approve(f);
  f.before();
  const reports: ReturnType<typeof deliveryStatus>['reports'] = [];
  for (const workspace of [f.workspace, f.ctx.workspace]) {
    if (workspace !== f.workspace) nextPlan(f, ['x.ts'], workspace);
    const plan = approvedPlan(f.ctx);
    if (workspace !== f.workspace) {
      const failed = captureCandidate(f.ctx, plan);
      recordChecks(f.ctx, plan, { candidateId: failed.id, checks: [{ ...f.check, cwd: workspace, exitCode: 1 }] });
      f.runtime([{ role: 'builder', state: 'completed', workspace, repairOf: failed.id, scope: [path.join(workspace, 'x.ts')] }]);
      writeFileSync(path.join(workspace, 'x.ts'), 'repaired');
    }
    const candidate = captureCandidate(f.ctx, plan);
    recordChecks(f.ctx, plan, { candidateId: candidate.id, checks: [{ ...f.check, cwd: workspace }] });
    f.review(candidate.id).seal();
    const { ready, summary, digest, lastCandidate, repair, baseBranch, checkpoint, deliveryMarker,
      persistentFindings, gitDrift, staleChecks, ...details } = deliveryStatus(f.ctx, plan);
    assert.equal(details.rounds, workspace === f.workspace ? 0 : 1);
    assert.equal(sha256(JSON.stringify(details)), digest);
    details.reports = [...reports, ...details.reports];
    reports.push(...details.reports.map(row => ({ ...row, status: 'stale' })));
    const legacy = { ready, digest: sha256(JSON.stringify(details)), summary };
    writeFileSync(f.session('03-review.md'), 'Reviewed.\n<!-- dsq-delivery: ' + legacy.digest + ' -->');
    confirmApproval(f.ctx, requestApproval(f.ctx, 3, legacy).id, legacy);
  }
  const session = continuitySession(f);
  const status = localStatus(session, [], undefined, true);
  assert.equal(status.approvals.gate3, true, status.approvals.reason);
  assert.deepEqual(status.continuity.workspaces.map(row => row.acceptance), ['accepted', 'accepted']);
  const current = approvedPlan(f.ctx);
  const verify = () => legacyAcceptance(f.ctx, current.plan, current.id, status.delivery!.digest);
  assert.equal(verify()?.candidateId, status.delivery!.candidateId);
  writeFileSync(f.session(f.check.output), 'changed');
  assert.equal(verify(), undefined);
  assert.equal(localStatus(session).approvals.gate3, false);
  writeFileSync(f.session(f.check.output), 'fixture\n');
  const latest = () => deliveryStatus(f.ctx, approvedPlan(f.ctx));
  writeFileSync(f.session('03-review.md'), 'Clarified summary.\n' + latest().deliveryMarker);
  const again = requestApproval(f.ctx, 3, latest());
  confirmApproval(f.ctx, again.id, latest());
  assert.equal(localStatus(session).approvals.gate3, true);
  writeFileSync(path.join(f.ctx.workspace, 'x.ts'), 'new revision');
  accept(f);
  assert.equal(localStatus(session).delivery?.reports.some(row => row.report.includes('round-1-')), false);
});

test('#23: legacy Git acceptance still verifies after extending a baseline without coverage batches', t => {
  const f = fixture(t, true);
  approve(f);
  legacyGitBaseline(f);
  writeFileSync(f.file('x.ts'), 'first');
  accept(f);
  const current = nextPlan(f, ['y.ts']);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, current));
});

test('#25: base updates are distinct from candidate and tracking branch changes', t => {
  const f = fixture(t, true);
  const commit = (msg: string) => f.gitCommand('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '--quiet', '--allow-empty', '-m', msg);
  commit('first');
  const first = f.gitCommand('rev-parse', 'HEAD');
  commit('second');
  f.gitCommand('update-ref', 'refs/remotes/upstream/main', first);
  f.plan.baseRef = 'upstream/main';
  approve(f);
  assert.match(renderStatus(localStatus(continuitySession(f))), /upstream\/main.*remote unverified/);
  const plan = approvedPlan(f.ctx);
  ensureBaseline(f.ctx, plan);
  const a = captureCandidate(f.ctx, plan);
  const firstStatus = deliveryStatus(f.ctx, plan);
  assert.equal(firstStatus.baseBranch?.status, 'local_match');
  f.gitCommand('update-ref', 'refs/remotes/upstream/main', 'HEAD');
  const current = approvedPlan(f.ctx);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, current));
  assert.equal(captureCandidate(f.ctx, current).id, a.id);
  const observation = deliveryStatus(f.ctx, current).baseBranch!;
  assert.equal(observation.ref, 'upstream/main');
  assert.equal(observation.status, 'changed');
  assert.equal(observation.remoteVerified, false);
  assert.equal(deliveryStatus(f.ctx, current).digest, firstStatus.digest);
  assert.equal(f.gitCommand('for-each-ref', '--format=%(upstream)', 'refs/heads'), '');
  f.gitCommand('update-ref', '-d', 'refs/remotes/upstream/main');
  assert.equal(deliveryStatus(f.ctx, current).baseBranch?.status, 'unknown');
});

test('#25: detect a unique default and pause before a conflicting dispatch', t => {
  const f = fixture(t, true);
  const commit = (name: string) => {
    writeFileSync(f.file('x.ts'), name);
    f.gitCommand('add', 'x.ts');
    f.gitCommand('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', name);
  };
  commit('old');
  f.gitCommand('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  f.gitCommand('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  commit('new');
  approve(f);
  const plan = approvedPlan(f.ctx);
  assert.equal(plan.baseBranch?.ref, 'origin/develop');
  ensureBaseline(f.ctx, plan);
  f.gitCommand('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  const observation = deliveryStatus(f.ctx, plan).baseBranch!;
  assert.deepEqual(observation.overlap, ['x.ts']);
  assert.throws(() => assertCanBuild(f.ctx, plan), /Base branch changed/);
  f.gitCommand('update-ref', 'refs/remotes/fork/main', 'HEAD');
  f.gitCommand('symbolic-ref', 'refs/remotes/fork/HEAD', 'refs/remotes/fork/main');
  assert.equal(nextPlan(f, ['x.ts']).baseBranch?.status, 'unknown');
});

test('#25: a base file can conflict with a planned directory and vice versa', t => {
  const f = fixture(t, true);
  const commit = (name: string) => f.gitCommand('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '--allow-empty', '-qm', name);
  commit('empty');
  f.gitCommand('update-ref', 'refs/remotes/upstream/main', 'HEAD');
  mkdirSync(f.file('api'));
  writeFileSync(f.file('api/x.ts'), 'api');
  writeFileSync(f.file('lib'), 'lib');
  f.gitCommand('add', 'api', 'lib');
  commit('conflicts');
  f.gitCommand('rm', '-qr', 'api', 'lib');
  commit('clean');
  f.plan.files = ['api', 'lib/y.ts'];
  f.plan.baseRef = 'upstream/main';
  approve(f);
  const plan = approvedPlan(f.ctx);
  ensureBaseline(f.ctx, plan);
  f.gitCommand('update-ref', 'refs/remotes/upstream/main', 'HEAD~1');
  assert.deepEqual(deliveryStatus(f.ctx, plan).baseBranch?.overlap, ['api/x.ts', 'lib']);
  assert.throws(() => assertCanBuild(f.ctx, plan), /Base branch changed/);
});

test('#25: a revert during Gate 3 must be compared with the displayed base tip', t => {
  const f = fixture(t, true);
  for (const name of ['first', 'second', 'third']) {
    const file = name === 'third' ? 'unrelated' : 'x.ts';
    writeFileSync(f.file(file), name);
    f.gitCommand('add', file);
    f.gitCommand('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', name);
  }
  const point = (ref: string) => f.gitCommand('update-ref', 'refs/remotes/upstream/main', ref);
  point('HEAD~2');
  f.plan.baseRef = 'upstream/main';
  approve(f);
  f.before();
  const plan = approvedPlan(f.ctx);
  const id = captureCandidate(f.ctx, plan).id;
  f.record(id);
  f.review(id).seal();
  point('HEAD~1');
  const delivery = () => deliveryStatus(f.ctx, plan);
  writeFileSync(f.session('03-review.md'), 'Reviewed.\n' + delivery().deliveryMarker);
  const gate = requestApproval(f.ctx, 3, delivery());
  point('HEAD');
  assert.doesNotThrow(() => previewApproval(f.ctx, gate.id, delivery()));
  point('HEAD~2');
  assert.throws(() => confirmApproval(f.ctx, gate.id, delivery()), /Base branch changed/);
  assert.equal(delivery().candidateId, id);
});

test('Builder and Reviewer seals recheck drafts after the pre-intent workspace scan', t => {
  for (const role of ['builder', 'reviewer'] as const) {
    const f = fixture(t);
    approve(f);
    f.before();
    const id = randomUUID();
    const builder = role === 'builder';
    const fields = builder ? 'files: ["x.ts"]' : 'round: 1\nlens: logic\nreport: reports/round-1-r1.md';
    mkdirSync(f.session('handoffs'));
    writeFileSync(f.session(builder ? 'handoffs/b1.md' : 'handoffs/r1.md'),
      ['assignment_id: ' + id, 'role: ' + role, 'slot: 1', fields].join('\n'));
    const handoff = readHandoff(f.ctx, role, 1);
    const approval = approvedPlan(f.ctx, builder ? id : undefined);
    const candidate = builder ? undefined : f.candidate();
    if (candidate) f.record(candidate.id);
    const task = prepareDispatch(f.ctx, handoff, approval, candidate);
    writeFileSync(f.session(builder ? '02-design.md' : 'plan.json'), 'Changed during scan');
    assert.throws(task.seal, /approval is stale/);
    assert.equal(existsSync(f.session('handoffs/dispatch-' + id + '.md')), false);
  }
});

test('local status preserves accepted evidence and only shows detailed records on request', t => {
  const f = fixture(t);
  approve(f);
  const role = { ...f.ctx.roles.advisor, isolation: 'prompt-only' as const };
  const session = { ...f.ctx, roles: { advisor: role, builder: role, reviewer: role },
    version: 1 as const, ws6: 'abcdef', createdAt: '', updatedAt: '' };
  f.before();
  const { id } = f.candidate();
  f.record(id);
  f.review(id).seal();
  const evidence = f.status();
  const marker = '<!-- dsq-delivery: ' + evidence.digest + ' -->';
  assert.equal(localStatus(session).delivery?.deliveryMarker, marker);
  assert.match(localStatus(session).next, /03-review\.md.*deliveryMarker/);
  writeFileSync(f.session('03-review.md'), 'Ready for offline edits.\n' + marker);
  assert.match(localStatus(session).next, /request Gate 3/);
  assert.deepEqual(f.status(), evidence);
  const gate3 = requestApproval(session, 3, evidence);
  confirmApproval(session, gate3.id, evidence);
  const read = () => ['control/approvals.json', 'evidence/index.json'].map(file => readFileSync(f.session(file), 'utf8'));
  const before = read();
  const status = localStatus(session);
  assert.equal(status.approvals.gate3, true);
  const { repair, ...accepted } = evidence;
  assert.equal(repair, undefined);
  assert.deepEqual(status.delivery, accepted);
  const brief = renderStatus(status);
  assert.match(brief, /Gate 3 accepted/);
  assert.match(brief, /Checks: 1\/1 passed/);
  assert.doesNotMatch(brief, /Decision IDs|Approved scope|npm test|logs\/unit.log/);
  assert.ok(renderStatus(status, true).includes(evidence.summary));
  assert.deepEqual(read(), before);
  writeFileSync(f.session(f.check.output), 'stale');
  const stale = localStatus(session);
  assert.equal(stale.delivery?.deliveryMarker, undefined);
  assert.equal(stale.approvals.gate3, false);
  assert.match(renderStatus(stale), /output changed/);
  assert.deepEqual(read(), before);
});

test('Git candidate covers preexisting staged and dirty files, binary, Unicode, deletion, modes and new paths', t => {
  const f = fixture(t, true);
  f.plan.files.push('old.txt', '新 name');
  writeFileSync(f.file('x.ts'), 'staged before');
  f.gitCommand('add', '--', 'x.ts');
  writeFileSync(f.file('x.ts'), 'dirty original never stored');
  writeFileSync(f.file('old.txt'), 'old');
  writeFileSync(f.file('.gitignore'), 'cache\n');
  f.before();
  assert.equal(readFileSync(f.session('evidence/index.json'), 'utf8').includes('dirty original never stored'), false);
  writeFileSync(f.file('cache'), 'ignored');
  assert.deepEqual(f.status().changed, []);
  writeFileSync(f.file('x.ts'), Buffer.from([0, 1, 0xff]));
  renameSync(f.file('old.txt'), f.file('新 name'));
  f.before();
  const a = f.candidate();
  assert.deepEqual(a.changed, ['old.txt', 'x.ts', '新 name']);
  assert.deepEqual(a.changes.map(file => file.kind), ['deleted', 'modified', 'added']);
  assert.deepEqual(a.checks, f.plan.checks);
  assert.deepEqual(f.candidate(), a);
  assert.equal(f.status().blocked, undefined);
  if (process.platform !== 'win32') {
    chmodSync(f.file('x.ts'), 0o700);
    assert.notEqual(f.candidate().id, a.id);
  }
  writeFileSync(f.file('unapproved-file'), 'outside');
  assert.deepEqual(f.status().outside, ['unapproved-file']);
  assert.match(f.status().blocked!, /scope/);
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /scope/);
  f.gitCommand('add', '--', 'x.ts');
  const drift = f.status();
  assert.match(drift.blocked!, /index/);
  assert.deepEqual(drift.gitDrift, ['Git index changed']);
  assert.deepEqual(drift.outside, ['unapproved-file']);
  assert.deepEqual(readFileSync(f.file('x.ts')), Buffer.from([0, 1, 0xff]));
});

test('Git scope extension reads only new ignored files and leaves full verification to dispatch', t => {
  const f = fixture(t, true);
  writeFileSync(f.file('.gitignore'), 'ignored.ts\n');
  writeFileSync(f.file('ignored.ts'), 'preexisting');
  writeFileSync(f.file('x.ts'), 'tracked');
  f.gitCommand('add', '--', 'x.ts');
  f.before();

  // This tracked path cannot be hashed. Extending the baseline must not
  // read it again, and the independent pre-dispatch scan must still reject it.
  rmSync(f.file('x.ts'));
  mkdirSync(f.file('x.ts'));
  writeFileSync(f.file('visible.ts'), 'added after baseline');
  f.plan.files.push('visible.ts', 'ignored.ts');
  f.before();
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /regular file/);

  rmSync(f.file('x.ts'), { recursive: true });
  writeFileSync(f.file('x.ts'), 'tracked');
  assert.deepEqual(f.status().changed, ['visible.ts']);
  writeFileSync(f.file('ignored.ts'), 'modified after expansion');
  assert.deepEqual(f.candidate().changes.map(row => [row.file, row.kind]),
    [['ignored.ts', 'modified'], ['visible.ts', 'added']]);
});

test('non-Git candidate is explicit, approval-bound and stale after a change after review', t => {
  const f = fixture(t);
  assert.equal(f.status().ready, false);
  assert.equal(existsSync(f.session('evidence')), false);
  f.before();
  writeFileSync(f.file('x.ts'), 'A');
  const a = f.candidate();
  assert.match(f.status().coverage!, /Non-Git/);
  assert.throws(() => f.record('missing'), /candidate/i);
  f.record(a.id);
  assert.equal(f.status().ready, false);
  const review = f.review(a.id);
  review.seal(); review.seal();
  const done = f.status();
  assert.equal(done.ready, true);
  assert.equal(done.reports.length, 1);
  assert.equal(done.digest, f.status().digest);
  writeFileSync(f.session('03-review.md'), 'Only the summary changed.');
  assert.equal(done.digest, f.status().digest);
  writeFileSync(f.file('x.ts'), 'B');
  assert.throws(() => f.record(a.id), /changed/);
  assert.equal(f.status().ready, false);
  const b = f.candidate();
  assert.notEqual(b.id, a.id);
  assert.equal(f.status().checks[0].status, 'stale');
  assert.equal(f.status().reports[0].status, 'stale');
  f.record(b.id);
  f.review(b.id).seal();
  assert.equal(f.status().ready, true);
  f.approval.id = randomUUID();
  assert.equal(f.status().ready, false);
  assert.notEqual(f.candidate().id, b.id);
});

test('returning to earlier bytes creates a fresh candidate and reopens that revision’s severe finding', t => {
  const f = fixture(t);
  f.before();
  const tasks: Record<string, unknown>[] = [];
  const build = (contents: string) => {
    writeFileSync(f.file('x.ts'), contents);
    tasks.push({ id: randomUUID(), role: 'builder', state: 'completed' });
    f.runtime(tasks);
  };
  const resolved = { ...major, status: 'resolved' as const };
  build('A');
  const a = f.candidate();
  f.record(a.id);
  f.review(a.id, [major]).seal();
  const oldOpinion = f.review(a.id, [resolved]);
  build('B');
  const b = f.candidate();
  f.record(b.id);
  f.review(b.id, [resolved]).seal();
  assert.equal(f.status().ready, true);
  assert.equal(f.status().rounds, 1);

  build('A');
  assert.equal(f.status().ready, false);
  assert.equal(f.status().candidateId, undefined);
  assert.deepEqual(f.status().unresolved, [major]);
  assert.throws(() => f.record(a.id), /changed/);
  const restored = f.candidate();
  assert.equal(restored.revision, a.revision);
  assert.notEqual(restored.id, a.id);
  assert.equal(restored.generation, 3);
  assert.deepEqual(restored.builders, tasks.map(task => task.id));
  assert.deepEqual(f.candidate(), restored);
  assert.equal(f.status().checks[0].status, 'stale');
  assert.ok(f.status().reports.every(report => report.status === 'stale'));
  oldOpinion.seal();
  assert.equal(f.status().reports.at(-1)?.integrity, 'stale on receipt');
  f.record(restored.id);
  f.review(restored.id).seal();
  assert.equal(f.status().ready, false);
  assert.deepEqual(f.status().unresolved, [major]);
  const reopened = f.status();
  const [prompt] = reviewRecheck(reopened);
  assert.ok(prompt.includes(reopened.reports[0].original), 'Reopened issue must reference the original review of A');
  assert.ok(prompt.includes(reopened.reports[0].report));
  f.review(restored.id, [resolved]).seal();
  assert.equal(f.status().rounds, 1);
  assert.equal(f.status().ready, true);
});

test('dispatch, receipt collection and sealing bind the report path to its review round and slot', t => {
  const f = fixture(t);
  f.before();
  const { task, body } = f.review(f.candidate().id);
  mkdirSync(f.session('handoffs'));
  for (const [round, slot, report] of [
    [1, 1, 'reports/round-2-r1.md'],
    [1, 1, 'reports/round-1-r2.md'],
    [1, 1, 'reports/round-1-r01.md'],
    [0, 1, 'reports/round-0-r1.md'],
    [1, 100, 'reports/round-1-r100.md'],
  ] as const) {
    const wrong = { ...task, role: 'reviewer' as const, round, slot, report };
    writeFileSync(f.session(report), body);
    writeFileSync(f.session(`handoffs/r${slot}.md`), [
      'assignment_id: ' + task.id, 'role: reviewer', 'slot: ' + slot, 'round: ' + round, 'lens: logic', 'report: ' + report,
    ].join('\n'));
    assert.throws(() => readHandoff(f.ctx, 'reviewer', slot), /review fields|slot/i);
    assert.equal(reportMatches(f.ctx.dir, wrong), false, report);
    assert.throws(() => sealReport(f.ctx, wrong), /report path/);
  }
  assert.equal(reportMatches(f.ctx.dir, { ...task, role: 'reviewer' }), true);
  assert.equal(f.status().reports.length, 0);
});

test('a Reviewer must bind every identity field. A UUID in prose cannot satisfy review', t => {
  const f = fixture(t);
  f.before();
  const { id } = f.candidate();
  f.record(id);
  const a = f.review(id);
  for (const field of ['assignment_id', 'candidateId', 'round', 'slot', 'lens']) {
    writeFileSync(a.report, 'DSQ_REVIEW ' + JSON.stringify({ ...a.line, [field]: 'invalid' }));
    assert.throws(a.seal, /identity/);
  }
  writeFileSync(a.report, 'mismatch-' + a.task.id);
  assert.throws(a.seal, /identity/);
  writeFileSync(a.report, a.task.id + ' No structured receipt.');
  a.seal();
  assert.equal(f.status().reports[0].status, 'unverified');
  assert.equal(f.status().ready, false);
  const b = f.review(id);
  b.seal();
  const { original } = f.status().reports[1];
  assert.equal(readFileSync(f.session(original), 'utf8'), b.body);
  writeFileSync(b.report, b.task.id + ' Replaced');
  assert.equal(f.status().checks[0].status, 'passed');
  assert.equal(f.status().reports[1].status, 'report changed');
  assert.equal(f.status().ready, false);
  writeFileSync(b.report, b.body);
  assert.equal(f.status().ready, true);
  const latest = f.review(id);
  latest.seal();
  rmSync(f.session(f.status().reports[2].original));
  assert.equal(f.status().ready, false);
});

test('verification checks require a known command, output, coherent counts and optional skip reason', t => {
  const f = fixture(t);
  f.plan.review.required = false;
  f.plan.checks.push({ id: 'other', command: 'never run', optional: true });
  f.before();
  const { id } = f.candidate();
  const optional = { ...f.check, id: 'other', command: 'never run', exitCode: null };
  for (const wrong of [{ id: 'missing' }, { command: 'unknown' }, { cwd: 'relative' }, { source: 'untrusted' },
    { exitCode: null, reason: 'required check' }, { output: '../outside' }, { passed: -1 }, optional,
    { ...optional, reason: 'unavailable', passed: 1, failed: 0, skipped: 1 }]) {
    assert.throws(() => f.record(id, { ...f.check, ...wrong }));
  }
  assert.throws(() => f.record(id, f.check, f.check), /duplicate/);
  f.record(id, { ...optional, reason: 'optional environment missing' }, { ...f.check, exitCode: 1 });
  assert.equal(f.status().ready, false);
  f.record(id, { ...f.check, passed: 1, failed: 0, skipped: 0 });
  assert.equal(f.status().ready, true);
  writeFileSync(f.session('logs/unit.log'), 'changed');
  assert.equal(f.status().ready, false);
  assert.match(f.status().checks[0].status, /output/);
});

test('successful zero-test claims cannot pass on import or from an older ledger', t => {
  const f = fixture(t);
  delete f.plan.checks[0].source; // Legacy reports allowed any recorded source.
  f.plan.review.required = false;
  f.plan.checks.push({ id: 'build', command: 'npm run build' }, { id: 'extra', command: 'npm run extra', optional: true });
  f.before();
  const { id } = f.candidate();
  const empty = { passed: 0, failed: 0, skipped: 0 };
  const build = { ...f.check, ...f.plan.checks[1] };
  const extra = { ...f.check, ...f.plan.checks[2], ...empty, exitCode: null, reason: 'optional platform unavailable' };
  for (const source of ['self', 'independent', 'ci', 'human']) {
    assert.throws(() => f.record(id, { ...f.check, source, ...empty }), /no tests/i);
  }
  f.record(id, { ...f.check, ...empty, exitCode: 1 }, build, extra);
  assert.deepEqual(f.status().checks.map(check => check.status), ['failed', 'passed', 'skipped']);
  assert.equal(f.status().ready, false);
  f.record(id, { ...f.check, ...empty, passed: 1 });
  assert.equal(f.status().ready, true);

  // Reproduce a result accepted by an older CLI. Reading it cannot grant acceptance.
  const file = f.session('evidence/index.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(state.results.at(-1), empty);
  writeFileSync(file, JSON.stringify(state));
  const status = f.status();
  assert.match(status.checks[0].status, /no tests/i);
  assert.equal(status.ready, false);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(state));
});

test('local check locations must be real candidate directories. External results stay explicitly human-verifiable', t => {
  const f = fixture(t);
  delete f.plan.checks[0].source;
  f.plan.review.required = false;
  f.before();
  const { id } = f.candidate();
  writeFileSync(f.file('ordinary'), 'not a directory');
  const cwd = f.file('nested');
  mkdirSync(cwd);
  for (const source of ['self', 'independent']) {
    for (const invalid of [f.ctx.workspace, f.file('missing'), f.file('ordinary')]) {
      assert.throws(() => f.record(id, { ...f.check, source, cwd: invalid }), /worktree/);
    }
    f.record(id, { ...f.check, source, cwd });
    assert.equal(f.status().ready, true);
  }
  renameSync(cwd, f.file('moved'));
  assert.equal(f.status().checks[0].status, 'cwd changed');
  for (const source of ['ci', 'human']) {
    f.record(id, { ...f.check, source, cwd: f.ctx.workspace });
    assert.match(f.status().summary, /External evidence.*human Gate 3/);
  }
});

test('a late resolution cannot close an open finding from a newer candidate or a changed worktree', t => {
  const f = fixture(t);
  f.before();
  const a = f.candidate();
  const resolved = { ...major, status: 'resolved' as const };
  const late = f.review(a.id, [resolved]);
  writeFileSync(f.file('x.ts'), 'B');
  const b = f.candidate();
  f.review(b.id, [major]).seal();
  f.record(b.id);
  late.seal();
  assert.equal(f.status().reports[1].integrity, 'stale on receipt');
  assert.equal(f.status().ready, false);
  assert.deepEqual(f.status().unresolved, [major]);
  const afterChange = f.review(b.id, [resolved]);
  writeFileSync(f.file('x.ts'), 'C');
  afterChange.seal();
  writeFileSync(f.file('x.ts'), 'B');
  f.review(b.id).seal();
  assert.deepEqual(f.status().unresolved, [major]);
  f.review(b.id, [resolved]).seal();
  assert.equal(f.status().ready, true);
});

test('a damaged historical resolution never erases a severe finding, even with a clean current opinion', t => {
  const f = fixture(t);
  f.before();
  const a = f.candidate();
  f.review(a.id, [major]).seal();
  const resolved = { ...major, status: 'resolved' as const };
  const closure = f.review(a.id, [resolved]);
  closure.seal();
  writeFileSync(f.file('x.ts'), 'B');
  const b = f.candidate();
  f.record(b.id);
  f.review(b.id).seal();
  assert.equal(f.status().ready, true);
  for (const file of [closure.report, f.session(f.status().reports[1].original)]) {
    writeFileSync(file, 'damaged');
    assert.deepEqual(f.status().unresolved, [major]);
    assert.equal(f.status().ready, false);
    writeFileSync(file, closure.body);
    assert.equal(f.status().ready, true);
  }
});

test('current evidence rejects symlinked log directories and report files', t => {
  const f = fixture(t);
  f.before();
  const { id } = f.candidate();
  try { symlinkSync(f.workspace, f.session('linked'), 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Symlinks unavailable'); throw error; }
  writeFileSync(f.file('secret'), 'outside');
  assert.throws(() => f.record(id, { ...f.check, output: 'linked/secret' }), /safely/);
  symlinkSync(f.ctx.workspace, f.file('escape'), 'dir');
  assert.throws(() => f.record(id, { ...f.check, cwd: f.file('escape') }), /worktree/);
  const a = f.review(id);
  rmSync(a.report);
  symlinkSync(f.file('secret'), a.report);
  assert.throws(a.seal, /regular/);
});

test('a plan is not a dispatch. Unassigned net changes stop writes, even within the approved scope', t => {
  const f = fixture(t);
  f.plan.files.push('y.ts');
  f.before();
  const builder = { id: randomUUID(), role: 'builder', provider: {}, state: 'completed', scope: [f.file('x.ts')] };
  f.runtime([builder]);
  writeFileSync(f.file('y.ts'), 'unassigned');
  assert.deepEqual(f.status().outside, []);
  assert.deepEqual(f.status().unattributed, ['y.ts']);
  assert.match(f.status().blocked!, /unattributed/);
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /unattributed/);
  f.runtime([builder, { ...builder, id: randomUUID(), state: 'preparing', provider: undefined, scope: [f.file('y.ts')] }]);
  assert.match(f.status().blocked!, /unattributed/);
  f.runtime([builder, { ...builder, id: randomUUID(), state: 'intent', scope: [f.file('y.ts')] }]);
  assert.equal(f.status().blocked, undefined);
});

test('narrowing a non-Git plan still checks its earlier files without reporting a false deletion', t => {
  const f = fixture(t);
  f.plan.files.push('other.txt');
  writeFileSync(f.file('other.txt'), 'preexisting');
  f.before();
  f.plan.files.pop();
  assert.deepEqual(f.status().changed, []);
  writeFileSync(f.file('other.txt'), 'changed');
  assert.deepEqual(f.status().outside, ['other.txt']);
});

test('extending non-Git coverage records existing newly approved files without resetting the original baseline', t => {
  const f = fixture(t);
  writeFileSync(f.file('y.ts'), 'preexisting');
  f.before();
  const first = { role: 'builder', state: 'completed', id: randomUUID(), approvalId: f.approval.id, provider: {}, scope: [f.file('x.ts')] };
  f.runtime([first]);
  writeFileSync(f.file('x.ts'), 'built');
  f.candidate();
  f.plan.files.push('y.ts');
  f.approval.id = randomUUID();
  assert.deepEqual(f.status().uncovered, ['y.ts']);
  assert.deepEqual(f.status().changed, ['x.ts']);
  assert.equal(f.status().blocked, undefined);
  assert.throws(f.candidate, /extend the baseline/);
  f.before();
  const expanded = f.status();
  assert.equal(expanded.blocked, undefined);
  assert.deepEqual(expanded.changed, ['x.ts']);
  assert.deepEqual(expanded.coverageHistory!.map(batch => batch.files), [['x.ts'], ['y.ts']]);
  assert.ok(expanded.summary.includes(expanded.coverageHistory![1].capturedAt));
  writeFileSync(f.file('y.ts'), 'different');
  f.before();
  assert.deepEqual(f.status().unattributed, ['y.ts']);
  assert.deepEqual(f.status().coverageHistory, expanded.coverageHistory);
  f.runtime([first, { ...first, id: randomUUID(), approvalId: f.approval.id, scope: [f.file('y.ts')] }]);
  assert.equal(f.status().blocked, undefined);
  assert.deepEqual(f.candidate().changes.map(file => file.kind), ['added', 'modified']);
});

test('a previously absent file stays covered across scope removal and reapproval', t => {
  const f = fixture(t);
  f.plan.files.push('later.ts');
  f.before();
  f.runtime([{ role: 'builder', id: randomUUID(), state: 'completed', provider: {}, scope: [f.file('x.ts')] }]);
  f.plan.files.pop();
  writeFileSync(f.file('later.ts'), 'outside');
  f.before();
  assert.deepEqual(f.status().outside, ['later.ts']);
  f.plan.files.push('later.ts');
  f.approval.id = randomUUID();
  f.before();
  assert.deepEqual(f.status().unattributed, ['later.ts']);
  assert.equal(f.status().changes[0].kind, 'added');
  assert.equal(f.status().coverageHistory!.length, 1);
});

test('a new review of unchanged code requires a fresh delivery marker', t => {
  const f = fixture(t);
  approve(f);
  f.before();
  const { id } = f.candidate();
  f.record(id);
  f.review(id).seal();
  const first = f.status();
  assert.ok(first.deliveryMarker);
  writeFileSync(f.session('03-review.md'), 'Saved edits persist.\n' + first.deliveryMarker);
  f.review(id).seal();
  const next = f.status();
  assert.equal(next.ready, true);
  assert.equal(next.candidateId, first.candidateId);
  assert.notEqual(next.deliveryMarker, first.deliveryMarker);
  assert.throws(() => requestApproval(f.ctx, 3, next), /stale delivery marker/);
  assert.equal(f.status().summary, next.summary);
});

test('in-flight assignments exclude Gate 3 and active writes exclude capture, without blocking disjoint work', t => {
  const f = fixture(t);
  f.before();
  const { id } = f.candidate();
  f.record(id);
  f.review(id).seal();
  for (const state of ['preparing', 'intent', 'dispatch_unknown', 'blocked']) {
    f.runtime([{ id: randomUUID(), role: 'builder', state }]);
    assert.throws(f.candidate, /active/);
    assert.equal(f.status().ready, false);
    assert.equal(f.status().blocked, undefined);
    f.runtime([{ id: randomUUID(), role: 'reviewer', state }]);
    assert.equal(f.candidate().id, id);
    assert.equal(f.status().ready, false);
  }
  f.runtime([]);
  assert.equal(f.status().ready, true);
});

test('strict review compares the Reviewer with every contributing Builder including unavailable provenance', t => {
  const f = fixture(t);
  f.plan.roles.reviewer = { ...f.plan.roles.reviewer, provider: 'review' };
  f.plan.review.differentProvider = true;
  f.before();
  const { id } = f.candidate();
  f.record(id);
  f.review(id).seal();
  const b = { role: 'builder', state: 'completed', builderProvider: 'another' };
  f.runtime([b]);
  assert.equal(f.status().ready, true);
  for (const builderProvider of [undefined, 'unknown', 'REVIEW']) {
    f.runtime([b, { ...b, builderProvider }]);
    assert.equal(f.status().ready, false);
  }
});

test('strict review excludes a failed preparation but retains earlier send attempts', t => {
  const f = fixture(t);
  f.plan.roles.reviewer = { ...f.plan.roles.reviewer, provider: 'review' };
  f.plan.review.differentProvider = true;
  f.before();
  const prior = { id: randomUUID(), role: 'builder', approvalId: randomUUID(), state: 'failed', scope: [f.file('x.ts')] };
  const current = { ...prior, id: randomUUID(), approvalId: f.approval.id, state: 'completed', provider: {}, builderProvider: 'another' };
  f.runtime([prior, current]);
  const { id } = f.candidate();
  f.record(id);
  f.review(id).seal();
  assert.equal(f.status().ready, true);
  for (const state of ['failed', 'dispatch_unknown', 'interrupted', 'completed']) {
    f.runtime([{ ...prior, state, provider: {} }, current]);
    assert.match(f.status().issues.join(' '), /Independent model provider/);
    assert.equal(f.status().ready, false);
  }
});

test('explicit recurrence number two requires invariant audit. Re-reading a report and fresh opinions do not increment', () => {
  const reports = (['open', 'resolved', 'recurred', 'resolved', 'recurred'] as const).map(status => ({
    assignmentId: randomUUID(), revision: 'constant', builders: ['one'], findings: [{ ...major, status }],
  }));
  assert.equal(reviewDecision(reports.slice(0, -1)).blocked, undefined);
  const decision = reviewDecision([...reports, ...reports]);
  assert.equal(decision.rounds, 0);
  assert.match(decision.blocked!, /Invariant audit/);
  assert.equal(reviewDecision(reports, reports[4].assignmentId).blocked, undefined);
  assert.equal(reviewDecision([...reports.slice(0, 2), { ...reports[2], findings: [major] }]).unclassified.length, 1);
});

test('damaging a prior proof of repair cannot cancel an invariant audit', t => {
  const f = fixture(t);
  f.before();
  const { id } = f.candidate();
  for (const status of ['open', 'resolved', 'recurred', 'resolved', 'recurred'] as const) {
    f.review(id, [{ ...major, status }]).seal();
  }
  assert.match(f.status().blocked!, /Invariant audit/);
  rmSync(f.session(f.status().reports[3].original));
  assert.match(f.status().blocked!, /Invariant audit/);
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /Invariant audit/);
});

function repairFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  approve(f);
  f.before();
  const approval = approvedPlan(f.ctx);
  const tasks: Record<string, unknown>[] = [];
  const build = () => assertCanBuild(f.ctx, approval, randomUUID());
  const implement = (repairOf?: string) => {
    assert.equal(build(), repairOf);
    tasks.push({ id: randomUUID(), role: 'builder', state: 'completed', repairOf });
    f.runtime(tasks);
    writeFileSync(f.file('x.ts'), String(tasks.length));
    return f.candidate().id;
  };
  const fail = (id: string) => f.record(id, { ...f.check, exitCode: 1 });
  return { ...f, build, implement, fail, tasks };
}

test('a repair without a reproduction cannot inherit earlier Builder testimony', t => {
  const f = repairFixture(t);
  const id = randomUUID();
  f.tasks.push({ id, role: 'builder', state: 'completed',
    reproduction: { baseline: 'fixture', before: 'fail', after: 'pass' } });
  f.runtime(f.tasks);
  const first = f.candidate();
  assert.equal(first.builderReproductions?.[0].assignmentId, id);
  f.fail(first.id);
  f.implement(first.id);
  assert.equal(f.candidate().builderReproductions, undefined);
});

test('failed mandatory checks consume the repair budget even when no review can start', t => {
  const f = repairFixture(t);
  let id = f.implement();
  for (let round = 0; round < 3; round++) {
    f.fail(id);
    f.fail(id);
    assert.equal(f.candidate().id, id);
    assert.equal(f.status().rounds, round);
    assert.throws(() => reviewBasis(f.ctx, f.candidate()), /mandatory check/);
    id = f.implement(id);
  }
  assert.equal(f.status().blocked, undefined);
  f.fail(id);
  assert.match(f.status().blocked!, /Retrospective.*unit/);
  assert.throws(f.build, /Retrospective/);
  assert.match(localStatus(continuitySession(f)).next, /Retrospective/);
  writeFileSync(f.session('retrospective.md'), 'Failure, causes, options');
  const request = retrospectiveRequest(f.ctx, f.approval);
  assert.match(request.summary, new RegExp(id));
  acknowledgeRetrospective(f.ctx, f.approval, request.digest);
  assert.equal(f.status().rounds, 0);
  const next = f.implement(id);
  f.record(next);
  f.review(next).seal();
  assert.equal(f.status().rounds, 1);
  assert.ok(f.status().ready);
});

for (const outcome of ['resolved', 'failed', 'open'] as const) {
  test('checks and independent review share three rounds, final outcome ' + outcome, t => {
    const f = repairFixture(t);
    const first = f.implement();
    f.fail(first);
    const second = f.implement(first);
    f.record(second);
    f.review(second, [major]).seal();
    f.review(second, [major]).seal();
    assert.equal(f.status().rounds, 1);
    const third = f.implement(second);
    f.fail(third);
    assert.equal(f.status().rounds, 2);
    const last = f.implement(third);
    assert.equal(f.status().rounds, 3);
    assert.equal(f.status().blocked, undefined);
    if (outcome === 'failed') f.fail(last);
    else {
      f.record(last);
      assert.equal(f.status().blocked, undefined);
      f.review(last, [{ ...major, status: outcome }]).seal();
    }
    assert.equal(f.status().ready, outcome === 'resolved');
    if (outcome === 'resolved') return;
    assert.throws(f.build, /Retrospective/);
    if (outcome === 'failed') f.record(last);
    else f.review(last, [{ ...major, status: 'resolved' }]).seal();
    assert.throws(f.build, /Retrospective/);
    writeFileSync(f.session('retrospective.md'), 'Summary of failed repairs');
    acknowledgeRetrospective(f.ctx, f.approval, retrospectiveRequest(f.ctx, f.approval).digest);
    assert.equal(f.status().rounds, 0);
    assert.equal(f.status().blocked, undefined);
  });
}

test('failed evidence cannot be consumed twice by a no-op repair or concurrent task', t => {
  const f = repairFixture(t);
  const id = f.implement();
  f.fail(id);
  const task = { id: randomUUID(), role: 'builder', state: 'preparing', repairOf: id };
  f.runtime([...f.tasks, task]);
  assert.throws(f.build, /ongoing/);
  writeFileSync(f.file('x.ts'), 'repair in progress');
  assert.throws(f.build, /ongoing/);
  writeFileSync(f.file('x.ts'), '1');
  task.state = 'completed';
  f.runtime([...f.tasks, task]);
  assert.equal(f.candidate().id, id);
  assert.throws(f.build, /already dispatched/);
  assert.match(localStatus(continuitySession(f)).next, new RegExp('no new candidate after repair ' + task.id));
  assert.equal(f.status().rounds, 0);
});

test('receipt failure, interruption and external edits cannot erase a repair already attempted', t => {
  const f = repairFixture(t);
  let id = f.implement();
  for (const [index, state] of ['failed', 'interrupted', 'completed'].entries()) {
    f.fail(id);
    f.tasks.push({ id: randomUUID(), role: 'builder', state: 'failed', repairOf: id });
    f.runtime(f.tasks);
    assert.equal(f.build(), id, 'a startup failure has no send intent');
    f.tasks.push({ id: randomUUID(), role: 'builder', state, provider: { instance: 'builder' },
      scope: [f.file('x.ts')], repairOf: id });
    f.runtime(f.tasks);
    writeFileSync(f.file('x.ts'), state);
    id = f.candidate().id;
    assert.equal(f.status().rounds, index + 1);
    writeFileSync(f.file('x.ts'), state + ' edited');
    id = f.candidate().id;
    assert.equal(f.status().rounds, index + 1);
  }
  f.fail(id);
  assert.throws(f.build, /Retrospective/);
});

test('a third failed automatic repair blocks further writes across approval changes until explicit retrospective confirmation', t => {
  const f = fixture(t);
  approve(f);
  f.before();
  const tasks: Record<string, unknown>[] = [];
  for (let i = 0; i <= 3; i++) {
    writeFileSync(f.file('x.ts'), String(i));
    tasks.push({ id: randomUUID(), role: 'builder', state: 'completed' });
    f.runtime(tasks);
    const { id } = f.candidate();
    const a = f.review(id, [major]);
    a.seal(); a.seal();
    f.review(id, []).seal();
    assert.equal(f.status().rounds, i);
    assert.equal(f.status().unresolved.length, 1);
  }
  const stopped = localStatus(continuitySession(f));
  assert.deepEqual(stopped.continuity.changes.persistentFindings, ['F1']);
  assert.match(stopped.next, /Retrospective/);
  f.approval.id = randomUUID();
  const retro = f.session('retrospective.md');
  writeFileSync(retro, 'Initial root cause');
  assert.match(f.status().blocked!, /Retrospective/);
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /Retrospective/);
  const request = () => retrospectiveRequest(f.ctx, f.approval);
  const before = request();
  const { rounds, unresolved, unclassified, blocked } = f.status();
  assert.equal(before.digest, sha256(JSON.stringify([f.approval.id, before.after, { rounds, unresolved, unclassified, blocked }, before.body])));
  writeFileSync(retro, 'Changed cause');
  assert.throws(() => acknowledgeRetrospective(f.ctx, f.approval, before.digest), /changed/);
  assert.match(f.status().blocked!, /Retrospective/);
  acknowledgeRetrospective(f.ctx, f.approval, request().digest);
  assert.equal(f.status().blocked, undefined);
  assert.doesNotThrow(() => assertCanBuild(f.ctx, f.approval));
  assert.equal(f.status().rounds, 0);
  assert.equal(f.status().unresolved.length, 1);
  assert.equal(f.status().persistentFindings, undefined);
  assert.throws(request, /No pending/);
  const ledger = JSON.parse(readFileSync(f.session('evidence/index.json'), 'utf8'));
  rmSync(f.session(ledger.restarts[0].original));
  assert.match(f.status().blocked!, /Retrospective/);
});

test('a later opinion cannot undo an already required retrospective', () => {
  const attempts = [0, 1, 2, 3].map(i => ({
    assignmentId: randomUUID(), revision: String(i), builders: [String(i)], findings: [major],
  }));
  const correction = { ...attempts[3], assignmentId: randomUUID(), findings: [{ ...major, status: 'resolved' as const }] };
  const final = reviewDecision([...attempts, correction]);
  assert.deepEqual(final.unresolved, []);
  assert.match(final.blocked!, /Retrospective/);
});

test('final review binds mandatory results, keeps old findings and requires explicit re-resolution', t => {
  const f = fixture(t);
  f.plan.checks[0].counts = true;
  f.before();
  const candidate = f.candidate();
  const record = (passed: number) => f.record(candidate.id, { ...f.check, passed, failed: 0, skipped: 0 });
  assert.throws(() => f.record(candidate.id), /counts/);
  assert.throws(() => reviewBasis(f.ctx, candidate), /mandatory/);
  record(2);
  mkdirSync(f.session('handoffs'));
  function bind(findings: Finding[]) {
    const { digest, contents } = reviewBasis(f.ctx, candidate);
    const snapshot = f.session('handoffs/evidence-' + digest + '.json');
    writeFileSync(snapshot, contents);
    const review = f.review(candidate.id, findings);
    return { snapshot, seal: () => sealReport(f.ctx, { ...review.task, evidence: digest }) };
  }
  const resolved = { ...major, status: 'resolved' as const };
  bind([major]).seal();
  bind([resolved]).seal();
  const accepted = f.status();
  assert.ok(accepted.ready);
  const inFlight = bind([resolved]);
  record(3);
  assert.equal(f.status().reports[1].status, 'evidence changed');
  inFlight.seal();
  assert.equal(f.status().reports[2].status, 'stale on receipt');
  bind([]).seal();
  assert.deepEqual(f.status().unresolved, [major]);
  assert.equal(f.status().ready, false);
  const last = bind([resolved]);
  last.seal();
  assert.equal(f.status().rounds, 0);
  assert.equal(f.status().ready, true);
  assert.notEqual(f.status().digest, accepted.digest);
  writeFileSync(last.snapshot, 'edited after review');
  assert.equal(f.status().ready, false);
  assert.deepEqual(f.status().unresolved, [major]);
  writeFileSync(f.file('x.ts'), 'Candidate B');
  const second = f.candidate();
  f.record(second.id, { ...f.check, passed: 4, failed: 0, skipped: 0 });
  f.review(second.id).seal();
  assert.deepEqual(f.status().unresolved, [major], 'A new candidate cannot restore invalidated resolutions');
  assert.equal(f.status().ready, false);
  f.review(second.id, [resolved]).seal();
  assert.equal(f.status().ready, true);
});

test('old approvals remain readable but new results invalidate reports without an evidence snapshot', t => {
  const f = fixture(t);
  f.before();
  const { id } = f.candidate();
  f.record(id);
  f.review(id).seal();
  assert.equal(f.status().ready, true);
  f.record(id, { ...f.check, passed: 3, failed: 0, skipped: 0 });
  assert.equal(f.status().reports[0].status, 'evidence changed');
  assert.equal(f.status().ready, false);
});

test('new code cannot revive a legacy resolution superseded by a later check', t => {
  const f = fixture(t);
  f.before();
  const first = f.candidate();
  f.record(first.id);
  f.review(first.id, [major]).seal();
  f.review(first.id, [{ ...major, status: 'resolved' }]).seal();
  assert.equal(f.status().ready, true);
  f.record(first.id, { ...f.check, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(f.status().unresolved, [major]);
  writeFileSync(f.file('x.ts'), 'Modified');
  const next = f.candidate();
  f.record(next.id);
  f.review(next.id).seal();
  assert.deepEqual(f.status().unresolved, [major]);
  assert.equal(f.status().ready, false);
});

test('M1/M4: stale gates retain history, scope drift, unresolved findings and invalid evidence without granting authority', t => {
  const f = fixture(t, true);
  approve(f);
  const role = { ...f.ctx.roles.advisor, isolation: 'prompt-only' as const };
  const session = { ...f.ctx, roles: { advisor: role, builder: role, reviewer: role },
    version: 1 as const, ws6: 'abcdef', createdAt: '', updatedAt: '' };
  f.before();
  writeFileSync(f.file('x.ts'), 'prior work');
  const { id } = f.candidate();
  f.record(id);
  const review = f.review(id, [major]);
  review.seal();
  const before = readFileSync(f.session('evidence/index.json'));
  writeFileSync(f.session('02-design.md'), 'Revised');
  f.plan.files = ['y.ts'];
  f.plan.roles.builder = { cli: 'custom', model: 'node secret-command' };
  writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
  session.roles.builder = { ...role, model: 'node private-default' };
  f.gitCommand('symbolic-ref', 'HEAD', 'refs/heads/continuity');
  writeFileSync(f.session('events.jsonl'), 'x'.repeat(70000) + '\n' +
    JSON.stringify({ type: 'core_restarted', sessionId: 'local', ts: '2026-01-02T00:00:00Z' }) + '\n{');
  const design = localStatus(session);
  assert.equal(design.approvals.gate1, true);
  assert.equal(design.approved, undefined);
  assert.deepEqual(design.continuity.changes.requiredGates, [2]);
  writeFileSync(f.session('01-requirements.md'), 'New scope');
  const status = localStatus(session);
  const { confirmed, changes, completed } = status.continuity;
  assert.deepEqual(changes.requiredGates, [1, 2]);
  assert.deepEqual(changes.staleInputs, ['01-requirements.md', '02-design.md', 'plan.json', 'Session role defaults']);
  assert.deepEqual(changes.outsideDraft, ['x.ts']);
  assert.deepEqual(changes.outsideApproved, []);
  assert.deepEqual(changes.staleChecks, ['unit']);
  assert.deepEqual(changes.staleReviews, [review.task.id]);
  assert.deepEqual(changes.unresolved, [major]);
  assert.match(changes.gitDrift.join(' '), /branch/);
  assert.equal(changes.coreRestartedAt, '2026-01-02T00:00:00Z');
  assert.equal(completed.lastCandidate?.id, id);
  assert.equal(confirmed.requirementsExcerpt, 'Requirements');
  assert.deepEqual(confirmed.lastPlan?.files, ['x.ts']);
  assert.equal(confirmed.decisions.gate2?.active, false);
  assert.equal(status.approvals.gate1, false);
  assert.equal(status.delivery, null);
  assert.doesNotMatch(JSON.stringify(status), /secret-command|private-default/);
  assert.match(renderStatus(status, true), /files removed.*x.ts/);
  assert.match(renderStatus(status, true), /- Requirements\n\+ New scope/);
  assert.throws(() => approvedPlan(session), /stale/);
  assert.deepEqual(readFileSync(f.session('evidence/index.json')), before);
  const approval = (gate: 1 | 2) => confirmApproval(session, requestApproval(session, gate).id);
  approval(1);
  approval(2);
  const current = approvedPlan(session);
  assert.throws(() => assertCanBuild(session, current), /outside approved scope/);
  const renewed = localStatus(session);
  assert.equal(renewed.delivery?.ready, false);
  assert.deepEqual(renewed.continuity.changes.outsideApproved, ['x.ts']);
  assert.equal(renewed.delivery?.checks[0].status, 'stale');
  assert.equal(renewed.delivery?.reports[0].status, 'stale');
  assert.deepEqual(readFileSync(f.session('evidence/index.json')), before);
});

function continuitySession(f: ReturnType<typeof fixture>) {
  const role = { ...f.ctx.roles.advisor, isolation: 'prompt-only' as const };
  return { ...f.ctx, roles: { advisor: role, builder: role, reviewer: role },
    version: 1 as const, ws6: 'abcdef', createdAt: '', updatedAt: '' };
}

test('persistent findings are a read-only continuity hint across approval types and never override recovery', t => {
  const f = fixture(t);
  const session = continuitySession(f);
  approve(f);
  f.before();
  for (const revision of ['A', 'B', 'C']) {
    if (revision === 'B') f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, 'lightweight').id).id;
    writeFileSync(f.file('x.ts'), revision);
    const { id } = f.candidate();
    f.record(id);
    f.review(id, [major]).seal();
  }
  const ledger = f.session('evidence/index.json');
  const before = readFileSync(ledger);
  const current = localStatus(session);
  assert.deepEqual(current.continuity.changes.persistentFindings, ['F1']);
  assert.match(current.next, /revisit the assumptions/);
  assert.match(renderStatus(current), /Open across three reviewed revisions: F1/);
  assert.ok(current.delivery && !('persistentFindings' in current.delivery));
  assert.equal('repair' in current.delivery, false);
  const { digest, ready, summary, lastCandidate, gitDrift, staleChecks, ...details } = current.delivery;
  assert.equal(digest, sha256(JSON.stringify(details)));
  assert.equal(details.rounds, 0);

  const waiting = randomUUID();
  f.runtime([{ id: waiting, role: 'reviewer', slot: 1, state: 'intent' }]);
  assert.ok(localStatus(session).next.includes('collect ' + waiting));
  f.runtime([]);
  writeFileSync(f.session(f.check.output), 'changed');
  assert.match(localStatus(session).next, /output changed/);
  writeFileSync(f.session(f.check.output), 'fixture\n');
  writeFileSync(f.session('02-design.md'), 'revised');
  const stale = localStatus(session);
  assert.equal(stale.delivery, null);
  assert.deepEqual(stale.continuity.changes.persistentFindings, ['F1']);
  assert.match(stale.next, /request Gate/);
  rmSync(f.session(details.reports[1].original));
  assert.equal('persistentFindings' in localStatus(session).continuity.changes, false);
  assert.deepEqual(readFileSync(ledger), before);
});

for (const later of [false, true]) {
  for (const existing of [false, true]) {
    test('SC-04: narrowed Git scope retains ' + (existing ? 'existing' : 'absent') +
      ' ignored paths from ' + (later ? 'later' : 'initial') + ' approval', t => {
      const f = fixture(t, true);
      const session = continuitySession(f);
      const renew = () => {
        writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
        f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, 2).id).id;
      };
      writeFileSync(f.file('.gitignore'), 'ignored.ts\n');
      if (existing) writeFileSync(f.file('ignored.ts'), 'original');
      if (!later) f.plan.files.push('ignored.ts');
      approve(f);
      f.before();
      if (later) {
        writeFileSync(f.file('x.ts'), 'earlier work');
        f.plan.files.push('ignored.ts');
        renew();
        f.before();
        assert.deepEqual(f.status().changed, ['x.ts']);
      }
      if (!existing) writeFileSync(f.file('ignored.ts'), 'new');
      f.plan.files = ['x.ts'];
      renew();
      const expected = existing ? [] : ['ignored.ts'];
      assert.deepEqual(f.status().outside, expected);
      assert.deepEqual(localStatus(session).continuity.changes.outsideApproved, expected);
      const build = () => assertCanBuild(f.ctx, f.approval);
      if (existing) assert.doesNotThrow(build);
      else {
        assert.throws(build, /outside approved scope/);
        const { id } = f.candidate();
        f.record(id);
        f.review(id).seal();
        assert.equal(f.status().ready, false);
        assert.throws(() => requestApproval(f.ctx, 3, f.status()));
      }
      writeFileSync(f.session('02-design.md'), 'changed');
      assert.deepEqual(localStatus(session).continuity.changes.outsideApproved, expected);
    });
  }
}

test('SC-04: a legacy Git baseline uses candidate paths without mutating the ledger on read', t => {
  const f = fixture(t, true);
  writeFileSync(f.file('.gitignore'), 'ignored.ts\n');
  f.plan.files.push('ignored.ts');
  f.before();
  f.candidate();
  const file = f.session('evidence/index.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  delete state.baselines[0].coverage;
  writeFileSync(file, JSON.stringify(state));
  f.plan.files = ['x.ts'];
  writeFileSync(f.file('ignored.ts'), 'unexpected');
  assert.deepEqual(f.status().outside, ['ignored.ts']);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(state));
});

function legacyGitBaseline(f: ReturnType<typeof fixture>) {
  f.before();
  const file = f.session('evidence/index.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(state.candidates, []);
  delete state.baselines[0].coverage;
  writeFileSync(file, JSON.stringify(state));
  return file;
}

for (const scenario of ['narrow directly', 'retry broad scope', 'approval history alone']) {
  test('SC-04: v0.8.0 Git upgrade before the first candidate: ' + scenario, t => {
    const f = fixture(t, true);
    const session = continuitySession(f);
    writeFileSync(f.file('x.ts'), 'tracked');
    writeFileSync(f.file('.gitignore'), 'ignored.ts\n');
    f.gitCommand('add', '--', 'x.ts', '.gitignore');
    f.plan.files.push('ignored.ts');
    approve(f);
    const file = legacyGitBaseline(f);
    const before = readFileSync(file);
    if (scenario !== 'approval history alone') {
      f.runtime([{ id: randomUUID(), role: 'builder', slot: 1, state: 'completed',
        provider: { address: 't1' }, scope: [f.file('ignored.ts')] }]);
    }
    writeFileSync(f.file('ignored.ts'), 'Builder addition');
    if (scenario === 'retry broad scope') {
      f.before();
      assert.deepEqual(f.status().changed, ['ignored.ts']);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).baselines[0].data.files['ignored.ts'], undefined);
    }
    f.plan.files = ['x.ts'];
    writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
    assert.deepEqual(localStatus(session).continuity.changes.outsideDraft, ['ignored.ts']);
    f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, 2).id).id;
    const current = localStatus(session);
    assert.equal(current.approvals.gate2, true);
    assert.deepEqual(current.delivery?.outside, ['ignored.ts']);
    assert.deepEqual(current.continuity.changes.outsideApproved, ['ignored.ts']);
    assert.deepEqual(current.continuity.changes.outsideDraft, ['ignored.ts']);
    assert.throws(() => assertCanBuild(f.ctx, f.approval), /outside approved scope/);
    if (scenario !== 'retry broad scope') assert.deepEqual(readFileSync(file), before);
    const { id } = f.candidate();
    f.record(id);
    f.review(id).seal();
    assert.equal(f.status().ready, false);
    assert.throws(() => requestApproval(f.ctx, 3, f.status()));
    writeFileSync(f.session('02-design.md'), 'changed');
    assert.deepEqual(localStatus(session).continuity.changes.outsideApproved, ['ignored.ts']);
  });
}

test('SC-04: legacy coverage recovers only same-workspace Builder scopes without an approval ledger', t => {
  const f = fixture(t, true);
  writeFileSync(f.file('.gitignore'), '*.ignored\n');
  legacyGitBaseline(f);
  const task = { role: 'builder', state: 'completed', provider: { address: 't1' } };
  f.runtime([{ ...task, scope: [f.file('builder.ignored')] },
    { ...task, role: 'reviewer', scope: [f.file('reviewer.ignored')] },
    { ...task, workspace: f.ctx.workspace, scope: [path.join(f.ctx.workspace, 'other.ignored')] }]);
  for (const name of ['builder', 'reviewer', 'other']) writeFileSync(f.file(name + '.ignored'), 'new');
  assert.deepEqual(f.status().outside, ['builder.ignored']);
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /outside approved scope/);
});

test('SC-05: stale design and requirements keep findings reopened by a return to revision A', t => {
  const f = fixture(t);
  approve(f);
  const session = continuitySession(f);
  f.before();
  for (const revision of ['A', 'B']) {
    writeFileSync(f.file('x.ts'), revision);
    const { id } = f.candidate();
    f.record(id);
    f.review(id, [revision === 'A' ? major : { ...major, status: 'resolved' }]).seal();
  }
  assert.deepEqual(f.status().unresolved, []);
  writeFileSync(f.file('x.ts'), 'A');
  assert.deepEqual(f.status().unresolved, [major]);
  for (const draft of ['02-design.md', '01-requirements.md']) {
    writeFileSync(f.session(draft), 'changed');
    const status = localStatus(session);
    assert.equal(status.approvals.gate1, draft === '02-design.md');
    assert.equal(status.approvals.gate2, false);
    assert.equal(status.delivery, null);
    assert.deepEqual(status.continuity.changes.unresolved, [major]);
    assert.throws(() => approvedPlan(session), /stale/);
  }
});

for (const gate of [2, 'lightweight'] as const) {
  function prepare(t: { after(fn: () => void): void }) {
    const f = fixture(t, true);
    writeFileSync(f.file('x.ts'), 'tracked');
    writeFileSync(f.file('.gitignore'), 'ignored.ts\n');
    f.gitCommand('add', '--', 'x.ts', '.gitignore');
    writeFileSync(f.session('01-requirements.md'), 'Requirements');
    writeFileSync(f.session('02-design.md'), 'Design');
    if (gate === 2) confirmApproval(f.ctx, requestApproval(f.ctx, 1).id);
    const renew = (files: string[]) => {
      f.plan.files = files;
      writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
      f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, gate).id).id;
    };
    const completed = () => ({ id: randomUUID(), role: 'builder', slot: 1, state: 'completed',
      provider: { address: 't1' }, approvalId: f.approval.id, scope: [f.file('x.ts')] });
    return { f, session: continuitySession(f), renew, completed };
  }

  for (const sequence of ['narrow before first dispatch', 'expand after first dispatch']) {
    test('SC-04: legacy Git coverage, ' + sequence + ' under ' + gate, t => {
      const { f, session, renew, completed } = prepare(t);
      writeFileSync(f.file('ignored.ts'), 'already here');
      const expand = sequence === 'expand after first dispatch';
      if (!expand) renew(['x.ts', 'ignored.ts']);
      renew(['x.ts']);
      const ledger = legacyGitBaseline(f);
      const before = JSON.parse(readFileSync(ledger, 'utf8')).baselines[0];
      f.runtime([completed()]);
      if (expand) {
        renew(['x.ts', 'ignored.ts']);
        f.before();
        const after = JSON.parse(readFileSync(ledger, 'utf8')).baselines[0];
        assert.ok(after.data.files['ignored.ts']);
        assert.deepEqual(after.coverage.at(-1).files, ['ignored.ts']);
        assert.equal(after.data.files['x.ts'], before.data.files['x.ts']);
        assert.equal(after.capturedAt, before.capturedAt);
      }
      assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')).candidates, []);
      const current = localStatus(session);
      assert.equal(current.approvals.gate2, true);
      assert.deepEqual(current.delivery?.changed, []);
      assert.deepEqual(current.delivery?.outside, []);
      assert.deepEqual(current.delivery?.unattributed, []);
      assert.deepEqual(current.continuity.changes.gitDrift, []);
      assert.doesNotThrow(() => assertCanBuild(f.ctx, approvedPlan(f.ctx)));
      writeFileSync(f.session('02-design.md'), 'changed');
      const stale = localStatus(session);
      assert.equal(stale.approvals.gate2, false);
      assert.deepEqual(stale.continuity.changes.changed, []);
      assert.deepEqual(stale.continuity.changes.outsideApproved, []);
    });
  }

  test('SC-04: failed initial preparation still covers absent ignored paths after narrowing under ' + gate, t => {
    const { f, session, renew, completed } = prepare(t);
    renew(['x.ts', 'ignored.ts']);
    const ledger = legacyGitBaseline(f);
    const failed = { id: randomUUID(), role: 'builder', slot: 1, state: 'failed',
      approvalId: f.approval.id, scope: [f.file('x.ts')] };
    f.runtime([failed]);
    renew(['x.ts']);
    f.runtime([failed, completed()]);
    writeFileSync(f.file('ignored.ts'), 'late addition');
    const prior = readFileSync(ledger);
    const current = localStatus(session);
    assert.deepEqual(current.delivery?.changed, ['ignored.ts']);
    assert.deepEqual(current.continuity.changes.outsideApproved, ['ignored.ts']);
    assert.throws(() => assertCanBuild(f.ctx, approvedPlan(f.ctx)), /outside approved scope/);
    assert.deepEqual(readFileSync(ledger), prior);
    const { id } = f.candidate();
    f.record(id);
    f.review(id).seal();
    assert.deepEqual(f.status().outside, ['ignored.ts']);
    assert.throws(() => requestApproval(f.ctx, 3, f.status()));
    writeFileSync(f.session('02-design.md'), 'stale');
    assert.deepEqual(localStatus(session).continuity.changes.outsideApproved, ['ignored.ts']);
  });

  for (const priorCandidate of [false, true]) {
    test('SC-04: legacy expansion refuses early capture under ' + gate + ', prior candidate=' + priorCandidate, t => {
      const { f, session, renew, completed } = prepare(t);
      writeFileSync(f.file('ignored.ts'), 'preexisting bytes');
      renew(['x.ts']);
      const ledger = legacyGitBaseline(f);
      f.runtime([completed()]);
      const prior = priorCandidate ? f.candidate() : undefined;
      renew(['x.ts', 'ignored.ts']);
      const before = readFileSync(ledger);
      const decisions = readFileSync(f.session('control/approvals.json'));
      assert.throws(f.candidate, /extend the baseline/);
      const current = localStatus(session);
      assert.deepEqual(current.delivery?.uncovered, ['ignored.ts']);
      assert.equal(current.delivery?.lastCandidate?.id, prior?.id);
      assert.deepEqual(current.delivery?.changed, []);
      assert.deepEqual(current.delivery?.unattributed, []);
      assert.throws(() => assertCanBuild(f.ctx, f.approval), /baseline/);
      assert.throws(() => requestApproval(f.ctx, 3, f.status()));
      assert.deepEqual(readFileSync(ledger), before);
      assert.deepEqual(readFileSync(f.session('control/approvals.json')), decisions);
      f.before();
      assert.doesNotThrow(() => assertCanBuild(f.ctx, approvedPlan(f.ctx)));
      assert.deepEqual(f.status().changed, []);
      assert.deepEqual(f.status().uncovered, []);
      const next = f.candidate();
      assert.equal(next.generation, (prior?.generation ?? 0) + 1);
      const saved = JSON.parse(readFileSync(ledger, 'utf8'));
      assert.ok(saved.baselines[0].data.files['ignored.ts']);
      assert.deepEqual(saved.candidates.slice(0, -1), prior ? [prior] : []);
      writeFileSync(f.session('02-design.md'), 'stale');
      const stale = localStatus(session);
      assert.deepEqual(stale.continuity.changes.changed, []);
      assert.deepEqual(stale.continuity.changes.outsideApproved, []);
    });
  }
}

test('SC-04: a dispatched plan retains ignored paths beyond an individual Builder scope', t => {
  const f = fixture(t, true);
  writeFileSync(f.file('.gitignore'), 'ignored.ts\n');
  f.plan.files.push('ignored.ts');
  approve(f);
  legacyGitBaseline(f);
  f.runtime([{ id: randomUUID(), role: 'builder', state: 'completed', provider: { address: 't1' }, scope: [f.file('x.ts')] }]);
  writeFileSync(f.file('ignored.ts'), 'later addition');
  f.plan.files = ['x.ts'];
  writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
  f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, 2).id).id;
  assert.deepEqual(f.status().outside, ['ignored.ts']);
  assert.throws(() => assertCanBuild(f.ctx, f.approval), /outside approved scope/);
});

test('SC-04: without prior dispatch or candidate only the plan at capture counts as observed', t => {
  const f = fixture(t, true);
  writeFileSync(f.file('.gitignore'), '*.ignored\n');
  writeFileSync(f.file('early.ignored'), 'superseded');
  writeFileSync(f.file('late.ignored'), 'preexisting');
  f.plan.files.push('early.ignored');
  approve(f);
  const renew = (name: string) => {
    f.plan.files = ['x.ts', name];
    writeFileSync(f.session('plan.json'), JSON.stringify(f.plan));
    f.approval.id = confirmApproval(f.ctx, requestApproval(f.ctx, 2).id).id;
  };
  renew('observed.ignored');
  const ledger = legacyGitBaseline(f);
  writeFileSync(f.file('observed.ignored'), 'new');
  renew('late.ignored');
  f.before();
  const base = JSON.parse(readFileSync(ledger, 'utf8')).baselines[0];
  assert.ok(base.data.files['late.ignored']);
  assert.deepEqual(f.status().changed, ['observed.ignored']);
  assert.deepEqual(f.status().outside, ['observed.ignored']);
});

function preparedReview(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  approve(f);
  f.before();
  const candidate = f.candidate();
  f.record(candidate.id);
  f.review(candidate.id, [major]).seal();
  const { task } = f.review(candidate.id, [{ ...major, status: 'resolved' }]);
  mkdirSync(f.session('handoffs'));
  const draft = f.session('handoffs/r1.md');
  writeFileSync(draft, [`assignment_id: ${task.id}`, 'role: reviewer', 'slot: 1', 'lens: logic',
    `round: ${task.round}`, `report: ${task.report}`].join('\n'));
  const handoff = readHandoff(f.ctx, 'reviewer', 1);
  const approval = approvedPlan(f.ctx);
  const prepared = prepareDispatch(f.ctx, handoff, approval, candidate);
  let documents: ReturnType<typeof prepared.seal>;
  const seal = () => { documents = prepared.seal(); };
  const { message } = prepared;
  const wire = JSON.parse(message);
  const files = {
    dispatch: wire.handoff, requirements: wire.requirements, design: wire.design,
    evidence: 'handoffs/evidence-' + wire.evidence + '.json', log: f.check.output,
  };
  const receive = () => sealReport(f.ctx, { ...task, documents, digest: handoff.hash, evidence: wire.evidence });
  return { ...f, files, seal, receive, draft, handoff, get documents() { return documents; }, approval };
}

test('review requires the approved candidate and intact inputs before sending intent', t => {
  const f = preparedReview(t);
  assert.throws(() => prepareDispatch(f.ctx, f.handoff, f.approval), /requires a candidate/);
  writeFileSync(f.draft, f.handoff.text + '\n\uFFFD');
  const valid = readHandoff(f.ctx, 'reviewer', 1);
  const pending = prepareDispatch(f.ctx, valid, f.approval, f.candidate());
  writeFileSync(f.draft, Buffer.concat([Buffer.from(f.handoff.text + '\n'), Buffer.from([0xff])]));
  assert.throws(() => readHandoff(f.ctx, 'reviewer', 1), /UTF-8/);
  assert.throws(pending.seal, /handoff changed/);
  for (const kind of ['dispatch', 'requirements', 'design', 'evidence', 'log'] as const) {
    const sample = preparedReview(t);
    const file = sample.session(sample.files[kind]);
    writeFileSync(file, 'conflicting content');
    assert.throws(sample.seal, kind === 'log' ? /unit.*output changed/ : new RegExp(kind));
    assert.equal(readFileSync(file, 'utf8'), 'conflicting content');
  }
});

test('changed review inputs consume the receipt once but cannot close findings or regain validity on restoration', t => {
  for (const kind of ['dispatch', 'requirements', 'design', 'evidence', 'log'] as const) {
    const f = preparedReview(t);
    f.seal();
    const file = f.session(f.files[kind]);
    const original = readFileSync(file);
    writeFileSync(file, 'different bytes');
    f.receive();
    writeFileSync(file, original);
    f.receive();
    const { ready, reports, unresolved } = f.status();
    assert.equal(reports.length, 2);
    assert.match(reports[1].integrity, new RegExp(kind === 'log' ? 'evidence' : kind));
    assert.deepEqual(unresolved, [major]);
    assert.equal(ready, false);
  }
});

test('a bound review uses its original approval and immutable inputs even after draft and slot reuse', t => {
  const f = preparedReview(t);
  f.seal();
  writeFileSync(f.draft, 'unrelated next task');
  writeFileSync(f.session('02-design.md'), 'New design draft');
  confirmApproval(f.ctx, requestApproval(f.ctx, 2).id);
  f.receive();
  assert.equal(f.status().reports[1].integrity, 'verified');
  assert.deepEqual(f.status().unresolved, []);
  assert.equal(deliveryStatus(f.ctx, approvedPlan(f.ctx)).ready, false);
});

test('missing or substituted bindings cannot opt a new review out of verification', t => {
  for (const kind of ['requirements', 'design', 'evidence'] as const) {
    const f = preparedReview(t);
    f.seal();
    if (kind === 'evidence') delete f.documents.evidence;
    else f.documents[kind] = f.documents[kind === 'design' ? 'requirements' : 'design'];
    f.receive();
    assert.match(f.status().reports[1].integrity, new RegExp(kind));
    assert.deepEqual(f.status().unresolved, [major]);
  }
});
