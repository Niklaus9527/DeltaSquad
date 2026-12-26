import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { atomicWriteText } from '../shared/files.js';
import { isWorkerRole } from '../core/ports/agent.js';
import { observeRoles } from '../session/observations.js';
import { getAdapter } from '../adapters/agent/index.js';
import { pinSessionTools, queueRepair, type serialView } from '../serial.js';
import { dispatchAssignment, recoverAssignment, releaseBlockedBuilder, withCurrentSession,
  type AttachOptions, type AgentHost, type BlockNotice, type Session } from '../session.js';
import { readRuntime, writerIdentity } from '../session/binding.js';
import { loadSession, managedWorkers } from '../session/store.js';
import { advisorDrafts } from '../shared/assignment-paths.js';
import { isSlotNumber, isUuid } from '../shared/validation.js';
import { approvedPlan, pendingApproval } from './approvals.js';
import { localPath } from './candidate.js';
import { decisionTimeout, requestGate, resumeGate, waitOnDecision } from './commands.js';
import { localStatus } from './status.js';
import { captureCandidate, recordChecks } from './evidence.js';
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
export function advisorActions(s: Session, options: AttachOptions, hc: AgentHost, signal: AbortSignal, owns: () => boolean,
  files?: ReturnType<typeof serialView>['files'], notifyBlocked?: BlockNotice) {
  const notice: BlockNotice | undefined = notifyBlocked && ((task, runtime) => {
    if (!signal.aborted && owns()) notifyBlocked(task, runtime);
  });
  function guard() {
    if (signal.aborted || !owns() || readRuntime(s)?.stopping) throw new Error('Advisor view changed or stopping');
  }
  function locked<T>(fn: (current: Session) => T) {
    return withCurrentSession(s, current => { guard(); return fn(current); });
  }
  const native = getAdapter(s.roles.advisor.cli, options.env).advisorRequests === 'files';
  function fileChannel() {
    const advisor = readRuntime(s)?.providers['advisor/1'];
    if (!native || !files || !advisor?.advisorRequests || advisor.phase !== 'running'
      || advisor.sessionFiles !== 'rules' || advisor.cli !== s.roles.advisor.cli) throw new Error('Expected a native file Advisor');
    return files;
  }
  return async (input: Action): Promise<unknown> => {
    guard();
    switch (input.action) {
      case 'draft':
        fields(input, 'file', 'text');
        return locked(current => draft(current, input.file, input.text));
      case 'gate': {
        fields(input, 'gate', 'request', native ? 'start' : 'publicKey');
        const { gate, request, start, publicKey } = input;
        if (start !== undefined && start !== true) throw new Error('Expected a fresh serial plan gate');
        if (publicKey !== undefined && (typeof publicKey !== 'string' || !/^[\w-]{59}$/.test(publicKey))) throw new Error('Invalid start key');
        const serial = start ? fileChannel() : undefined;
        const key = serial?.start ?? publicKey;
        if (key && (request !== undefined ? gate !== undefined : gate !== 2 && gate !== 'lightweight')) {
          throw new Error('Expected a fresh serial plan gate or an expired request ID');
        }
        const until = Date.now() + decisionTimeout(!!key);
        const ref = await locked(current => {
          if (request !== undefined) {
            if (!isUuid(request) || gate !== undefined) throw new Error('Resume only by request ID');
            return resumeGate(current, request, until, key, true);
          }
          if (gate !== 1 && gate !== 2 && gate !== 3 && gate !== 'lightweight') throw new Error('Invalid gate');
          return requestGate(current, gate, until, key, true);
        });
        if (!ref) throw new Error('Unknown or superseded request');
        const decision = await waitOnDecision(s, ref, until, options.dsqCommand, signal);
        if (!serial || !decision.approved) return decision;
        return { ...decision, execution: await serial.wait(decision.id) };
      }
      case 'repair':
        fields(input, 'repairId', 'note');
        return fileChannel().repair(input.repairId, input.note);
      case 'signed-repair':
        if (native) throw new Error('Use the repair action with the current repairId');
        fields(input, 'id', 'note', 'until', 'nextKey', 'signature');
        return locked(current => queueRepair(current, input));
      case 'status': {
        fields(input);
        const runtime = readRuntime(s)!;
        const observed = await observeRoles(s, hc, runtime, true);
        guard();
        const workers = observed.roles.map(({ key, issue, live, status, folderTrust }) =>
          issue ? { key, issue } : { key, live, status, folderTrust });
        const current = loadSession(s.workspace, s.sessionId, options.env);
        return { ...localStatus(current, undefined, observed), workers, workerSelections: managedWorkers(current) };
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
        return recoverAssignment(s, task.id, hc, 600_000, {
          clock: { source: 'dispatch', started: performance.now() }, signal, notifyBlocked: notice,
        });
      }
      case 'collect':
        fields(input, 'id');
        if (!isUuid(input.id)) throw new Error('Expected original assignment ID');
        return recoverAssignment(s, input.id, hc, 600_000, { signal, notifyBlocked: notice });
      case 'release': {
        fields(input, 'id');
        if (!isUuid(input.id)) throw new Error('Expected blocked assignment ID');
        const task = readRuntime(s)?.assignments[input.id];
        if (!task || task.id !== input.id) throw new Error('Unknown assignment ID');
        return { released: await releaseBlockedBuilder(s, hc, task, guard) };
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
