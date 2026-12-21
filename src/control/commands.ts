import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { redactDiagnosticsText } from '../hc.js';
import { modelFingerprint } from '../shared/hash.js';
import { loadSession, appendEvent, withCurrentSession } from '../session/store.js';
import type { Session, Assignment } from '../session/types.js';
import { pending } from '../scope.js';
import { serialStarted } from '../serial.js';
import { escapeTerminalText as clean, isSingleLineText, isUuid } from '../shared/validation.js';
import {
  approvalOutcome, approvedPlan, confirmApproval, describeDelta, draftPlan, inspectApprovals, pendingApproval, planSummary,
  previewApproval, requestApproval, returnForDiscussion, setApprovalWait, type ApprovalStatus, type Gate, type Plan,
} from './approvals.js';
import { requireHuman, type Ask } from './interaction.js';
import { captureAndVerify, verificationHint } from './verification.js';
import { repairKey } from './repair-key.js';
import { localTools, type BatchConsent } from './local-checks.js';
import { preflight } from './node-test.js';
import { repairLimit } from './decisions.js';
import { localPath } from './candidate.js';
import { acknowledgeRetrospective, captureCandidate, deliveryStatus, readProgress, recordChecks, retrospectiveRequest, workspaceContinuity } from './evidence.js';

type Target = { session: string; dir?: string };
const current = (options: Target) => loadSession(path.resolve(options.dir || process.cwd()), options.session);
const json = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const delivery = (s: Session) => deliveryStatus(s, approvedPlan(s));

function locked<T>(options: Target, action: (s: Session) => T) {
  return withCurrentSession(current(options), action);
}
async function consent(summary: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(clean(summary));
    if ((await prompt.question('Type APPROVE to confirm this exact decision: ')).trim() !== 'APPROVE') {
      throw new Error('Cancelled. No decision recorded.');
    }
  } finally { prompt.close(); }
}

// Display the current executable and project even when a global installation
// points at an older release. This string is for the human terminal only.
export function quoteCliArgument(value: string): string {
  const escaped = process.platform === 'win32' ? value.replaceAll("'", "''") : value.replaceAll("'", "'\"'\"'");
  return "'" + escaped + "'";
}

export function timeoutMs(value?: string | boolean) {
  if (value === undefined) return;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000 + Date.now())) {
    throw new Error('--timeout must be a positive integer in seconds');
  }
  return seconds * 1000;
}

function forGate3(s: Session) {
  return pendingApproval(s)?.gate === 3 ? delivery(s) : undefined;
}

function deliverySummary(session: Session, evidence: ReturnType<typeof delivery>) {
  const { checks, reports, changed } = evidence;
  const reviews = reports.filter(report => report.status === 'verified');
  const latest = new Map(reviews.flatMap(row => row.findings.map(item => [item.id, item] as const)));
  const risks = [...latest.values()].filter(item => item.status !== 'resolved');
  const omitted = checks.filter(check => check.status !== 'passed').map(check => check.id);
  const automated = checks.filter(check => 'source' in check && check.source === 'dsq').length;
  return [
    `Gate 3 · ${session.sessionId} · ${evidence.workspace}`,
    approvedPlan(session).requirements.replace(/\s+/g, ' ').slice(0, 180),
    `Changes · ${changed.length} files · ${changed.join(', ').slice(0, 160)}`,
    `Checks · ${checks.length - omitted.length}/${checks.length} passed · ${automated} run by DSQ · others reported`,
    `Not covered · ${omitted.join(', ') || 'no listed checks omitted'}`,
    `Review · ${reviews.map(row => row.lens).join(', ') || 'none'}`,
    ...(reviews.some(row => !row.evidence) ? ['Earlier reviews do not bind check evidence. Verify coverage separately.'] : []),
    `Remaining findings · ${risks.length} ${risks.map(item => item.summary).join(' · ').slice(0, 180)}`,
    'Acceptance excludes Git, PR, release and deployment.',
  ].join('\n');
}

function decide(s: Session, preview: ReturnType<typeof previewApproval>, revise = false, valid?: () => boolean) {
  requireHuman();
  const { gate, id, digest } = preview;
  const evidence = forGate3(s);
  if (valid && !valid()) return;
  if (revise) returnForDiscussion(s, id, digest, evidence);
  else confirmApproval(s, id, evidence, digest);
  appendEvent(s, revise ? 'approval_returned' : 'approval', { gate, id, digest });
}

