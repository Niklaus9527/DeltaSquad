// Decisions use observations only. A next step never grants permission to execute it.
export type WorkerSignal = 'unverified' | 'trust' | 'finished' | 'blocked' | 'error' | 'responsive';
type Task = { state: string; role: string; slot: number; id: string; error?: string; signal?: WorkerSignal };

type BlockedWorker = { id: string; instance: string; address: string };
export type BlockWait = BlockedWorker & { since: number; notified: boolean };

// Only consecutive, attested blocked observations count. Time since dispatch
// says nothing about a prompt, and a new process can reuse an address.
export function observeBlock(previous: BlockWait | undefined, worker: BlockedWorker | undefined, now: number) {
  if (!worker?.id || !worker.instance || !worker.address) return { state: undefined, notify: false };
  if (!previous || previous.id !== worker.id || previous.instance !== worker.instance || previous.address !== worker.address) {
    return { state: { ...worker, since: now, notified: false }, notify: false };
  }
  // The caller still has to check for a late receipt and current ownership.
  return { state: previous, notify: !previous.notified && now - previous.since >= 10_000 };
}

type FindingReport<T> = { integrity: string; status?: string; findings: readonly T[] };

// For display and review prompts only. Track the report that actually raised
// each warning. A later omission or a damaged resolution cannot close it.
export function remainingFindingSources<R extends FindingReport<{ id: string; status: string }>>(reports: readonly R[]) {
  const open = new Map<string, { finding: R['findings'][number]; source: R; historical: boolean }>();
  for (const source of reports) {
    if (source.integrity === 'unverified') continue;
    for (const finding of source.findings) {
      if (finding.status !== 'resolved') open.set(finding.id, { finding, source, historical: source.status === 'stale' });
      else if (source.integrity === 'verified') open.delete(finding.id);
    }
  }
  return [...open.values()];
}

export function remainingFindings<T extends { id: string; status: string }>(reports: readonly FindingReport<T>[]) {
  return remainingFindingSources(reports).map(row => row.finding);
}

function blocked(task: Task) {
  return task.state === 'blocked' || task.signal === 'blocked' || task.signal === 'error';
}

// Only pending assignments compete for attention. A routine receipt must
// never hide a blocker on another slot, regardless of dispatch order.
export function primaryTask<T extends Task>(tasks: T[]) {
  return tasks.find(t => t.signal === 'unverified')
    ?? tasks.find(t => t.signal === 'trust')
    ?? tasks.find(blocked)
    ?? tasks.find(t => t.signal === 'finished')
    ?? tasks[0];
}

export interface Progress {
  stopping: boolean;
  active?: Task;
  invalidRuntime?: boolean;
  approvals: { gate1: boolean; gate2: boolean; gate3: boolean; pending?: { id: string; gate: number | string } };
  staleRequest?: string;
  expiredStart?: boolean;
  deliveryDraftReady?: boolean;
  priorLightweight: boolean;
  problem?: string;
  delivery?: {
    ready: boolean; candidateId?: string; blocked?: string; issues: string[];
    persistentFindings?: readonly unknown[];
    repair?: { failures: string[]; open: string[]; prior?: string };
  };
  missingCheck?: string;
  serial?: 'unstarted' | 'owned' | 'unknown' | 'paused' | 'blocked' | 'error';
}

export function nextStep({ stopping, invalidRuntime, active, approvals, staleRequest, expiredStart, problem, delivery, deliveryDraftReady, missingCheck, serial }: Progress) {
  if (stopping) return 'stop';
  if (invalidRuntime) return 'runtime';
  if (active) {
    if (active.signal === 'unverified') return 'inspect';
    if (active.signal === 'trust') return 'trust';
    if (active.signal === 'finished') return 'receipt';
    if (active.state === 'blocked' && active.role === 'builder' && approvals.pending && !staleRequest) {
      return expiredStart ? 'restart' : 'decide';
    }
    // A responsive CLI clears only a transient prompt, never a blocked assignment.
    if (blocked(active) || (!active.signal && (serial === 'blocked' || serial === 'error'))) return 'resolve';
    if (serial === 'owned') return 'wait';
    if (serial === 'unknown' || active.state === 'preparing') return 'inspect';
    return 'collect';
  }
  if (staleRequest) return 'replace';
  if (expiredStart) return 'restart';
  if (approvals.pending) return 'decide';
  if (!approvals.gate2) return 'plan';
  if (problem) return 'problem';
  if (approvals.gate3) return 'accepted';
  if (delivery?.ready) return deliveryDraftReady === false ? 'draft' : 'accept';
  if (serial === 'unstarted' && !delivery?.candidateId && !delivery?.blocked) return 'restart';
  if (missingCheck && delivery?.candidateId && !delivery.blocked && !delivery.repair) return 'verify';
  if (!delivery?.blocked && serial === 'owned') return 'wait';
  if (!delivery?.blocked && serial === 'unknown') return 'inspect';
  if (delivery?.persistentFindings?.length && delivery.issues.length === 1 && !delivery.blocked) return 'audit';
  if (delivery?.repair) return 'repair';
  return 'evidence';
}
