import type { Command } from 'commander';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { modelFingerprint } from '../hc.js';
import { withStateLock } from '../config.js';
import { loadSession, appendEvent } from '../session/store.js';
import type { Session, Runtime } from '../session/types.js';
import { pending } from '../scope.js';
import { approvalStatus, approvedPlan, confirmApproval, previewApproval, requestApproval, type Gate } from './approvals.js';
import { localPath } from './candidate.js';
import { acknowledgeRetrospective, captureCandidate, deliveryStatus, recordChecks, retrospectiveRequest } from './evidence.js';

type Target = { session: string; dir?: string };
const current = (options: Target) => loadSession(path.resolve(options.dir || process.cwd()), options.session);
const json = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const delivery = (s: Session) => deliveryStatus(s, approvedPlan(s));
const clean = (value: string) => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
  c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

// Re-open the session on every transition. The prompt never holds the lock.
function locked<T>(options: Target, action: (s: Session) => T) {
  const session = current(options);
  return withStateLock(path.join(session.dir, '.state.lock'), async () => action(current(options)));
}
function requireHuman() {
  if (['DELTASQUAD_ROLE', 'DELTASQUAD_SESSION_DIR', 'DELTASQUAD_ROLE_CONTRACT'].some(key => process.env[key])) {
    throw new Error('Managed roles cannot approve. Use a separate human terminal.');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Approval requires an independent interactive terminal (TTY)');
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

export function registerControl(program: Command, invocation: string) {
  const command = (name: string, help: string) => program.command(name).description(help)
    .requiredOption('--session <name>').option('--dir <path>');
  command('request-approval', 'Freeze a request for independent human approval')
    .option('--gate <1|2|3>').option('--lightweight').option('--json')
    .action(async (opts: Target & { gate?: string; lightweight?: boolean; json?: boolean }) => {
      if (opts.lightweight ? opts.gate !== undefined : !/^[123]$/.test(opts.gate || '')) {
        throw new Error('Choose --gate 1, 2, 3 or --lightweight');
      }
      const gate = (opts.lightweight ? 'lightweight' : Number(opts.gate)) as Gate;
      const { request, workspace } = await locked(opts, s => ({
        request: requestApproval(s, gate, gate === 3 ? delivery(s) : undefined), workspace: s.workspace,
      }));
      if (opts.json) return json(request);
      const shell = process.platform === 'win32' ? 'PowerShell window' : 'terminal';
      const approve = invocation + ' approve --session ' + opts.session + ' --request ' + request.id + ' --dir ' + quoteCliArgument(workspace);
      console.log(clean(request.summary) + '\nIn a separate ' + shell + ', run\n' + clean(approve).replaceAll('\n', '\\n'));
    });
  command('approve', 'Review and confirm a pending request in a separate terminal')
    .option('--request <id>').option('--gate <number>', 'Legacy, use request-approval')
    .option('--evidence <text>', 'Legacy, cannot grant approval').option('--approver <name>', 'Legacy, cannot grant approval')
    .option('--lightweight', 'Legacy, use request-approval --lightweight')
    .action(async (opts: Target & { request?: string }) => {
      if (!opts.request) throw new Error('Use dsq request-approval first, then dsq approve --request <id>. Legacy evidence cannot approve a task.');
      requireHuman();
      const id = opts.request;
      const forGate3 = (s: Session) => approvalStatus(s).pending?.gate === 3 ? delivery(s) : undefined;
      const preview = await locked(opts, s => previewApproval(s, id, forGate3(s)));
      if (preview.approved) { console.log(clean(preview.summary)); return; }
      await consent(preview.summary);
      const decision = await locked(opts, s => {
        const result = confirmApproval(s, id, forGate3(s), preview.digest);
        appendEvent(s, 'approval', { gate: result.gate, id, digest: result.digest });
        return result;
      });
      console.log('Approved ' + decision.gate + ' · ' + id);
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
  const file = path.join(dir, 'runtime.json');
  const runtime: Runtime | undefined = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  const assignments = Object.values(runtime?.assignments ?? {}).map(task => ({
    id: task.id, role: task.role, slot: task.slot, state: task.state, error: task.error, scope: task.scope,
    workspace: task.workspace, cwd: task.provider?.cwd, report: task.report, candidateId: task.candidateId,
    approvalId: task.approvalId, evidence: task.approvalId ? 'recorded' : 'legacy-unverified',
  }));
  let details: ReturnType<typeof delivery> | undefined;
  let problem: string | undefined;
  if (approvalStatus(session).gate2) {
    try { details = delivery(session); } catch (error) { problem = String(error); }
  }
  const approvals = approvalStatus(session, details);
  let staleRequest: string | undefined;
  if (approvals.pending) {
    try { previewApproval(session, approvals.pending.id, details); }
    catch (error) { staleRequest = String(error); }
  }
  const active = assignments.find(pending);
  const next = active ? 'Lead: collect ' + active.id + ' using dispatch --status'
    : staleRequest ? 'Lead: replace the stale request. ' + staleRequest
    : approvals.pending ? 'Human: inspect request ' + approvals.pending.id + ' for ' + approvals.pending.gate
    : !approvals.gate2 ? 'Lead: request Gate ' + (approvals.gate1 ? '2' : '1')
    : problem ? 'Inspect verification failure: ' + problem
    : approvals.gate3 ? 'Accepted. Git and release actions require separate permission.'
    : details?.ready ? 'Lead: request Gate 3'
    : 'Lead: ' + (details?.issues[0] || 'inspect evidence');
  // Custom model strings may be literal command lines. Show only their fingerprint.
  function selection(role: {cli: string; model: string; provider?: string}) {
    return { cli: role.cli, modelFingerprint: modelFingerprint(role.model), provider: role.provider ?? 'unknown',
      source: role.provider ? 'declared' : 'unknown' };
  }
  const roles = Object.fromEntries(Object.entries(session.roles).map(([key, value]) =>
    [key, { ...selection(value), isolation: value.isolation }]));
  const plan = approvals.gate2 ? approvedPlan(session).plan : undefined;
  const approved = plan && { workspace: plan.workspace, files: plan.files, review: plan.review,
    checks: plan.checks.map(({ id, optional }) => ({ id, optional: !!optional })),
    roles: { builder: selection(plan.roles.builder), auditor: selection(plan.roles.auditor) } };
  return { sessionId, workspace, dir, roles, approvals, approved, staleRequest, assignments, delivery: details ?? null, problem, next };
}

export function renderStatus(value: ReturnType<typeof localStatus>) {
  const { approvals: a, delivery, assignments } = value;
  return clean([
    'Session: ' + value.sessionId, 'Session dir: ' + value.dir,
    'Gate 1 ' + (a.lightweight ? 'lightweight' : a.gate1 ? 'approved' : 'pending') +
      ' · Gate 2 ' + (a.gate2 ? 'approved' : 'pending') + ' · Gate 3 ' + (a.gate3 ? 'accepted' : 'pending'),
    a.decisions && 'Decision IDs: ' + JSON.stringify(a.decisions),
    value.approved && 'Approved scope: ' + JSON.stringify(value.approved),
    a.reason, ...assignments.map(t => [t.role, t.slot, t.id, t.state, t.evidence, t.error].filter(Boolean).join(' ')),
    delivery?.summary, 'Next: ' + value.next,
  ].filter(Boolean).join('\n'));
}
