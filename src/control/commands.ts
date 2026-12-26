import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { localStatus, resumableDecision, type Status } from './status.js';
import { loadSession, appendEvent, withCurrentSession } from '../session/store.js';
import type { Session } from '../session/types.js';
import { serialStarted, type serialView } from '../serial.js';
import { remainingFindingSources } from '../core/progress.js';
import { isModelFingerprint, modelFingerprint } from '../shared/hash.js';
import { escapeTerminalText as clean, isUuid } from '../shared/validation.js';
import {
  approvalOutcome, approvedPlan, compactLine, confirmApproval, deliveryExcerpt, draftPlan, expiredStart, historyDetails, pendingApproval, planSummary,
  previewApproval, requestApproval, returnForDiscussion, setApprovalWait, type Gate, type Plan,
} from './approvals.js';
import { requireHuman, type Ask } from './interaction.js';
import type { Finding } from './decisions.js';
import { captureAndVerify } from './verification.js';
import { repairKey } from './repair-key.js';
import { localTools, type BatchConsent } from './local-checks.js';
import { preflight } from './node-test.js';
import { localPath } from './candidate.js';
import { describeBase } from './base-branch.js';
import { acknowledgeRetrospective, captureCandidate, deliveryStatus, legacyAcceptance, readAssignments, recordChecks, retrospectiveRequest } from './evidence.js';

type Target = { session: string; dir?: string };
const current = (options: Target) => loadSession(path.resolve(options.dir || process.cwd()), options.session);
const json = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const delivery = (s: Session) => deliveryStatus(s, approvedPlan(s));

