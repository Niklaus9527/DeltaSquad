import assert from 'node:assert/strict';
import { test } from 'node:test';
import { persistentFindings, reviewDecision, type Finding } from '../src/control/decisions.js';

const workspace = 'project';
const major: Finding = { id: 'F1', severity: 'Major', category: 'scope', status: 'open', summary: 'Unexpected write' };
const report = (revision: string, findings = [major]) => ({
  revision, findings, workspace, assignmentId: revision, builders: [] as string[], timely: true, canResolve: true,
});

test('v090 replay: external edits can show persistent findings without using the automatic repair budget', () => {
  // Candidate 7 had no review. The fourth report prompted a human-confirmed restart.
  const sequence = [
    { generation: 2, open: [1, 2, 3, 4, 5, 6, 7, 8], rounds: 0, hints: [] },
    { generation: 3, open: [1, 4, 8], rounds: 1, hints: [] },
    { generation: 4, open: [4, 8, 12], rounds: 2, hints: [4, 8] },
    { generation: 5, open: [4, 8, 12, 13], rounds: 3, hints: [4, 8] },
    { generation: 6, open: [8, 12, 13], rounds: 1, hints: [] },
    { generation: 8, open: [8, 12, 13], rounds: 1, hints: [] },
    { generation: 9, open: [8, 13], rounds: 1, hints: [8, 13] },
    { generation: 10, open: [], rounds: 1, hints: [] },
  ];
  const id = (n: number) => 'SC-' + String(n).padStart(2, '0');
  const history: ReturnType<typeof report>[] = [];
  const known = new Set<number>();
  let restart: string | undefined;
  for (const { generation, open, rounds, hints } of sequence) {
    for (const n of open) known.add(n);
    const review = report(String(generation), [...known].map(n => ({
      ...major, id: id(n), severity: [1, 12, 13].includes(n) ? 'Blocker' : 'Major', status: open.includes(n) ? 'open' : 'resolved',
    })));
    review.builders = Array.from({ length: Math.min(generation, 6) }, (_, i) => 'builder-' + i);
    history.push(review);
    const rules = reviewDecision(history, restart);
    assert.deepEqual(rules.unresolved.map(item => item.id), open.map(id));
    assert.equal(rules.rounds, rounds);
    assert.equal(!!rules.blocked, rounds === 3);
    assert.deepEqual(persistentFindings(history, rules.unresolved, workspace, restart), hints.map(id));
    if (rules.blocked) restart = review.assignmentId;
  }
});

test('three distinct reviewed revisions in one worktree must each identify the open finding', () => {
  const [a, b, c, d] = [...'ABCD'].map(revision => report(revision));
  const hints = (...history: Parameters<typeof persistentFindings>[0]) => persistentFindings(history, [major], workspace);
  assert.deepEqual(hints(a, b, c), ['F1']);
  assert.deepEqual(hints(a, b, { ...c, assignmentId: a.assignmentId }), []);
  assert.deepEqual(hints(a, b, { ...c, revision: 'A' }), []);
  assert.deepEqual(hints(a, b, { ...c, revision: 'B' }), []);
  assert.deepEqual(hints(a, b, { ...c, workspace: 'other' }), []);
  assert.deepEqual(hints(a, b, { ...c, workspace: undefined }, d), []);
  assert.deepEqual(hints(a, b, { ...c, findings: [] }, d), []);
  assert.deepEqual(hints(a, b, { ...c, canResolve: false }, d), []);
  const damaged = { ...c, timely: false, canResolve: false, inputError: 'design changed' };
  assert.deepEqual(hints(a, b, damaged, d), []);
  assert.deepEqual(hints(a, b, damaged, { ...c, assignmentId: 'verified' }), ['F1']);
  assert.deepEqual(hints(a, b, { ...c, timely: false }), []);
  assert.deepEqual(hints(a, b, { ...c, timely: false }, d), ['F1']);
  assert.deepEqual(persistentFindings([a, b, c], [], workspace), []);
  assert.deepEqual(persistentFindings([a, b, c], [major], workspace, 'A'), []);
  assert.deepEqual(persistentFindings([a, b, c, d], [major], workspace, 'A'), ['F1']);
});

test('independent lenses may complement each other, but conflicting or recurrent findings are excluded per ID', () => {
  const blocker: Finding = { ...major, id: 'B', severity: 'Blocker' };
  const minor: Finding = { ...major, id: 'M', severity: 'Minor' };
  const all = [major, blocker, minor];
  const [a, b, c] = [...'ABC'].map(revision => report(revision, all));
  const hint = (...middle: ReturnType<typeof report>[]) => persistentFindings([a, ...middle, c], all, workspace);
  const other = { ...b, assignmentId: 'second' };
  assert.deepEqual(hint({ ...b, findings: [major] }, { ...other, findings: [blocker] }), ['B', 'F1']);
  assert.deepEqual(hint(b, { ...other, findings: [] }), ['B', 'F1']);
  for (const status of ['resolved', 'recurred'] as const) {
    const conflict = { ...other, findings: [{ ...major, status }] };
    assert.deepEqual(hint(b, conflict), ['B']);
    assert.deepEqual(hint(conflict, b), ['B']);
    assert.deepEqual(hint(b, { ...conflict, canResolve: false }), ['B', 'F1']);
  }
});
