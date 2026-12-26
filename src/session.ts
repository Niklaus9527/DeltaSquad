import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { roleIds, type RoleConfig, type RoleId, type WorkerRole } from './core/ports/agent.js';
import type { Terminal } from './core/ports/host.js';
import { observeBlock, type BlockWait } from './core/progress.js';
import { collectReceipt } from './receipts.js';
import { createHost, HostError, isTerminalNotFound } from './adapters/host/index.js';
import { approvedPlan, pendingApproval, type Plan } from './control/approvals.js';
import { assertCanBuild, captureCandidate, ensureBaseline } from './control/evidence.js';
import { dispatchScope, generatedHandoff, prepareDispatch, readHandoff } from './dispatch.js';
import { handoffPath } from './shared/assignment-paths.js';
import { builderTargets } from './adapters/agent/index.js';
import { isSlotNumber } from './shared/validation.js';
import { overlaps, pending, reserveWorkspace } from './scope.js';
import { isLive, recordDiagnostic } from './session/store.js';
import { readRuntime, writerIdentity } from './session/binding.js';
import { providerKey, prepareTransition, runtimePath, updateRuntime, verifyProvider, workerInputActive } from './session/runtime.js';
import { collectTaskReceipt, reconcileRole, resolveRole, stopManagedRoles, type ReceiptClock, type ReceiptRead } from './session/providers.js';
import { syncSessionViews } from './session/views.js';
import type { Assignment, AttachOptions, DispatchResult, Runtime, AgentHost, Session, WorkerOptions } from './session/types.js';

export type * from './session/types.js';
export * from './session/store.js';
export { listRuntime, matchesProvider } from './session/runtime.js';
export * from './session/providers.js';
export * from './session/views.js';

export type BlockNotice = (worker: Pick<DispatchResult, 'role' | 'slot' | 'id'> & { instance: string }, runtime: Runtime) => void;

type DispatchOptions = (AttachOptions | WorkerOptions) & {
  notifyBlocked?: BlockNotice;
  serial?: { id: string; body: string; guard: (checkEvidence?: boolean) => void };
  guard?: () => void;
  preflight?: (role: WorkerRole, selection: RoleConfig) => Promise<void>;
};

function verifyTarget(session: Session, role: WorkerRole, key: string, runtime: Runtime, expected: ReturnType<typeof resolveRole>) {
  const provider = runtime.providers[key];
  const difference = provider.cli !== expected.selected.cli ? `expected CLI ${expected.selected.cli}` : provider.model !== expected.model ? 'model'
    : provider.workspace !== expected.workspace || provider.cwd !== expected.cwd ? 'worktree'
    : provider.selection !== expected.selection ? 'launch policy' : undefined;
  if (!difference) return;
  // The UUID, handoff and report bind the slot. Suggest a free one without moving any work.
  const message = `Worker instance differs from the approved role or worktree (${key}, ${difference}).`;
  const busy = new Set(Object.values(runtime.assignments).filter(pending).map(a => providerKey(a.role, a.slot)));
  if (busy.has(key)) throw new Error(`${message} Resolve its outstanding assignment first.`);
  for (let slot = 1; isSlotNumber(slot); slot++) {
    const alternate = providerKey(role, slot);
    const file = handoffPath(role, slot);
    if (runtime.providers[alternate] || busy.has(alternate) || existsSync(path.join(session.dir, file))) continue;
    const report = role === 'reviewer' ? ` and a fresh report ending in -r${slot}.md` : '';
    throw new Error(`${message} Prepare ${file} with slot: ${slot}${report}. Dispatch with --role ${role} --slot ${slot}.`);
  }
  throw new Error(`${message} Check existing slots and handoffs before reusing one.`);
}