// Direct CLI requests can originate in a different sandbox. Only probe in
// the deciding terminal, outside the lock, before showing the decision.
async function prepareChecks(s: Session, preview: ReturnType<typeof previewApproval>, consent?: BatchConsent) {
  if (preview.gate !== 2 && preview.gate !== 'lightweight') return;
  const plan = draftPlan(s, preview);
  if (preview.automaticLocal && consent) return consent.preview(s, plan, preview.id);
  if (plan.checks.some(c => c.action === 'local')) localTools(plan, s.dir);
  else if (plan.checks.some(c => c.action)) await preflight(plan, s.dir);
}

export function approvalListener(session: Session, ownsInput: () => boolean, prepare?: (id: string) => Promise<() => void>, consent?: BatchConsent) {
  const opts = { session: session.sessionId, dir: session.workspace };
  let shown: string | undefined;
  return async (ask: Ask) => {
    const ref = pendingApproval(session);
    if (!ref?.until || !Number.isSafeInteger(ref.until) || ref.until <= Date.now() || shown === ref.id + ref.until) return;
    shown = ref.id + ref.until;
    const valid = () => {
      try {
        const pending = pendingApproval(session);
        return pending?.id === ref.id && pending.digest === ref.digest && pending.until === ref.until &&
          pending.start === ref.start && pending.until! > Date.now() && ownsInput();
      } catch { return false; }
    };
    const unavailable = (s: Session, error: unknown) => {
      if (!valid()) return;
      returnForDiscussion(s, ref.id, ref.digest, undefined, 'unavailable');
      appendEvent(s, 'verification_unavailable', { id: ref.id, reason: String(error) });
    };
    try {
      const { preview, summary } = await locked(opts, s => {
        const evidence = forGate3(s);
        const preview = previewApproval(s, ref.id, evidence);
        return { preview, summary: evidence ? deliverySummary(s, evidence) : planSummary(s, preview) };
      });
      if (preview.approved || !valid()) return;
      let batch, start;
      try {
        batch = await prepareChecks(session, preview, consent);
        if (!valid()) return;
        start = ref.start ? await prepare?.(ref.id) : undefined;
        if (ref.start && !start) throw new Error('Serial execution unavailable in this view');
      } catch (error) { return await locked(opts, s => unavailable(s, error)); }
      const tools = batch ? '\n' + batch.details : '';
      const choice = await ask({ summary: summary + tools + (start ? '\nAccept to start now in this view.' : ''),
        details: preview.summary + tools, accept: batch ? 'Approve plan and automatic local runs' : undefined }, valid);
      await locked(opts, s => {
        if (!valid()) return;
        if (choice === 'cancel') setApprovalWait(s, ref.id);
        else {
          if (choice === 'accept' && batch) {
            try { batch.validate(); } catch (error) { return unavailable(s, error); }
          }
          decide(s, preview, choice === 'revise', valid);
          if (choice === 'accept' && (batch || start) && approvedPlan(s).id === ref.id) {
            batch?.accept();
            start?.();
          }
        }
      });
    } catch (error) {
      appendEvent(session, 'approval_fallback', { id: ref.id, reason: String(error) });
      await locked(opts, s => { if (valid()) setApprovalWait(s, ref.id); });
    }
  };
}

type SerialWait = (session: Session, id: string, key: ReturnType<typeof repairKey>) => Promise<unknown>;
type RequestOptions = Target & { start?: boolean; gate?: string; lightweight?: boolean; json?: boolean; wait?: boolean; request?: string; timeout?: string };

function decisionCommand(invocation: string, session: Session, request?: string) {
  const base = request ? 'approve' : 'acknowledge-retrospective';
  const options = request ? ' --request ' + request : '';
  return invocation + ' ' + base + ' --session ' + session.sessionId + options + ' --dir ' + quoteCliArgument(session.workspace);
}

export function manualDecision(session: Session, status: Status, invocation: string) {
  const request = status.approvals.pending;
  if (status.staleRequest || status.continuity.changes.runtimeStopping || status.continuity.completed.pending) return;
  if (request) {
    if (!isUuid(request.id) || (request.until && request.until > Date.now())) return;
  } else {
    if (!status.delivery?.blocked) return;
    try { retrospectiveRequest(session, approvedPlan(session)); }
    catch { return; } // Other delivery blockers cannot be cleared by consent.
  }
  const command = clean(decisionCommand(invocation, session, request?.id)).replaceAll('\n', '\\n');
  return 'Review in a separate ' + (process.platform === 'win32' ? 'PowerShell window' : 'terminal') + '\n' + command;
}

