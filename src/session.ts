import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { roleIds, withStateLock, type RoleConfig, type RoleId, type WorkerRole } from './config.js';
import { HcClient, HcError, isTerminalNotFound, type Terminal } from './hc.js';
import { approvedPlan, type Plan } from './control/approvals.js';
import { assertCanBuild, captureCandidate, ensureBaseline, sealReport } from './control/evidence.js';
import { dispatchScope, prepareDispatch, readHandoff } from './dispatch.js';
import { overlaps, pending, reserveWorkspace } from './scope.js';
import { escapeTerminalText } from './shared/validation.js';
import { collectReceipt, reportMatches } from './receipts.js';
import { appendEvent, isLive } from './session/store.js';
import { providerKey, prepareTransition, runtimePath, updateRuntime, verifyProvider } from './session/runtime.js';
import { reconcileRole, resolveRole } from './session/providers.js';
import { syncSessionViews } from './session/views.js';
import type { Assignment, AttachOptions, ProviderRecord, Runtime, RuntimeHc, Session, WorkerOptions } from './session/types.js';

export type * from './session/types.js';
export * from './session/store.js';
export { listRuntime, matchesProvider } from './session/runtime.js';
export * from './session/providers.js';
export * from './session/views.js';

type DispatchOptions = (AttachOptions | WorkerOptions) & {
  preflight?: (role: WorkerRole, selection: RoleConfig) => Promise<void>;
};

function verifyTarget(session: Session, role: WorkerRole, plan: Plan, provider: ProviderRecord, env = process.env) {
  const expected = resolveRole(session, role, { ...plan.roles[role], cwd: plan.workspace, env });
  if (provider.cli !== expected.selected.cli || provider.model !== expected.model || provider.selection !== expected.selection
    || provider.workspace !== plan.workspace || provider.cwd !== expected.cwd) {
    throw new Error('Worker instance differs from the approved role or worktree. Check the prewarmed slot and plan.json.');
  }
}

async function resolveWorker(session: Session, role: WorkerRole, key: string, options: WorkerOptions,
  plan: Plan, runtime: Runtime, hc: RuntimeHc): Promise<Terminal | undefined> {
  const prior = runtime.providers[key];
  if (options.cwd === undefined && options.cli === undefined && options.model === undefined && prior?.phase === 'running') {
    try {
      const worker = await verifyProvider(session, hc, runtime, key, prior, true);
      if (isLive(worker)) {
        verifyTarget(session, role, plan, prior, options.env);
        return worker;
      }
    } catch (error) { if (!isTerminalNotFound(error)) throw error; }
  }
  // Any override selects a fresh combination based on the session defaults.
  const { selected, workspace } = resolveRole(session, role, options);
  if (workspace !== plan.workspace || selected.cli !== plan.roles[role].cli || selected.model !== plan.roles[role].model) {
    throw new Error('Effective worker configuration or worktree is outside the approved plan');
  }
}

function existingTask(runtime: Runtime, handoff: ReturnType<typeof readHandoff>) {
  const prior = runtime.assignments[handoff.id];
  if (prior && (prior.digest !== handoff.hash || prior.role !== handoff.role || prior.slot !== handoff.slot)) {
    throw new Error('Assignment ID content conflict');
  }
  return prior;
}

