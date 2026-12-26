import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { redactDiagnosticsText } from '../adapters/host/index.js';
import { nextStep, primaryTask, type Progress } from '../core/progress.js';
import { pending } from '../scope.js';
import { workerSignal, type Observations } from '../session/observations.js';
import type { Assignment, Session } from '../session/types.js';
import { modelFingerprint } from '../shared/hash.js';
import { isSingleLineText } from '../shared/validation.js';
import { deliveryDraftReady, expiredStart, inspectApprovals, previewApproval, type Plan } from './approvals.js';
import { deliveryStatus, readProgress, workspaceContinuity, workspaceSummaries } from './evidence.js';
import { serialObservation } from './serial-state.js';
import { verificationHint } from './verification.js';

// The same next field is consumed by the Advisor, status JSON and terminal views.
export function nextAction(progress: Progress) {
  const { active, approvals, staleRequest, priorLightweight, problem, delivery, missingCheck, serial } = progress;
  const renew = approvals.gate1 ? 'Gate 2' : 'Gate 1 before Gate 2';
  const draft = 'Complete 03-review.md with the outcome and exceptions, then append delivery.deliveryMarker on its own last line.';
  const replace = !approvals.gate2 ? 'Renew ' + renew + '.' : progress.deliveryDraftReady === false
    ? draft : 'Recheck the candidate and evidence, then request Gate 3.';
  const followUp = staleRequest ? ' Then replace the stale request. ' + replace : '';
  const reference = active && active.id + (active.error ? ' · ' + active.error : '');
  const worker = active && active.role + '/' + active.slot;
  switch (nextStep(progress)) {
    case 'stop': return 'Human: incomplete stop. Check provider ownership and retry the explicit stop.' + followUp;
    case 'runtime': return 'Advisor: verify the session runtime and original assignments before continuing.';
    case 'trust': return 'Human: check the folder trust prompt in ' + worker + ' · ' + reference + '. Keep the original task.';
    case 'receipt': return 'Advisor: ' + worker + ' ended. Verify the original receipt for ' + reference + '. Do not resend.';
    case 'resolve': return 'Advisor: resolve ' + worker + ' ' + ((active?.signal ?? serial) === 'error' ? 'CLI error' : 'blocker')
      + ' · ' + reference + followUp
      + (active?.state === 'blocked' && active.role === 'builder' && !staleRequest
        ? '. Inspect changes. If the contract conflicts, propose a revised plan before releasing this Builder.' : '');
    case 'wait': return 'Automatic execution · ' + (worker || 'coordinating checks and review') + '. Wait for the original result.';
    case 'inspect': return 'Advisor: verify original execution and ownership' + (active ? ' · ' + active.id : '')
      + '. Do not resend or restart.' + followUp;
    case 'collect': return 'Advisor: collect ' + reference + followUp;
    case 'replace': return 'Advisor: replace the stale request. ' + replace;
    case 'restart': return progress.expiredStart
      ? 'Human: automatic start expired. Ask the Advisor to reopen ' + approvals.pending!.id + ' for a fresh start decision.'
      : 'Advisor: plan approved but not started. Verify no work began before requesting a fresh start decision.';
    case 'decide': return 'Human: inspect request ' + approvals.pending!.id + ' for ' + approvals.pending!.gate;
    case 'plan': return 'Advisor: request ' + renew + (priorLightweight ? ' or renew lightweight approval' : '');
    case 'problem': return 'Advisor: inspect verification failure: ' + problem;
    case 'accepted': return 'Accepted. Git and release actions require separate permission.';
    case 'draft': return 'Advisor: ' + draft;
    case 'accept': return 'Advisor: request Gate 3';
    case 'audit': return 'Advisor: revisit the assumptions behind persistent findings before the next dispatch';
    case 'repair': {
      const { failures, open, prior } = delivery!.repair!;
      if (prior) return 'Advisor: no new candidate after repair ' + prior + '. Inspect the original result and unchanged files.';
      const reason = failures.length ? failures.join(', ') + ' failed' : 'open findings ' + open.join(', ');
      return 'Advisor: ' + reason + '. Inspect the cause before retrying. Dispatch an in-scope code fix, then verify the new candidate.';
    }
    case 'verify': return { candidate: delivery!.candidateId!, check: missingCheck! };
    case 'evidence': return 'Advisor: ' + (delivery?.issues[0] || 'inspect evidence');
  }
}

export function recentEvents(session: Session): Record<string, unknown>[] {
  const file = path.join(session.dir, 'events.jsonl');
  let fd: number | undefined;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    const bytes = readSync(fd, tail, 0, tail.length, size - tail.length);
    const lines = tail.toString('utf8', 0, bytes).trimEnd().split('\n');
    if (tail.length < size) lines.shift();
    // DSQ writes flat JSON objects. Never pass unparsed legacy diagnostics
    // (including partial writes and JSON parser errors) to a display path.
    const events: Record<string, unknown>[] = [];
    for (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (isSingleLineText(event?.type) && Object.values(event).every(v => v === null || typeof v !== 'object')) {
        events.push(event);
      }
    }
    return events;
  } catch { return []; } // Optional history must not prevent offline recovery.
  finally { if (fd !== undefined) closeSync(fd); }
}

function publicDelivery({ persistentFindings, repair, ...details }: ReturnType<typeof deliveryStatus>) {
  // Keep recovery instructions in next, without changing the sealed evidence.
  const neutral = (text: string) => text.replace(/^Recover outstanding assignments:/m, 'Outstanding assignments:');
  return { ...details, issues: details.issues.map(neutral), summary: neutral(details.summary) };
}