// Coordinate and CLI retries must join the same decision. A decision
// recorded without a serial launch can still request a fresh start at Gate 2.
export function requestGate(s: Session, gate: Gate, until: number | undefined, publicKey?: string, inView = false) {
  const { approvals, staleRequest } = localStatus(s);
  const prior = approvals.pending;
  if (prior && !staleRequest) {
    if (prior.gate !== gate || (publicKey && prior.until && prior.until > Date.now())) {
      throw new Error('Resume the pending request ' + prior.id);
    }
    if (!publicKey) return setApprovalWait(s, prior.id, until)!;
  }
  const name = gate === 1 ? 'gate1' : gate === 3 ? 'gate3' : 'gate2';
  const existing = approvals.decisions?.[name];
  if (!prior && existing && approvals[name] && (name !== 'gate2' || !!approvals.lightweight === (gate === 'lightweight'))) {
    if (!publicKey) return setApprovalWait(s, existing)!;
    const approval = approvedPlan(s);
    if (name !== 'gate2' || !approval.plan.execution || approval.accepted || serialStarted(s, existing)) {
      throw new Error('Plan already approved. Recover the original execution by ID.');
    }
  }
  // Both Advisor transports run here in the writable view. Resolve tools
  // before publishing a fresh request so an unusable batch goes back to
  // the Advisor, not to the human fallback. Never probe from a CLI sandbox.
  if (inView && (gate === 2 || gate === 'lightweight')) {
    const plan = draftPlan(s);
    if (plan.checks.some(check => check.action === 'local')) localTools(plan, s.dir);
  }
  return requestApproval(s, gate, gate === 3 ? delivery(s) : undefined, until, publicKey);
}

async function requestDecision(opts: RequestOptions, invocation: string, waitSerial?: SerialWait) {
  if (opts.start && (!opts.wait || opts.request || !opts.json || !waitSerial)) throw new Error('--start requires a fresh --wait --json request');
  if (opts.timeout !== undefined && !opts.wait) throw new Error('--timeout requires --wait');
  const duration = timeoutMs(opts.timeout) ?? 300_000;
  const until = process.platform === 'win32' ? undefined : Date.now() + duration;
  const session = current(opts);
  const key = opts.start ? repairKey(session) : undefined;
  const approve = (id: string) => decisionCommand(invocation, session, id);
  let request;
  if (opts.request !== undefined) {
    if (!opts.wait || opts.gate !== undefined || opts.lightweight) throw new Error('Use --request <id> with --wait only');
    request = await locked(opts, s => setApprovalWait(s, opts.request!, until));
    if (!request) throw new Error('Unknown or superseded approval request');
  } else {
    if (opts.lightweight ? opts.gate !== undefined : !/^[123]$/.test(opts.gate || '')) {
      throw new Error('Choose --gate 1, 2, 3 or --lightweight');
    }
    const gate = (opts.lightweight ? 'lightweight' : Number(opts.gate)) as Gate;
    if (!opts.wait) {
      const request = await locked(opts, s => requestApproval(s, gate, gate === 3 ? delivery(s) : undefined));
      if (opts.json) return json(request);
      const shell = process.platform === 'win32' ? 'PowerShell window' : 'terminal';
      console.log(clean(request.summary) + '\nIn a separate ' + shell + ', run\n' + clean(approve(request.id)).replaceAll('\n', '\\n'));
      return;
    }
    request = await locked(opts, s => requestGate(s, gate, until, key?.publicKey));
  }
  console.error('Waiting for approval request ' + request.id);
  const result = await waitOnDecision(session, request, until, invocation);
  if (!result.approved) process.exitCode = 1;
  const execution = result.approved && key ? await waitSerial!(session, result.id, key) : undefined;
  if (opts.json) return json({ ...result, execution });
  const { status, id, fallback } = result;
  console.log(clean(`${status} · ${id}` + (fallback ? '\nIn a separate terminal, run\n' + fallback : '')));
}