async function resolveWorker(session: Session, role: WorkerRole, key: string, options: WorkerOptions,
  plan: Plan, runtime: Runtime, hc: AgentHost) {
  const { cli, model } = plan.roles[role];
  const launch = { ...options, cli, model, cwd: plan.workspace, preserveLive: true };
  const override = options.cwd !== undefined || options.cli !== undefined || options.model !== undefined;
  const prior = runtime.providers[key];
  let worker: Terminal | undefined;
  if (prior?.phase === 'running') {
    try {
      const row = await verifyProvider(session, hc, runtime, key, prior, true);
      if (isLive(row)) worker = row;
    } catch (error) { if (!isTerminalNotFound(error)) throw error; }
  }
  // Partial overrides still inherit session defaults. With no flags, follow the approved plan.
  const expected = resolveRole(session, role, override ? options : launch, worker ? prior : undefined);
  if (expected.workspace !== plan.workspace || expected.selected.cli !== cli || expected.selected.model !== model) {
    throw new Error('Effective worker configuration or worktree is outside the approved plan');
  }
  if (worker) verifyTarget(session, role, key, runtime, expected);
  else if (!override && (expected.adapter.commandModel || !expected.adapter.builtin)) {
    // A command or manifest can interpret a model as a program or resolve a
    // script relative to cwd. A plan fingerprint cannot select a new executable.
    if (cli !== session.roles[role].cli || model !== session.roles[role].model) {
      throw new Error('A different worker command requires explicit --model. Include --cli when changing adapters.');
    }
    if (expected.workspace !== session.workspace) throw new Error('A different command worktree requires explicit --cwd.');
  }
  return { worker, launch };
}

function existingTask(runtime: Runtime, handoff: ReturnType<typeof readHandoff>) {
  const prior = runtime.assignments[handoff.id];
  if (prior && (prior.digest !== handoff.hash || prior.role !== handoff.role || prior.slot !== handoff.slot)) {
    throw new Error('Assignment ID content conflict');
  }
  return prior;
}