function locked<T>(options: Target, action: (s: Session) => T) {
  return withCurrentSession(current(options), action);
}
async function consent(summary: string, details?: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(clean(summary));
    if (details) {
      const choice = (await prompt.question('Type APPROVE to accept, REVISE to request changes or DETAILS to inspect the frozen request: ')).trim();
      if (choice === 'APPROVE' || choice === 'REVISE') return choice;
      if (choice !== 'DETAILS') throw new Error('Cancelled. No decision recorded.');
      console.log(clean(details));
    }
    const choice = (await prompt.question('Type APPROVE to confirm this exact decision' + (details ? ' or REVISE to request changes' : '') + ': ')).trim();
    if (details && choice === 'REVISE') return choice;
    if (choice !== 'APPROVE') {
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

function modelNotice(session: Session, plan: Plan, reviews: ReturnType<typeof delivery>['reports']) {
  const tasks = readAssignments(session);
  const empty = modelFingerprint('');
  const recorded = (value?: string) => typeof value === 'string' && isModelFingerprint(value)
    && value !== empty ? value : undefined;
  // Candidate capture retains completed Builders across plan approvals in this worktree.
  const builders = tasks.filter(task => task.role === 'builder' && task.state === 'completed' && task.workspace === plan.workspace)
    .map(task => recorded(task.provider?.model));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const reviewers = new Set(reviews.map(row => {
    const task = byId.get(row.assignmentId);
    if (task?.role === 'reviewer' && task.state === 'completed' && task.candidateId === row.candidateId) {
      return recorded(task.provider?.model);
    }
  }));
  if (builders.some(model => model && reviewers.has(model))) {
    return 'Recorded selections use the same model. Check for shared blind spots.';
  }
  if (builders.length && builders.every(Boolean) && !reviewers.has(undefined)) {
    return 'Recorded Builder and Reviewer model selections differ.';
  }
  const { builder, reviewer } = plan.roles;
  if (!builders.length && builder.model && builder.model === reviewer.model) {
    return 'Planned same model · check for shared blind spots. Actual models unverified.';
  }
  if (reviewers.has(undefined) && reviewer.model && builders.includes(modelFingerprint(reviewer.model))) {
    return 'Builder and planned Reviewer use the same model. Actual match unverified.';
  }
  return 'Builder and Reviewer model selections unverified.';
}

function deliverySummary(session: Session, preview: ReturnType<typeof previewApproval>, evidence: ReturnType<typeof delivery>,
  risks: readonly Finding[]) {
  const { checks, reports, changed } = evidence;
  const { plan, requirements } = approvedPlan(session);
  const reviews = reports.filter(report => report.status === 'verified');
  const sources = new Set<string>();
  const omitted: string[] = [];
  let passed = 0, failed = 0, skipped = 0, unknown = 0;
  for (const check of checks) {
    if (!('source' in check)) {
      omitted.push(check.id);
      unknown++;
      continue;
    }
    sources.add(check.source !== 'dsq' ? 'reported by ' + check.source
      : check.run?.local ? 'DSQ local user (no sandbox)' : 'DSQ sandbox copy');
    if (check.status !== 'passed' || check.skipped) omitted.push(check.id + (check.reason ? ' · ' + check.reason : ''));
    if (check.passed === undefined || check.failed === undefined || check.skipped === undefined) unknown++;
    else {
      passed += check.passed;
      failed += check.failed;
      skipped += check.skipped;
    }
  }
  const totals = passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped';
  const counts = !checks.length || unknown === checks.length ? 'unknown'
    : unknown ? totals + ' (known only) · unknown for ' + unknown + ' checks' : totals;
  const bound = reviews.filter(row => row.evidence).length;
  const lenses = [...new Set(reviews.map(row => row.lens))];
  // At 80×24 the writable menu has 16 rows. Allow two rows each for the
  // excerpt, check sources, counts and risks, and one for each other line.
  return [
    compactLine(`Gate 3 · ${session.sessionId} · ${evidence.workspace}`),
    deliveryExcerpt(session, preview, requirements),
    evidence.baseBranch ? compactLine('DSQ evidence · Base ' + evidence.baseBranch.status + ' · remote unverified') : 'DSQ evidence',
    compactLine(`Changes · ${changed.length} files · ${evidence.cumulative ? evidence.cumulative.changed.length + ' cumulative · ' : ''}${changed.join(', ') || 'none'}`),
    compactLine(`Checks · ${checks.filter(c => c.status === 'passed').length}/${checks.length} passed · ${[...sources].join(', ') || 'none'}`, 156),
    compactLine('Test cases · ' + counts, 156),
    compactLine('Not covered · ' + (omitted.join(', ') || 'no skips recorded')),
    compactLine('Independent review · ' + (lenses.join(', ') || 'none')),
    ...(reviews.length ? [
      compactLine(`Check evidence bound · ${bound}/${reviews.length} reviews` +
        (bound < reviews.length ? ' · verify earlier coverage separately' : '')),
      modelNotice(session, plan, reviews),
    ] : []),
    compactLine(`Remaining findings · ${risks.length} ` + risks.map(item => item.severity + ' ' + item.id + ' · ' + item.summary).join(' · '), 156),
    'Accept delivery only. No command, Git, PR, release or deployment authorization.',
  ].join('\n');
}

function decisionPreview(s: Session, id: string) {
  const evidence = forGate3(s);
  const preview = previewApproval(s, id, evidence);
  const history = historyDetails(s).map(clean);
  if (preview.gate !== 3 || preview.approved || !evidence) {
    return { preview, summary: preview.approved ? preview.summary : planSummary(s, preview),
      details: [preview.summary, ...history].join('\n') };
  }
  // Use only the reports covered by the digest just verified. The original
  // frozen summary stays intact, including for requests from earlier releases.
  const open = remainingFindingSources(evidence.reports);
  const summary = deliverySummary(s, preview, evidence, open.map(row => row.finding));
  const details = [preview.summary];
  if (evidence.baseBranch) details.push(clean('Now · ' + describeBase(evidence.baseBranch)));
  if (open.length) details.push('', 'Remaining findings from verified delivery evidence');
  for (const { finding, source, historical } of open) {
    const origin = historical ? 'Historical · carried over' : 'Current';
    const impact = finding.severity === 'Minor' ? 'non-blocking' : 'blocking';
    details.push(
      clean(`${origin} · ${impact} · ${finding.severity} ${finding.id} · ${finding.category} · ${finding.status}`),
      clean(finding.summary),
      clean(`Round ${source.round} · Candidate ${source.candidateId} · ${source.integrity}`),
      clean(`Report ${source.report} · Original ${source.original}`),
    );
  }
  return { preview, summary, details: [...details, ...history].join('\n') };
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

export function approvalListener(session: Session, ownsInput: () => boolean, prepare?: ReturnType<typeof serialView>['prepare'], consent?: BatchConsent) {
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
      const { preview, summary, details } = await locked(opts, s => decisionPreview(s, ref.id));
      if (preview.approved || !valid()) return;
      let batch, launch;
      try {
        batch = await prepareChecks(session, preview, consent);
        if (!valid()) return;
        launch = ref.start ? await prepare?.(ref.id) : undefined;
        if (ref.start && !launch) throw new Error('Serial execution unavailable in this view');
      } catch (error) { return await locked(opts, s => unavailable(s, error)); }
      const release = launch?.replaces ? 'Accept to stop blocked Builder ' + launch.replaces + ' and start the replacement plan.\n' : '';
      const tools = batch ? '\n' + batch.details : '';
      const choice = await ask({ summary: release + summary + tools + (launch && !release ? '\nAccept to start now in this view.' : ''),
        details: release + details + tools, accept: batch ? 'Approve plan and automatic local runs' : undefined }, valid);
      await locked(opts, s => {
        if (!valid()) return;
        if (choice === 'cancel') setApprovalWait(s, ref.id);
        else {
          if (choice === 'accept') {
            try { batch?.validate(); launch?.validate(); } catch (error) { return unavailable(s, error); }
          }
          decide(s, preview, choice === 'revise', valid);
          if (choice === 'accept' && (batch || launch) && approvedPlan(s).id === ref.id) {
            batch?.accept();
            launch?.start();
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
  if (status.invalidRuntime || status.staleRequest || status.continuity.changes.runtimeStopping || status.continuity.completed.pending) return;
  if (request) {
    if (!isUuid(request.id) || !resumableDecision(status)) return;
  } else {
    if (!status.delivery?.blocked) return;
    try { retrospectiveRequest(session, approvedPlan(session)); }
    catch { return; } // Other delivery blockers cannot be cleared by consent.
  }
  const command = clean(decisionCommand(invocation, session, request?.id)).replaceAll('\n', '\\n');
  return 'Review in a separate ' + (process.platform === 'win32' ? 'PowerShell window' : 'terminal') + '\n' + command;
}

export function decisionTimeout(start: boolean) {
  return start ? 900_000 : 300_000;
}

const waitForUser = 'Wait for the user to return before reopening this request by ID. Do not retry automatically.';

export function resumeGate(s: Session, id: string, until?: number, start?: string, inView = false) {
  const prior = pendingApproval(s);
  if (start) {
    // A retry of the original gate action must never replace a timed-out menu.
    // Only a named, unchanged expired start can request a new human decision.
    if (prior?.id !== id || !expiredStart(s, prior)) throw new Error('A fresh serial decision requires the current expired request ID');
    previewApproval(s, id);
    return freshGate(s, prior.gate, until, start, inView);
  }
  if (prior?.id === id) {
    // Joining is read-only even if validating the evidence crosses the deadline.
    const joining = prior.until && prior.until > Date.now();
    if (!joining && expiredStart(s, prior)) throw new Error('Automatic start expired. ' + waitForUser);
    previewApproval(s, id, prior.gate === 3 ? delivery(s) : undefined);
    if (joining) return prior;
  }
  return setApprovalWait(s, id, until);
}

// A reconnect may have spent minutes on the read-only summary. Recheck both
// ownership and the exact pending request before arming the existing listener.
export async function reopenDecision(session: Session, id: string, ownsInput: () => boolean) {
  return withCurrentSession(session, s => {
    if (!ownsInput() || resumableDecision(localStatus(s))?.id !== id || !ownsInput()) return;
    return resumeGate(s, id, Date.now() + decisionTimeout(false));
  });
}

// Coordinate and CLI retries must join the same decision. A decision
// recorded without a serial launch can still request a fresh start at Gate 2.
export function requestGate(s: Session, gate: Gate, until: number | undefined, publicKey?: string, inView = false) {
  const { approvals, staleRequest } = localStatus(s);
  const prior = approvals.pending;
  if (prior && !staleRequest) {
    if (!prior.until || prior.until <= Date.now()) throw new Error('Approval wait expired. ' + waitForUser);
    if (prior.gate !== gate || publicKey) throw new Error('Resume the pending request ' + prior.id);
    return prior;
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
  return freshGate(s, gate, until, publicKey, inView);
}

function freshGate(s: Session, gate: Gate, until: number | undefined, publicKey: string | undefined, inView: boolean) {
  // Both Advisor transports run here in the writable view. Resolve tools
  // before publishing a fresh request so an unusable batch goes back to
  // the Advisor, not to the human fallback. Never probe from a CLI sandbox.
  if (inView && (gate === 2 || gate === 'lightweight')) {
    const plan = draftPlan(s);
    if (plan.checks.some(check => check.action === 'local')) localTools(plan, s.dir);
  }
  return requestApproval(s, gate, gate === 3 ? delivery(s) : undefined, until, publicKey, legacyAcceptance.bind(null, s));
}

async function requestDecision(opts: RequestOptions, invocation: string, waitSerial?: SerialWait) {
  if (opts.start && (!opts.wait || !opts.json || !waitSerial)) throw new Error('--start requires a fresh --wait --json request');
  if (opts.timeout !== undefined && !opts.wait) throw new Error('--timeout requires --wait');
  const duration = timeoutMs(opts.timeout) ?? decisionTimeout(!!opts.start);
  const until = process.platform === 'win32' ? undefined : Date.now() + duration;
  const session = current(opts);
  const key = opts.start ? repairKey(session) : undefined;
  const approve = (id: string) => decisionCommand(invocation, session, id);
  let request;
  if (opts.request !== undefined) {
    if (!opts.wait || opts.gate !== undefined || opts.lightweight) throw new Error('Use --request <id> with --wait only');
    request = await locked(opts, s => resumeGate(s, opts.request!, until, key?.publicKey));
    if (!request) throw new Error('Unknown or superseded approval request');
  } else {
    if (opts.lightweight ? opts.gate !== undefined : !/^[123]$/.test(opts.gate || '')) {
      throw new Error('Choose --gate 1, 2, 3 or --lightweight');
    }
    const gate = (opts.lightweight ? 'lightweight' : Number(opts.gate)) as Gate;
    if (!opts.wait) {
      const request = await locked(opts, s => requestApproval(s, gate, gate === 3 ? delivery(s) : undefined,
        undefined, undefined, legacyAcceptance.bind(null, s)));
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
  const { status, id, fallback, next } = result;
  console.log(clean(`${status} · ${id}` + (fallback ? '\nIn a separate terminal, run\n' + fallback : next ? '\n' + next : '')));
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
  const paused = status === 'timeout' || status === 'fallback';
  let fallback, next;
  if (paused) {
    const pending = pendingApproval(session);
    if (pending?.id === id) {
      next = pending.until && pending.until > Date.now() ? 'Join the active request by ID.' : waitForUser;
      if (!pending.start && !expiredStart(session, pending)) fallback = decisionCommand(invocation, session, id);
    }
    appendEvent(session, 'approval_fallback', { id, reason: status });
  }
  return { id, gate: request.gate, status, approved, fallback, next,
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
    .option('--request <id>', 'Resume by ID, or request a fresh decision for that expired ID with --start')
    .option('--timeout <seconds>', 'Wait duration (default 300, 900 with --start)')
    .action((opts: RequestOptions) => requestDecision(opts, invocation, waitSerial));
  command('approve', 'Review and confirm a pending request in a separate terminal')
    .option('--request <id>').option('--gate <number>', 'Legacy, use request-approval')
    .option('--evidence <text>', 'Legacy, cannot grant approval').option('--approver <name>', 'Legacy, cannot grant approval')
    .option('--lightweight', 'Legacy, use request-approval --lightweight')
    .action(async (opts: Target & { request?: string }) => {
      if (!opts.request) throw new Error('Use dsq request-approval first, then dsq approve --request <id>. Legacy evidence cannot approve a task.');
      requireHuman();
      const id = opts.request;
      const { preview, summary, details } = await locked(opts, s => decisionPreview(s, id));
      if (preview.approved) { console.log(clean(preview.summary)); return; }
      await prepareChecks(current(opts), preview);
      const choice = await consent(summary + (preview.serialStart
        ? '\nThis terminal records the decision only. Automatic execution requires a fresh start in the Advisor view.' : ''), details);
      await locked(opts, s => decide(s, preview, choice === 'REVISE'));
      console.log((choice === 'REVISE' ? 'Changes requested ' : 'Approved ') + preview.gate + ' · ' + id);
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

export { localStatus, recentEvents, type Status } from './status.js';