export async function waitOnDecision(session: Session, request: Pick<ReturnType<typeof requestApproval>, 'id' | 'gate' | 'digest'>,
  until: number | undefined, invocation: string, signal?: AbortSignal) {
  const { id } = request;
  // The wait owns no lock. On wake-up re-open the session, then check the
  // effective decision and its evidence rather than trusting a wake-up event.
  while (until && Date.now() < until) {
    const waiting = pendingApproval(session);
    if (waiting?.id !== id || !waiting.until || waiting.digest !== request.digest) break;
    const remaining = Math.min(until, waiting.until) - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(250, remaining), undefined, { signal });
  }
  const status = await withCurrentSession(session, s => approvalOutcome(s, request, () => delivery(s)));
  const approved = status === 'approved';
  const fallback = status === 'timeout' || status === 'fallback' ? decisionCommand(invocation, session, id) : undefined;
  if (fallback) appendEvent(session, 'approval_fallback', { id, reason: status });
  return { id, gate: request.gate, status, approved, fallback,
    nextAssignmentId: approved && (request.gate === 2 || request.gate === 'lightweight')
      && !approvedPlan(session).plan.execution ? randomUUID() : undefined };
}

export function registerControl(program: Command, invocation: string, waitSerial?: SerialWait) {
  const command = (name: string, help: string) => program.command(name, { hidden: true }).description(help)
    .requiredOption('--session <name>').option('--dir <path>');
  command('request-approval', 'Freeze a request for independent human approval')
    .option('--gate <1|2|3>').option('--lightweight').option('--json')
    .option('--wait', 'Wait for the writable Advisor view or independent approval')
    .option('--start', 'Start an approved serial plan in this writable view')
    .option('--request <id>', 'Resume a previous wait without replacing its request')
    .option('--timeout <seconds>', 'Wait duration (default 300)')
    .action((opts: RequestOptions) => requestDecision(opts, invocation, waitSerial));
  command('approve', 'Review and confirm a pending request in a separate terminal')
    .option('--request <id>').option('--gate <number>', 'Legacy, use request-approval')
    .option('--evidence <text>', 'Legacy, cannot grant approval').option('--approver <name>', 'Legacy, cannot grant approval')
    .option('--lightweight', 'Legacy, use request-approval --lightweight')
    .action(async (opts: Target & { request?: string }) => {
      if (!opts.request) throw new Error('Use dsq request-approval first, then dsq approve --request <id>. Legacy evidence cannot approve a task.');
      requireHuman();
      const id = opts.request;
      const preview = await locked(opts, s => previewApproval(s, id, forGate3(s)));
      if (preview.approved) { console.log(clean(preview.summary)); return; }
      await prepareChecks(current(opts), preview);
      await consent(preview.summary);
      await locked(opts, s => decide(s, preview));
      console.log('Approved ' + preview.gate + ' · ' + id);
    });
  command('candidate', 'Capture the current candidate before running checks')
    .option('--verify', 'Continue with the single approved isolated Node check')
    .action(async (opts: Target & { verify?: boolean }) => {
      if (!opts.verify) return json(await locked(opts, s => captureCandidate(s, approvedPlan(s))));
      const result = await captureAndVerify(current(opts));
      if (result.verification.status !== 'passed') process.exitCode = 1;
      json(result);
    });
  command('record-checks', 'Record results and log digests without executing commands')
    .requiredOption('--file <relative-path>', 'JSON file relative to the session directory')
    .action(async (opts: Target & { file: string }) => json(await locked(opts, s => {
      const file = localPath(s.dir, opts.file);
      if (!lstatSync(file).isFile()) throw new Error('Expected a regular check manifest inside the session');
      return recordChecks(s, approvedPlan(s), JSON.parse(readFileSync(file, 'utf8')));
    })));
  command('acknowledge-retrospective', 'Review retrospective.md and explicitly authorize further repairs')
    .action(async (opts: Target) => {
      requireHuman();
      const preview = await locked(opts, s => retrospectiveRequest(s, approvedPlan(s)));
      await consent(preview.summary);
      await locked(opts, s => acknowledgeRetrospective(s, approvedPlan(s), preview.digest));
      console.log('Retrospective acknowledged. Review outstanding findings before dispatch.');
    });
}

