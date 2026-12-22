import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { withStateLock } from '../src/shared/files.js';
import { canonicalWorkspace } from '../src/config.js';
import {
  approvalOutcome, approvalStatus, approvedPlan, bindLightweight, inspectApprovals, confirmApproval, nodeTest, parsePlan, planTemplate, planSummary,
  deliveryExcerpt, previewApproval, requestApproval, returnForDiscussion, sessionDocumentTemplates, setApprovalWait,
  type Context, type Delivery, type Gate, type Plan,
} from '../src/control/approvals.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-approval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'state', 'demo');
  mkdirSync(dir, { recursive: true });
  const tree = (name: string) => {
    const location = path.join(root, name);
    mkdirSync(location);
    return canonicalWorkspace(location);
  };
  const ctx: Context = { dir, workspace: tree('project'), sessionId: 'demo', roles: {
    advisor: { cli: 'tool', model: 'one' }, builder: { cli: 'tool', model: 'two' }, reviewer: { cli: 'tool', model: 'three' },
  } };
  const write = (name: string, value: string | Buffer) => writeFileSync(path.join(dir, name), value);
  const plan: Plan = { ...planTemplate(ctx), files: ['src/a.ts'], checks: [{ id: 'build', command: 'npm run build', source: 'ci' }] };
  write('01-requirements.md', 'Keep the result.\n');
  write('02-design.md', 'Save atomically.\n');
  write('plan.json', JSON.stringify(plan));
  const approve = (gate: Gate, delivery?: Delivery) => {
    if (gate === 3) write(review, draft(delivery!.digest));
    const request = requestApproval(ctx, gate, delivery);
    const preview = previewApproval(ctx, request.id, delivery);
    assert.equal(preview.digest, request.digest);
    return confirmApproval(ctx, request.id, delivery, preview.digest);
  };
  return { ctx, tree, write, plan, approve };
}

// Keep the original v0.6.0 text here so a template change cannot silently drop upgrade coverage.
const req = '01-requirements.md', design = '02-design.md';
const defaultReq = '# Requirements · Gate 1\n\nPending human approval.\n';
const defaultDesign = '# Design & Mandatory Test Matrix · Gate 2\n\nPending human approval.\n';
const review = '03-review.md';
const defaultReview = '# Independent Review · Gate 3\n\nPending human approval.\n';
const marker = (digest: string) => '<!-- dsq-delivery: ' + digest + ' -->';
const draft = (digest: string) => 'Edits survive restart. Offline recovery remains untested.\n' + marker(digest);

function controlFiles(ctx: Context) {
  const dir = path.join(ctx.dir, 'control');
  return existsSync(dir) ? readdirSync(dir).sort().map(name => [name, readFileSync(path.join(dir, name))]) : [];
}

function rejectsWithoutWrites(ctx: Context, action: () => unknown, error: RegExp) {
  const before = controlFiles(ctx);
  assert.throws(action, error);
  assert.deepEqual(controlFiles(ctx), before);
}

// Recreate legacy snapshots with their original matching ledger digests.
function rewriteSnapshots(ctx: Context, edit: (saved: { inputs: Record<string, string>; repairLimit?: number }) => void) {
  const dir = path.join(ctx.dir, 'control');
  const index = path.join(dir, 'approvals.json');
  const state = JSON.parse(readFileSync(index, 'utf8'));
  for (const ref of [...state.history, state.pending]) {
    if (!ref) continue;
    const file = path.join(dir, 'request-' + ref.id + '.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    edit(saved);
    const bytes = JSON.stringify(saved, null, 2) + '\n';
    writeFileSync(file, bytes);
    ref.digest = createHash('sha256').update(bytes).digest('hex');
  }
  writeFileSync(index, JSON.stringify(state));
}

function restoreLegacyDraft(ctx: Context, name: string, value: string) {
  writeFileSync(path.join(ctx.dir, name), value);
  rewriteSnapshots(ctx, saved => { if (name in saved.inputs) saved.inputs[name] = value; });
}

test('a legacy report stays approved without acquiring any execution rights', t => {
  const { ctx, plan, approve } = fixture(t);
  approve(1);
  const previous = approve(2);
  delete plan.checks[0].source;
  restoreLegacyDraft(ctx, 'plan.json', JSON.stringify(plan));
  assert.equal(approvedPlan(ctx).id, previous.id);
  assert.equal(previewApproval(ctx, previous.id).automaticLocal, undefined);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), /Resolve verification access/);
  assert.equal(approvedPlan(ctx).id, previous.id);
});

test('#25: baseRef only accepts literal branch names', t => {
  const { plan } = fixture(t);
  for (const baseRef of ['--upload-pack', 'foo..bar', 'HEAD', 'bad^', 'origin/main~1', 'refs/tags/release', 'x:foo', 'origin/HEAD', 'a\nb']) {
    assert.throws(() => parsePlan(JSON.stringify({ ...plan, baseRef })), /baseRef/);
  }
  for (const baseRef of ['upstream/main', 'refs/heads/release/v2', 'develop']) {
    assert.equal(parsePlan(JSON.stringify({ ...plan, baseRef })).baseRef, baseRef);
  }
});

