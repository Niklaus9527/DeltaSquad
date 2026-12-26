import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson } from './shared/files.js';
import { workerRoleIds } from './core/ports/agent.js';
import { remainingFindingSources } from './core/progress.js';
import { getAdapter } from './adapters/agent/index.js';
import { approvedPlan, draftPlan, pendingApproval, type Plan } from './control/approvals.js';
import { captureCandidate, deliveryStatus, readAssignments, readProgress } from './control/evidence.js';
import { inputs, outside } from './control/executor.js';
import { repairKey, signRepair, signedRepair } from './control/repair-key.js';
import { checkEnvironment, hasPendingVerification, waitForVerification } from './control/verification.js';
import { resolveCommand } from './shared/process.js';
import { redactDiagnosticsText } from './adapters/host/index.js';
import { pending } from './scope.js';
import { dispatchAssignment, recoverAssignment, releasableBuilder, releaseBlockedBuilder, withCurrentSession, type Assignment, type AttachOptions, type BlockNotice, type DispatchResult, type AgentHost, type Runtime, type Session } from './session.js';
import { advisorInput, readRuntime, writerIdentity } from './session/binding.js';
import { isSingleLineText, isUuid } from './shared/validation.js';
import { canStartSerial, serialFile as file, readSerial as read, type Run, type Repair } from './control/serial-state.js';

export function serialStarted(s: Session, approval: string) {
  const progress = readProgress(s);
  if (progress.assignments.some(task => task.approvalId === approval)) return true;
  const predecessor = blockedPredecessor(s, s.workspace, progress);
  return !canStartSerial(approval, read(s), progress.assignments.filter(task => task !== predecessor));
}

// A scoped Builder stop holds the session stop guard. The same Advisor
// can still observe and publish its result, but cannot launch work.
function writer(s: Session, mode: 'execute' | 'observe' = 'execute') {
  const runtime = readRuntime(s);
  if (!runtime || (runtime.stopping && mode === 'execute') || advisorInput(runtime.writer) !== 'writable') {
    throw new Error('Serial execution needs a writable Advisor view');
  }
  return writerIdentity(runtime);
}

function message({ id, approval, writer }: Run, { digest, note, until }: Repair, nextKey: string) {
  return Buffer.from(JSON.stringify([id, approval, writer, digest, note, until, nextKey]));
}

export async function waitForSerial(s: Session, id: string, key: ReturnType<typeof repairKey> | undefined, valid = () => true) {
  const start = Date.now();
  // Keep the caller joined while the exact writer that owns the one-use
  // response is live. Only a missing slot needs a short publication window.
  while (valid()) {
    const slot = read(s);
    if (slot?.id === id) {
      if (slot.status === 'finished') {
        if (!slot.result?.repairDigest) return slot.result;
        const { repairDigest, ...result } = slot.result;
        if (slot.publicKey !== key?.publicKey || deliveryStatus(s, approvedPlan(s)).digest !== repairDigest) break;
        return key ? { ...result, repairToken: key.token } : { ...result, repairId: id };
      }
      if (slot.writer !== writer(s, 'observe') || (slot.status === 'waiting' && (slot.repair?.until ?? 0) < Date.now())) break;
    } else if (Date.now() - start > 2000) break;
    await delay(250);
  }
  return { status: 'unknown', next: 'Inspect status and recover original UUIDs. Do not resend.' };
}

function validateRepair(digest: unknown, note: unknown) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || !isSingleLineText(note) || note.length > 2000) {
    throw new Error('Expected current repair evidence and a short, single-line diagnosis');
  }
}

function repairContext(current: Session, id: string, note: string) {
  const previous = read(current), approval = approvedPlan(current);
  const state = deliveryStatus(current, approval);
  const owner = writer(current);
  const digest = state.digest;
  validateRepair(digest, note);
  const expired = previous?.status === 'waiting' && previous.repair && previous.repair.until <= Date.now();
  if (!approval.plan.execution || approval.accepted || pendingApproval(current) || !state.repair || state.repair.prior
    || !previous || (previous.status !== 'finished' && !expired) || previous.approval !== approval.id || previous.writer !== owner) {
    throw new Error('No current serial repair. Inspect status before continuing.');
  }
  const run = { id, approval: approval.id, writer: owner };
  return { run, repair: { digest, note }, previous };
}

function signedContext(s: Session, id: string, note: string, until: number) {
  const { run, repair, previous } = repairContext(s, id, note);
  if (!previous.publicKey) throw new Error('Expected a signed serial repair');
  return { run, repair: { ...repair, until }, publicKey: previous.publicKey };
}

