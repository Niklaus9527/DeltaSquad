import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson } from '../config.js';
import { advisorInput, processExists, readRuntime } from '../session/binding.js';
import { appendEvent, loadSession, withCurrentSession } from '../session/store.js';
import type { Session } from '../session/types.js';
import { isUuid } from '../shared/validation.js';
import { approvedPlan, draftPlan, nodeTest } from './approvals.js';
import { localPath } from './candidate.js';
import { verificationTarget, recordManagedCheck, type ManagedCheck } from './evidence.js';
import type { Ask } from './interaction.js';
import { localTools, runLocalChecks } from './local-checks.js';
import { preflight, runNodeTests } from './node-test.js';

// The request is a wake-up, never an execution recipe. Only the evidence
// ledger determines success, including after a client reconnects.
interface Request {
  id: string;
  candidate?: string;
  retry?: boolean;
  probeRetries?: 1;
  owner?: number;
  decisionRequested?: true;
  until: number;
  status: string;
  details?: unknown;
}
const file = (s: Session, probe: boolean) => localPath(s.dir, probe ? 'control/preflight.json' : 'control/verification.json');
const reconnect = 'Check the writable Advisor view, reconnect if needed, then ask the Advisor to request verification again.';
const expired = 'Verification expired before a writable view claimed it. No approval prompt opened. ' + reconnect;
function hasWriter(s: Session) {
  const state = advisorInput(readRuntime(s)?.writer);
  return state === 'writable' || state === 'connecting';
}

function read(s: Session, probe: boolean): Request | undefined {
  const name = file(s, probe), entry = lstatSync(name, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile()) throw new Error('Invalid verification request file');
  const request: Request = JSON.parse(readFileSync(name, 'utf8'));
  if (!isUuid(request.id) || !Number.isSafeInteger(request.until)) throw new Error('Invalid verification request');
  if (probe !== (request.candidate === undefined)) throw new Error('Verification mode changed');
  // Keep the on-disk protocol compatible with clients that also use until.
  if (request.status === 'waiting' && request.until <= Date.now()) request.status = 'expired';
  if (request.status === 'running' && !processExists(request.owner ?? 0)) {
    request.status = 'unknown';
    delete request.decisionRequested;
  }
  return request;
}

function pending(request: Request) {
  return request.status === 'waiting' || request.status === 'running';
}

function runningHint(request: Request) {
  return request.decisionRequested
    ? 'Human: check the writable Advisor view for a verification confirmation.'
    : 'Advisor: collect the original verification ' + request.id;
}

export function hasPendingVerification(session: Session, includeUnknown = true): boolean {
  return [false, true].some(probe => {
    const request = read(session, probe);
    return request && (pending(request) || (includeUnknown && request.status === 'unknown'));
  });
}

function target(s: Session, candidate: string) {
  const approval = approvedPlan(s);
  const input = verificationTarget(s, approval, candidate);
  return { approval, ...input, details: input.actions.length === 1 ? input.result : input.results };
}

export function verificationHint(s: Session, candidate: string, check: string) {
  const request = read(s, false);
  if (request?.candidate !== candidate) {
    return hasWriter(s) ? 'Advisor: run ' + check + ' on the current candidate' : reconnect;
  }
  if (request.status === 'expired') return expired;
  if (request.status === 'waiting') return 'Verification queued for the writable Advisor view. No decision is due yet.';
  if (request.status === 'running') return runningHint(request);
  if (request.status === 'declined') return 'Local verification declined. Discuss a different plan before continuing.';
  return `Advisor: inspect ${check} and the original verification (${request.status}) before retrying`;
}