test('#24: lightweight revisions compare design and scope with the same worktree', t => {
  const { ctx, tree, plan, approve, write } = fixture(t);
  approve('lightweight');
  write('plan.json', JSON.stringify({ ...plan, workspace: tree('second'), files: ['second.ts'] }));
  write(design, 'Second design.');
  approve('lightweight');
  write('plan.json', JSON.stringify(plan));
  write(design, 'First design revised.');
  const details = requestApproval(ctx, 'lightweight').summary;
  assert.match(details, /- Save atomically\./);
  assert.doesNotMatch(details, /Second design|second\.ts|workspace changed/);
});

test('#24: reopening a revised plan shows the last decision, requested changes and exact differences', t => {
  const { ctx, approve, write } = fixture(t);
  approve(1);
  approve(2);
  write(design, 'Save the receipt too.');
  const request = requestApproval(ctx, 2, undefined, Date.now() - 1);
  assert.equal(approvalOutcome(ctx, request, () => { throw Error('unexpected'); }), 'timeout');
  returnForDiscussion(ctx, request.id, request.digest);
  write(design, 'Keep the original receipt.');
  const next = requestApproval(ctx, 2);
  const details = previewApproval(ctx, next.id).summary;
  assert.match(details, /- Save atomically\./);
  assert.match(details, /\+ Keep the original receipt\./);
  const timeline = inspectApprovals(ctx, () => undefined).history.timeline;
  assert.equal(timeline.find(row => row.id === request.id)?.outcome, 'Changes requested');
  assert.throws(() => confirmApproval(ctx, request.id), /superseded/);
});

test('Gate 1 needs only requirements and rejected Gate 2 and lightweight requests preserve a valid pending request', t => {
  const { ctx, write } = fixture(t);
  write(design, defaultDesign);
  for (const text of [defaultReq, defaultReq.replaceAll('\n', '\r\n'), ' \t' + defaultReq + '\n ']) {
    write(req, text);
    rejectsWithoutWrites(ctx, () => requestApproval(ctx, 1), /01-requirements\.md/);
    assert.equal(approvalStatus(ctx).pending, undefined);
  }
  write(req, 'Save edits.');
  const first = requestApproval(ctx, 1);
  assert.equal(first.approved, false);
  assert.equal(approvalStatus(ctx).gate1, false);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), /Gate 1 approval is missing/);
  confirmApproval(ctx, first.id);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), /02-design\.md/);
  assert.equal(approvalStatus(ctx).pending, undefined);
  const pending = requestApproval(ctx, 1);
  for (const gate of [2, 'lightweight'] as const) {
    rejectsWithoutWrites(ctx, () => requestApproval(ctx, gate), /02-design\.md/);
    assert.deepEqual(previewApproval(ctx, pending.id), pending);
  }
  confirmApproval(ctx, pending.id);
  write(design, 'Use a transaction.');
  const second = requestApproval(ctx, 2);
  assert.equal(second.approved, false);
  assert.equal(approvalStatus(ctx).gate2, false);
  assert.equal(confirmApproval(ctx, second.id).approved, true);
});

test('lightweight names every untouched draft and accepts short edits without granting approval', t => {
  const { ctx, write } = fixture(t);
  const request = () => requestApproval(ctx, 'lightweight');
  write(req, defaultReq);
  write(design, defaultDesign);
  rejectsWithoutWrites(ctx, request, /01-requirements\.md.*02-design\.md/);
  write(design, 'Use a lock.');
  rejectsWithoutWrites(ctx, request, /01-requirements\.md/);
  write(req, 'Prevent double writes.');
  write(design, '  ' + defaultDesign.replaceAll('\n', '\r\n'));
  rejectsWithoutWrites(ctx, request, /02-design\.md/);
  write(design, 'Use a lock.');
  const pending = request();
  assert.equal(pending.approved, false);
  assert.equal(approvalStatus(ctx).pending?.id, pending.id);
  assert.throws(() => approvedPlan(ctx), /approval is missing/);
});

test('only placeholder detection normalizes whitespace and line endings', t => {
  const { ctx, write, approve } = fixture(t);
  const edited = defaultReq + 'Keep edits.\n';
  write(req, edited);
  approve(1);
  const pending = requestApproval(ctx, 2);
  write(design, 'Save atomically.\r\n');
  rejectsWithoutWrites(ctx, () => confirmApproval(ctx, pending.id), /stale.*02-design/);
  write(design, 'Save atomically.\n');
  confirmApproval(ctx, pending.id);
  assert.equal(approvedPlan(ctx).requirements, edited);
  for (const text of [' ' + edited, edited.replaceAll('\n', '\r\n'), defaultReq]) {
    write(req, text);
    rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), /Gate 1.*stale.*01-requirements/);
    assert.throws(() => approvedPlan(ctx), /stale.*01-requirements/);
    assert.match(approvalStatus(ctx).reason!, /stale.*01-requirements/);
  }
});

for (const [gate, name, draft, error] of [
  [1, req, defaultReq, /edit.*01-requirements\.md.*request/i],
  [2, design, defaultDesign, /edit.*02-design\.md.*request/i],
  ['lightweight', design, defaultDesign, /edit.*02-design\.md.*request/i],
  [2, req, defaultReq, /edit.*01-requirements\.md.*request.*Gate 1/i],
] as const) {
  test('legacy pending ' + gate + ' cannot preview or confirm an untouched ' + name, t => {
    const { ctx, approve } = fixture(t);
    if (gate === 2) approve(1);
    const pending = requestApproval(ctx, gate);
    restoreLegacyDraft(ctx, name, draft);
    rejectsWithoutWrites(ctx, () => previewApproval(ctx, pending.id), error);
    rejectsWithoutWrites(ctx, () => confirmApproval(ctx, pending.id), error);
    assert.equal(approvalStatus(ctx).pending?.id, pending.id);
  });
}

