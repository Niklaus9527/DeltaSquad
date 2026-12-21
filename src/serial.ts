import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson, workerRoleIds } from './config.js';
import { getAdapter } from './adapters/index.js';
import { approvedPlan, draftPlan, pendingApproval, type Plan } from './control/approvals.js';
import { localPath } from './control/candidate.js';
import { captureCandidate, deliveryStatus, readAssignments } from './control/evidence.js';
import { inputs, outside } from './control/executor.js';
import { repairKey, signRepair, signedRepair } from './control/repair-key.js';
import { checkEnvironment, hasPendingVerification, waitForVerification } from './control/verification.js';
import { resolveCommand, redactDiagnosticsText } from './hc.js';
import { pending } from './scope.js';
import { dispatchAssignment, recoverAssignment, withCurrentSession, type AttachOptions, type DispatchResult, type RuntimeHc, type Session } from './session.js';
import { advisorInput, readRuntime, writerIdentity } from './session/binding.js';
import { isSingleLineText, isUuid } from './shared/validation.js';

// One response slot for the waiting Advisor. It never authorizes a launch.
// Only the writer that observed a fresh, interactive decision owns the continuation.
type Run = { id: string; approval: string; writer: string };
type Repair = { digest: string; note: string; until: number };
type Slot = Run & { publicKey?: string; nextKey?: string; signature?: string; status: 'running' | 'waiting' | 'finished'; repair?: Repair; result?: { status: string; repairDigest?: string } };
const file = (s: Session) => localPath(s.dir, 'control/serial.json');
function read(s: Session): Slot | undefined {
  const name = file(s), stat = lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('Invalid serial response');
  return JSON.parse(readFileSync(name, 'utf8'));
}

export function serialStarted(s: Session, approval: string) {
  return read(s)?.approval === approval || readAssignments(s).some(task => task.approvalId === approval);
}

function writer(s: Session) {
  const runtime = readRuntime(s);
  if (!runtime || runtime.stopping || advisorInput(runtime.writer) !== 'writable') throw new Error('Serial execution needs a writable Advisor view');
  return writerIdentity(runtime);
}

function message({ id, approval, writer }: Run, { digest, note, until }: Repair, nextKey: string) {
  return Buffer.from(JSON.stringify([id, approval, writer, digest, note, until, nextKey]));
}

export async function waitForSerial(s: Session, id: string, key: ReturnType<typeof repairKey>) {
  const start = Date.now();
  for (;;) {
    const slot = read(s);
    if (slot?.id === id) {
      if (slot.status === 'finished') {
        if (!slot.result?.repairDigest) return slot.result;
        const { repairDigest, ...result } = slot.result;
        if (slot.publicKey !== key.publicKey || deliveryStatus(s, approvedPlan(s)).digest !== repairDigest) break;
        return { ...result, repairToken: key.token };
      }
      if (slot.writer !== writer(s) || (slot.status === 'waiting' && (slot.repair?.until ?? 0) < Date.now())) break;
    } else if (Date.now() - start > 2000) break;
    if (Date.now() - start > 1_800_000) break;
    await delay(250);
  }
  return { status: 'unknown', next: 'Inspect status and recover original UUIDs. Do not resend.' };
}

function validateRepair(digest: unknown, note: unknown) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || !isSingleLineText(note) || note.length > 2000) {
    throw new Error('Provide the current --repair token and one short --note with the diagnosis');
  }
}

function repairContext(current: Session, id: string, note: string, until: number) {
  const previous = read(current), approval = approvedPlan(current);
  const state = deliveryStatus(current, approval);
  const owner = writer(current);
  const digest = state.digest;
  validateRepair(digest, note);
  const expired = previous?.status === 'waiting' && previous.repair && previous.repair.until <= Date.now();
  if (!approval.plan.execution || approval.accepted || pendingApproval(current) || !state.repair || state.repair.prior
    || !previous?.publicKey || (previous.status !== 'finished' && !expired) || previous.approval !== approval.id || previous.writer !== owner) {
    throw new Error('No current serial repair. Inspect status before continuing.');
  }
  const run = { id, approval: approval.id, writer: owner };
  return { run, repair: { digest, note, until }, publicKey: previous.publicKey };
}