export function recentEvents(session: Session): Record<string, unknown>[] {
  const file = path.join(session.dir, 'events.jsonl');
  let fd: number | undefined;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    const bytes = readSync(fd, tail, 0, tail.length, size - tail.length);
    const lines = tail.toString('utf8', 0, bytes).trimEnd().split('\n');
    if (tail.length < size) lines.shift();
    // DSQ writes flat JSON objects. Never pass unparsed legacy diagnostics
    // (including partial writes and JSON parser errors) to a display path.
    const events: Record<string, unknown>[] = [];
    for (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (isSingleLineText(event?.type) && Object.values(event).every(v => v === null || typeof v !== 'object')) {
        events.push(event);
      }
    }
    return events;
  } catch { return []; } // Optional history must not prevent offline recovery.
  finally { if (fd !== undefined) closeSync(fd); }
}

interface Progress {
  stopping: boolean;
  active?: Pick<Assignment, 'state' | 'role' | 'slot' | 'id' | 'error'>;
  approvals: ApprovalStatus;
  staleRequest?: string;
  priorLightweight: boolean;
  problem?: string;
  delivery?: Pick<ReturnType<typeof deliveryStatus>, 'ready' | 'candidateId' | 'blocked' | 'issues' | 'persistentFindings'> & {
    repair?: ReturnType<typeof deliveryStatus>['repair'];
  };
  missingCheck?: string;
}

// Choose the highest-priority action from one snapshot. Only a verification
// action needs the caller to consult the local runner's request file.
export function nextAction(progress: Progress) {
  const { stopping, active, approvals, staleRequest, priorLightweight, problem, delivery, missingCheck } = progress;
  const renew = approvals.gate1 ? 'Gate 2' : 'Gate 1 before Gate 2';
  const replace = approvals.gate2 ? 'Recheck the candidate and evidence, then request Gate 3.' : 'Renew ' + renew + '.';
  const followUp = staleRequest ? ' Then replace the stale request. ' + replace : '';
  if (stopping) return 'Human: incomplete stop. Check provider ownership and retry the explicit stop.' + followUp;
  if (active?.state === 'blocked') return `Advisor: resolve ${active.role}/${active.slot} blocker · ${active.error || active.id}` + followUp;
  if (active) return 'Advisor: collect ' + active.id + (active.error ? ' · ' + active.error : '') + followUp;
  if (staleRequest) return 'Advisor: replace the stale request. ' + replace;
  if (approvals.pending) return 'Human: inspect request ' + approvals.pending.id + ' for ' + approvals.pending.gate;
  if (!approvals.gate2) return 'Advisor: request ' + renew + (priorLightweight ? ' or renew lightweight approval' : '');
  if (problem) return 'Advisor: inspect verification failure: ' + problem;
  if (approvals.gate3) return 'Accepted. Git and release actions require separate permission.';
  if (delivery?.ready) return 'Advisor: request Gate 3';
  // Unresolved findings already contribute one issue. All other issues take precedence.
  if (delivery?.persistentFindings?.length && delivery.issues.length === 1 && !delivery.blocked) {
    return 'Advisor: revisit the assumptions behind persistent findings before the next dispatch';
  }
  if (delivery?.repair) {
    const { failures, open, prior } = delivery.repair;
    if (prior) return 'Advisor: no new candidate after repair ' + prior + '. Inspect the original result and unchanged files.';
    const reason = failures.length ? failures.join(', ') + ' failed' : 'open findings ' + open.join(', ');
    return 'Advisor: ' + reason + '. Inspect the cause before retrying. Dispatch an in-scope code fix, then verify the new candidate.';
  }
  if (missingCheck && delivery?.candidateId && !delivery.blocked) return { candidate: delivery.candidateId, check: missingCheck };
  return 'Advisor: ' + (delivery?.issues[0] || 'inspect evidence');
}

function publicDelivery({ persistentFindings, repair, ...details }: ReturnType<typeof deliveryStatus>) {
  return details;
}

