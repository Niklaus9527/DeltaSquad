import type { Command } from 'commander';
import { setTimeout as delay } from 'node:timers/promises';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { modelFingerprint } from '../hc.js';
import { loadSession, appendEvent, withCurrentSession } from '../session/store.js';
import type { Session, Assignment } from '../session/types.js';
import { pending } from '../scope.js';
import { escapeTerminalText as clean } from '../shared/validation.js';
import {
  approvalOutcome, approvedPlan, confirmApproval, inspectApprovals, pendingApproval, planSummary,
  previewApproval, requestApproval, returnForDiscussion, setApprovalWait, type Gate,
} from './approvals.js';
import { requireHuman, type Ask } from './interaction.js';
import { verificationHint } from './verification.js';
import { localPath } from './candidate.js';
import { acknowledgeRetrospective, captureCandidate, deliveryStatus, readAssignments, recordChecks, retrospectiveRequest } from './evidence.js';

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

export function approvalListener(session: Session, ownsInput: () => boolean) {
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
          pending.until! > Date.now() && ownsInput();
      } catch { return false; }
    };
    try {
      const { preview, summary } = await locked(opts, s => {
        const evidence = forGate3(s);
        const preview = previewApproval(s, ref.id, evidence);
        return { preview, summary: evidence ? deliverySummary(s, evidence) : planSummary(s, preview) };
      });
      if (preview.approved || !valid()) return;
      const choice = await ask({ summary, details: preview.summary }, valid);
      await locked(opts, s => {
        if (!valid()) return;
        if (choice === 'cancel') setApprovalWait(s, ref.id);
        else decide(s, preview, choice === 'revise', valid);
      });
    } catch (error) {
      appendEvent(session, 'approval_fallback', { id: ref.id, reason: String(error) });
      await locked(opts, s => { if (valid()) setApprovalWait(s, ref.id); });
    }
  };
}

type RequestOptions = Target & { gate?: string; lightweight?: boolean; json?: boolean; wait?: boolean; request?: string; timeout?: string };

async function requestDecision(opts: RequestOptions, invocation: string) {
  if (opts.timeout !== undefined && !opts.wait) throw new Error('--timeout requires --wait');
  const duration = timeoutMs(opts.timeout) ?? 300_000;
  const until = process.platform === 'win32' ? undefined : Date.now() + duration;
  const session = current(opts);
  const approve = (id: string) => invocation + ' approve --session ' + opts.session + ' --request ' + id +
    ' --dir ' + quoteCliArgument(session.workspace);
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
    request = await locked(opts, s => requestApproval(s, gate, gate === 3 ? delivery(s) : undefined, opts.wait ? until : undefined));
    if (!opts.wait) {
      if (opts.json) return json(request);
      const shell = process.platform === 'win32' ? 'PowerShell window' : 'terminal';
      console.log(clean(request.summary) + '\nIn a separate ' + shell + ', run\n' + clean(approve(request.id)).replaceAll('\n', '\\n'));
      return;
    }
  }
  const { id } = request;
  // The wait owns no lock. On wake-up re-open the session, then check the
  // effective decision and its evidence rather than trusting a wake-up event.
  console.error('Waiting for approval request ' + id);
  while (until && Date.now() < until) {
    const waiting = pendingApproval(session);
    if (waiting?.id !== id || !waiting.until || waiting.digest !== request.digest) break;
    await delay(Math.min(250, until - Date.now()));
  }
  const status = await locked(opts, s => approvalOutcome(s, request, () => delivery(s)));
  const approved = status === 'approved';
  if (!approved) process.exitCode = 1;
  const fallback = status === 'timeout' || status === 'fallback' ? approve(id) : undefined;
  if (fallback) appendEvent(session, 'approval_fallback', { id, reason: status });
  if (opts.json) return json({ id, gate: request.gate, status, approved, fallback });
  console.log(clean(`${status} · ${id}` + (fallback ? '\nIn a separate terminal, run\n' + fallback : '')));
}

export function registerControl(program: Command, invocation: string) {
  const command = (name: string, help: string) => program.command(name).description(help)
    .requiredOption('--session <name>').option('--dir <path>');
  command('request-approval', 'Freeze a request for independent human approval')
    .option('--gate <1|2|3>').option('--lightweight').option('--json')
    .option('--wait', 'Wait for the writable Advisor view or independent approval')
    .option('--request <id>', 'Resume a previous wait without replacing its request')
    .option('--timeout <seconds>', 'Wait duration (default 300)')
    .action((opts: RequestOptions) => requestDecision(opts, invocation));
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
      await consent(preview.summary);
      await locked(opts, s => decide(s, preview));
      console.log('Approved ' + preview.gate + ' · ' + id);
    });
  command('candidate', 'Capture the current candidate before running checks')
    .action(async (opts: Target) => json(await locked(opts, s => captureCandidate(s, approvedPlan(s)))));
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