test('legacy decisions still support Gate 3 but a new Gate 2 requires fresh Gate 1 approval', t => {
  const { ctx, approve, write } = fixture(t);
  const first = approve(1), second = approve(2);
  restoreLegacyDraft(ctx, req, defaultReq);
  restoreLegacyDraft(ctx, design, defaultDesign);
  const freshGate1 = /edit.*01-requirements\.md.*request.*Gate 1/i;
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), freshGate1);
  assert.equal(approvedPlan(ctx).id, second.id);
  assert.equal(approvalStatus(ctx).gate2, true);
  const delivery = { ready: true, digest: 'candidate', summary: 'Verified' };
  write(review, draft(delivery.digest));
  const pending = requestApproval(ctx, 3, delivery);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 1), /01-requirements\.md/);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), freshGate1);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 'lightweight'), /01-requirements\.md.*02-design\.md/);
  assert.deepEqual(previewApproval(ctx, pending.id, delivery), pending);
  confirmApproval(ctx, pending.id, delivery);
  assert.equal(approvalStatus(ctx, delivery).gate3, true);
  write(req, 'Save edits.');
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 2), /Gate 1.*stale/);
  approve(1);
  write(design, 'Use a transaction.');
  approve(2);
  for (const { id } of [first, second]) {
    assert.equal(previewApproval(ctx, id).approved, true);
    assert.equal(confirmApproval(ctx, id).approved, true);
  }
});

test('old evidence remains readable and cannot authorize a new dispatch', t => {
  const { ctx, write, approve } = fixture(t);
  const old = JSON.stringify({ gate1: 'approved', gate2: 'approved', evidence: 'legacy' });
  write('approval.json', old);
  assert.match(approvalStatus(ctx).reason!, /Legacy approval is unverified/i);
  assert.equal(existsSync(path.join(ctx.dir, 'control')), false);
  assert.throws(() => approvedPlan(ctx), /Gate 1/);
  assert.throws(() => requestApproval(ctx, 2), /Gate 1/);
  approve(1);
  assert.throws(() => approvedPlan(ctx), /Gate 2/);
  approve(2);
  assert.equal(readFileSync(path.join(ctx.dir, 'approval.json'), 'utf8'), old);
});

test('preview displays the frozen decision, escaped control sequences and changed inputs', t => {
  const { ctx, write, approve } = fixture(t);
  write('01-requirements.md', 'hello\n\x1b[2Jyes\n');
  const first = approve(1);
  assert.match(first.summary, /SHA-256 [a-f0-9]{64}/);
  assert.doesNotMatch(first.summary, /\x1b/);
  assert.match(first.summary, /Session demo/);
  write('01-requirements.md', 'hello\nnew requirement\n');
  const next = requestApproval(ctx, 1);
  assert.match(next.summary, /changed from .* at line 2/);
  assert.match(next.summary, /new requirement/);
  assert.notEqual(first.id, next.id);
  assert.equal(approvalStatus(ctx).gate1, false);
  assert.equal(approvalStatus(ctx).pending?.id, next.id);
  write('01-requirements.md', 'late edit');
  assert.throws(() => confirmApproval(ctx, next.id), /stale.*01-requirements/);
  assert.throws(() => previewApproval(ctx, next.id), /stale/);
  assert.deepEqual(confirmApproval(ctx, first.id), first);
  assert.equal(approvalStatus(ctx).pending?.id, next.id);
});

test('replaced or modified requests fail closed and remain scoped to their session', t => {
  const { ctx, write } = fixture(t);
  const first = requestApproval(ctx, 1);
  const next = requestApproval(ctx, 1);
  assert.throws(() => confirmApproval(ctx, first.id), /superseded/);
  assert.throws(() => confirmApproval({ ...ctx, sessionId: 'other' }, next.id), /mismatch/);
  assert.throws(() => confirmApproval(ctx, next.id, undefined, first.digest), /changed after preview/);
  write(`control/request-${next.id}.json`, '{}');
  assert.throws(() => confirmApproval(ctx, next.id), /snapshot changed/);
  assert.equal(approvalStatus(ctx).gate1, false);
});

test('return to discussion withdraws only the previewed request and never grants permission', t => {
  const { ctx, approve, write } = fixture(t);
  const prior = approve(1);
  const one = requestApproval(ctx, 2);
  const two = requestApproval(ctx, 2);
  const outcome = () => approvalOutcome(ctx, two, () => assert.fail('no Gate 3 evidence expected'));
  assert.throws(() => returnForDiscussion(ctx, one.id, one.digest), /superseded/);
  assert.throws(() => returnForDiscussion(ctx, two.id, one.digest), /changed/);
  assert.equal(setApprovalWait(ctx, two.id, Date.now() + 1000)?.id, two.id);
  write(design, 'Edited.');
  assert.throws(() => returnForDiscussion(ctx, two.id, two.digest), /stale/);
  assert.equal(outcome(), 'stale');
  write(design, 'Save atomically.\n');
  returnForDiscussion(ctx, two.id, two.digest);
  assert.equal(outcome(), 'revise');
  assert.equal(approvalStatus(ctx).decisions?.gate1, prior.id);
  assert.equal(approvalStatus(ctx).pending, undefined);
  assert.throws(() => confirmApproval(ctx, two.id), /superseded/);
});

