import type { Progress } from '../core/progress.js';
import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson } from '../shared/files.js';
import { pending as outstanding } from '../scope.js';
import { advisorInput, processExists, readRuntime, writerIdentity } from '../session/binding.js';
import { loadSession, recordDiagnostic, withCurrentSession } from '../session/store.js';
import type { Session } from '../session/types.js';
import { isUuid } from '../shared/validation.js';
import { approvedPlan, checkReportAccess, draftPlan, nodeTest, pendingApproval, planBatch, planSummary, previewApproval } from './approvals.js';
import { localPath } from './candidate.js';
import { repairLimit } from './decisions.js';
import { captureCandidate, deliveryStatus, readProgress, verificationTarget, recordManagedCheck, type ManagedCheck } from './evidence.js';
import type { Ask } from './interaction.js';
import { localTools, noAutomaticRun, runLocalChecks, type BatchConsent } from './local-checks.js';
import { preflight, runNodeTests } from './node-test.js';

// The request is a wake-up, never an execution recipe. Only the evidence
// ledger determines success, including after a client reconnects.
interface Request {
  id: string;
  candidate?: string;
  combined?: true;
  queuedAt?: number;
  retry?: boolean;
  probeRetries?: 1;
  owner?: number;
  writer?: string;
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
  if (request.status === 'waiting' && request.writer) {
    const runtime = readRuntime(s);
    if (!runtime || runtime.stopping || writerIdentity(runtime) !== request.writer) {
      // An unclaimed first attempt never opened a panel or ran a command.
      // A replacement view can queue it afresh, never inherit a retry.
      request.status = request.owner === undefined && !request.retry ? 'expired' : 'interrupted';
    }
  }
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

function checkPriorRun(prior: Request | undefined, candidate?: string) {
  if (prior && (pending(prior) || prior.status === 'unknown') && (prior.candidate !== candidate || prior.retry)) {
    throw new Error('Inspect the original verification before combining capture and verification.');
  }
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

function requireIsolated(s: Session, approval: ReturnType<typeof approvedPlan>) {
  const { checks } = approval.plan;
  if (checks.length !== 1 || checks[0].action !== nodeTest.action) {
    throw new Error('Use candidate and verify separately. --verify requires a single isolated node-test check.');
  }
  if (approval.accepted || pendingApproval(s)) throw new Error('Inspect the existing approval before combining capture and verification.');
  const { stopping, assignments } = readProgress(s);
  if (stopping || assignments.some(outstanding)) throw new Error('Resolve the pending stop or outstanding assignment first.');
  return assignments;
}

function target(s: Session, candidate: string, combined?: true) {
  const approval = approvedPlan(s);
  if (combined) requireIsolated(s, approval);
  const input = verificationTarget(s, approval, candidate);
  return { approval, ...input, details: input.actions.length === 1 ? input.result : input.results };
}

export function verificationHint(s: Session, candidate: string, check: string, serial?: Progress['serial']) {
  const request = read(s, false);
  if (request?.candidate !== candidate) {
    if (serial) return serial === 'owned' ? 'Automatic execution · preparing verification.' : 'Advisor: inspect the original serial run before requesting verification.';
    return hasWriter(s) ? 'Advisor: run ' + check + ' on the current candidate' : reconnect;
  }
  if (request.status === 'expired') return request.retry ? expired + ' Keep --retry for this rerun.' : expired;
  if (request.status === 'waiting') return 'Verification queued for the writable Advisor view. No decision is due yet.';
  if (request.status === 'running') return serial === 'owned' && !request.decisionRequested
    ? 'Automatic execution · verification running.' : runningHint(request);
  if (request.status === 'declined') return 'Local verification declined. Discuss a different plan before continuing.';
  return `Advisor: inspect ${check} and the original verification (${request.status}) before retrying`;
}

export async function requestVerification(s: Session, candidate?: string, retry = false, combined?: true, writer?: string) {
  return withCurrentSession<Request>(s, current => {
    const probe = candidate === undefined;
    const prior = read(current, probe);
    if (combined) checkPriorRun(prior, candidate);
    if (prior && pending(prior)) {
      if (prior.candidate === candidate) return prior;
      throw new Error('Another verification is pending. Inspect the original run first.');
    }
    const response = (status: string, details?: unknown): Request => ({
      id: randomUUID(), candidate, retry, status, details, until: Date.now() + (status === 'waiting' ? 15_000 : 0),
    });
    if (!probe) {
      const { result, details } = target(current, candidate, combined);
      if (combined && prior?.candidate === candidate && (prior.status === 'passed' || prior.status === 'failed')) {
        return { ...prior, status: result.status, details };
      }
      if (result.status === 'passed') return response(result.status, details);
      // An unclaimed retry did not resolve the original run's uncertain outcome.
      if (!retry && prior?.candidate === candidate && prior.status === 'expired' && prior.retry) {
        throw new Error('The retry expired. Inspect the original verification and use --retry to request confirmation again.');
      }
      if (prior?.candidate === candidate && prior.status !== 'expired' && prior.status !== 'passed'
        && (!retry || prior.status === 'declined')) return prior;
      if ('source' in result && !retry) return response(result.status, details);
    }
    if (!hasWriter(current)) return response('undelivered', 'No verification was queued. ' + reconnect);
    // Workspace checks can be slow. Only the time after enqueue counts.
    const request = response('waiting');
    if (writer) {
      const runtime = readRuntime(current);
      if (!runtime || writerIdentity(runtime) !== writer || runtime.stopping || pendingApproval(current)) throw new Error('Serial verification owner changed');
      request.writer = writer;
    }
    if (!probe) request.queuedAt = Date.now();
    if (combined) request.combined = true;
    atomicWriteJson(file(current, probe), request);
    if (!probe) recordDiagnostic(current, 'verification_queued', { id: request.id, candidate });
    return request;
  });
}

export async function checkEnvironment(s: Session, plan: ReturnType<typeof draftPlan>, consent?: BatchConsent) {
  // An effective legacy decision still binds the exact drafts. Probing its
  // managed checks must not require changing previously approved reports.
  let approval;
  try { approval = approvedPlan(s); } catch { checkReportAccess(plan); }
  if (!plan.checks.some(c => c.action)) throw new Error('No automatic checks. Use record-checks for reported evidence.');
  const tools = plan.checks.some(c => c.action === 'local') ? localTools(plan, s.dir) : undefined;
  const capabilities = tools ? { workspace: tools.workspace, scope: tools.scope, actions: tools.actions,
    projectCompatibility: tools.projectCompatibility } : await preflight(plan, s.dir);
  const requiredReports = plan.checks.filter(c => !c.action && !c.optional).map(c => c.id);
  // Drafts predict an interactive decision. After approval only the frozen
  // terms and a grant in this very view can promise unattended local runs.
  const automatic = approval ? approval.automaticLocal : planBatch(plan);
  const confirmation = !tools ? 'isolated' : automatic ? 'gate' : 'per-candidate';
  const renewalRequired = !!tools && confirmation === 'gate' && !!approval && !consent?.check(approval.id, tools);
  const runtime = readRuntime(s);
  const advisor = runtime?.providers['advisor/1'];
  const managed = !runtime?.stopping && advisor?.phase === 'running' && advisor.advisorRequests && advisorInput(runtime?.writer) === 'writable';
  return { ...capabilities, requiresBatchConfirmation: confirmation === 'per-candidate' || renewalRequired,
    renewalRequired, requiredReports,
    execution: plan.execution ?? 'explicit', confirmation,
    // A service-side probe cannot attest to permissions in the model's tool context.
    advisorDraftAccess: managed ? 'managed' : 'unknown', modelAccess: 'unknown' };
}

// Called only inside the active, user-owned writable view. Never hold the
// session lock over a process or prompt. A lost owner leaves an unknown run,
// which a new writer must not automatically replay.
export async function serviceChecks(s: Session, ask: Ask, signal: AbortSignal, ownsInput: () => boolean,
  checkSerial?: (session: Session, plan: ReturnType<typeof draftPlan>) => unknown, consent?: BatchConsent) {
  const active = () => !signal.aborted && ownsInput();
  const next = read(s, false);
  const probe = next?.status !== 'waiting';
  const selected = probe ? read(s, true) : next;
  if (!active() || selected?.status !== 'waiting') return;
  const request = await withCurrentSession(s, current => {
    if (!active()) return;
    const queued = read(current, probe);
    if (queued?.id !== selected.id || queued.status !== 'waiting' || queued.candidate !== selected.candidate) return;
    queued.status = 'running';
    queued.owner = process.pid;
    atomicWriteJson(file(s, probe), queued);
    return queued;
  });
  if (!request) return;
  const { candidate, id } = request;
  const queueMs = request.queuedAt === undefined ? undefined : Math.max(0, Date.now() - request.queuedAt);
  let started: number | undefined;
  const ownsRequest = () => {
    const current = read(s, probe);
    return current?.id === id && current.status === 'running' && current.owner === process.pid && current.candidate === candidate;
  };
  const awaitingDecision = () => (candidate !== undefined || !!request.writer) && !!pendingApproval(s);
  const valid = () => active() && ownsRequest() && !awaitingDecision();
  const finish = (status: string, details?: unknown) => {
    if (!ownsRequest()) return;
    atomicWriteJson(file(s, probe), { ...request, status, details });
    recordDiagnostic(s, 'verification', { id, candidate, status, probeRetries: request.probeRetries,
      durationMs: started === undefined ? undefined : Math.round(performance.now() - started) });
  };
  try {
    if (!active() || !ownsRequest()) throw new Error('Verification owner or request changed');
    if (awaitingDecision()) throw new Error('Inspect the existing approval before verifying.');
    if (candidate === undefined) {
      const plan = draftPlan(s);
      if (plan.execution && !checkSerial?.(s, plan)) throw new Error('Serial execution unavailable');
      const result = await checkEnvironment(s, plan, consent);
      return await withCurrentSession(s, () => finish('available', result));
    }
    const { approval, actions, result, details, candidate: captured, localRevisions } = target(s, candidate, request.combined);
    if ('source' in result && (!request.retry || result.status === 'passed')) {
      return await withCurrentSession(s, () => finish(result.status, details));
    }
    const tools = actions[0].action === 'local' ? localTools(approval.plan, s.dir, captured) : undefined;
    const batch = tools && planBatch(approval.plan);
    if ((tools && approval.accepted) || (batch && request.writer && request.retry)) {
      throw new Error('The plan is no longer active. Inspect the approval before verifying.');
    }
    const eligible = batch && !request.retry;
    let authorized = !!(eligible && tools && consent?.claim(approval.id, captured.revision, tools));
    // A new writer cannot inherit a prior view's grant. Reopen only the
    // execution terms of the effective plan, preserving its ID and run limit.
    const plan = eligible && !authorized ? previewApproval(s, approval.id) : undefined;
    const renew = plan?.automaticLocal && consent && !consent.has(approval.id)
      && !localRevisions.includes(captured.revision) && localRevisions.length <= repairLimit
      ? consent.preview(s, approval.plan, approval.id, captured) : undefined;
    if (plan?.automaticLocal && !renew) {
      throw new Error(noAutomaticRun);
    }
    if (!authorized && (tools || request.retry)) {
      // Keep running as the owner reservation until the decision completes.
      // A prompt request alone cannot prove the terminal rendered the menu.
      await withCurrentSession(s, () => {
        if (!valid()) throw new Error('Verification owner or request changed');
        atomicWriteJson(file(s, probe), { ...request, decisionRequested: true });
      });
      const decision = await ask(renew && plan ? {
        summary: [planSummary(s, plan), 'Renew local execution in this view for the current candidate and remaining repairs.',
          candidate, (repairLimit + 1 - localRevisions.length) + ' runs remaining including this one.', renew.details].join('\n'),
        details: plan.summary + '\n' + renew.details, accept: 'Renew plan execution in this view', decline: 'Decline local execution',
      } : tools ? {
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
      if (renew && consent && tools) {
        await withCurrentSession(s, current => {
          const fresh = target(current, candidate);
          if (!valid() || fresh.approval.id !== approval.id || fresh.approval.accepted || pendingApproval(current)) {
            throw new Error('Plan changed during renewal');
          }
          renew.validate();
          renew.accept(fresh.localRevisions);
          authorized = consent.claim(approval.id, captured.revision, tools);
          if (!authorized) throw new Error(noAutomaticRun);
        });
      }
    }
    const recheck = (current: Session) => {
      const fresh = target(current, candidate, request.combined);
      if (approval.id !== fresh.approval.id || !valid() || (tools && fresh.approval.accepted)) {
        throw new Error('Approval, owner or request changed');
      }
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
    started = performance.now();
    recordDiagnostic(s, 'verification_started', { id, candidate, queueMs });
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

export async function waitForVerification(s: Session, { candidate, retry, combined, writer }: Pick<Request, 'candidate' | 'retry' | 'combined' | 'writer'>, signal?: AbortSignal) {
  let request = await requestVerification(s, candidate, retry, combined, writer);
  // The installed view enforces a per-command timeout. Give a complete
  // ordered batch enough time, including when a caller reconnects.
  const steps = candidate && !combined ? approvedPlan(s).plan.checks.filter(c => c.action).length : 1;
  const deadline = Date.now() + 600_000 * steps + 20_000;
  const refresh = (session: Session) => {
    const update = read(session, candidate === undefined);
    if (update?.id !== request.id || update.candidate !== candidate) throw new Error('Verification request replaced. Check status.');
    return update;
  };
  while (pending(request)) {
    await delay(250, undefined, { signal });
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
  // A completed request is only a wake-up. Re-read the signed plan and
  // ledger before using counts, log references or a successful status.
  if (candidate && (combined || request.status === 'passed')) {
    const fresh = await withCurrentSession(s, current => target(current, candidate, combined));
    if (request.status === 'passed' || request.status === 'failed') {
      request = { ...request, status: fresh.result.status, details: fresh.details };
    }
    const result = fresh.results[0];
    if (combined && 'provenance' in result && result.source === 'dsq' &&
      (request.status === 'passed' || request.status === 'failed')) {
      const { id, exitCode, passed, failed, skipped, output, digest } = result;
      return { request, details: { id, exitCode, passed, failed, skipped, output, digest } };
    }
  }
  if (candidate) return { request };
  // The command and the Advisor channel must describe the same probe.
  const availability = request.status === 'available' ? 'verified' : request.status === 'blocked' ? 'unavailable' : 'unknown';
  const next = availability === 'verified' ? 'Explain execution and confirmation requirements before requesting approval.'
    : availability === 'unavailable' ? 'Resolve the reported constraint or agree on a revised plan before approval.'
    : 'Inspect the original preflight and writable view. Do not assume execution is available.';
  return { request: { ...request, availability, next } };
}

export async function captureAndVerify(s: Session) {
  const candidate = await withCurrentSession(s, current => {
    const approval = approvedPlan(current);
    const tasks = requireIsolated(current, approval);
    const state = deliveryStatus(current, approval, tasks);
    if (state.blocked) throw new Error(state.blocked);
    if (!state.baselineAt) throw new Error('Dispatch the approved work before capturing a candidate.');
    checkPriorRun(read(current, false), state.candidateId);
    if (!state.git || state.git.submodules.length) throw new Error('Isolated verification requires a Git worktree without submodules.');
    if (process.platform !== 'darwin') throw new Error('The isolated node-test action requires macOS');
    return captureCandidate(current, approval);
  });
  // The writable Advisor view needs the same session lock to claim the request.
  const { request, details } = await waitForVerification(s, { candidate: candidate.id, combined: true });
  const { status } = request;
  // A cached ledger response or an undelivered request may have no actual run.
  const id = request.queuedAt !== undefined || read(s, false)?.id === request.id ? request.id : undefined;
  const next = status === 'passed' ? undefined : status === 'failed' ? 'Inspect the failing check before dispatching an in-scope fix.'
    : status === 'expired' || status === 'undelivered' ? reconnect : 'Inspect the original verification and status before continuing.';
  return { candidateId: candidate.id, changed: candidate.changed, verification: { id, status, details, ...(next && { next }) },
    nextAssignmentId: details ? randomUUID() : undefined };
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
      const { request } = await waitForVerification(s, { candidate: options.candidate, retry: options.retry });
      console.log(JSON.stringify(request));
      if (!['available', 'passed'].includes(request.status)) process.exitCode = 1;
    });
}