export async function requestRepair(s: Session, token: string, note: string,
  submit?: (request: Record<string, unknown>) => Promise<unknown>) {
  const key = repairKey(s);
  const id = randomUUID();
  function signedRequest(current: Session) {
    const until = Date.now() + 15_000;
    const { run, repair, publicKey } = repairContext(current, id, note, until);
    const signature = signRepair(token, message(run, repair, key.publicKey), publicKey);
    return { run, repair, publicKey, nextKey: key.publicKey, signature };
  }
  if (submit) {
    const { repair, nextKey, signature } = signedRequest(s);
    await submit({ id, note, until: repair.until, nextKey, signature });
  } else await withCurrentSession(s, current => {
    const { run, ...signed } = signedRequest(current);
    atomicWriteJson(file(current), { ...run, status: 'waiting', ...signed });
  });
  return waitForSerial(s, id, key);
}

export function queueRepair(s: Session, request: Record<string, unknown>) {
  const { id, note, until, nextKey, signature } = request;
  if (!isUuid(id) || typeof note !== 'string' || typeof until !== 'number' || !Number.isSafeInteger(until)
    || until < Date.now() || until > Date.now() + 15_000 || typeof nextKey !== 'string' || !/^[\w-]{59}$/.test(nextKey)
    || typeof signature !== 'string') throw new Error('Invalid repair request');
  const { run, repair, publicKey } = repairContext(s, id, note, until);
  if (!signedRepair(publicKey, message(run, repair, nextKey), signature)) throw new Error('Invalid repair signature');
  atomicWriteJson(file(s), { ...run, status: 'waiting', repair, publicKey, nextKey, signature });
  return { id };
}

// Resolve from the view's environment before displaying the decision. Never
// accept an executable, command, working directory or PATH from a request.
export function serialTools(s: Session, plan: Plan, env = process.env) {
  if (!plan.execution) return;
  if (process.platform === 'win32' || plan.workspace !== s.workspace || !outside(plan.workspace, realpathSync(s.dir))) {
    throw new Error('Serial execution requires the original worktree and an external session on macOS or Linux');
  }
  return pinSessionTools(s, plan, ['advisor', ...workerRoleIds], env);
}

export function pinSessionTools(s: Session, plan: Plan, roles: readonly (keyof Session['roles'])[], env = process.env) {
  const tools = new Map<string, string>();
  function identity(name: string) {
    const bin = resolveCommand(name, [], { env }).bin;
    const target = realpathSync(bin);
    if ([s.workspace, plan.workspace].some(root => !outside(root, bin) || !outside(root, target))) {
      throw new Error('Project-local serial tool: ' + name);
    }
    const st = statSync(target, { bigint: true });
    return { bin, key: [bin, target, st.dev, st.ino, st.size, st.ctimeNs].join('\0') };
  }
  for (const role of roles) {
    const selection = role === 'advisor' ? s.roles.advisor : plan.roles[role];
    const adapter = getAdapter(selection.cli, env);
    if (!adapter.builtin || adapter.commandModel || selection.cli !== s.roles[role].cli
      || selection.model !== s.roles[role].model || selection.model.startsWith('-')) {
      throw new Error('Serial execution requires built-in session role selections. Use explicit dispatch for overrides.');
    }
    if (!tools.has(adapter.id)) tools.set(adapter.id, identity(adapter.id).key);
  }
  return (name: string) => {
    if (!tools.has(name)) throw new Error('Unexpected serial tool');
    const { bin, key } = identity(name);
    if (tools.get(name) !== key) throw new Error('Serial tool changed after preview');
    return bin;
  };
}