test('short preview uses the frozen plan and waits only succeed for a still effective decision', t => {
  const { ctx, approve, write } = fixture(t);
  const plan = approve('lightweight');
  const ready = { ready: true, digest: 'A', summary: 'Current' };
  const outcome = (ref: typeof plan, digest = ready.digest) => approvalOutcome(ctx, ref, () => ({ ...ready, digest }));
  const acceptance = approve(3, ready);
  assert.equal(outcome(acceptance), 'approved');
  assert.equal(outcome(acceptance, 'B'), 'stale');
  assert.equal(outcome({ ...plan, digest: 'wrong' }), 'stale');
  write(design, 'New version');
  assert.equal(outcome(plan), 'stale');
  const card = planSummary(ctx, plan);
  assert.match(card, /Save atomically/);
  assert.match(card, /src\/a\.ts/);
  assert.doesNotMatch(card, /New version|SHA-256/);
  write(design, 'Save atomically.\n');
  approve(1);
  assert.equal(outcome(plan), 'stale');
  assert.equal(outcome(acceptance), 'stale');
});

test('each new Gate 1 supersedes its descendants, even for equal text, without reviving old decisions', t => {
  const { ctx, approve } = fixture(t);
  const first = approve(1), second = approve(2);
  const ready = { ready: true, digest: 'candidate-A', summary: 'verified' };
  approve(3, ready);
  assert.equal(approvalStatus(ctx, ready).gate3, true);
  const replacement = approve(1);
  assert.notEqual(first.id, replacement.id);
  assert.equal(approvalStatus(ctx, ready).gate2, false);
  assert.equal(approvalStatus(ctx, ready).gate3, false);
  assert.deepEqual(confirmApproval(ctx, second.id), second);
  assert.throws(() => approvedPlan(ctx), /Gate 2/);
  const newPlan = approve(2);
  assert.match(newPlan.summary, new RegExp(replacement.id));
  assert.equal(approvedPlan(ctx).id, newPlan.id);
});

test('Gate 2 binds exact plan bytes, roles, design and requirements', t => {
  const { ctx, approve, write, plan } = fixture(t);
  approve(1);
  approve(2);
  write('progress.md', 'update');
  assert.equal(approvedPlan(ctx).requirements, 'Keep the result.\n');
  assert.equal(approvedPlan(ctx).design, 'Save atomically.\n');
  ctx.roles.builder.model = 'four';
  assert.throws(() => approvedPlan(ctx), /Session role defaults/);
  ctx.roles.builder.model = 'two';
  write('plan.json', JSON.stringify(plan, null, 2));
  assert.throws(() => approvedPlan(ctx), /plan.json/);
  assert.equal(approvalStatus(ctx).gate1, true);
  approve(2);
  write('02-design.md', 'different');
  assert.throws(() => approvedPlan(ctx), /02-design/);
  const request = requestApproval(ctx, 2);
  write('01-requirements.md', 'new');
  assert.throws(() => confirmApproval(ctx, request.id), /Gate 1.*stale/);
  assert.throws(() => requestApproval(ctx, 2), /Gate 1.*stale/);
});

test('Gate 3 rejects incomplete or unsafe drafts before publishing a snapshot or a wait', t => {
  const { ctx, approve, write } = fixture(t);
  approve('lightweight');
  const delivery = { ready: true, digest: 'a'.repeat(64), summary: 'Verified' };
  const end = marker(delivery.digest);
  const reject = () => {
    for (const until of [undefined, Date.now() + 30_000]) {
      rejectsWithoutWrites(ctx, () => requestApproval(ctx, 3, delivery, until), /03-review\.md.*deliveryMarker/);
    }
    assert.equal(approvalStatus(ctx).pending, undefined);
  };
  reject();
  for (const invalid of ['', '  \r\n', 'Conclusion only', end, '\n\t\n' + end + '\n',
    defaultReview + end, sessionDocumentTemplates[review] + end,
    '\n ' + defaultReview.replaceAll('\n', '\r\n') + ' \r\n' + end,
    'Text ' + end, 'Text\n' + end + '\nAppendix', draft('b'.repeat(64)),
    draft(delivery.digest) + '\n' + end, draft('old') + '\n' + end,
    '<!-- dsq-delivery: bad -->\nText\n' + end, Buffer.concat([Buffer.from([255]), Buffer.from('\n' + end)])]) {
    write(review, invalid);
    reject();
  }
  const file = path.join(ctx.dir, review);
  rmSync(file);
  write('alias.md', draft(delivery.digest));
  linkSync(path.join(ctx.dir, 'alias.md'), file);
  reject();
  rmSync(file);
  if (process.platform !== 'win32') {
    symlinkSync('alias.md', file);
    reject();
    rmSync(file);
  }
  mkdirSync(file);
  reject();
});