export async function dispatchAssignment(session: Session, role: RoleId, slot: number, options: DispatchOptions,
  hc: RuntimeHc = new HcClient(options.env)): Promise<Assignment> {
  if (role === 'advisor') throw new Error('Advisor cannot receive worker dispatch');
  const key = providerKey(role, slot);
  const handoff = readHandoff(session, role, slot);
  const { id, report, round, lens } = handoff;
  const configured = Number((options.env ?? hc.env ?? process.env).DELTASQUAD_DISPATCH_TIMEOUT_MS);
  const timeout = options.noWait ? 0 : options.timeoutMs ?? (Number.isSafeInteger(configured) && configured > 0 ? configured : 600000);
  // Collect previously sent work even if the next task would require fresh approval.
  const prior = existsSync(runtimePath(session))
    ? existingTask(JSON.parse(readFileSync(runtimePath(session), 'utf8')), handoff) : undefined;
  if (prior) return recoverAssignment(session, id, hc, timeout);
  const builderId = role === 'builder' ? id : undefined;
  const approval = approvedPlan(session, builderId);
  function recheckApproval(when: string) {
    const current = approvedPlan(session, builderId);
    if (current.id !== approval.id) throw new Error('Approval changed ' + when);
    return current;
  }
  const { plan } = approval;
  const { workspace } = plan;
  dispatchScope(approval, handoff);
  const initial = await updateRuntime(session, hc, async runtime => runtime);
  const worker = await resolveWorker(session, role, key, options, plan, initial, hc);
  const commitReservation = await prepareTransition(session, hc);
  const reserve = () => commitReservation(async runtime => {
    if (runtime.core !== initial.core) throw new Error('Core changed before reservation');
    if (runtime.stopping) throw new Error('Session is stopping');
    if (existingTask(runtime, handoff)) return;
    const fresh = recheckApproval('before reservation');
    const scope = dispatchScope(fresh, handoff);
    const tasks = Object.values(runtime.assignments);
    if (tasks.some(a => pending(a) && (providerKey(a.role, a.slot) === key
      || a.scope.some(file => scope.some(other => overlaps(file, other)))))) {
      throw new Error('Worker slot or Builder file scope is busy');
    }
    if (report && tasks.some(a => a.report === report && a.state !== 'failed')) throw new Error('Use a fresh review round and report path');
    ensureBaseline(session, fresh);
    if (role === 'builder') assertCanBuild(session, fresh);
    const candidate = role === 'reviewer' ? captureCandidate(session, fresh) : undefined;
    // Baseline and candidate capture can run Git while the drafts remain editable.
    const prepared = prepareDispatch(session, handoff, recheckApproval('during reservation'), candidate);
    runtime.assignments[id] = { id, role, slot, digest: handoff.hash, scope, workspace, approvalId: approval.id,
      builderProvider: role === 'builder' ? plan.roles.builder.provider : undefined, candidateId: candidate?.id, report, round, lens,
      owner: process.pid, state: 'preparing' };
    return prepared;
  });
  const task = await (role === 'builder' ? reserveWorkspace(session, workspace, reserve) : reserve());
  if (!task) return recoverAssignment(session, id, hc, timeout);

  let deadline = 0;
  try {
    // resolveWorker matched this selection to the live slot or explicit overrides.
    // Probe only new assignments, outside the reservation and runtime locks.
    await options.preflight?.(role, plan.roles[role]);
    const provider = worker ?? await reconcileRole(session, role, slot, options, hc);
    const target = await prepareTransition(session, hc);
    const snapshot: Runtime = JSON.parse(readFileSync(runtimePath(session), 'utf8'));
    const selected = snapshot.providers[key];
    if (!selected || selected.address !== provider.address || selected.instance !== provider.labels.ds_instance) {
      throw new Error('Provider changed before dispatch intent');
    }
    await verifyProvider(session, hc, snapshot, key, selected);
    const intent = await target(async runtime => {
      const record = runtime.providers[key];
      const assignment = runtime.assignments[id];
      if (runtime.core !== snapshot.core || runtime.stopping || assignment.state !== 'preparing' || !record || record.phase !== 'running'
        || record.address !== provider.address || record.instance !== provider.labels.ds_instance) {
        throw new Error('Provider changed before dispatch intent');
      }
      verifyTarget(session, role, plan, record, options.env);
      const fresh = recheckApproval('during startup');
      if (role === 'builder') assertCanBuild(session, fresh);
      if (role === 'reviewer' && captureCandidate(session, fresh).id !== assignment.candidateId) {
        throw new Error('Candidate changed before dispatch');
      }
      const current = JSON.parse(readFileSync(path.join(session.dir, 'session.json'), 'utf8'));
      if (roleIds.some(key => current.roles[key].cli !== session.roles[key].cli
        || current.roles[key].model !== session.roles[key].model)) throw new Error('Session role defaults changed before dispatch');
      task.seal();
      assignment.state = 'intent';
      assignment.provider = { ...record };
      assignment.documents = task.documents;
      return assignment;
    });
    deadline = performance.now() + timeout;
    const [sent] = await Promise.all([
      hc.sendAssignment(provider.address, task.message),
      'viewerArgv' in options && syncSessionViews(session, { ...options, reopenRole: key }, hc, false)
        .catch(error => appendEvent(session, 'view_failed', { role, slot, message: String(error) })),
    ]);
    if (!sent.ok) throw new Error('Dispatch acknowledgement unavailable');
    if (options.noWait) return intent;
  } catch (error) {
    const result = await updateRuntime(session, hc, async runtime => {
      const assignment = runtime.assignments[id];
      if (assignment.state !== 'preparing' && assignment.state !== 'intent') return assignment;
      assignment.state = assignment.state === 'preparing' ? 'failed' : 'dispatch_unknown';
      assignment.error = String(error);
      appendEvent(session, assignment.state, { assignment_id: id, role, slot, message: String(error) });
      return assignment.state === 'dispatch_unknown' ? assignment : undefined;
    });
    if (!result) throw error;
    if (result.state !== 'dispatch_unknown') return result;
    if (options.noWait) throw error;
    const recovered = await recoverAssignment(session, id, hc, deadline - performance.now());
    if (recovered.state === 'dispatch_unknown') throw error;
    return recovered;
  }
  return recoverAssignment(session, id, hc, deadline - performance.now());
}