export function localStatus(session: Session, events = recentEvents(session)) {
  const { sessionId, workspace, dir } = session;
  let tasks: Assignment[] = [], runtimeStopping = false;
  let runtimeError: string | undefined;
  try { ({ assignments: tasks, stopping: runtimeStopping } = readProgress(session)); }
  catch (error) { runtimeError = String(error); }
  let coreRestartedAt: string | undefined;
  for (const event of events) {
    if (event.type === 'core_restarted' && event.sessionId === sessionId && typeof event.ts === 'string') coreRestartedAt = event.ts;
  }
  const assignments = tasks.map(task => ({
    id: task.id, role: task.role, slot: task.slot, state: task.state, scope: task.scope,
    error: task.error && redactDiagnosticsText(task.error),
    workspace: task.workspace, cwd: task.provider?.cwd, report: task.report, candidateId: task.candidateId,
    approvalId: task.approvalId, repairOf: task.repairOf, evidence: task.approvalId ? 'recorded' : 'legacy-unverified',
  }));
  const status = inspectApprovals(session, approval => runtimeError ? undefined : deliveryStatus(session, approval, tasks));
  const { approvals, plan, delivery: details, history } = status;
  const problem = runtimeError ?? status.problem;
  let staleRequest: string | undefined;
  if (approvals.pending) {
    try { previewApproval(session, approvals.pending.id, details); }
    catch (error) { staleRequest = String(error); }
  }
  const { decisions, lastPlan, requirementsExcerpt, staleInputs, editedDrafts, draftChanges, planChanges, draftFiles, draftWorkspace, requiredGates } = history;
  const { lastCandidate, ...drift } = workspaceContinuity(session, lastPlan,
    draftWorkspace && lastPlan && draftWorkspace !== lastPlan.workspace ? [] : draftFiles, details);
  const missing = details?.checks.find((item, index) => plan?.checks[index].action && item.status !== 'passed');
  const action = nextAction({ stopping: runtimeStopping, active: assignments.find(pending), approvals, staleRequest,
    priorLightweight: decisions.gate2?.gate === 'lightweight', problem, delivery: details, missingCheck: missing?.id });
  const next = typeof action === 'string' ? action : verificationHint(session, action.candidate, action.check);
  // Custom model strings may be literal command lines. Show only their fingerprint.
  function selection(role: {cli: string; model: string; provider?: string}) {
    return { cli: role.cli, modelFingerprint: modelFingerprint(role.model), provider: role.provider ?? 'unknown',
      source: role.provider ? 'declared' : 'unknown' };
  }
  function scope(plan: Plan) {
    return { workspace: plan.workspace, files: plan.files, review: plan.review, ...(plan.execution && { execution: plan.execution }),
      ...(plan.localApproval && { localApproval: plan.localApproval }),
      checks: plan.checks.map(({ id, optional, action, counts, source }) => ({ id, optional: !!optional, action, counts, source })),
      roles: { builder: selection(plan.roles.builder), reviewer: selection(plan.roles.reviewer) } };
  }
  const roles = Object.fromEntries(Object.entries(session.roles).map(([key, value]) =>
    [key, { ...selection(value), isolation: value.isolation }]));
  const approved = plan && scope(plan);
  const count = (state: Assignment['state']) => assignments.filter(task => task.state === state).length;
  const continuity = {
    confirmed: { decisions, requirementsExcerpt, lastPlan: lastPlan && scope(lastPlan) },
    completed: { completed: count('completed'), failed: count('failed'), interrupted: count('interrupted'),
      pending: assignments.filter(pending).length, lastCandidate,
      checks: details?.checks.map(({ id, status }) => ({ id, status })) ?? [],
      reviews: details?.reports.map(({ assignmentId, status }) => ({ assignmentId, status })) ?? [] },
    changes: { staleInputs, editedDrafts, draftChanges, planChanges, draftFiles, draftWorkspace, requiredGates, runtimeStopping, coreRestartedAt, ...drift },
    next,
  };
  return { sessionId, workspace, dir, roles, approvals, approved, staleRequest, assignments,
    delivery: details ? publicDelivery(details) : null, problem, next, continuity };
}

type Status = ReturnType<typeof localStatus>;
export function hasContinuityState(status: Status) {
  const { confirmed, changes } = status.continuity;
  return !!(Object.keys(confirmed.decisions).length || status.approvals.pending || status.assignments.length ||
    changes.baselineAt || changes.staleInputs.length || changes.editedDrafts.length || changes.runtimeStopping || status.problem);
}