test('Gate 3 freezes exact draft bytes while pending and preserves the accepted text after edits', t => {
  const { ctx, approve, write } = fixture(t);
  approve('lightweight');
  const delivery = { ready: true, digest: 'a'.repeat(64), summary: 'Verified' };
  const original = draft(delivery.digest).replaceAll('\n', '\r\n') + '\r\n  \n';
  write(review, original);
  const first = requestApproval(ctx, 3, delivery, Date.now() + 30_000);
  const snapshot = () => JSON.parse(readFileSync(path.join(ctx.dir, 'control/request-' + first.id + '.json'), 'utf8'));
  assert.equal(snapshot().inputs[review], original);
  write(review, draft(delivery.digest));
  rejectsWithoutWrites(ctx, () => confirmApproval(ctx, first.id, delivery), /stale.*03-review/);
  assert.equal(approvalOutcome(ctx, first, () => delivery), 'stale');
  const fresh = requestApproval(ctx, 3, delivery);
  assert.notEqual(fresh.id, first.id);
  const accepted = confirmApproval(ctx, fresh.id, delivery);
  write(review, 'Unrelated change');
  assert.equal(approvalStatus(ctx, delivery).gate3, true);
  assert.deepEqual(previewApproval(ctx, fresh.id), accepted);
  assert.equal(snapshot().inputs[review], original);
});

test('the limited Gate 3 excerpt reserves space for exceptions and reads only the frozen note', t => {
  const { ctx, approve, write } = fixture(t);
  approve('lightweight');
  const delivery = { ready: true, digest: 'c'.repeat(64), summary: 'Verified' };
  write(review, '# Search\n\nKeyword kept. ' + 'x'.repeat(300) + '\n\nOffline untested.\n' + marker(delivery.digest));
  const pending = requestApproval(ctx, 3, delivery);
  write(review, 'No exceptions.');
  const excerpt = deliveryExcerpt(ctx, pending, 'Original requirements');
  assert.match(excerpt, /Keyword kept.*Offline untested/);
  assert.doesNotMatch(excerpt, /dsq-delivery|No exceptions|Original requirements/);
  assert.ok(excerpt.length <= 200);
});

function gate3Excerpt(t: TestContext, body: string) {
  const { ctx, approve, write } = fixture(t);
  approve('lightweight');
  const delivery = { ready: true, digest: 'a'.repeat(64), summary: 'Verified' };
  const draft = body + '\n' + marker(delivery.digest);
  write(review, draft);
  const request = requestApproval(ctx, 3, delivery);
  const text = deliveryExcerpt(ctx, request, 'Original requirements');
  assert.ok(request.summary.includes(draft.replaceAll('\r', '\\u000d')));
  assert.doesNotMatch(text, /dsq-delivery|[\n\r]/);
  assert.ok([...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) < 128 ? 1 : 2), 0) <= 156, text);
  return text;
}