export async function recoverAssignment(session: Session, id: string, hc: RuntimeHc = new HcClient(), timeoutMs = 0): Promise<Assignment> {
  const deadline = performance.now() + timeoutMs;
  let interval = 1000;
  let useSignal = true;
  for (;;) {
    const final = performance.now() >= deadline;
    let task: Assignment | undefined;
    try {
      task = await readAssignment(session, id, hc, final);
      if (final || (task.state !== 'intent' && task.state !== 'dispatch_unknown')) return task;
    } catch (error) {
      if (final || !(error instanceof HcError) || isTerminalNotFound(error)) throw error;
    }
    // No lock spans a wait. An early wakeup may be an unrelated notification
    // or a Core without output matching. Fall back to polling after a fast wakeup.
    const start = performance.now();
    const wait = Math.min(interval, deadline - start);
    if (wait <= 0) continue;
    if (useSignal && hc.waitForOutput && task?.provider && wait >= 1000) {
      await hc.waitForOutput(task.provider.address, wait);
      useSignal = performance.now() - start >= 100;
    } else {
      await delay(wait);
      useSignal = true;
    }
    interval = Math.min(5000, interval * 2);
  }
}

async function readAssignment(session: Session, id: string, hc: RuntimeHc, final: boolean): Promise<Assignment> {
  const snapshot = await updateRuntime(session, hc, async runtime => runtime);
  const prior = snapshot.assignments[id];
  if (!prior || prior.id !== id) throw new Error('Unknown assignment ID');
  if (prior.state === 'preparing' || !pending(prior)) return prior;
  const provider = prior.provider;
  if (!provider) throw new Error('Assignment has no attested provider');
  // Readers of one receipt may serialize. A slow terminal must not hold up a
  // different assignment, a stop operation or a human decision.
  const reply = await withStateLock(path.join(session.dir, '.receipt-' + id + '.lock'), () =>
    collectReceipt(session.dir, prior, async () => {
      const key = providerKey(prior.role, prior.slot);
      await verifyProvider(session, hc, snapshot, key, provider, true);
      const output = await hc.readOutput(provider.address);
      await verifyProvider(session, hc, snapshot, key, provider, true);
      return output;
    }));
  if (!reply && !final) return prior;
  return updateRuntime(session, hc, async runtime => {
    const task = runtime.assignments[id];
    if (!task || task.digest !== prior.digest || task.provider?.address !== provider.address
      || task.provider.instance !== provider.instance) throw new Error('Assignment changed during receipt collection');
    if (!pending(task)) return task;
    const previous = task.state;
    if (reply?.status === 'completed' && task.role === 'reviewer' && !reportMatches(session.dir, task)) {
      task.state = 'dispatch_unknown';
      task.error = 'Reviewer completion requires the exact report with matching assignment identity';
    } else if (reply) {
      const { report, candidateId, approvalId, round, lens } = task;
      if (reply.status === 'completed' && task.role === 'reviewer' && report && candidateId && approvalId && round && lens) {
        sealReport(session, { id, slot: task.slot, report, candidateId, approvalId, round, lens, evidence: task.documents?.evidence });
      }
      task.state = reply.status;
      if (reply.status !== 'completed' && typeof reply.summary === 'string') {
        task.error = escapeTerminalText(reply.summary.replace(/\s+/g, ' ').trim().slice(0, 400));
      } else delete task.error;
    } else if (task.state === 'intent') {
      task.state = 'dispatch_unknown';
    }
    if (previous !== task.state) appendEvent(session, 'dispatch_result', { assignment_id: id, role: task.role, slot: task.slot, state: task.state });
    return task;
  });
}
