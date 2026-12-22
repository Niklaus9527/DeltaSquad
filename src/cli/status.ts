import { escapeTerminalText as clean } from '../shared/validation.js';
import { describeDelta, timelineLine } from '../control/approvals.js';
import { describeBase } from '../control/base-branch.js';
import { repairLimit } from '../control/decisions.js';
import { resumableDecision, type Status } from '../control/status.js';

function summary(value: Status) {
  const { approvals: a, delivery, continuity } = value;
  const { confirmed, completed: work, changes: drift } = continuity;
  const { requirementsExcerpt, decisions, lastPlan } = confirmed;
  const passed = work.checks.filter(check => check.status === 'passed').length;
  const skipped = work.checks.filter(check => check.status === 'skipped').length;
  const reviews = work.reviews.filter(review => review.status === 'verified').length;
  const warning = value.problem || drift.blocked || a.reason;
  const changes = [
    ...drift.staleInputs, ...drift.editedDrafts, ...drift.gitDrift,
    drift.baselineAt && `${drift.changed.length} changed files`,
    drift.outsideApproved.length && `${drift.outsideApproved.length} outside approved scope`,
    drift.outsideDraft?.length && `${drift.outsideDraft.length} outside draft`,
    drift.staleChecks.length && `${drift.staleChecks.length} stale checks`,
    drift.staleReviews.length && `${drift.staleReviews.length} stale reviews`,
    drift.coreRestartedAt && 'Core restarted ' + drift.coreRestartedAt,
    drift.runtimeStopping && 'stop incomplete',
  ].filter(Boolean);
  return [
    resumableDecision(value) && 'Pending decision · Reopen in the writable Advisor view or use the approval command from dsq status.',
    a.pending && !value.staleRequest && !value.expiredStart && work.pending && value.assignments.some(t => t.state === 'blocked') &&
      `Pending decision · Ask the Advisor to resume request ${a.pending.id} before releasing blocked work.`,
    'Gate 1 ' + (a.lightweight ? 'lightweight' : a.gate1 ? 'approved' : 'pending') +
      ' · Gate 2 ' + (a.gate2 ? 'approved' : 'pending') + ' · Gate 3 ' + (a.gate3 ? 'accepted' : 'pending'),
    'Confirmed: ' + (requirementsExcerpt || 'No approved requirements'),
    ...Object.values(decisions).map(item => (item.gate === 'lightweight' ? 'Lightweight' : 'Gate ' + item.gate) +
      (item.active ? ' approved ' : ' inactive · last approved ') + item.approvedAt),
    lastPlan && `Last scope: ${lastPlan.files.length} files · ${lastPlan.files.join(', ').slice(0, 100)}`,
    delivery?.baseBranch && !continuity.workspaces.some(row => row.workspace === delivery.workspace) && describeBase(delivery.baseBranch),
    ...continuity.workspaces.flatMap(row => [
      `Worktree ${row.workspace} · ${row.acceptance}${row.acceptance === 'accepted' && !row.verified ? ' (last recorded)' : ''}` +
        (row.incremental !== undefined ? ` · ${row.incremental} incremental` : '') +
        (row.cumulative !== undefined ? ` · ${row.cumulative} cumulative` : ''),
      row.baseBranch && describeBase(row.baseBranch), row.problem,
    ]),
    continuity.workspaces.length > 1 && 'Advisor: assess cross-repository API and regression impact before delivery.',
    `Assignments: ${work.completed} completed · ${work.failed} failed · ${work.interrupted} interrupted · ${work.pending} pending`,
    work.lastCandidate && `Candidate: #${work.lastCandidate.generation} · ${work.lastCandidate.id.slice(0, 12)}` +
      (delivery?.candidateId ? ' current' : ' historical'),
    delivery ? `Checks: ${passed}/${work.checks.length} passed · ${skipped} skipped · ${reviews} verified reviews · ${drift.unresolved.length} open Blocker/Major`
      : work.lastCandidate && `Historical evidence · ${drift.unresolved.length} open Blocker/Major`,
    delivery && delivery.rounds > 0 && `Repair rounds: ${delivery.rounds}/${repairLimit}`,
    drift.persistentFindings && 'Open across three reviewed revisions: ' + drift.persistentFindings.join(', ').slice(0, 160),
    'Changes: ' + (changes.join(' · ') || 'none recorded'),
    warning && !value.next.includes(warning) && warning.slice(0, 180),
    'Next: ' + value.next,
  ].filter(Boolean).map(line => String(line).split('\n')[0]).join('\n');
}

export function renderStatus(value: Status, detailed = false) {
  const { approvals: a, delivery, assignments, continuity } = value;
  const header = ['Session: ' + value.sessionId, 'Session dir: ' + value.dir, 'Persisted (offline)', summary(value)];
  if (!detailed) return clean(header.join('\n'));
  const { draftChanges, planChanges, ...drift } = continuity.changes;
  return clean([...header,
    a.decisions && 'Decision IDs: ' + JSON.stringify(a.decisions),
    value.approved && 'Approved scope: ' + JSON.stringify(value.approved),
    'Last confirmed: ' + JSON.stringify(continuity.confirmed),
    ...continuity.timeline.map(row => timelineLine(row) + (row.active ? ' · active' : '')),
    ...draftChanges, ...planChanges.map(describeDelta),
    'Changes since approval and baseline',
    ...Object.entries(drift).filter(([, value]) => value !== undefined).map(([key, value]) => key + ' · ' + JSON.stringify(value)),
    'Progress: ' + JSON.stringify(continuity.completed),
    a.reason, value.staleRequest, ...assignments.map(t => [t.role, t.slot, t.id, t.state, t.evidence, t.error].filter(Boolean).join(' ')),
    delivery?.summary,
    ...(continuity.workspaces.length ? ['Worktrees', ...continuity.workspaces.map(row => JSON.stringify(row))] : []),
  ].filter(Boolean).join('\n'));
}

export function renderContinuityPanel(status: Status, liveRoles: string[]) {
  const live = clean(['Live (Core)', ...liveRoles].join('\n'));
  return {
    summary: clean(['Persisted (offline) · ' + status.sessionId, summary(status), live].join('\n')),
    details: renderStatus(status, true) + '\n' + live,
  };
}