type Launch = NonNullable<ReturnType<typeof serialTools>>;
type Delivery = ReturnType<typeof deliveryStatus>;
function summary(state: Delivery) {
  const { ready, changed, candidateId, rounds, issues, unresolved, reports, checks, repair } = state;
  return { status: ready ? 'ready' : repair && !repair.prior ? 'diagnose' : 'paused', candidateId, changed, rounds, issues, unresolved,
    reports: reports.filter(r => r.candidateId === candidateId).map(r => r.report),
    checks: checks.map(c => ({ id: c.id, status: c.status, ...('output' in c &&
      { output: c.output, passed: c.passed, failed: c.failed, skipped: c.skipped }) })),
    repairDigest: repair && !repair.prior ? state.digest : undefined };
}

export function serialView(s: Session, options: AttachOptions, hc: RuntimeHc, signal: AbortSignal, owns: () => boolean,
  notifyTrust?: (role: 'builder' | 'reviewer', workspace: string) => void) {
  let active = false;
  let followup: { approval: string; digest: string; pin: Launch; writer: string; publicKey: string } | undefined;
  const valid = () => !signal.aborted && owns();
  async function prepare(id: string) {
    if (active || !valid() || hasPendingVerification(s) || readAssignments(s).some(pending)) throw new Error('Resolve outstanding work first');
    const request = pendingApproval(s);
    if (request?.id !== id || !request.start || !request.until || request.until <= Date.now()
      || (request.gate !== 2 && request.gate !== 'lightweight')) throw new Error('Missing fresh serial start request');
    const plan = draftPlan(s, request);
    const pin = serialTools(s, plan, options.env);
    if (!pin) throw new Error('Missing serial plan');
    const publicKey = request.start;
    const owner = writer(s);
    await checkEnvironment(s, plan);
    let consumed = false;
    return () => {
      if (consumed) throw new Error('Serial start already consumed');
      consumed = true;
      begin({ id, approval: id, writer: owner }, pin, publicKey);
    };
  }

  function begin(run: Run, pin: Launch, publicKey: string, repair?: Repair) {
    if (active || !valid() || writer(s) !== run.writer) throw new Error('Serial writer changed');
    atomicWriteJson(file(s), { ...run, status: 'running' });
    active = true;
    followup = undefined;
    // The view must continue servicing approvals and verification during this wait.
    void execute(run, pin, repair).catch(error => ({ status: 'paused', error: redactDiagnosticsText(String(error)) }))
      .then(result => {
        if (!valid() || read(s)?.id !== run.id) return;
        if ('repairDigest' in result && result.repairDigest) {
          followup = { approval: run.approval, digest: result.repairDigest, pin, writer: run.writer, publicKey };
        }
        atomicWriteJson(file(s), { ...run, status: 'finished', result, publicKey });
      }).catch(error => console.error(redactDiagnosticsText(String(error)))).finally(() => { active = false; });
  }

  async function poll() {
    const expected = followup;
    if (!expected || !valid() || read(s)?.status !== 'waiting') return;
    await withCurrentSession(s, () => {
      const slot = read(s);
      if (followup !== expected || slot?.status !== 'waiting' || slot.writer !== expected.writer
        || slot.approval !== expected.approval || !isUuid(slot.id) || !slot.repair) return;
      const { digest, note, until } = slot.repair;
      if (digest !== expected.digest || !Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + 15_000) return;
      validateRepair(digest, note);
      if (!slot.nextKey || !slot.signature || !signedRepair(expected.publicKey, message(slot, slot.repair, slot.nextKey), slot.signature)) return;
      begin({ id: slot.id, approval: expected.approval, writer: expected.writer }, expected.pin, slot.nextKey, { digest, note, until });
    });
  }

  async function execute(run: Run, pin: Launch, repair?: Repair) {
    const current = () => {
      const approval = approvedPlan(s);
      if (!valid() || writer(s) !== run.writer || approval.id !== run.approval || approval.accepted || pendingApproval(s)
        || !approval.plan.execution || read(s)?.id !== run.id) throw new Error('Serial approval or writer changed. Inspect status.');
      return approval;
    };
    const { plan } = current();
    inputs(plan.workspace, plan.files);
    async function dispatch(role: 'builder' | 'reviewer', body: string, digest?: string) {
      const id = randomUUID();
      const guard = (checkEvidence = false) => {
        const approval = current();
        const tasks = readAssignments(s).filter(task => task.id !== id);
        if (tasks.some(pending) || hasPendingVerification(s)) throw new Error('Resolve outstanding work first');
        if (!digest && tasks.some(task => task.approvalId === approval.id)) throw new Error('Serial plan already started');
        if (checkEvidence && digest && deliveryStatus(s, approval, tasks).digest !== digest) throw new Error('Serial evidence changed');
        pin(plan.roles[role].cli);
      };
      const sent = await dispatchAssignment(s, role, 1, { ...options, pinLaunch: name => {
        guard();
        return pin(name);
      }, serial: { id, body, guard }, noWait: true }, hc);
      if (sent.state !== 'intent') return sent;
      const started = performance.now();
      const result = await recoverAssignment(s, id, hc, 600_000, 'recover', { source: 'dispatch', started }, signal);
      if (!result.folderTrust || !valid()) return result;
      // Keep the live continuation while the user handles the provider's
      // own trust prompt. Collect the same UUID without dispatching again.
      notifyTrust?.(role, result.provider?.cwd ?? plan.workspace);
      return recoverAssignment(s, id, hc, Math.max(0, started + 600_000 - performance.now()), 'recover', undefined, signal);
    }
    const paused = ({ id, state, error, cliError, cliBlocked, folderTrust }: DispatchResult) =>
      ({ status: 'paused', assignment: id, state, error: error && redactDiagnosticsText(error), cliError, cliBlocked, folderTrust });
    const prior = repair && deliveryStatus(s, current());
    if (repair && (!prior?.repair || prior.repair.prior || prior.digest !== repair.digest)) throw new Error('Stale repair evidence');
    const instruction = prior ? 'Repair only the current failures. ' + JSON.stringify({ ...prior.repair, note: repair!.note,
      reports: summary(prior).reports }) : 'Follow the initial assignment in the approved design, including its ordering and stop conditions.';
    const built = await dispatch('builder', 'files: ' + JSON.stringify(plan.files) + '\n\n' + instruction, repair?.digest);
    if (built.state !== 'completed') return paused(built);
    const candidate = await withCurrentSession(s, session => {
      const approval = current();
      const state = deliveryStatus(session, approval);
      if (state.blocked) throw new Error(state.blocked);
      const captured = captureCandidate(session, approval);
      if (captured.id === prior?.candidateId) throw new Error('Repair did not produce a new candidate');
      return captured.id;
    });
    current();
    const { request } = await waitForVerification(s, { candidate, writer: run.writer }, signal);
    const checked = deliveryStatus(s, current());
    if (checked.candidateId !== candidate) throw new Error('Candidate changed during verification');
    if (request.status !== 'passed' || checked.checks.some(check => check.status !== 'passed') || checked.blocked) {
      return { ...summary(checked), verification: request.status, details: typeof request.details === 'string' ? request.details : undefined };
    }
    const rounds = readAssignments(s).map(task => task.round ?? 0);
    const round = Math.max(0, ...rounds) + 1;
    const ids = checked.unresolved.map(item => item.id);
    const previous = checked.reports.filter(row => row.integrity === 'verified').at(-1);
    const review = await dispatch('reviewer', [
      'round: ' + round, 'lens: contract', 'report: reports/round-' + round + '-r1.md', '',
      'Review the complete approved contract and regressions. Submit the final report.',
      ...(!ids.length ? [] : ['Recheck prior findings: ' + JSON.stringify({ ids, report: previous?.original })]),
    ].join('\n'), checked.digest);
    if (review.state !== 'completed') return paused(review);
    const result = deliveryStatus(s, current());
    if (result.candidateId !== candidate) throw new Error('Candidate changed during review');
    return summary(result);
  }
  return { prepare, poll };
}