export async function dispatchAssignment(session: Session, role: RoleId, slot: number, options: DispatchOptions,
  hc: AgentHost = createHost(options.env)): Promise<DispatchResult> {
  const clock: ReceiptClock = { source: 'dispatch', started: performance.now() };
  const enteredAt = new Date().toISOString();
  if (role === 'advisor') throw new Error('Advisor cannot receive worker dispatch');
  const key = providerKey(role, slot);
  const serial = options.serial;
  const handoff = serial ? generatedHandoff(session, role, serial.id, serial.body) : readHandoff(session, role, slot);
  const { id, report, round, lens } = handoff;
  const configured = Number((options.env ?? hc.env ?? process.env).DELTASQUAD_DISPATCH_TIMEOUT_MS);
  const timeout = options.noWait ? 0 : options.timeoutMs ?? (Number.isSafeInteger(configured) && configured > 0 ? configured : 600000);
  // Collect previously sent work even if the next task would require fresh approval.
  const prior = existsSync(runtimePath(session))
    ? existingTask(JSON.parse(readFileSync(runtimePath(session), 'utf8')), handoff) : undefined;
  const { notifyBlocked } = options;
  if (prior) return recoverAssignment(session, id, hc, timeout, { notifyBlocked });
  const approval = approvedPlan(session);
  options.guard?.();
  if (!!approval.plan.execution !== !!serial || (serial && slot !== 1)) {
    throw new Error('Serial plans require the approved writable view. Recover existing work by UUID or agree a new plan.');
  }
  serial?.guard();
  function recheckApproval(when: string, checkEvidence = false) {
    options.guard?.();
    serial?.guard(checkEvidence);
    const current = approvedPlan(session);
    if (current.id !== approval.id) throw new Error('Approval changed ' + when);
    return current;
  }
  const { plan } = approval;
  const { workspace } = plan;
  const initial = await updateRuntime(session, hc, async runtime => runtime);
  const scope = dispatchScope(approval, handoff, initial.assignments);
  const { worker, launch } = await resolveWorker(session, role, key, options, plan, initial, hc);
  const priorBuilder = role === 'builder' && worker ? initial.providers[key] : undefined;
  const refresh = priorBuilder?.sessionFiles === 'rules'
    && JSON.stringify(priorBuilder.builderFiles ?? []) !== JSON.stringify(builderTargets(workspace, scope))
    ? priorBuilder.instance : undefined;
  const commitReservation = await prepareTransition(session, hc);
  const reserve = () => commitReservation(async runtime => {
    if (runtime.core !== initial.core) throw new Error('Core changed before reservation');
    if (runtime.stopping) throw new Error('Session is stopping');
    if (existingTask(runtime, handoff)) return;
    const fresh = recheckApproval('before reservation', true);
    const scope = dispatchScope(fresh, handoff, runtime.assignments);
    const tasks = Object.values(runtime.assignments);
    if (role === 'builder' && fresh.lightweight && tasks.some(a => a.approvalId === fresh.id && a.role === 'builder' && pending(a))) {
      throw new Error('Lightweight approval already has a Builder in progress');
    }
    if (runtime.providers[key] && workerInputActive(runtime, runtime.providers[key].instance)) {
      throw new Error('Worker input is still attached. Wait for observation to resume before dispatching.');
    }
    if (tasks.some(a => pending(a) && (providerKey(a.role, a.slot) === key
      || a.scope.some(file => scope.some(other => overlaps(file, other)))))) {
      throw new Error('Worker slot or Builder file scope is busy');
    }
    if (report && tasks.some(a => a.report === report && a.state !== 'failed')) throw new Error('Use a fresh review round and report path');
    ensureBaseline(session, fresh);
    const repairOf = role === 'builder' ? assertCanBuild(session, fresh, id) : undefined;
    const candidate = role === 'reviewer' ? captureCandidate(session, fresh) : undefined;
    // Baseline and candidate capture can run Git while the drafts remain editable.
    const prepared = prepareDispatch(session, handoff, recheckApproval('during reservation'), candidate);
    runtime.assignments[id] = { id, role, slot, digest: handoff.hash, scope, workspace, approvalId: approval.id, repairOf,
      builderProvider: role === 'builder' ? plan.roles.builder.provider : undefined, candidateId: candidate?.id, report, round, lens,
      owner: process.pid, state: 'preparing' };
    return prepared;
  });
  const task = await reserveWorkspace(session, workspace, reserve, role);
  if (!task) return recoverAssignment(session, id, hc, timeout, { notifyBlocked });

  // Only the reservation winner records entry, including the time spent acquiring it.
  const event = (type: string, detail: Record<string, unknown>) =>
    recordDiagnostic(session, type, { assignment_id: id, role, slot, ...detail });
  event('dispatch_start', { enteredAt });
  let deadline = 0;
  try {
    // A matching live generation has already launched. A catalog query only informs a new launch.
    if (!worker) await options.preflight?.(role, plan.roles[role]);
    options.guard?.();
    serial?.guard();
    const provider = worker && !refresh ? worker : await reconcileRole(session, role, slot, {
      ...launch, builderAssignment: role === 'builder' ? id : undefined, refresh,
    }, hc);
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
      verifyTarget(session, role, key, runtime, resolveRole(session, role, launch, record));
      const fresh = recheckApproval('during startup', true);
      if (record.builderFiles && JSON.stringify(record.builderFiles) !== JSON.stringify(builderTargets(workspace, assignment.scope))) {
        throw new Error('Builder file grants changed before dispatch');
      }
      if (role === 'builder' && assertCanBuild(session, fresh, id) !== assignment.repairOf) {
        throw new Error('Repair candidate changed before dispatch');
      }
      if (role === 'reviewer' && captureCandidate(session, fresh).id !== assignment.candidateId) {
        throw new Error('Candidate changed before dispatch');
      }
      const current = JSON.parse(readFileSync(path.join(session.dir, 'session.json'), 'utf8'));
      if (roleIds.some(key => current.roles[key].cli !== session.roles[key].cli
        || current.roles[key].model !== session.roles[key].model)) throw new Error('Session role defaults changed before dispatch');
      assignment.documents = task.seal(record.sessionFiles ? record.instance : undefined, runtime.assignments);
      assignment.state = 'intent';
      assignment.provider = { ...record };
      return assignment;
    });
    // View synchronization overlaps the send. Another reader may collect the receipt first.
    const send = async () => {
      options.guard?.();
      event('dispatch_send_start', { prepareMs: Math.round(performance.now() - clock.started) });
      const sending = performance.now();
      deadline = sending + timeout;
      let outcome = 'error';
      try {
        const result = await hc.sendAssignment(provider.address, selected.sessionFiles ? task.inputMessage : task.message);
        outcome = result.ok ? 'ack' : 'no_ack';
        return result;
      } finally {
        event('dispatch_send_end', { outcome, sendMs: Math.round(performance.now() - sending) });
      }
    };
    const [sent] = await Promise.all([
      send(),
      'viewerArgv' in options && syncSessionViews(session, { ...options, reopenRole: key }, hc)
        .catch(error => event('view_failed', { message: String(error) })),
    ]);
    if (!sent.ok) throw new Error('Dispatch acknowledgement unavailable');
    if (options.noWait) return intent;
  } catch (error) {
    const result = await updateRuntime(session, hc, async runtime => {
      const assignment = runtime.assignments[id];
      if (assignment.state !== 'preparing' && assignment.state !== 'intent') return assignment;
      assignment.state = assignment.state === 'preparing' ? 'failed' : 'dispatch_unknown';
      assignment.error = String(error);
      event(assignment.state, { message: String(error) });
      return assignment.state === 'dispatch_unknown' ? assignment : undefined;
    });
    if (!result) throw error;
    if (result.state !== 'dispatch_unknown') return result;
    if (options.noWait) throw error;
    const recovered = await recoverAssignment(session, id, hc, deadline - performance.now(), { mode: 'failed-send', clock });
    if (recovered.state === 'dispatch_unknown') {
      if (recovered.cliBlocked || recovered.cliError) {
        const issue = recovered.cliBlocked ? 'is blocked' : 'reports a CLI error';
        throw new Error(`${String(error)}. ${key} ${issue}. Check --status ${id} before any further dispatch.`);
      }
      throw error;
    }
    return recovered;
  }
  return recoverAssignment(session, id, hc, deadline - performance.now(), { clock, notifyBlocked });
}