export async function requestRepair(s: Session, token: string, note: string,
  submit?: (request: Record<string, unknown>) => Promise<unknown>) {
  const key = repairKey(s);
  const id = randomUUID();
  function signedRequest(current: Session) {
    const until = Date.now() + 15_000;
    const { run, repair, publicKey } = signedContext(current, id, note, until);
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
  const { run, repair, publicKey } = signedContext(s, id, note, until);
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

type Continuation = { repair?: Pick<Repair, 'digest' | 'note'>; replacement?: Assignment };
type Launch = NonNullable<ReturnType<typeof serialTools>>;
type Delivery = ReturnType<typeof deliveryStatus>;

export function reviewRecheck({ reports, unresolved }: Pick<Delivery, 'reports' | 'unresolved'>) {
  const open = remainingFindingSources(reports);
  const minor = open.map(row => row.finding).filter(item => item.severity === 'Minor');
  const findings = [...unresolved, ...minor];
  if (!findings.length) return [];
  const previous = reports.filter(row => row.integrity === 'verified').at(-1);
  const byId = new Map(open.map(row => [row.finding.id, row.source]));
  const ids = findings.map(item => item.id);
  const sources = findings.flatMap(item => {
    // Returning to an earlier revision can reopen its original severe finding
    // even after another revision resolved it. The ledger retains that entry.
    const source = byId.get(item.id) ?? reports.find(row => row.findings.includes(item));
    if (!source || source === previous) return [];
    return [{ id: item.id, report: source.report, original: source.original }];
  });
  return ['Recheck prior findings: ' + JSON.stringify({ ids, report: previous?.original, ...(sources.length && { sources }) })];
}

function summary(state: Delivery) {
  const { ready, changed, candidateId, rounds, issues, unresolved, reports, checks, repair } = state;
  return { status: ready ? 'ready' : repair && !repair.prior ? 'diagnose' : 'paused', candidateId, changed, rounds, issues, unresolved,
    ...(state.baseBranch && { baseBranch: state.baseBranch }),
    ...(ready && { deliveryMarker: state.deliveryMarker }),
    reports: reports.filter(r => r.candidateId === candidateId).map(r => r.report),
    checks: checks.map(c => ({ id: c.id, status: c.status, ...('output' in c &&
      { output: c.output, passed: c.passed, failed: c.failed, skipped: c.skipped }) })),
    repairDigest: repair && !repair.prior ? state.digest : undefined };
}

// A revised plan may supersede only the one Builder that paused the
// previous serial run. Explicit assignments use the separate release action.
function blockedPredecessor(s: Session, workspace: string, { runtime, assignments } = readProgress(s)) {
  const outstanding = assignments.filter(pending);
  if (!outstanding.length) return;
  const [task] = outstanding;
  const previous = read(s);
  if (outstanding.length !== 1 || !runtime || task.slot !== 1 || !releasableBuilder(runtime, task, workspace)
    || previous?.status !== 'finished' || previous.approval !== task.approvalId
    || previous.result?.status !== 'paused' || previous.result.assignment !== task.id) {
    throw new Error('Resolve outstanding work first');
  }
  return task;
}

export function serialView(s: Session, options: AttachOptions, hc: AgentHost, signal: AbortSignal, owns: () => boolean,
  notifyTrust?: (role: 'builder' | 'reviewer', workspace: string) => void, notifyBlocked?: BlockNotice) {
  let active = false;
  let publish: (() => void) | undefined;
  let followup: (Run & { digest: string; pin: Launch; publicKey?: string }) | undefined;
  // A native file request never leaves this view to wait in a CLI client.
  // Bind the approval to this instance and retain the repair only in memory.
  const fileStart = 'view:' + randomUUID();
  const valid = () => !signal.aborted && owns();
  async function prepare(id: string) {
    if (active || !valid() || hasPendingVerification(s)) throw new Error('Resolve outstanding work first');
    const request = pendingApproval(s);
    if (request?.id !== id || !request.start || !request.until || request.until <= Date.now()
      || (request.gate !== 2 && request.gate !== 'lightweight')) throw new Error('Missing fresh serial start request');
    const plan = draftPlan(s, request);
    const replacement = blockedPredecessor(s, plan.workspace);
    const pin = serialTools(s, plan, options.env);
    if (!pin) throw new Error('Missing serial plan');
    const local = request.start.startsWith('view:');
    if (local && request.start !== fileStart) throw new Error('Advisor view changed. Request a fresh serial start.');
    const publicKey = local ? undefined : request.start;
    const owner = writer(s);
    await checkEnvironment(s, plan);
    let consumed = false;
    const validate = () => {
      const now = blockedPredecessor(s, plan.workspace);
      if (now?.id !== replacement?.id || now?.provider?.instance !== replacement?.provider?.instance
        || now?.digest !== replacement?.digest || hasPendingVerification(s)) {
        throw new Error('Outstanding work changed during approval. Inspect the original assignment.');
      }
    };
    const start = () => {
      if (consumed) throw new Error('Serial start already consumed');
      consumed = true;
      begin({ id, approval: id, writer: owner }, pin, publicKey, { replacement });
    };
    return { replaces: replacement?.id, validate, start };
  }

  // If the response file is temporarily unavailable, retry only publication
  // on the next view poll. Keep the run occupied until that write succeeds.
  function flush() {
    publish!();
    publish = undefined;
    active = false;
  }

  function begin(run: Run, pin: Launch, publicKey: string | undefined, continuation: Continuation) {
    if (active || !valid() || writer(s) !== run.writer) throw new Error('Serial writer changed');
    atomicWriteJson(file(s), { ...run, status: 'running' });
    active = true;
    followup = undefined;
    // The view must continue servicing approvals and verification during this wait.
    void execute(run, pin, continuation).catch(error => ({ status: 'paused', error: redactDiagnosticsText(String(error)) }))
      .then(result => {
        publish = () => {
          if (!valid() || read(s)?.id !== run.id || writer(s, 'observe') !== run.writer) return;
          if ('repairDigest' in result && result.repairDigest) {
            followup = { ...run, digest: result.repairDigest, pin, publicKey };
          }
          atomicWriteJson(file(s), { ...run, status: 'finished', result, publicKey });
        };
        flush();
      }).catch(error => console.error(redactDiagnosticsText(String(error))));
  }

  const wait = (id: string) => waitForSerial(s, id, undefined, valid);
  async function repairFile(repairId: unknown, note: unknown) {
    const id = await withCurrentSession(s, current => {
      const expected = followup;
      if (!expected || expected.publicKey || expected.id !== repairId || typeof note !== 'string') {
        throw new Error('No current serial repair for this Advisor view');
      }
      const { run, repair, previous } = repairContext(current, randomUUID(), note);
      if (previous.status !== 'finished' || previous.id !== expected.id || previous.publicKey
        || run.approval !== expected.approval || run.writer !== expected.writer || repair.digest !== expected.digest) {
        throw new Error('Stale repair evidence');
      }
      begin(run, expected.pin, undefined, { repair });
      return run.id;
    });
    return wait(id);
  }

  async function poll() {
    if (publish) return flush();
    const expected = followup;
    const publicKey = expected?.publicKey;
    if (!publicKey || !valid() || read(s)?.status !== 'waiting') return;
    await withCurrentSession(s, () => {
      const slot = read(s);
      if (followup !== expected || slot?.status !== 'waiting' || slot.writer !== expected.writer
        || slot.approval !== expected.approval || !isUuid(slot.id) || !slot.repair) return;
      const { digest, note, until } = slot.repair;
      if (digest !== expected.digest || !Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + 15_000) return;
      validateRepair(digest, note);
      if (!slot.nextKey || !slot.signature || !signedRepair(publicKey, message(slot, slot.repair, slot.nextKey), slot.signature)) return;
      begin({ id: slot.id, approval: expected.approval, writer: expected.writer }, expected.pin, slot.nextKey, { repair: { digest, note } });
    });
  }

  async function execute(run: Run, pin: Launch, { repair, replacement }: Continuation) {
    const current = () => {
      const approval = approvedPlan(s);
      if (!valid() || writer(s) !== run.writer || approval.id !== run.approval || approval.accepted || pendingApproval(s)
        || !approval.plan.execution || read(s)?.id !== run.id) throw new Error('Serial approval or writer changed. Inspect status.');
      return approval;
    };
    const { plan } = current();
    inputs(plan.workspace, plan.files);
    if (replacement) {
      await releaseBlockedBuilder(s, hc, replacement, () => {
        current();
        if (hasPendingVerification(s) || readAssignments(s).some(t => t.id !== replacement.id && pending(t))) {
          throw new Error('Resolve outstanding work first');
        }
      });
    }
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
      const notice: BlockNotice | undefined = notifyBlocked && ((task, runtime) => {
        if (valid() && writerIdentity(runtime) === run.writer && read(s)?.id === run.id) notifyBlocked(task, runtime);
      });
      const renew = (task: DispatchResult, runtime: Runtime) => {
        const worker = runtime.providers[role + '/1'];
        if (task.approvalId !== run.approval || task.digest !== sent.digest || task.owner !== process.pid
          || task.role !== role || task.slot !== sent.slot || task.workspace !== plan.workspace
          || !worker || worker.phase !== 'running' || worker.instance !== sent.provider?.instance
          || task.provider?.instance !== worker.instance || task.provider.address !== worker.address) {
          throw new Error('Serial worker changed. Recover the original assignment ' + id);
        }
        // A Builder is expected to change its files. A Reviewer must still
        // see the exact candidate and verification evidence it received.
        guard(role === 'reviewer');
      };
      const wait = { signal, notifyBlocked: notice, renew };
      const result = await recoverAssignment(s, id, hc, 600_000, { ...wait, clock: { source: 'dispatch', started } });
      if (!result.folderTrust || !valid()) return result;
      // Keep the live continuation while the user handles the provider's
      // own trust prompt. Collect the same UUID without dispatching again.
      notifyTrust?.(role, result.provider?.cwd ?? plan.workspace);
      return recoverAssignment(s, id, hc, 600_000, wait);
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
    const review = await dispatch('reviewer', [
      'round: ' + round, 'lens: contract', 'report: reports/round-' + round + '-r1.md', '',
      'Review the complete approved contract and regressions. Submit the final report.',
      ...reviewRecheck(checked),
    ].join('\n'), checked.digest);
    if (review.state !== 'completed') return paused(review);
    const result = deliveryStatus(s, current());
    if (result.candidateId !== candidate) throw new Error('Candidate changed during review');
    return summary(result);
  }
  return { prepare, poll, files: { start: fileStart, wait, repair: repairFile } };
}
