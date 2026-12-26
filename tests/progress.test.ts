import test from 'node:test';
import assert from 'node:assert/strict';
import { nextStep, observeBlock, type Progress } from '../src/core/progress.js';
import { linkRepair } from '../src/core/review-context.js';

const base: Progress = {
  stopping: false, priorLightweight: false,
  approvals: { gate1: true, gate2: true, gate3: false },
  active: { state: 'intent', role: 'builder', slot: 1, id: 'original' },
};

test('only one continuous block of the same assignment and process reaches the ten-second threshold', () => {
  const worker = { id: 'task', instance: 'first', address: 'slot' };
  const initial = observeBlock(undefined, worker, 30_000);
  assert.equal(initial.notify, false);
  const before = observeBlock(initial.state, worker, 39_999);
  assert.equal(before.notify, false);
  for (const change of [undefined, { id: 'new' }, { instance: 'second' }, { address: 'new' }, { instance: '' }]) {
    const reset = observeBlock(before.state, change && { ...worker, ...change }, 40_000);
    assert.equal(reset.notify, false);
    assert.equal(observeBlock(reset.state, worker, 60_000).notify, false);
  }
  const first = observeBlock(before.state, worker, 40_000);
  assert.equal(first.notify, true);
  assert.ok(first.state && !first.state.notified, 'a due notice has not yet been delivered');
  const retry = observeBlock(first.state, worker, 45_000);
  assert.equal(retry.notify, true, 'a suppressed notice remains eligible');
  assert.equal(observeBlock({ ...first.state, notified: true }, worker, 90_000).notify, false);
});

test('coordination separates ownership, CLI hints and original receipt recovery', () => {
  for (const [serial, expected] of [
    ['owned', 'wait'], ['blocked', 'resolve'], ['error', 'resolve'], ['unknown', 'inspect'], ['paused', 'collect'],
  ] as const) {
    assert.equal(nextStep({ ...base, serial }), expected);
    assert.equal(nextStep({ ...base, serial, stopping: true }), 'stop');
  }
  assert.equal(nextStep({ ...base, active: { ...base.active!, state: 'blocked' }, serial: 'owned' }), 'resolve');
  const blocked = { ...base, active: { ...base.active!, state: 'blocked' },
    approvals: { ...base.approvals, pending: { gate: 2, id: 'revised' } } };
  assert.equal(nextStep(blocked), 'decide');
  assert.equal(nextStep({ ...blocked, expiredStart: true }), 'restart');
  assert.equal(nextStep({ ...blocked, staleRequest: 'changed' }), 'resolve');
  assert.equal(nextStep({ ...blocked, active: { ...blocked.active, signal: 'unverified' } }), 'inspect');
  const delivery = { ready: true, issues: [] };
  assert.equal(nextStep({ ...base, delivery, active: undefined, serial: 'unknown' }), 'accept');
  assert.equal(nextStep({ ...base, delivery, active: undefined, deliveryDraftReady: false }), 'draft');
  assert.equal(nextStep({ ...base, delivery, active: undefined, deliveryDraftReady: true }), 'accept');
});

test('compare the direct repair only, including unchanged tests, reverted files and deletions', () => {
  const previous = { id: 'a', workspace: 'tree', approvalId: 'gate', generation: 1, baseline: 'common',
    builders: ['first'], changes: [{ file: 'test', before: null, after: 'test hash' }, { file: 'source', before: 'original', after: 'edit' }] };
  const current = { ...previous, generation: 2, id: 'b', repairOf: 'a', builders: ['first', 'fix'],
    changes: [previous.changes[0], { file: 'removed', before: 'removed hash', after: null }] };
  const task = { id: 'fix', role: 'builder', approvalId: 'gate', workspace: 'tree', state: 'completed', repairOf: 'a' };
  assert.deepEqual(linkRepair(current, previous, [task])?.files, [
    { file: 'test', previous: 'test hash', current: 'test hash' },
    { file: 'source', previous: 'edit', current: 'original' },
    { file: 'removed', previous: 'removed hash', current: null },
  ]);
  for (const change of [{ generation: 3 }, { approvalId: 'new' }, { workspace: 'other' }, { baseline: 'other' },
    { repairOf: undefined }, { builders: ['first'] }]) assert.equal(linkRepair({ ...current, ...change }, previous, [task]), undefined);
  for (const change of [{ state: 'failed' }, { role: 'reviewer' }, { approvalId: 'new' }, { repairOf: 'other' }]) {
    assert.equal(linkRepair(current, previous, [{ ...task, ...change }]), undefined);
  }
  assert.equal(linkRepair(current, undefined, [task]), undefined);
});