// Receipt collection already checks live process identity before and after
// the terminal read. Recheck mutable ownership and the result file after it.
async function stillWaiting(session: Session, task: DispatchResult, writer: string) {
  if (await collectReceipt(session.dir, task, async () => '')) return;
  const runtime = readRuntime(session);
  const current = runtime?.assignments[task.id];
  const provider = task.provider;
  if (!runtime || runtime.stopping || writerIdentity(runtime) !== writer || runtime.writer?.revoked
    || !current || current.id !== task.id || current.digest !== task.digest || current.role !== task.role || current.slot !== task.slot
    || (current.state !== 'intent' && current.state !== 'dispatch_unknown') || !provider?.instance || !provider.address
    || current.provider?.instance !== provider.instance || current.provider.address !== provider.address) return;
  const live = runtime.providers[providerKey(task.role, task.slot)];
  if (live?.phase === 'running' && live.instance === provider.instance && live.address === provider.address) return runtime;
}

type RecoveryOptions = {
  mode?: 'recover' | 'failed-send';
  clock?: ReceiptClock;
  signal?: AbortSignal;
  notifyBlocked?: BlockNotice;
  renew?: (task: DispatchResult, runtime: Runtime) => void;
};

// A later --status call has its own monotonic clock, never a duration since another process sent.
export async function recoverAssignment(session: Session, id: string, hc: AgentHost = createHost(), timeoutMs = 0,
  { mode = 'recover', clock = { source: 'recovery', started: performance.now() }, signal, notifyBlocked, renew }: RecoveryOptions = {}): Promise<DispatchResult> {
  let deadline = performance.now() + timeoutMs;
  let interval = 1000;
  let useSignal = true;
  let earlyRead = true;
  let read: ReceiptRead = 'poll';
  let block: BlockWait | undefined, writer: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const final = performance.now() >= deadline;
    let task: DispatchResult | undefined;
    try {
      const result = await readAssignment(session, id, hc, final && !renew ? 'final' : read, clock);
      task = result.task;
      read = task.cliError ? 'confirm-error' : 'poll';
      // Core may have rejected delivery to an already blocked worker.
      // An explicit status wait can still collect a late receipt by UUID.
      if (mode === 'failed-send' && task.cliBlocked) return task;
      if (result.stopWaiting || (task.state !== 'intent' && task.state !== 'dispatch_unknown')) return task;
      // A live serial owner can renew observation, never the send. An ordinary
      // caller retains its original deadline and final read.
      if (renew && result.live === false) return task;
      if (final) {
        if (!renew || !result.live || task.error || timeoutMs <= 0) return task;
        renew(task, result.snapshot);
        recordDiagnostic(session, 'dispatch_wait', { assignment_id: id, role: task.role, slot: task.slot,
          elapsedMs: Math.round(performance.now() - clock.started) });
        deadline = performance.now() + timeoutMs;
      }
      if (notifyBlocked) {
        writer ??= writerIdentity(result.snapshot);
        const provider = task.provider;
        const live = result.snapshot.providers[providerKey(task.role, task.slot)];
        const worker = task.cliBlocked && !task.folderTrust && provider && live?.phase === 'running'
          && live.instance === provider.instance && live.address === provider.address
          ? { id, instance: provider.instance, address: provider.address } : undefined;
        const next = observeBlock(block, worker, performance.now());
        block = next.state;
        if (next.notify && worker && block && !signal?.aborted) {
          const runtime = await stillWaiting(session, task, writer);
          if (runtime && !signal?.aborted) {
            notifyBlocked({ id, role: task.role, slot: task.slot, instance: worker.instance }, runtime);
            block = { ...block, notified: true };
          }
        }
      }
    } catch (error) {
      if (final || !(error instanceof HostError) || isTerminalNotFound(error)) throw error;
      read = 'poll';
      block = undefined;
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
      // A fast signal can precede the end of a receipt line. Give it one short
      // reread, then keep normal backoff even if Core cannot wait for output.
      const partial = !useSignal && earlyRead && !!task;
      await delay(partial ? Math.min(wait, 500) : wait);
      if (partial) earlyRead = false;
      useSignal = true;
    }
    interval = Math.min(5000, interval * 2);
  }
}

