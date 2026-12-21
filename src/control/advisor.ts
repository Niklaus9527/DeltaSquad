import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { atomicWriteText, isWorkerRole } from '../config.js';
import { needsFolderTrust } from '../hc.js';
import { pending } from '../scope.js';
import { pinSessionTools, queueRepair } from '../serial.js';
import { dispatchAssignment, recoverAssignment, stopManagedRoles, withCurrentSession,
  type AttachOptions, type RuntimeHc, type Session } from '../session.js';
import { readRuntime, writerIdentity } from '../session/binding.js';
import { inspectProvider, workerInputActive } from '../session/runtime.js';
import { advisorDrafts } from '../shared/assignment-paths.js';
import { isSlotNumber, isUuid } from '../shared/validation.js';
import { approvedPlan, pendingApproval, requestApproval, setApprovalWait } from './approvals.js';
import { localPath } from './candidate.js';
import { localStatus, waitOnDecision } from './commands.js';
import { captureCandidate, deliveryStatus, recordChecks } from './evidence.js';
import { waitForVerification } from './verification.js';

type Action = Record<string, unknown>;
function fields(input: Action, ...names: string[]) {
  if (Object.keys(input).some(k => k !== 'action' && !names.includes(k))) throw new Error('Unexpected Advisor action field');
}

function draft(s: Session, file: unknown, text: unknown) {
  if (typeof file !== 'string' || typeof text !== 'string' || !text.trim()
    || !(advisorDrafts.some(name => file === name) || /^handoffs\/[br][1-9]\d?\.md$/.test(file))) {
    throw new Error('Expected an Advisor draft or slot handoff');
  }
  const dest = localPath(s.dir, file);
  const entry = lstatSync(dest, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1 || realpathSync(dest) !== dest)) throw new Error('Unsafe draft target');
  atomicWriteText(dest, text);
  return { file, saved: true };
}

