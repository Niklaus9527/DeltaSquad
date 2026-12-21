import { lstatSync, readFileSync } from 'node:fs';
import type { Session, Runtime, Assignment } from '../session/types.js';
import { advisorInput, validateRuntime, writerIdentity } from '../session/binding.js';
import { localPath } from './candidate.js';
import { pending } from '../scope.js';
import { isUuid } from '../shared/validation.js';

// One response slot for the waiting Advisor. It never authorizes a launch.
// Only the writer that observed a fresh, interactive decision owns the continuation.
export type Run = { id: string; approval: string; writer: string };
export type Repair = { digest: string; note: string; until: number };
type Slot = Run & { publicKey?: string; nextKey?: string; signature?: string; status: 'running' | 'waiting' | 'finished'; repair?: Repair; result?: { status: string; repairDigest?: string; assignment?: string; cliBlocked?: true; cliError?: true } };
export const serialFile = (s: Session) => localPath(s.dir, 'control/serial.json');
export function readSerial(s: Session): Slot | undefined {
  const name = serialFile(s), stat = lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('Invalid serial response');
  const slot: Slot = JSON.parse(readFileSync(name, 'utf8'));
  if (!isUuid(slot?.id) || !isUuid(slot.approval) || !['running', 'waiting', 'finished'].includes(slot.status)) {
    throw new Error('Invalid serial response');
  }
  return slot;
}

// A completed response can outlive its plan. A foreign unfinished run
// or any unresolved assignment still prevents a fresh start.
export function canStartSerial(approval: string, slot: Slot | undefined, tasks: Assignment[]) {
  return (!slot || (slot.status === 'finished' && slot.approval !== approval))
    && !tasks.some(t => t.approvalId === approval || pending(t));
}

// Only a matching live writer *and* its original reservation suggest automatic
// collection. Neither this response nor its optional hints authorize recovery.
export function serialObservation(s: Session, runtime: Runtime | undefined, approval?: string, task?: Assignment) {
  try {
    const slot = readSerial(s);
    if (!approval || !runtime) return 'unknown';
    validateRuntime(s, runtime);
    if (!task && canStartSerial(approval, slot, Object.values(runtime.assignments))) return 'unstarted';
    if (!slot || slot.approval !== approval || (task && task.approvalId !== approval)) return 'unknown';
    if (task && task.state !== 'preparing') {
      const worker = runtime.providers[task.role + '/' + task.slot];
      if (!worker?.instance || worker.instance !== task.provider?.instance || worker.address !== task.provider.address) return 'unknown';
    }
    if (slot.status === 'finished' && task && slot.result?.assignment === task.id) {
      if (slot.result.cliBlocked === true) return 'blocked';
      if (slot.result.cliError === true) return 'error';
      return 'paused';
    }
    if (advisorInput(runtime.writer) !== 'writable' || slot.writer !== writerIdentity(runtime)) return 'unknown';
    if (slot.status === 'finished') return task ? 'unknown' : undefined;
    if (slot.status !== 'running' || (task && task.owner !== runtime.writer?.pid)) return 'unknown';
    return 'owned';
  } catch { return 'unknown'; }
}