function summary(value: Status) {
  const { approvals: a, delivery, continuity } = value;
  const { confirmed, completed: work, changes: drift } = continuity;
  const { requirementsExcerpt, decisions, lastPlan } = confirmed;
  const passed = work.checks.filter(check => check.status === 'passed').length;
  const skipped = work.checks.filter(check => check.status === 'skipped').length;
  const reviews = work.reviews.filter(review => review.status === 'verified').length;
  const warning = value.problem || drift.blocked || a.reason;
  const changes = [
    ...drift.staleInputs, ...drift.editedDrafts, ...drift.gitDrift,
    drift.baselineAt && `${drift.changed.length} changed files`,
    drift.outsideApproved.length && `${drift.outsideApproved.length} outside approved scope`,
    drift.outsideDraft?.length && `${drift.outsideDraft.length} outside draft`,
    drift.staleChecks.length && `${drift.staleChecks.length} stale checks`,
    drift.staleReviews.length && `${drift.staleReviews.length} stale reviews`,
    drift.coreRestartedAt && 'Core restarted ' + drift.coreRestartedAt,
    drift.runtimeStopping && 'stop incomplete',
  ].filter(Boolean);
  return [
    'Gate 1 ' + (a.lightweight ? 'lightweight' : a.gate1 ? 'approved' : 'pending') +
      ' · Gate 2 ' + (a.gate2 ? 'approved' : 'pending') + ' · Gate 3 ' + (a.gate3 ? 'accepted' : 'pending'),
    'Confirmed: ' + (requirementsExcerpt || 'No approved requirements'),
    ...Object.values(decisions).map(item => (item.gate === 'lightweight' ? 'Lightweight' : 'Gate ' + item.gate) +
      (item.active ? ' approved ' : ' inactive · last approved ') + item.approvedAt),
    lastPlan && `Last scope: ${lastPlan.files.length} files · ${lastPlan.files.join(', ').slice(0, 100)}`,
    `Assignments: ${work.completed} completed · ${work.failed} failed · ${work.interrupted} interrupted · ${work.pending} pending`,
    work.lastCandidate && `Candidate: #${work.lastCandidate.generation} · ${work.lastCandidate.id.slice(0, 12)}` +
      (delivery?.candidateId ? ' current' : ' historical'),
    delivery ? `Checks: ${passed}/${work.checks.length} passed · ${skipped} skipped · ${reviews} verified reviews · ${drift.unresolved.length} open Blocker/Major`
      : work.lastCandidate && `Historical evidence · ${drift.unresolved.length} open Blocker/Major`,
    delivery && delivery.rounds > 0 && `Repair rounds: ${delivery.rounds}/${repairLimit}`,
    drift.persistentFindings && 'Open across three reviewed revisions: ' + drift.persistentFindings.join(', ').slice(0, 160),
    'Changes: ' + (changes.join(' · ') || 'none recorded'),
    warning && !value.next.includes(warning) && warning.slice(0, 180),
    'Next: ' + value.next,
  ].filter(Boolean).map(line => String(line).split('\n')[0]).join('\n');
}

export function renderStatus(value: Status, detailed = false) {
  const { approvals: a, delivery, assignments, continuity } = value;
  const header = ['Session: ' + value.sessionId, 'Session dir: ' + value.dir, 'Persisted (offline)', summary(value)];
  if (!detailed) return clean(header.join('\n'));
  const { draftChanges, planChanges, ...drift } = continuity.changes;
  return clean([...header,
    a.decisions && 'Decision IDs: ' + JSON.stringify(a.decisions),
    value.approved && 'Approved scope: ' + JSON.stringify(value.approved),
    'Last confirmed: ' + JSON.stringify(continuity.confirmed),
    ...draftChanges, ...planChanges.map(describeDelta),
    'Changes since approval and baseline',
    ...Object.entries(drift).filter(([, value]) => value !== undefined).map(([key, value]) => key + ' · ' + JSON.stringify(value)),
    'Progress: ' + JSON.stringify(continuity.completed),
    a.reason, value.staleRequest, ...assignments.map(t => [t.role, t.slot, t.id, t.state, t.evidence, t.error].filter(Boolean).join(' ')),
    delivery?.summary, 'Next: ' + value.next,
  ].filter(Boolean).join('\n'));
}

export function renderContinuityPanel(status: Status, liveRoles: string[]) {
  const live = clean(['Live (Core)', ...liveRoles].join('\n'));
  return {
    summary: clean(['Persisted (offline) · ' + status.sessionId, summary(status), live].join('\n')),
    details: renderStatus(status, true) + '\n' + live,
  };
}
