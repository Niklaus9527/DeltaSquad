import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { canonicalWorkspace, roleIds, withStateLock, type RoleConfig, type RoleId } from './config.js';
import { getAdapter, launchDirectory } from './adapters/index.js';
import { HcClient, isTerminalNotFound, modelFingerprint, type Terminal } from './hc.js';
import { approvedPlan, type Plan } from './control/approvals.js';
import { captureCandidate, ensureBaseline, deliveryStatus, sealReport } from './control/evidence.js';
import { prepareDispatch, readHandoff, digest } from './dispatch.js';
import { overlaps, pending, reserveWorkspace } from './scope.js';
import { collectReceipt, reportMatches } from './receipts.js';
import { appendEvent, effectiveRoles, isLive } from './session/store.js';
import { providerKey, prepareTransition, runtimePath, updateRuntime, verifyProvider } from './session/runtime.js';
import { reconcileRole } from './session/providers.js';
import { syncSessionViews } from './session/views.js';
import type { Assignment, AttachOptions, ProviderRecord, Runtime, RuntimeHc, Session, WorkerOptions } from './session/types.js';

export type * from './session/types.js';
export * from './session/store.js';
export { listRuntime } from './session/runtime.js';
export * from './session/providers.js';
export * from './session/views.js';

type Worker = Exclude<RoleId, 'lead'>;
type DispatchOptions = (AttachOptions | WorkerOptions) & {
  preflight?: (role: Worker, selection: RoleConfig) => Promise<void>;
};

function verifyTarget(session: Session, role: Worker, plan: Plan, provider: ProviderRecord, env = process.env) {
  const expected = plan.roles[role];
  const cwd = launchDirectory(getAdapter(expected.cli, env), role, plan.workspace, path.join(session.dir, 'reports'));
  if (provider.cli !== expected.cli || provider.model !== modelFingerprint(expected.model)
    || provider.selection !== digest(JSON.stringify([expected.cli, expected.model, plan.workspace, cwd]))
    || provider.workspace !== plan.workspace || provider.cwd !== cwd) {
    throw new Error('Worker instance differs from the approved role or worktree. Check the prewarmed slot and plan.json.');
  }
}