export async function requestVerification(s: Session, candidate?: string, retry = false) {
  return withCurrentSession<Request>(s, current => {
    const probe = candidate === undefined;
    const prior = read(current, probe);
    if (prior && pending(prior)) {
      if (prior.candidate === candidate) return prior;
      throw new Error('Another verification is pending. Inspect the original run first.');
    }
    const response = (status: string, details?: unknown): Request => ({
      id: randomUUID(), candidate, retry, status, details, until: Date.now() + (status === 'waiting' ? 15_000 : 0),
    });
    if (!probe) {
      const { result, details } = target(current, candidate);
      if (result.status === 'passed') return response(result.status, details);
      if (prior?.candidate === candidate && prior.status !== 'expired' && prior.status !== 'passed'
        && (!retry || prior.status === 'declined')) return prior;
      if ('source' in result && !retry) return response(result.status, details);
    }
    if (!hasWriter(current)) return response('undelivered', 'No verification was queued. ' + reconnect);
    // Workspace checks can be slow. Only the time after enqueue counts.
    const request = response('waiting');
    atomicWriteJson(file(current, probe), request);
    return request;
  });
}

// Called only inside the active, user-owned writable view. Never hold the
// session lock over a process or prompt. A lost owner leaves an unknown run,
// which a new writer must not automatically replay.
export async function serviceChecks(s: Session, ask: Ask, signal: AbortSignal, ownsInput: () => boolean) {
  const active = () => !signal.aborted && ownsInput();
  const next = read(s, false);
  const probe = next?.status !== 'waiting';
  const selected = probe ? read(s, true) : next;
  if (!active() || selected?.status !== 'waiting') return;
  const request = await withCurrentSession(s, current => {
    if (!active()) return;
    const queued = read(current, probe);
    if (queued?.id !== selected.id || queued.status !== 'waiting') return;
    queued.status = 'running';
    queued.owner = process.pid;
    atomicWriteJson(file(s, probe), queued);
    return queued;
  });
  if (!request) return;
  const { candidate, id } = request;
  const ownsRequest = () => {
    const current = read(s, probe);
    return current?.id === id && current.status === 'running' && current.owner === process.pid && current.candidate === candidate;
  };
  const valid = () => active() && ownsRequest();
  const finish = (status: string, details?: unknown) => {
    if (!ownsRequest()) return;
    atomicWriteJson(file(s, probe), { ...request, status, details });
    appendEvent(s, 'verification', { id, candidate, status, probeRetries: request.probeRetries });
  };
  try {
    if (candidate === undefined) {
      const plan = draftPlan(s);
      if (!plan.checks.some(c => c.action)) throw new Error('No automatic checks. Use record-checks for reported evidence.');
      const tools = plan.checks.some(c => c.action === 'local') ? localTools(plan, s.dir) : undefined;
      const capabilities = tools ? { workspace: tools.workspace, scope: tools.scope, actions: tools.actions,
        projectCompatibility: tools.projectCompatibility } : await preflight(plan, s.dir);
      const requiredReports = plan.checks.filter(c => !c.action && !c.optional).map(c => c.id);
      return await withCurrentSession(s, () => finish('available', {
        ...capabilities, requiresBatchConfirmation: !!tools, requiredReports,
      }));
    }
    const { approval, actions, result, details } = target(s, candidate);
    if ('source' in result && (!request.retry || result.status === 'passed')) {
      return await withCurrentSession(s, () => finish(result.status, details));
    }
    const tools = actions[0].action === 'local' ? localTools(approval.plan, s.dir) : undefined;
    if (tools || request.retry) {
      // Keep running as the owner reservation until the decision completes.
      // A prompt request alone cannot prove the terminal rendered the menu.
      await withCurrentSession(s, () => {
        if (!valid()) throw new Error('Verification owner or request changed');
        atomicWriteJson(file(s, probe), { ...request, decisionRequested: true });
      });
      const decision = await ask(tools ? {
        summary: [tools.scope, tools.workspace, candidate,
          request.retry ? 'Retry the entire batch in a fresh copy' : 'Run once in a temporary copy',
          ...tools.actions.map(({ check, binary }) => JSON.stringify([binary, ...check.argv!.slice(1)])),
          'Declining leaves verification incomplete.'].join('\n'),
        details: JSON.stringify({ candidate, ...tools }, null, 2),
        accept: 'Trust and run this batch', decline: 'Decline local execution',
      } : {
        summary: `Retry ${actions[0].id} · ${candidate}\n${nodeTest.command}\n${nodeTest.scope}`,
        details: JSON.stringify(result, null, 2), accept: 'Retry this check', decline: 'Keep previous result',
      }, valid);
      if (decision !== 'accept') return await withCurrentSession(s, () => finish(decision === 'revise' ? 'declined' : 'interrupted'));
    }
    const recheck = (current: Session) => {
      const fresh = target(current, candidate);
      if (approval.id !== fresh.approval.id || !valid()) throw new Error('Approval, owner or request changed');
      return fresh;
    };
    const input = await withCurrentSession(s, current => {
      const fresh = recheck(current);
      if (tools || request.retry) atomicWriteJson(file(s, probe), request);
      return fresh;
    });
    const record = (data: ManagedCheck) => withCurrentSession(s, current =>
      recordManagedCheck(current, recheck(current).approval, candidate, data).status === 'passed');
    const beforeRun = async () => { await withCurrentSession(s, recheck); };
    if (tools) {
      await runLocalChecks(s, input.candidate, id, tools, signal, beforeRun, record);
    } else {
      const retryProbe = request.retry ? undefined : () => withCurrentSession(s, current => {
        recheck(current);
        request.probeRetries = 1;
        atomicWriteJson(file(s, probe), request);
      });
      await record(await runNodeTests(s, input.candidate, actions[0], signal, beforeRun, retryProbe));
    }
    await withCurrentSession(s, current => {
      const fresh = recheck(current);
      finish(fresh.result.status, fresh.details);
    });
  } catch (error) {
    await withCurrentSession(s, () => finish(!active() ? 'interrupted' : 'blocked', String(error)));
  }
}

