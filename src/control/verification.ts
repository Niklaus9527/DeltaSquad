import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson } from '../config.js';
import { processExists } from '../session/runtime.js';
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
  owner?: number;
  until: number;
  status: string;
  details?: unknown;
}
const file = (s: Session, probe: boolean) => localPath(s.dir, probe ? 'control/preflight.json' : 'control/verification.json');
function read(s: Session, probe: boolean): Request | undefined {
  const name = file(s, probe), entry = lstatSync(name, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile()) throw new Error('Invalid verification request file');
  const request: Request = JSON.parse(readFileSync(name, 'utf8'));
  if (!isUuid(request.id) || !Number.isSafeInteger(request.until)) throw new Error('Invalid verification request');
  if (probe !== (request.candidate === undefined)) throw new Error('Verification mode changed');
  if (request.status === 'running' && !processExists(request.owner ?? 0)) request.status = 'unknown';
  return request;
}

export function hasPendingVerification(session: Session, includeUnknown = true): boolean {
  return [false, true].some(probe => {
    const request = read(session, probe);
    return request?.status === 'running' || (includeUnknown && request?.status === 'unknown')
      || (request?.status === 'waiting' && request.until > Date.now());
  });
}

function target(s: Session, candidate: string) {
  const approval = approvedPlan(s);
  const input = verificationTarget(s, approval, candidate);
  return { approval, ...input, details: input.actions.length === 1 ? input.result : input.results };
}

export function verificationHint(s: Session, candidate: string, check: string) {
  const request = read(s, false);
  if (request?.candidate !== candidate || (request.status === 'waiting' && request.until <= Date.now())) {
    return 'Advisor: run ' + check + ' on the current candidate';
  }
  if (request.status === 'declined') return 'Local verification declined. Discuss a different plan before continuing.';
  if (['running', 'waiting'].includes(request.status)) return 'Advisor: collect the original verification ' + request.id;
  return `Advisor: inspect ${check} and the original verification (${request.status}) before retrying`;
}

export async function requestVerification(s: Session, candidate?: string, retry = false) {
  return withCurrentSession<Request>(s, current => {
    const probe = candidate === undefined;
    const prior = read(current, probe);
    const request = { id: randomUUID(), candidate, retry, until: Date.now() + 15_000, status: 'waiting' };
    if (prior && (prior.status === 'running' || (prior.status === 'waiting' && prior.until > Date.now()))) {
      if (prior.candidate === candidate) return prior;
      throw new Error('Another verification is pending. Inspect the original run first.');
    }
    if (!probe) {
      const { result, details } = target(current, candidate);
      if (result.status === 'passed') return { ...request, status: result.status, details };
      if (prior?.candidate === candidate && prior.status !== 'waiting' && prior.status !== 'passed'
        && (!retry || prior.status === 'declined')) return prior;
      if ('source' in result && !retry) return { ...request, status: result.status, details };
    }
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
  const probe = next?.status !== 'waiting' || next.until <= Date.now();
  const selected = probe ? read(s, true) : next;
  if (!active() || selected?.status !== 'waiting' || selected.until <= Date.now()) return;
  const request = await withCurrentSession(s, current => {
    const pending = read(current, probe);
    if (!active() || !pending || pending.id !== selected.id || pending.status !== 'waiting' || pending.until <= Date.now()) return;
    pending.status = 'running';
    pending.owner = process.pid;
    atomicWriteJson(file(s, probe), pending);
    return pending;
  });
  if (!request) return;
  const { candidate, id } = request;
  const finish = (status: string, details?: unknown) => {
    if (read(s, probe)?.id !== id) throw new Error('Verification request replaced');
    atomicWriteJson(file(s, probe), { ...request, status, details });
    appendEvent(s, 'verification', { id, candidate, status });
  };
  try {
    if (candidate === undefined) {
      const plan = draftPlan(s);
      if (!plan.checks.some(c => c.action)) throw new Error('No automatic checks. Use record-checks for reported evidence.');
      const capabilities = plan.checks.some(c => c.action === 'local')
        ? localTools(plan, s.dir) : await preflight(plan, s.dir);
      return await withCurrentSession(s, () => finish('available', capabilities));
    }
    const { approval, actions, result, details } = target(s, candidate);
    if ('source' in result && (!request.retry || result.status === 'passed')) {
      return await withCurrentSession(s, () => finish(result.status, details));
    }
    const tools = actions[0].action === 'local' ? localTools(approval.plan, s.dir) : undefined;
    const valid = () => active() && read(s, probe)?.id === id;
    if (tools || request.retry) {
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
    const input = await withCurrentSession(s, recheck);
    const record = (data: ManagedCheck) => withCurrentSession(s, current =>
      recordManagedCheck(current, recheck(current).approval, candidate, data).status === 'passed');
    if (tools) {
      await runLocalChecks(s, input.candidate, id, tools, signal, async () => { await withCurrentSession(s, recheck); }, record);
    } else {
      await record(await runNodeTests(s, input.candidate, actions[0], signal));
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
      while (['waiting', 'running'].includes(request.status)) {
        if (Date.now() >= (request.status === 'waiting' ? request.until : deadline)) {
          throw new Error(`Verification ${request.id} ${request.status}. Check the writable view and original run before retrying.`);
        }
        await delay(250);
        const update = read(s, options.preflight === true);
        if (update?.id !== request.id) throw new Error('Verification request replaced. Check status.');
        request = update;
      }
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