async function resolveWorker(session: Session, role: Worker, key: string, options: WorkerOptions,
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
  const selected = effectiveRoles(session.roles, undefined, { [role]: { cli: options.cli, model: options.model } }, options.env)[role];
  const workspace = options.cwd ? canonicalWorkspace(options.cwd) : session.workspace;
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
  if (role === 'lead') throw new Error('Lead cannot receive worker dispatch');
  const key = providerKey(role, slot);
  const handoff = readHandoff(session, role, slot);
  const { id, report, round, lens } = handoff;
  // Collect previously sent work even if the next task would require fresh approval.
  const prior = existsSync(runtimePath(session))
    ? existingTask(JSON.parse(readFileSync(runtimePath(session), 'utf8')), handoff) : undefined;
  if (prior) return recoverAssignment(session, id, hc);
  const approval = approvedPlan(session, role === 'builder' ? id : undefined);
  const { plan } = approval;
  const { workspace } = plan;
  const { scope } = prepareDispatch(session, handoff);
  const initial = await updateRuntime(session, hc, async runtime => runtime);
  const worker = await resolveWorker(session, role, key, options, plan, initial, hc);
  const commitReservation = await prepareTransition(session, hc);
  const reserve = () => commitReservation(async runtime => {
    if (runtime.core !== initial.core) throw new Error('Core changed before reservation');
    if (runtime.stopping) throw new Error('Session is stopping');
    if (existingTask(runtime, handoff)) return;
    const tasks = Object.values(runtime.assignments);
    if (tasks.some(a => pending(a) && (providerKey(a.role, a.slot) === key
      || a.scope.some(file => scope.some(other => overlaps(file, other)))))) {
      throw new Error('Worker slot or Builder file scope is busy');
    }
    if (report && tasks.some(a => a.report === report && a.state !== 'failed')) throw new Error('Use a fresh review round and report path');
    const fresh = approvedPlan(session, role === 'builder' ? id : undefined);
    if (fresh.id !== approval.id) throw new Error('Approval changed before reservation');
    ensureBaseline(session, approval);
    if (role === 'builder') {
      const { blocked } = deliveryStatus(session, approval);
      if (blocked) throw new Error(blocked);
    }
    const candidateId = role === 'auditor' ? captureCandidate(session, approval).id : undefined;
    const prepared = prepareDispatch(session, handoff, candidateId);
    runtime.assignments[id] = { id, role, slot, digest: handoff.hash, scope, workspace, approvalId: approval.id,
      builderProvider: role === 'builder' ? plan.roles.builder.provider : undefined, candidateId, report, round, lens,
      owner: process.pid, state: 'preparing' };
    return prepared;
  });
  const task = await (role === 'builder' ? reserveWorkspace(session, workspace, reserve) : reserve());
  if (!task) return recoverAssignment(session, id, hc);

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
      if (approvedPlan(session, role === 'builder' ? id : undefined).id !== approval.id) {
        throw new Error('Approval changed during startup');
      }
      if (role === 'builder') {
        const { blocked } = deliveryStatus(session, approval);
        if (blocked) throw new Error(blocked);
      }
      if (role === 'auditor' && captureCandidate(session, approval).id !== assignment.candidateId) {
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
    const [sent] = await Promise.all([
      hc.sendAssignment(provider.address, task.message, options.noWait ? 0 : options.timeoutMs),
      'viewerArgv' in options && syncSessionViews(session, { ...options, reopenRole: key }, hc, false)
        .catch(error => appendEvent(session, 'view_failed', { role, slot, message: String(error) })),
    ]);
    if (!sent.ok) throw new Error('Dispatch acknowledgement unavailable');
    return options.noWait ? intent : await recoverAssignment(session, id, hc);
  } catch (error) {
    const result = await updateRuntime(session, hc, async runtime => {
      const assignment = runtime.assignments[id];
      if (assignment.state !== 'preparing' && assignment.state !== 'intent') return assignment;
      assignment.state = assignment.state === 'preparing' ? 'failed' : 'dispatch_unknown';
      assignment.error = String(error);
      appendEvent(session, assignment.state, { assignment_id: id, role, slot, message: String(error) });
    });
    if (result && result.state !== 'dispatch_unknown') return result;
    throw error;
  }
}

export async function recoverAssignment(session: Session, id: string, hc: RuntimeHc = new HcClient()): Promise<Assignment> {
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
      await verifyProvider(session, hc, snapshot, providerKey(prior.role, prior.slot), provider, true);
      return hc.readOutput(provider.address);
    }));
  return updateRuntime(session, hc, async runtime => {
    const task = runtime.assignments[id];
    if (!task || task.digest !== prior.digest || task.provider?.address !== provider.address
      || task.provider.instance !== provider.instance) throw new Error('Assignment changed during receipt collection');
    if (!pending(task)) return task;
    if (reply?.status === 'completed' && task.role === 'auditor' && !reportMatches(session.dir, task)) {
      task.state = 'dispatch_unknown';
      task.error = 'Auditor completion requires the exact report with matching assignment identity';
    } else if (reply) {
      const { report, candidateId, approvalId, round, lens } = task;
      if (reply.status === 'completed' && task.role === 'auditor' && report && candidateId && approvalId && round && lens) {
        sealReport(session, { id, slot: task.slot, report, candidateId, approvalId, round, lens });
      }
      task.state = reply.status;
      delete task.error;
    } else if (task.state === 'intent') {
      task.state = 'dispatch_unknown';
    }
    appendEvent(session, 'dispatch_result', { assignment_id: id, role: task.role, slot: task.slot, state: task.state });
    return task;
  });
}