// A CLI prompt or a rejected receipt is not a Builder reporting a blocker.
export function releasableBuilder(runtime: Runtime, task: Assignment, workspace: string) {
  const provider = runtime.providers[providerKey('builder', task.slot)];
  return !runtime.stopping && task.role === 'builder' && task.state === 'blocked' && !task.inputsRejected
    && !!task.approvalId && task.workspace === workspace && provider?.phase === 'running'
    && !!task.provider?.instance && task.provider.instance === provider.instance && task.provider.address === provider.address
    && !workerInputActive(runtime, provider.instance) && !Object.values(runtime.assignments).some(other =>
      other.id !== task.id && pending(other) && other.provider?.instance === provider.instance);
}

// Re-read the receipt, then check the same reservation under the stop lock.
export async function releaseBlockedBuilder(s: Session, hc: AgentHost, expected: Assignment, guard: () => void) {
  const task = await recoverAssignment(s, expected.id, hc);
  if (task.state !== 'blocked' || task.role !== 'builder' || task.inputsRejected) throw new Error('No releasable blocked Builder');
  const released = await stopManagedRoles(s, hc, false, { role: 'builder', slot: expected.slot, guard: runtime => {
    guard();
    const plan = approvedPlan(s);
    const current = runtime.assignments[expected.id];
    if (plan.accepted || pendingApproval(s) || !current || current.approvalId === plan.id
      || current.approvalId !== expected.approvalId || current.digest !== expected.digest || current.slot !== expected.slot
      || current.provider?.instance !== expected.provider?.instance || !releasableBuilder(runtime, current, plan.plan.workspace)) {
      throw new Error('Only the superseded blocked Builder can be released');
    }
  } });
  // Shutdown drains receipts once more. An interrupted record can still
  // carry a rejected late completion and requires inspection in that case.
  const final = readRuntime(s)?.assignments[expected.id];
  if (final?.state !== 'interrupted' || final.inputsRejected) {
    throw new Error('Builder result changed during release. Inspect the original assignment.');
  }
  return released;
}

async function readAssignment(session: Session, id: string, hc: AgentHost, read: ReceiptRead, clock: ReceiptClock) {
  const snapshot = await updateRuntime(session, hc, async runtime => runtime);
  const prior = snapshot.assignments[id];
  if (!prior || prior.id !== id) throw new Error('Unknown assignment ID');
  if (prior.state === 'preparing' || !pending(prior)) return { task: prior, stopWaiting: true, snapshot, live: undefined };
  // Older runtime data may contain transient hints. Only the fresh probe can signal a block.
  const { cliBlocked, cliError, folderTrust, ...assignment }: DispatchResult = prior;
  return { ...await collectTaskReceipt(session, snapshot, assignment, hc, read, clock), snapshot };
}