export function localStatus(session: Session) {
  const { sessionId, workspace, dir } = session;
  let tasks: Assignment[] = [];
  let runtimeError: string | undefined;
  try { tasks = readAssignments(session); } catch (error) { runtimeError = String(error); }
  const assignments = tasks.map(task => ({
    id: task.id, role: task.role, slot: task.slot, state: task.state, error: task.error, scope: task.scope,
    workspace: task.workspace, cwd: task.provider?.cwd, report: task.report, candidateId: task.candidateId,
    approvalId: task.approvalId, evidence: task.approvalId ? 'recorded' : 'legacy-unverified',
  }));
  const status = inspectApprovals(session, approval => runtimeError ? undefined : deliveryStatus(session, approval, tasks));
  const { approvals, plan, delivery: details } = status;
  const problem = runtimeError ?? status.problem;
  let staleRequest: string | undefined;
  if (approvals.pending) {
    try { previewApproval(session, approvals.pending.id, details); }
    catch (error) { staleRequest = String(error); }
  }
  const active = assignments.find(pending);
  const missing = details?.checks.find((item, index) => plan?.checks[index].action && item.status !== 'passed');
  const next = active?.state === 'blocked' ? `Advisor: resolve ${active.role}/${active.slot} blocker · ${active.error || active.id}`
    : active ? 'Advisor: collect ' + active.id + ' using dispatch --status'
    : staleRequest ? 'Advisor: replace the stale request. ' + staleRequest
    : approvals.pending ? 'Human: inspect request ' + approvals.pending.id + ' for ' + approvals.pending.gate
    : !approvals.gate2 ? 'Advisor: request Gate ' + (approvals.gate1 ? '2' : '1')
    : problem ? 'Inspect verification failure: ' + problem
    : approvals.gate3 ? 'Accepted. Git and release actions require separate permission.'
    : details?.ready ? 'Advisor: request Gate 3'
    : missing && details?.candidateId && !details.blocked ? verificationHint(session, details.candidateId, missing.id)
    : 'Advisor: ' + (details?.issues[0] || 'inspect evidence');
  // Custom model strings may be literal command lines. Show only their fingerprint.
  function selection(role: {cli: string; model: string; provider?: string}) {
    return { cli: role.cli, modelFingerprint: modelFingerprint(role.model), provider: role.provider ?? 'unknown',
      source: role.provider ? 'declared' : 'unknown' };
  }
  const roles = Object.fromEntries(Object.entries(session.roles).map(([key, value]) =>
    [key, { ...selection(value), isolation: value.isolation }]));
  const approved = plan && { workspace: plan.workspace, files: plan.files, review: plan.review,
    checks: plan.checks.map(({ id, optional, action, counts }) => ({ id, optional: !!optional, action, counts })),
    roles: { builder: selection(plan.roles.builder), reviewer: selection(plan.roles.reviewer) } };
  return { sessionId, workspace, dir, roles, approvals, approved, staleRequest, assignments, delivery: details ?? null, problem, next };
}

export function renderStatus(value: ReturnType<typeof localStatus>, detailed = false) {
  const { approvals: a, delivery, assignments } = value;
  const header = [
    'Session: ' + value.sessionId, 'Session dir: ' + value.dir,
    'Gate 1 ' + (a.lightweight ? 'lightweight' : a.gate1 ? 'approved' : 'pending') +
      ' · Gate 2 ' + (a.gate2 ? 'approved' : 'pending') + ' · Gate 3 ' + (a.gate3 ? 'accepted' : 'pending'),
  ];
  if (!detailed) {
    const passed = delivery?.checks.filter(check => check.status === 'passed').length;
    const skipped = delivery?.checks.filter(check => check.status === 'skipped').length;
    const next = value.staleRequest && !assignments.some(pending) ? 'Advisor: replace the stale request.' : value.next;
    const warning = delivery?.blocked || value.problem || a.reason;
    return clean([...header,
      assignments.length && `Assignments: ${assignments.length} total · ${assignments.filter(pending).length} pending`,
      delivery && `Checks: ${passed}/${delivery.checks.length} passed · ${skipped} skipped · ${delivery.unresolved.length} open Blocker/Major`,
      warning && !next.includes(warning) && warning,
      'Next: ' + next,
    ].filter(Boolean).map(line => String(line).split('\n')[0]).join('\n'));
  }
  return clean([...header,
    a.decisions && 'Decision IDs: ' + JSON.stringify(a.decisions),
    value.approved && 'Approved scope: ' + JSON.stringify(value.approved),
    a.reason, ...assignments.map(t => [t.role, t.slot, t.id, t.state, t.evidence, t.error].filter(Boolean).join(' ')),
    delivery?.summary, 'Next: ' + value.next,
  ].filter(Boolean).join('\n'));
}