// Only the view supplies session identity, executables, environment and Core.
// This interface cannot approve, type into a terminal or evaluate a command.
export function advisorActions(s: Session, options: AttachOptions, hc: RuntimeHc, signal: AbortSignal, owns: () => boolean) {
  function guard() {
    if (signal.aborted || !owns() || readRuntime(s)?.stopping) throw new Error('Advisor view changed or stopping');
  }
  function locked<T>(fn: (current: Session) => T) {
    return withCurrentSession(s, current => { guard(); return fn(current); });
  }
  return async (input: Action): Promise<unknown> => {
    guard();
    switch (input.action) {
      case 'draft':
        fields(input, 'file', 'text');
        return locked(current => draft(current, input.file, input.text));
      case 'gate': {
        fields(input, 'gate', 'request', 'publicKey');
        const { gate, request, publicKey } = input;
        const until = Date.now() + 300_000;
        const ref = await locked(current => {
          if (request !== undefined) {
            if (!isUuid(request) || gate !== undefined || publicKey !== undefined) throw new Error('Resume only by request ID');
            return setApprovalWait(current, request, until);
          }
          if (gate !== 1 && gate !== 2 && gate !== 3 && gate !== 'lightweight') throw new Error('Invalid gate');
          if (publicKey !== undefined && (typeof publicKey !== 'string' || !/^[\w-]{59}$/.test(publicKey))) throw new Error('Invalid start key');
          const { approvals, staleRequest } = localStatus(current);
          const prior = approvals.pending;
          if (prior && !staleRequest) {
            if (prior.gate !== gate || publicKey || prior.start) throw new Error('Resume the pending request ' + prior.id);
            if (prior.until && prior.until > Date.now()) return prior;
            return setApprovalWait(current, prior.id, until);
          }
          // A repeated message, client retry or lost response must not turn
          // the same effective decision into another human prompt or launch.
          const name = gate === 1 ? 'gate1' : gate === 3 ? 'gate3' : 'gate2';
          const existing = approvals.decisions?.[name];
          if (!prior && existing && approvals[name] && (name !== 'gate2' || !!approvals.lightweight === (gate === 'lightweight'))) {
            if (publicKey) throw new Error('Plan already approved. Recover the original execution by ID.');
            return setApprovalWait(current, existing);
          }
          return requestApproval(current, gate, gate === 3 ? deliveryStatus(current, approvedPlan(current)) : undefined, until, publicKey);
        });
        if (!ref) throw new Error('Unknown or superseded request');
        return waitOnDecision(s, ref, until, options.dsqCommand, signal);
      }
      case 'signed-repair':
        fields(input, 'id', 'note', 'until', 'nextKey', 'signature');
        return locked(current => queueRepair(current, input));
      case 'status': {
        fields(input);
        const runtime = readRuntime(s)!;
        const workers = [];
        for (const [key, provider] of Object.entries(runtime.providers)) {
          if (key === 'advisor/1' || provider.phase !== 'running') continue;
          const observed = await inspectProvider(s, hc, runtime, key, provider);
          workers.push(observed.kind === 'match' ? { key, live: observed.live,
            status: observed.terminal.status, folderTrust: observed.live && needsFolderTrust(observed.terminal) } : { key, issue: observed.kind });
        }
        return { ...localStatus(s), workers };
      }
      case 'dispatch': {
        fields(input, 'role', 'slot', 'approval', 'wait');
        const { role, slot, approval } = input;
        if (!isWorkerRole(role) || typeof slot !== 'number' || !isSlotNumber(slot) || !isUuid(approval)
          || (input.wait !== undefined && typeof input.wait !== 'boolean')) throw new Error('Expected role, slot and plan approval ID');
        const check = () => {
          guard();
          const current = approvedPlan(s);
          if (current.id !== approval || current.accepted || pendingApproval(s)) throw new Error('Inactive plan approval');
          return current.plan;
        };
        const pin = pinSessionTools(s, check(), [role], options.env);
        const task = await dispatchAssignment(s, role, slot, { ...options, guard: check, pinLaunch: name => {
          check();
          return pin(name);
        }, noWait: true }, hc);
        if (task.state !== 'intent' || input.wait === false) return task;
        return recoverAssignment(s, task.id, hc, 600_000, 'recover', { source: 'dispatch', started: performance.now() }, signal);
      }
      case 'collect':
        fields(input, 'id');
        if (!isUuid(input.id)) throw new Error('Expected original assignment ID');
        return recoverAssignment(s, input.id, hc, 600_000, 'recover', undefined, signal);
      case 'release': {
        fields(input, 'id');
        if (!isUuid(input.id)) throw new Error('Expected blocked assignment ID');
        const task = await recoverAssignment(s, input.id, hc);
        if (task.state !== 'blocked' || task.role !== 'builder' || task.inputsRejected || !task.provider) throw new Error('No releasable blocked Builder');
        // A superseding human decision can authorize a replacement. Never
        // interrupt an uncertain send, a human-controlled slot or another run.
        const count = await stopManagedRoles(s, hc, false, { role: task.role, slot: task.slot, guard: runtime => {
          guard();
          const plan = approvedPlan(s);
          const provider = runtime.providers['builder/' + task.slot];
          if (!task.approvalId || plan.id === task.approvalId || plan.accepted || pendingApproval(s)
            || task.workspace !== plan.plan.workspace || runtime.assignments[task.id]?.state !== 'blocked'
            || !provider || provider.phase !== 'running' || provider.instance !== task.provider!.instance
            || workerInputActive(runtime, provider.instance) || Object.values(runtime.assignments).some(other =>
              other.id !== task.id && pending(other) && other.provider?.instance === provider.instance)) {
            throw new Error('Only the superseded blocked Builder can be released');
          }
        } });
        return { released: count };
      }
      case 'candidate':
        fields(input);
        return locked(current => captureCandidate(current, approvedPlan(current)));
      case 'preflight':
        fields(input);
        return (await waitForVerification(s, {}, signal)).request;
      case 'verify':
        fields(input, 'candidate');
        if (typeof input.candidate !== 'string' || !/^[a-f0-9]{64}$/.test(input.candidate)) throw new Error('Expected candidate ID');
        return (await waitForVerification(s, { candidate: input.candidate, writer: writerIdentity(readRuntime(s)!) }, signal)).request;
      case 'log': {
        fields(input, 'text');
        const { text } = input;
        if (typeof text !== 'string' || !text) throw new Error('Expected raw check output');
        return locked(current => {
          const output = 'logs/' + randomUUID() + '.log';
          atomicWriteText(localPath(current.dir, output), text, 'create');
          return { output };
        });
      }
      case 'record':
        fields(input, 'candidateId', 'checks');
        if (!Array.isArray(input.checks) || input.checks.some(c => typeof c?.output !== 'string'
          || !/^logs\/[\w.-]+\.log$/.test(c.output))) throw new Error('Expected session check logs');
        return locked(current => recordChecks(current, approvedPlan(current), input));
      default:
        throw new Error('Unsupported Advisor action');
    }
  };
}