for (const newline of ['\n', '\r\n']) {
  test('Gate 3 keeps all sections of a short draft with ' + (newline === '\n' ? 'LF' : 'CRLF'), t => {
    const body = ['# 保存结果', '## 结论', '在线保存已通过。', '## 例外', '离线恢复仍会丢失草稿。'].join(newline.repeat(2));
    const text = gate3Excerpt(t, body);
    assert.match(text, /保存结果.*结论.*在线保存已通过。.*例外.*离线恢复仍会丢失草稿。/);
    assert.doesNotMatch(text, /…|#/);
  });
}

test('Gate 3 keeps an H1 exception and issue references as business text', t => {
  const text = gate3Excerpt(t, '# 离线恢复仍会丢失草稿。\n\n#187 复现\n\n  ### 通过\n\n在线保存。');
  assert.match(text, /Advisor · 离线恢复仍会丢失草稿。.*#187 复现.*通过.*在线保存。/);
  assert.doesNotMatch(text, /…|# /);
});

test('Gate 3 groups opening headings with their body and budgets for the next exception', t => {
  const body = '# 保存结果\n\n## 结论\n\n在线保存已通过。' + 'A中'.repeat(100) +
    '\n\n## 例外\n\n#187 离线恢复仍会丢失草稿。';
  assert.match(gate3Excerpt(t, body), /保存结果.*结论.*在线保存已通过。.*….*例外.*#187 离线恢复仍会丢失草稿。/);
});

test('Gate 3 uses spare space for later sections and marks a clipped tail', t => {
  const body = 'Online OK.\n\nOffline untested.\n\n## 其他\n\n保留说明 ' + 'ab中'.repeat(100);
  assert.match(gate3Excerpt(t, body), /Online OK\..*Offline untested\..*其他.*保留说明.*…$/);
});

test('Gate 3 marks a completely omitted trailing section', t => {
  const body = 'A'.repeat(70) + '\n\n' + '中'.repeat(35) + '\n\nMore notes';
  assert.match(gate3Excerpt(t, body), /A.*中.*…$/);
});

for (const extra of ['', 'x']) {
  test('Gate 3 mixed-width excerpt at ' + (156 + extra.length) + ' display cells', t => {
    // The prefix takes 11 cells, and each normalized paragraph break takes one.
    const body = ['A'.repeat(70), '中'.repeat(35), 'end' + extra];
    const text = gate3Excerpt(t, body.join('\n\n'));
    if (extra) assert.match(text, /A.*中.*…/);
    else assert.equal(text, 'Advisor · ' + body.join(' '));
  });
}

for (const warning of ['#187 离线恢复仍会丢失草稿', '## 离线恢复仍会丢失草稿']) {
  test('Gate 3 keeps the opening exception ' + warning, t => {
    const text = gate3Excerpt(t, '# 保存结果\n\n' + warning + '\n\n在线保存已通过。');
    assert.ok(text.includes(warning.replace(/^## /, '')));
    assert.match(text, /保存结果.*在线保存已通过/);
    assert.doesNotMatch(text, /## |…/);
  });
}

test('legacy Gate 3 still checks both evidence inputs without requiring a working draft', t => {
  const { ctx, approve, write } = fixture(t);
  approve('lightweight');
  const delivery = { ready: true, digest: 'c'.repeat(64), summary: 'Original evidence' };
  write(review, draft(delivery.digest));
  const pending = requestApproval(ctx, 3, delivery);
  rewriteSnapshots(ctx, saved => { delete saved.inputs[review]; });
  rmSync(path.join(ctx.dir, review));
  const preview = previewApproval(ctx, pending.id, delivery);
  assert.match(deliveryExcerpt(ctx, preview, approvedPlan(ctx).requirements), /Original requirements · Keep the result/);
  for (const change of [{ digest: 'different' }, { summary: 'Replaced' }]) {
    rejectsWithoutWrites(ctx, () => confirmApproval(ctx, pending.id, { ...delivery, ...change }), /stale/);
  }
  const accepted = confirmApproval(ctx, pending.id, delivery);
  assert.equal(approvalStatus(ctx, delivery).gate3, true);
  assert.deepEqual(previewApproval(ctx, pending.id), accepted);
  rejectsWithoutWrites(ctx, () => requestApproval(ctx, 3, delivery), /03-review/);
});

test('Gate 3 requires fresh candidate evidence when requested, confirmed and subsequently inspected', t => {
  const { ctx, approve, write } = fixture(t);
  approve(1);
  approve(2);
  const view = { ready: true, digest: 'current version', summary: 'check and reviewer references' };
  const bad = { ...view, ready: false, summary: 'Missing original report' };
  assert.throws(() => requestApproval(ctx, 3, bad), /Missing original report/);
  write(review, draft(view.digest));
  const pending = requestApproval(ctx, 3, view);
  assert.match(pending.summary, /check and reviewer references/);
  const modified = { ...view, digest: 'new version' };
  assert.throws(() => confirmApproval(ctx, pending.id, modified), /stale/);
  assert.throws(() => confirmApproval(ctx, pending.id, bad), /Missing original report/);
  confirmApproval(ctx, pending.id, view);
  assert.equal(approvalStatus(ctx, view).gate3, true);
  for (const evidence of [modified, bad, undefined]) assert.equal(approvalStatus(ctx, evidence).gate3, false);
  assert.equal(approvedPlan(ctx).accepted, true, 'Stale evidence cannot reopen an accepted plan for repairs');
  approve(2);
  assert.equal(approvalStatus(ctx, view).gate3, false);
  assert.equal(approvedPlan(ctx).accepted, undefined);
});

for (const gate of [2, 'lightweight'] as const) {
  test(gate + ' resolves a mixed verification plan before creating a human request', t => {
    const { ctx, approve, plan, write } = fixture(t);
    if (gate === 2) approve(1);
    const checks = [
      { id: 'unit', command: 'export JAVA_HOME=/opt/jdk && mvn -o -pl api -am test', counts: true },
      { id: 'diff', command: 'git diff --check', source: 'self' },
      ...['dev', 'test', 'pre', 'prod'].map(profile => ({
        id: profile, command: 'Inspect version in ' + profile + ' profile', source: 'self',
      })),
    ];
    const live = () => requestApproval(ctx, gate, undefined, Date.now() + 15000);
    for (const bad of [checks[0], { ...checks[0], source: 'self' },
      { id: 'unit', command: 'mvn -o clean package', source: 'self', counts: false },
      { id: 'unit', command: 'custom-command' },
      ...['npm ci', 'node --test', 'pytest -q', 'mvn -o -Pdev dependency:tree', 'git diff && ./mvnw test',
        'JAVA_HOME=/opt/jdk mvn test', '"/opt/some tools/bin/gradle" build', 'git status; npm test'].map(command =>
        ({ id: 'unit', command, source: 'self' })),
      { id: 'unit', command: 'some-other-test-runner', counts: true, source: 'self' }]) {
      write('plan.json', JSON.stringify({ ...plan, checks: [bad, ...checks.slice(1)] }));
      rejectsWithoutWrites(ctx, live, /unit.*local/);
    }
    for (const command of ['git grep -n "mvn" -- pom.xml', "rg -n 'npm run build' package.json",
      'Inspect npm scripts', 'git grep -n "check && npm test"']) {
      write('plan.json', JSON.stringify({ ...plan, checks: [{ id: 'audit', command, source: 'self' }] }));
      assert.equal(live().automaticLocal, undefined);
    }
    const local = { id: 'unit', action: 'local', command: 'npm test', counts: true, argv: ['npm', 'test'] };
    write('plan.json', JSON.stringify({ ...plan, checks: [local, ...checks.slice(1)] }));
    const request = live();
    assert.equal(request.automaticLocal, true);
    const summary = planSummary(ctx, request);
    assert.match(summary, /automatic local execution/);
    assert.match(summary, /diff.*self/);
    assert.match(summary, /\["npm","test"\]/);
  });

  test(gate + ' signs bounded repairs and shows the execution boundary in both approval views', t => {
    const { ctx, approve, plan, write } = fixture(t);
    if (gate === 2) approve(1);
    plan.checks = [{ id: 'test', action: nodeTest.action, command: nodeTest.command }];
    write('plan.json', JSON.stringify(plan));
    const isolated = requestApproval(ctx, gate);
    for (const view of [isolated.summary, planSummary(ctx, isolated)]) {
      assert.match(view, /3 in-scope repair rounds/);
      assert.ok(view.includes(nodeTest.scope));
      if (gate === 'lightweight') assert.match(view, /one at a time within its files/);
    }
    plan.checks = [{ id: 'test', command: 'npm test', action: 'local', argv: ['npm', 'test'], counts: true },
      { id: 'integration', command: 'integration suite', source: 'ci' }, { id: 'lint', command: 'npm run lint', optional: true }];
    write('plan.json', JSON.stringify(plan));
    const local = approve(gate);
    for (const view of [local.summary, planSummary(ctx, local)]) {
      assert.match(view, /confirm each candidate separately/);
      assert.match(view, /without a sandbox.*files, credentials and the network/);
      assert.match(view, /^Required reports · integration \(ci\)$/m);
      assert.match(view, /3 in-scope repair rounds/);
    }
    assert.ok(planSummary(ctx, local).includes('["npm","test"]'));
    assert.equal(approvedPlan(ctx).repairs, true);
    const live = requestApproval(ctx, gate, undefined, Date.now() + 15_000);
    assert.equal(live.automaticLocal, true);
    assert.match(planSummary(ctx, live), /automatic local execution.*future in-scope code/);
    write('plan.json', JSON.stringify({ ...plan, localApproval: 'candidate' }));
    const manual = requestApproval(ctx, gate, undefined, Date.now() + 15_000);
    assert.equal(manual.automaticLocal, undefined);
    assert.match(planSummary(ctx, manual), /confirm each candidate separately/);
  });

  test('legacy ' + gate + ' approvals stay legacy after confirmation on newer versions', t => {
    const { ctx, approve } = fixture(t);
    if (gate === 2) approve(1);
    const pending = requestApproval(ctx, gate);
    rewriteSnapshots(ctx, saved => { delete saved.repairLimit; });
    const legacy = previewApproval(ctx, pending.id);
    assert.notEqual(legacy.digest, pending.digest);
    assert.doesNotMatch(legacy.summary, /repair rounds/);
    assert.doesNotMatch(planSummary(ctx, legacy), /repair rounds/);
    assert.throws(() => confirmApproval(ctx, legacy.id, undefined, pending.digest), /changed after preview/);
    confirmApproval(ctx, legacy.id, undefined, legacy.digest);
    assert.equal(approvedPlan(ctx).repairs, undefined);
    if (gate === 'lightweight') {
      assert.match(legacy.summary, /Builder assignment only/);
      bindLightweight(ctx, legacy.id, randomUUID());
      assert.throws(() => approvedPlan(ctx, randomUUID()), /already used/);
    }
    rewriteSnapshots(ctx, saved => { if ('plan.json' in saved.inputs) saved.repairLimit = 99; });
    assert.throws(() => approvedPlan(ctx), /Unsupported repair authorization/);
  });
}

test('lightweight access binds one Builder, permits review, and cannot replace a missing standard prerequisite', async t => {
  const { ctx, approve, write } = fixture(t);
  const light = approve('lightweight');
  const assignments = [randomUUID(), randomUUID()];
  const results = await Promise.allSettled(assignments.map(id => withStateLock(path.join(ctx.dir, '.state.lock'),
    async () => bindLightweight(ctx, light.id, id))));
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  const winner = assignments[results.findIndex(row => row.status === 'fulfilled')];
  bindLightweight(ctx, light.id, winner);
  assert.equal(approvedPlan(ctx).assignmentId, winner);
  assert.equal(approvedPlan(ctx, winner).lightweight, true);
  assert.throws(() => approvedPlan(ctx, randomUUID()), /already used/);
  assert.throws(() => requestApproval(ctx, 2), /Gate 1/);
  write('02-design.md', 'edited');
  assert.throws(() => approvedPlan(ctx), /stale/);
  approve(1);
  approve(2);
  assert.equal(approvedPlan(ctx, randomUUID()).assignmentId, undefined);
  assert.throws(() => bindLightweight(ctx, light.id, winner), /Invalid lightweight/);
});

test('plan supports another canonical tree with shared CLI and distinct declared model providers', t => {
  const { ctx, tree, write, plan, approve } = fixture(t);
  plan.workspace = tree('目标 workspace');
  plan.files = ['src/空间 文件.ts', 'docs/new.md'];
  plan.review.differentProvider = true;
  plan.roles.builder.provider = 'a';
  plan.roles.reviewer.provider = 'b';
  write('plan.json', JSON.stringify(plan));
  approve(1);
  approve(2);
  assert.deepEqual(approvedPlan(ctx).plan, plan);
  for (const provider of ['a', ' A ', 'unknown', undefined]) {
    plan.roles.reviewer.provider = provider;
    assert.throws(() => parsePlan(JSON.stringify(plan)), /distinct declared/);
  }
});

test('plans reject ambiguous or incomplete file scopes, check definitions, role and review rules', t => {
  const { plan } = fixture(t);
  const parse = (overrides: Record<string, unknown>) => parsePlan(JSON.stringify({ ...plan, ...overrides }));
  for (const files of [[], ['../escape'], ['src/a.ts', 'src/a.ts'], ['path', 'path/file'], ['src/*.ts'], ['.git/config']]) {
    assert.throws(() => parse({ files }), /file|scope/i);
  }
  assert.throws(() => parse({ workspace: '.' }), /canonical/);
  assert.throws(() => parse({ rules: {} }), /plan.json root/);
  assert.throws(() => parse({ roles: { reviewer: plan.roles.reviewer } }), /builder/);
  assert.throws(() => parse({ review: { required: 'yes' } }), /review/);
  assert.throws(() => parse({ checks: [] }), /mandatory/);
  assert.throws(() => parse({ checks: [{ ...plan.checks[0], optional: true }] }), /mandatory/);
  assert.throws(() => parse({ checks: [...plan.checks, ...plan.checks] }), /unique/);
  assert.throws(() => parse({ checks: [{ id: 'x', command: 'do\nthis' }] }), /check/);
});

test('lightweight requests never bypass mandatory review, and a standard exception is visible', t => {
  const { ctx, write, plan, approve } = fixture(t);
  plan.review.required = false;
  write('plan.json', JSON.stringify(plan));
  assert.throws(() => requestApproval(ctx, 'lightweight'), /requires independent review/);
  approve(1);
  assert.match(approve(2).summary, /Independent review: NOT required/);
});

test('approval snapshots reject invalid UTF-8 and never follow redirected state directories', t => {
  const { ctx, write, tree } = fixture(t);
  write('01-requirements.md', Buffer.from([0xff, 0xfe]));
  assert.throws(() => requestApproval(ctx, 1), /UTF-8/);
  const target = tree('elsewhere');
  symlinkSync(target, path.join(ctx.dir, 'control'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => requestApproval(ctx, 1), /Invalid approval directory/);
  assert.equal(existsSync(path.join(target, 'approvals.json')), false);
});

test('Git plans cover the whole working tree and reject nested checkout aliases', t => {
  const { plan } = fixture(t);
  const sub = path.join(plan.workspace, 'src');
  mkdirSync(sub);
  mkdirSync(path.join(plan.workspace, '.git'));
  assert.throws(() => parsePlan(JSON.stringify({ ...plan, workspace: sub, files: ['a.ts'] })), /worktree root/);
  assert.deepEqual(parsePlan(JSON.stringify(plan)), plan);
  writeFileSync(path.join(sub, '.git'), 'gitdir: ../other-checkout');
  assert.throws(() => parsePlan(JSON.stringify(plan)), /nested worktree/);
  const linked = { ...plan, workspace: sub, files: ['a.ts'] };
  assert.deepEqual(parsePlan(JSON.stringify(linked)), linked);
});

test('M4: switching between lightweight and standard previews compares approved inputs without model commands', t => {
  const { ctx, approve, plan, write } = fixture(t);
  approve('lightweight');
  write(req, 'New requirement.\n');
  const first = approve(1);
  assert.match(first.summary, /01-requirements.md changed from .* at line 1/);
  plan.files = ['src/b.ts'];
  plan.roles.builder = { cli: 'custom', model: 'node private-option' };
  ctx.roles.reviewer = { cli: 'custom', model: 'node saved-private-option' };
  plan.checks[0].command = 'npm run build:all';
  plan.checks.push({ id: 'extra', command: 'node --version', source: 'self' });
  plan.review.required = false;
  write('plan.json', JSON.stringify(plan));
  const second = approve(2);
  for (const change of [/files removed.*src\/a.ts/, /files added.*src\/b.ts/, /checks changed.*build/,
    /checks added.*extra/, /roles.builder changed/, /Session role defaults.reviewer changed/, /review changed/]) {
    assert.match(second.summary, change);
  }
  assert.doesNotMatch(second.summary, /First request|private-option/);
  plan.checks.pop();
  plan.review.required = true;
  write('plan.json', JSON.stringify(plan));
  assert.match(approve('lightweight').summary, /checks removed.*extra/);
  write(design, 'Changed design.');
  assert.equal(approvalStatus(ctx).gate2, false);
  assert.throws(() => approvedPlan(ctx), /stale/);
});

test('M4: history ignores a damaged snapshot, detects every drift and never authorizes an old decision', t => {
  const { ctx, approve, write, plan } = fixture(t);
  approve(1);
  const second = approve(2);
  const inspect = () => inspectApprovals(ctx, () => undefined);
  for (const name of [design, 'plan.json', 'Session role defaults']) {
    const model = ctx.roles.builder.model;
    if (name === design) write(name, 'Revision');
    else if (name === 'plan.json') write(name, JSON.stringify({ ...plan, files: ['new.ts'] }));
    else ctx.roles.builder.model = 'new';
    const status = inspect();
    assert.deepEqual(status.history.staleInputs, [name]);
    assert.deepEqual(status.history.requiredGates, [2]);
    assert.equal(status.approvals.gate1, true);
    assert.equal(status.approvals.gate2, false);
    write(design, 'Save atomically.\n');
    write('plan.json', JSON.stringify(plan));
    ctx.roles.builder.model = model;
  }
  write(req, 'Revision');
  write('plan.json', '{');
  assert.deepEqual(inspect().history.staleInputs, [req, 'plan.json']);
  assert.equal(inspect().history.draftFiles, undefined);
  write('control/request-' + second.id + '.json', '{}');
  const broken = inspect();
  assert.equal(broken.history.decisions.gate2, undefined);
  assert.equal(broken.history.lastPlan, undefined);
  assert.match(broken.problem!, /snapshot changed/);
  assert.deepEqual(broken.history.requiredGates, [1, 2]);
  assert.throws(() => approvedPlan(ctx), /snapshot/);
});