export function registerVerification(program: Command) {
  program.command('verify', { hidden: true }).description('Probe or run approved checks in the writable Advisor view')
    .requiredOption('--session <name>').option('--dir <path>').option('--preflight')
    .option('--candidate <id>').option('--retry', 'Request confirmation to rerun a failed action')
    .action(async options => {
      if (options.preflight ? options.candidate !== undefined || options.retry : !/^[a-f0-9]{64}$/.test(options.candidate || '')) {
        throw new Error('Choose --preflight or --candidate <id> [--retry]');
      }
      const s = loadSession(path.resolve(options.dir || process.cwd()), options.session);
      let request = await requestVerification(s, options.candidate, options.retry);
      // The installed view enforces a per-command timeout. Give a complete
      // ordered batch enough time, including when a caller reconnects.
      const steps = options.candidate ? approvedPlan(s).plan.checks.filter(c => c.action).length : 1;
      const deadline = Date.now() + 600_000 * steps + 20_000;
      const refresh = (session: Session) => {
        const update = read(session, options.preflight === true);
        if (update?.id !== request.id) throw new Error('Verification request replaced. Check status.');
        return update;
      };
      while (pending(request)) {
        await delay(250);
        request = refresh(s);
        // A view may have claimed the request immediately before the deadline
        // but not finished publishing its ownership yet.
        if (request.status === 'expired') request = await withCurrentSession(s, refresh);
        if (request.status === 'running' && Date.now() >= deadline) {
          request.details = runningHint(request);
          break;
        }
      }
      if (request.status === 'expired') request.details = expired;
      // A completed request is only a wake-up. A log, approval or candidate
      // might have changed before the waiting client had a chance to read it.
      if (request.status === 'passed' && options.candidate) {
        const { result, details } = target(loadSession(s.workspace, s.sessionId), options.candidate);
        request = { ...request, status: result.status, details };
      }
      console.log(JSON.stringify(request));
      if (!['available', 'passed'].includes(request.status)) process.exitCode = 1;
    });
}