export function localStatus(session: Session, events = recentEvents(session), observed?: Observations, inspectOthers = false) {
  const { sessionId, workspace, dir } = session;
  let tasks: Assignment[] = [], runtimeStopping = false, runtime: ReturnType<typeof readProgress>['runtime'];
  let runtimeError: string | undefined;
  try { ({ assignments: tasks, stopping: runtimeStopping, runtime } = readProgress(session)); }
  catch (error) { runtimeError = String(error); }
  let coreRestartedAt: string | undefined;
  for (const event of events) {
    if (event.type === 'core_restarted' && event.sessionId === sessionId && typeof event.ts === 'string') coreRestartedAt = event.ts;
  }
  const assignments = tasks.map(task => ({
    id: task.id, role: task.role, slot: task.slot, state: task.state, scope: task.scope,
    error: task.error && redactDiagnosticsText(task.error),
    workspace: task.workspace, cwd: task.provider?.cwd, report: task.report, candidateId: task.candidateId,
    approvalId: task.approvalId, repairOf: task.repairOf, evidence: task.approvalId ? 'recorded' : 'legacy-unverified',
  }));
  const status = inspectApprovals(session, approval => runtimeError ? undefined : deliveryStatus(session, approval, tasks));
  const { approvals, plan, delivery: details, history } = status;
  const problem = runtimeError ?? status.problem;
  let staleRequest: string | undefined;
  let needsStart = false;
  if (approvals.pending) {
    try {
      previewApproval(session, approvals.pending.id, details);
      needsStart = expiredStart(session, approvals.pending);
    }
    catch (error) { staleRequest = String(error); }
  }
  const { decisions, lastPlan, requirementsExcerpt, staleInputs, editedDrafts, draftChanges, planChanges, draftFiles, draftWorkspace, requiredGates } = history;
  const { lastCandidate, ...drift } = workspaceContinuity(session, lastPlan,
    draftWorkspace && lastPlan && draftWorkspace !== lastPlan.workspace ? [] : draftFiles, details);
  const missing = details?.checks.find((item, index) => plan?.checks[index].action && item.status !== 'passed');
  const active = primaryTask(tasks.flatMap((task, index) => pending(task)
    ? [{ ...assignments[index], task, signal: runtime && workerSignal(task, runtime, observed) }] : []));
  // A changed draft invalidates further work, not ownership of the original send.
  const serial = (plan ?? lastPlan)?.execution && serialObservation(session, runtime, decisions.gate2?.id, active?.task);
  const action = nextAction({ stopping: runtimeStopping, invalidRuntime: !!runtimeError, expiredStart: needsStart,
    deliveryDraftReady: details?.ready && !approvals.gate3 ? deliveryDraftReady(session, details.digest) : undefined,
    active, serial, approvals, staleRequest,
    priorLightweight: decisions.gate2?.gate === 'lightweight', problem, delivery: details, missingCheck: missing?.id });
  const next = typeof action === 'string' ? action : verificationHint(session, action.candidate, action.check, serial);
  // Custom model strings may be literal command lines. Show only their fingerprint.
  function selection(role: {cli: string; model: string; provider?: string}) {
    return { cli: role.cli, modelFingerprint: modelFingerprint(role.model), provider: role.provider ?? 'unknown',
      source: role.provider ? 'declared' : 'unknown' };
  }
  function scope(plan: Plan) {
    return { workspace: plan.workspace, files: plan.files, review: plan.review, ...(plan.baseRef && { baseRef: plan.baseRef }),
      ...(plan.execution && { execution: plan.execution }),
      checks: plan.checks.map(({ id, optional, action, counts }) => ({ id, optional: !!optional, action, counts })),
      roles: { builder: selection(plan.roles.builder), reviewer: selection(plan.roles.reviewer) } };
  }
  const roles = Object.fromEntries(Object.entries(session.roles).map(([key, value]) =>
    [key, { ...selection(value), isolation: value.isolation }]));
  const approved = plan && scope(plan);
  const count = (state: Assignment['state']) => assignments.filter(task => task.state === state).length;
  const continuity = {
    timeline: history.timeline,
    workspaces: workspaceSummaries(session, draftWorkspace ?? lastPlan?.workspace, details, approvals.gate3, inspectOthers),
    confirmed: { decisions, requirementsExcerpt, lastPlan: lastPlan && scope(lastPlan) },
    completed: { completed: count('completed'), failed: count('failed'), interrupted: count('interrupted'),
      pending: assignments.filter(pending).length, lastCandidate,
      checks: details?.checks.map(({ id, status }) => ({ id, status })) ?? [],
      reviews: details?.reports.map(({ assignmentId, status }) => ({ assignmentId, status })) ?? [] },
    changes: { staleInputs, editedDrafts, draftChanges, planChanges, draftFiles, draftWorkspace, requiredGates, runtimeStopping, coreRestartedAt, ...drift },
    next,
  };
  return { sessionId, workspace, dir, roles, approvals, approved, staleRequest, ...(needsStart && { expiredStart: true }),
    ...(runtimeError && { invalidRuntime: true }), assignments,
    delivery: details ? publicDelivery(details) : null, problem, next, continuity };
}

export type Status = ReturnType<typeof localStatus>;
export function resumableDecision(status: Status) {
  const request = status.approvals.pending;
  if (!request || status.invalidRuntime || status.expiredStart || status.staleRequest ||
    status.continuity.changes.runtimeStopping || status.continuity.completed.pending ||
    (request.until && request.until > Date.now())) return;
  return request;
}
export function hasContinuityState(status: Status) {
  const { confirmed, changes } = status.continuity;
  return !!(Object.keys(confirmed.decisions).length || status.approvals.pending || status.assignments.length ||
    changes.baselineAt || changes.staleInputs.length || changes.editedDrafts.length || changes.runtimeStopping || status.problem);
}
