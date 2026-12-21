import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { atomicWriteText, canonicalWorkspace, configDir, resolveAssetsDir, ROLE_DEFS, withStateLock, type RoleId, type RolePolicy } from '../config.js';
import { getAdapter, buildAdapterCommand, builderTargets, launchDirectory, type BuiltCommand } from '../adapters/index.js';
import { approvedPlan } from '../control/approvals.js';
import { HcClient, workerName, isTerminalNotFound, type Terminal, closeView, needsFolderTrust } from '../hc.js';
import { modelFingerprint, sha256 } from '../shared/hash.js';
import { advisorDrafts, advisorFiles, builderScratch, workerInputPath, draftPath, handoffPath } from '../shared/assignment-paths.js';
import { localPath } from '../control/candidate.js';
import { appendEvent, effectiveRoles, isLive, recordDiagnostic } from './store.js';
import { listRuntime, prepareTransition, providerKey, inspectProvider, terminalProof, tryTerminalIdentity, tryTerminalProof, roleLabels, hasUnresolved, discardProvider, updateRuntime, verifyProvider, workerInputActive } from './runtime.js';
import { releaseIfIdle } from './continuity.js';
import { frontendIdentity, refreshFrontendNames } from './views.js';
import { pending } from '../scope.js';
import { collectReceipt, reportMatches } from '../receipts.js';
import { assignmentInputError, sealReport } from '../control/evidence.js';
import { escapeTerminalText } from '../shared/validation.js';
import type { Assignment, DispatchResult, Session, Runtime, RuntimeHc, WorkerOptions, ProviderRecord } from './types.js';

export function roleContract(role: RoleId, env = process.env): { path: string; text: string } {
  const override = path.join(configDir(env), 'roles', `${role}.md`);
  const contractPath = existsSync(override) ? override : path.join(resolveAssetsDir(), 'roles', `${role}.md`);
  return { path: contractPath, text: readFileSync(contractPath, 'utf8') };
}

function roleFile(session: Session, relative: string, create = false): string {
  const file = localPath(session.dir, relative);
  if (realpathSync(session.dir) !== session.dir) throw new Error('Invalid role file directory');
  if (create && !existsSync(file)) atomicWriteText(file, '', 'create');
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1 || realpathSync(file) !== file)) throw new Error('Invalid role file: ' + relative);
  return file;
}
function checkAdvisorDrafts(session: Session) {
  for (const file of advisorDrafts) roleFile(session, file);
}

// Compute the selection the same way at preflight, launch and re-verification.
// An explicitly empty model selects the CLI default and is not an absent override.
export function resolveRole(session: Session, role: RoleId, options: Partial<WorkerOptions> = {}, provider?: ProviderRecord) {
  const { cli, model, env } = options;
  const selected = effectiveRoles(session.roles, undefined, { [role]: { cli, model } }, env)[role];
  const adapter = getAdapter(selected.cli, env);
  const workspace = canonicalWorkspace(options.cwd ?? session.workspace);
  const reportDir = path.join(session.dir, 'reports');
  const matching = provider?.cli === selected.cli ? provider : undefined;
  const builderInstance = role === 'builder' && matching?.builderScratch ? matching.instance : undefined;
  const advisorInstance = role === 'advisor' && matching?.advisorRequests ? matching.instance : undefined;
  const cwd = launchDirectory(adapter, role, workspace, reportDir, builderInstance ?? advisorInstance);
  const identity = [selected.cli, selected.model, workspace, cwd];
  const reportDraft = role === 'reviewer' && adapter.canUseRoleFiles && matching?.reportDraft
    ? roleFile(session, draftPath(matching.instance)) : undefined;
  if (reportDraft && provider?.phase === 'running' && !existsSync(reportDraft)) throw new Error('Missing Reviewer draft');
  const fileRuleInstance = matching?.sessionFiles === 'rules' ? matching.instance : undefined;
  const workerInput = role !== 'advisor' && matching?.sessionFiles
    ? roleFile(session, workerInputPath(matching.instance)) : undefined;
  if (advisorInstance) identity.push('advisor-requests', advisorInstance);
  const access: RolePolicy = { role, writeScope: ROLE_DEFS[role].writeScope, sessionDir: session.dir, reportDir, reportDraft,
    fileRuleInstance, advisorInstance, builderInstance, builderFiles: matching?.builderFiles };
  const policy = adapter.toolPolicy?.(access);
  // An empty grant list must not match older processes whose identity omitted grants.
  if (policy) identity.push(...(policy.length ? policy : ['[]']));
  if (workerInput && !fileRuleInstance) identity.push(workerInput);
  const selection = sha256(JSON.stringify(identity));
  return { selected, adapter, workspace, cwd, model: modelFingerprint(selected.model), selection, access, policy, workerInput };
}

export function buildRoleCommand(session: Session, role: RoleId, dsqCommand: string, env = process.env, overrides: Partial<WorkerOptions> = {}): BuiltCommand {
  const resolved = resolveRole(session, role, { ...overrides, env });
  return roleCommand(session, role, resolved, overrides.slot ?? 1, dsqCommand, env);
}

function roleCommand(session: Session, role: RoleId, { selected, adapter, workspace, access, workerInput }: ReturnType<typeof resolveRole>,
  slot: number, dsqCommand: string, env = process.env): BuiltCommand {
  if (!dsqCommand.trim()) throw new Error('A runnable command entrypoint is required');
  const contract = roleContract(role, env);
  const { reportDir, reportDraft, fileRuleInstance, advisorInstance } = access;
  const files = advisorInstance && advisorFiles(advisorInstance);
  const handoff = role === 'advisor' ? undefined : path.join(session.dir, handoffPath(role, slot));
  const prompt = [
    contract.text, `Workspace: ${workspace}`, `Session: ${session.sessionId}`, `Session directory: ${session.dir}`,
    `Report directory: ${reportDir}`, `Role: ${role}`, `CLI: ${selected.cli} (${selected.isolation})`,
    ...(workerInput ? [`Assignment input: ${workerInput}`] : []),
    ...(access.builderInstance ? [
      'The launch directory is empty scratch space. Use the Workspace above as the working directory for every project command.',
      'Read applicable AGENTS.md files from the worktree before editing. Use absolute workspace paths for edits.'] : []),
    ...(reportDraft ? [`Submission file: ${reportDraft}`,
      'On each dispatch replace only this file with the complete report. DSQ publishes it to the report path.'] : []),
    handoff ? `Slot: ${slot}\nHandoff path: ${handoff}` : `DeltaSquad command: ${dsqCommand}`, '',
    ...(role === 'advisor' ? [
      'Before the first Gate 2, preflight builds and tests as managed checks. Include required local access in that decision.',
      'Use self reports only for available read-only inspections. Coordinate verification and logs without per-command prompts.'] : []),
    ...(files ? [`Advisor request: ${path.join(session.dir, files.request)}`,
      `Advisor response: ${path.join(session.dir, files.response)}`,
      'Use the writable view for routine coordination. Never seek elevated shell access to poll Core or write session state.',
      adapter.advisorRequests === 'directory'
        ? `Your launch directory is the request inbox. Read project guidance from the Workspace above. Use the supplied command with coordinate --session ${session.sessionId} and one JSON action on stdin. It handles tokens and waiting.`
        : 'Use native file tools with the request and response files.'] : []),
  ].join('\n');
  const command = buildAdapterCommand(adapter, { ...access, mode: ROLE_DEFS[role].mode,
    model: selected.model, prompt,
    cwd: workspace, workspaceDir: workspace,
    sessionId: session.sessionId, contractPath: contract.path, dsqCommand });
  // A persistent Core may have a different HOME. Use the home that supplied
  // the launch policy, without forwarding account settings or credentials.
  if ((reportDraft || fileRuleInstance) && env.HOME) command.env.HOME = env.HOME;
  if (handoff) {
    command.env.DELTASQUAD_SLOT = String(slot);
    command.env.DELTASQUAD_HANDOFF = handoff;
  }
  return command;
}
function legacyRecord(session: Session, runtime: Runtime, terminal: Terminal, key: string, cli: string, model: string, cwd: string): ProviderRecord {
  const events = path.join(session.dir, 'events.jsonl');
  const attested = existsSync(events) && readFileSync(events, 'utf8').trim().split('\n').some(line => {
    try {
      const event = JSON.parse(line);
      return event.type === 'worker_start' && event.sessionId === session.sessionId && event.address === terminal.address
        && providerKey(event.role, event.slot) === key && event.core === runtime.core && event.proof === terminalProof(terminal);
    } catch { return false; }
  });
  if (!attested || !isLive(terminal) || terminal.labels.ds_cli !== cli || terminal.labels.ds_model !== model
    || canonicalWorkspace(terminal.cwd) !== cwd) throw new Error(`Unattested legacy provider: ${key}`);
  return { address: terminal.address, instance: '', cli, model, cwd, phase: 'running', legacy: true, proof: terminalProof(terminal), identity: tryTerminalIdentity(terminal) };
}
// The slot lock serializes external operations for one provider. The shared
// state lock is only used for a transition, never while waiting on Core.
async function findLaunch(session: Session, hc: RuntimeHc, runtime: Runtime, key: string, record: ProviderRecord) {
  const labels = roleLabels(session, runtime, key, record);
  const matches = (await hc.listTerminals(labels, true)).filter(row =>
    Object.entries(labels).every(([name, value]) => row.labels[name] === value));
  if (matches.length > 1) throw new Error('Ambiguous startup generation: ' + key);
  return matches[0];
}
function acceptReview(session: Session, task: Assignment): string | undefined {
  const { id, slot, report, candidateId, approvalId, round, lens, documents, digest, provider } = task;
  if (!reportMatches(session.dir, task)) return 'Reviewer completion requires the exact report with matching assignment identity';
  if (!report || !candidateId || !approvalId || !round || !lens) {
    if (provider?.reportDraft) return 'Missing staged report identity';
    return;
  }
  try {
    sealReport(session, { id, slot, report, candidateId, approvalId, round, lens, documents, digest, provider });
  } catch (error) {
    if (!provider?.reportDraft) throw error;
    // A bad submission can be corrected in place. Do not wedge explicit stop.
    return 'Cannot archive Reviewer draft. Check the DSQ_REVIEW record, submission file and target for this assignment.';
  }
}
export type ReceiptClock = { source: 'dispatch' | 'recovery'; started: number };
function applyReceipt(session: Session, task: Assignment, reply: Awaited<ReturnType<typeof collectReceipt>>,
  absent?: 'gone' | 'reused_address', clock?: ReceiptClock) {
  // Restoring a snapshot cannot validate work already done against changed inputs.
  if (task.inputsRejected) return;
  const { id } = task;
  const previous = task.state;
  // Pre-approval Builder tasks have neither a worktree nor a plan binding.
  const inputError = reply?.status === 'completed' && task.role === 'builder' && (task.workspace || task.approvalId)
    && assignmentInputError(session, task);
  const error = reply?.status === 'completed' && task.role === 'reviewer' && acceptReview(session, task);
  if (inputError) {
    task.inputsRejected = true;
    task.state = 'blocked';
    task.error = 'Builder inputs rejected (' + inputError + '). Inspect changes before explicitly stopping this assignment.';
  } else if (error) {
    if (task.state !== 'blocked') task.state = 'dispatch_unknown';
    task.error = error;
  } else if (reply) {
    task.state = reply.status;
    if (reply.status !== 'completed' && typeof reply.summary === 'string') {
      task.error = escapeTerminalText(reply.summary.replace(/\s+/g, ' ').trim().slice(0, 400));
    } else delete task.error;
  } else if (task.state === 'intent') {
    task.state = 'dispatch_unknown';
  }
  if (absent && pending(task)) {
    const reason = 'Terminal ' + absent + '. Verify the original assignment manually before explicit stop.';
    if (!task.error?.includes(reason)) task.error = [task.error, reason].filter(Boolean).join(' ');
  }
  if (previous !== task.state) recordDiagnostic(session, 'dispatch_result', {
    assignment_id: id, role: task.role, slot: task.slot, state: task.state, receiptStatus: reply?.status,
    source: clock?.source ?? 'stop', elapsedMs: clock && Math.round(performance.now() - clock.started),
  });
}

function receiptLock(session: Session, id: string) {
  return path.join(session.dir, '.receipt-' + id + '.lock');
}

export type ReceiptRead = 'poll' | 'confirm-error' | 'final';
export async function collectTaskReceipt(session: Session, snapshot: Runtime, prior: Assignment, hc: RuntimeHc, read: ReceiptRead,
  clock?: ReceiptClock) {
  const { id } = prior;
  const key = providerKey(prior.role, prior.slot);
  let hint: Pick<DispatchResult, 'cliBlocked' | 'cliError' | 'folderTrust'> | undefined;
  let absent: 'gone' | 'reused_address' | undefined;
  const provider = prior.provider;
  if (!provider) throw new Error('Assignment has no attested provider');
  // Readers of one receipt may serialize. A slow terminal must not hold up a
  // different assignment, a stop operation or a human decision.
  const reply = await withStateLock(receiptLock(session, id), () =>
    collectReceipt(session.dir, prior, async () => {
      const inspect = () => inspectProvider(session, hc, snapshot, key, provider);
      const before = await inspect();
      if (before.kind === 'identity_mismatch') throw new Error('Provider ownership mismatch: ' + key);
      if (before.kind !== 'match') {
        absent = before.kind;
        return '';
      }
      const output = await hc.readOutput(provider.address);
      const after = await inspect();
      if (after.kind !== 'match') throw new Error('Provider ownership changed during receipt collection: ' + key);
      if (after.live && after.terminal.status === 'blocked') hint = { cliBlocked: true };
      if (after.live && after.terminal.status === 'error') hint = { cliError: true };
      else if (after.live && needsFolderTrust(after.terminal)) hint = { cliBlocked: true, folderTrust: true };
      return output;
    }));
  // A prompt may clear during the wait. Confirm an error on the next poll
  // before interrupting the wait, without treating activity as a receipt.
  const endOnError = read !== 'poll' && !!hint?.cliError;
  if (!reply && read !== 'final' && !absent && !endOnError) {
    return { task: hint ? { ...prior, ...hint } : prior, stopWaiting: !!hint?.folderTrust && clock?.source === 'dispatch' };
  }
  const task = await updateRuntime<DispatchResult>(session, hc, async runtime => {
    const task = runtime.assignments[id];
    if (!task || task.digest !== prior.digest || task.provider?.address !== provider.address
      || task.provider.instance !== provider.instance) throw new Error('Assignment changed during receipt collection');
    if (!pending(task)) return task;
    applyReceipt(session, task, reply, absent, clock);
    const current = runtime.providers[key];
    if (hint && (task.state === 'intent' || task.state === 'dispatch_unknown') && runtime.core === snapshot.core
      && current?.phase === 'running' && current.instance === provider.instance && current.address === provider.address) {
      return { ...task, ...hint };
    }
    return task;
  });
  // A Reviewer receipt can precede its report. The same confirmation rule
  // applies while that receipt is still awaiting validation.
  return { task, stopWaiting: !!absent || !!task.cliBlocked || (endOnError && !!task.cliError) };
}

async function finishProviderStop(session: Session, hc: RuntimeHc, key: string, expected?: ProviderRecord) {
  const state = await updateRuntime(session, hc, async runtime => {
    const record = runtime.providers[key];
    if (!record) return;
    if (expected && (record.instance !== expected.instance || record.legacy && record.proof !== expected.proof)) {
      throw new Error('Provider changed during stop. Retry the explicit stop.');
    }
    if (!expected && (hasUnresolved(runtime, record) || workerInputActive(runtime, record.instance))) {
      throw new Error('Provider has an unresolved assignment or attached input: ' + key);
    }
    record.phase = 'stopping';
    return runtime;
  });
  if (!state) return;
  const record = state.providers[key];
  const address = record.address || (await findLaunch(session, hc, state, key, record))?.address;
  const belongs = (task: Assignment) => pending(task) && task.provider?.instance === record.instance
    && task.provider.address === address;
  const ids: string[] = [];
  if (expected) {
    for (const task of Object.values(state.assignments).filter(belongs)) {
      const result = await collectTaskReceipt(session, state, task, hc, 'final');
      if (pending(result.task)) ids.push(task.id);
    }
  }
  if (address) {
    const result = await inspectProvider(session, hc, state, key, { ...record, address });
    if (result.kind === 'identity_mismatch') throw new Error('Provider ownership mismatch: ' + key);
    if (result.kind === 'match') await hc.killAndRemove(address);
  } else if ((await hc.listTerminals({ ds_instance: record.instance }, true, { confirmAbsence: true })).length) {
    throw new Error('Provider ownership mismatch during startup: ' + key);
  }
  // Probe Core first. Lock the receipts in a stable order, then the state,
  // so a concurrent collector cannot publish between the disk check and stop.
  const commit = await prepareTransition(session, hc);
  ids.sort();
  const finalize = (index: number): Promise<void> => {
    if (index < ids.length) return withStateLock(receiptLock(session, ids[index]), () => finalize(index + 1));
    return commit(async runtime => {
      const current = runtime.providers[key];
      if (current?.instance !== record.instance || current.phase !== 'stopping' || state.core !== runtime.core) {
        throw new Error('Provider changed during stop. Retry the explicit stop.');
      }
      for (const id of ids) {
        const task = runtime.assignments[id];
        if (!task || !belongs(task)) continue;
        const reply = await collectReceipt(session.dir, task, async () => '');
        if (reply?.status === 'failed' || reply?.status === 'completed') applyReceipt(session, task, reply);
        if (pending(task)) task.state = 'interrupted';
      }
      discardProvider(runtime, key);
      appendEvent(session, 'provider_stop', { key, address, instance: record.instance });
    });
  };
  await finalize(0);
}
export async function reconcileRole(session: Session, role: RoleId, slot: number, options: WorkerOptions & {
  preserveLive?: boolean; builderAssignment?: string; refresh?: string;
},
  hc: RuntimeHc = new HcClient(options.env)): Promise<Terminal> {
  const key = providerKey(role, slot);
  return withStateLock(slotLock(session, key), async () => {
    const state = await updateRuntime(session, hc, async runtime => runtime);
    if (state.stopping) throw new Error('Session is stopping; resume the explicit stop operation');
    let record: ProviderRecord | undefined = state.providers[key];
    let resolved = resolveRole(session, role, options, record);
    const { selected, workspace, model, adapter } = resolved;
    let cwd = resolved.cwd;
    function approvedTargets(runtime: Runtime) {
      const task = options.builderAssignment && runtime.assignments[options.builderAssignment];
      const approval = approvedPlan(session);
      if (role !== 'builder' || !task || task.state !== 'preparing' || task.role !== role || task.slot !== slot
        || task.owner !== process.pid || task.workspace !== workspace || task.approvalId !== approval.id
        || approval.accepted || task.scope.some(file => !approval.scope.includes(file))) {
        throw new Error('Builder file grant requires a current approved reservation');
      }
      return builderTargets(workspace, task.scope);
    }
    const canUseFiles = async () => {
      if (!adapter.canUseRoleFiles || realpathSync(session.dir) !== session.dir) return false;
      const dir = role === 'reviewer' ? path.join(session.dir, 'reports') : session.dir;
      if (!await adapter.canUseRoleFiles(dir, options.env ?? process.env, role)) return false;
      if (role === 'advisor') {
        try { checkAdvisorDrafts(session); }
        catch { return false; }
      }
      return true;
    };
    if (record?.phase === 'stopping') {
      if (options.preserveLive) throw new Error(`Complete the stop of ${key} before dispatching new work.`);
      await finishProviderStop(session, hc, key);
      record = undefined;
    }
    if (record?.phase === 'starting') {
      const launch = await findLaunch(session, hc, state, key, record);
      if (launch) {
        const instance = record.instance;
        record = await updateRuntime(session, hc, async runtime => {
          const current = runtime.providers[key];
          if (runtime.stopping || current?.instance !== instance) throw new Error('Startup generation changed');
          current.address = launch.address;
          current.proof = tryTerminalProof(launch);
          current.identity = tryTerminalIdentity(launch);
          current.phase = 'running';
          return current;
        });
      } else if ((record.reportDraft || record.sessionFiles === 'rules') && !await canUseFiles()) {
        throw new Error('Role policy changed during startup. Stop this generation before retrying.');
      }
    }
    if (record?.address) {
      let terminal: Terminal | undefined;
      try { terminal = await verifyProvider(session, hc, state, key, record, true); }
      catch (error) { if (!isTerminalNotFound(error)) throw error; }
      if (terminal && isLive(terminal)) {
        if (options.refresh) {
          // A new exact permission set needs a new process. Never widen a
          // prewarmed slot or carry an old write permission into the next job.
          if (options.refresh !== record.instance || record.selection !== resolved.selection
            || record.sessionFiles !== 'rules' || role !== 'builder') throw new Error('Builder changed before refresh');
          approvedTargets(state);
        } else {
          if (record.cli === selected.cli && record.model === model && record.cwd === cwd && (record.workspace ?? record.cwd) === workspace) {
            if (role === 'advisor' && record.sessionFiles) checkAdvisorDrafts(session);
            if (record.selection === resolved.selection || (!record.selection && role === 'advisor' && !resolved.policy)) return terminal;
            if (role === 'advisor') throw new Error('Advisor permissions changed. Attach to the existing session or explicitly stop it before restarting.');
          }
          // Another caller can prewarm this slot between dispatch preflight and the slot lock.
          if (options.preserveLive) throw new Error(`Worker ${key} changed before startup. Check the slot against the approved plan.`);
        }
      }
      await finishProviderStop(session, hc, key);
      record = undefined;
    }
    if (!record) {
      const filters = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: String(slot) };
      const existing = await hc.listTerminals(filters, true);
      if (existing.length > 1) throw new Error('Ambiguous existing providers: ' + key);
      if (existing.length) {
        if (existing[0].labels.ds_project || role === 'advisor') throw new Error('Unattested existing provider: ' + key);
        record = legacyRecord(session, state, existing[0], key, selected.cli, model, cwd);
      } else {
        record = { address: '', instance: randomUUID(), cli: selected.cli, model, cwd, workspace, phase: 'starting' };
        if (await canUseFiles()) {
          record.sessionFiles = 'rules';
          if (role === 'reviewer') record.reportDraft = true;
          if (role === 'builder' && options.builderAssignment) record.builderFiles = approvedTargets(state);
        } else if (role !== 'advisor' && realpathSync(session.dir) === session.dir) {
          record.sessionFiles = 'input-only';
        }
        if (role === 'advisor' && process.platform !== 'win32' && realpathSync(session.dir) === session.dir
          && (adapter.advisorRequests === 'directory' || (adapter.advisorRequests === 'files' && record.sessionFiles === 'rules'))) {
          record.advisorRequests = true;
        }
        if (role === 'builder' && adapter.builderCwd === 'scratch' && record.sessionFiles && process.platform !== 'win32') {
          record.builderScratch = true;
        }
        resolved = resolveRole(session, role, options, record);
        record.cwd = cwd = resolved.cwd;
        record.selection = resolved.selection;
      }
      const next = record;
      await updateRuntime(session, hc, async runtime => {
        if (runtime.stopping || runtime.providers[key] || runtime.core !== state.core) throw new Error('Provider changed during startup');
        runtime.providers[key] = next;
        if (runtime.execution) delete runtime.execution.launching;
      });
      if (record.legacy) return verifyProvider(session, hc, state, key, record);
    }
    if (record.cli !== selected.cli || record.model !== model || record.cwd !== cwd || (record.workspace ?? record.cwd) !== workspace
      || record.selection !== resolved.selection) throw new Error('Pending startup configuration differs; recover or stop that generation first');
    const parent = role === 'advisor' ? undefined : state.providers['advisor/1'];
    if (role !== 'advisor' && !parent?.address) throw new Error('A managed Advisor is required before worker startup');
    if (parent) await verifyProvider(session, hc, state, 'advisor/1', parent);
    if (record.builderFiles && JSON.stringify(record.builderFiles) !== JSON.stringify(approvedTargets(state))) {
      throw new Error('Builder permission scope changed before launch');
    }
    if (record.builderScratch) {
      const dir = localPath(session.dir, builderScratch(record.instance));
      if (dir !== cwd || realpathSync(session.dir) !== session.dir) throw new Error('Unexpected Builder scratch directory');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir || readdirSync(dir).length) {
        throw new Error('Builder startup requires an empty private directory');
      }
    }
    if (record.reportDraft) roleFile(session, draftPath(record.instance), true);
    if (record.sessionFiles && role !== 'advisor') roleFile(session, workerInputPath(record.instance), true);
    if (record.sessionFiles && role === 'advisor') checkAdvisorDrafts(session);
    if (record.advisorRequests && role === 'advisor') {
      const files = advisorFiles(record.instance);
      roleFile(session, files.request, true);
      roleFile(session, files.response, true);
    }
    const built = roleCommand(session, role, resolved, slot, options.dsqCommand, options.env);
    if (built.cwd !== cwd) throw new Error('Launch directory changed during startup');
    if (options.pinLaunch) built.argv[0] = options.pinLaunch(built.argv[0]);
    const labels = roleLabels(session, state, key, record);
    const terminal = await hc.runRole({ name: workerName(session.ws6, session.sessionId, role, slot), cwd: built.cwd, argv: built.argv,
      env: built.env, labels }, parent?.address);
    const proof = tryTerminalProof(terminal), identity = tryTerminalIdentity(terminal);
    await verifyProvider(session, hc, state, key, { ...record, address: terminal.address, proof, identity });
    const instance = record.instance;
    return updateRuntime(session, hc, async runtime => {
      const current = runtime.providers[key];
      if (runtime.stopping || runtime.core !== state.core || current?.instance !== instance || current.phase !== 'starting'
        || (parent && runtime.providers['advisor/1']?.instance !== parent.instance)) throw new Error('Provider changed during startup');
      current.address = terminal.address;
      current.proof = proof;
      current.identity = identity;
      current.phase = 'running';
      // A recovered launch or a pre-existing process has no attested argv.
      current.approvalPolicy = built.approvalPolicy;
      recordDiagnostic(session, 'provider_start', { role, slot, address: terminal.address, instance, core: runtime.core });
      return terminal;
    });
  });
}
function slotLock(session: Session, key: string) {
  return path.join(session.dir, '.slot-' + key.replace('/', '-') + '.lock');
}
export async function stopManagedRoles(session: Session, hc: RuntimeHc = new HcClient(), includeAdvisor = false,
  filters: { role?: RoleId; slot?: number; guard?: (runtime: Runtime) => void } = {}): Promise<number> {
  const selected = await updateRuntime(session, hc, async runtime => {
    filters.guard?.(runtime);
    runtime.stopping = true;
    const targets = Object.entries(runtime.providers).filter(([key]) => (includeAdvisor || !key.startsWith('advisor/'))
      && (!filters.role || key.startsWith(`${filters.role}/`)) && (!filters.slot || key.endsWith(`/${filters.slot}`)));
    for (const [, provider] of targets) provider.phase = 'stopping';
    return targets;
  });
  for (const [key, provider] of selected) {
    await withStateLock(slotLock(session, key), () => finishProviderStop(session, hc, key, provider));
  }
  const result = await updateRuntime(session, hc, async runtime => {
    const views = Object.entries(runtime.views).filter(([, stored]) => !runtime.providers[providerKey(stored.role, stored.slot)] && stored.view)
      .map(([id, stored]) => ({ id, view: stored.view! }));
    for (const { id } of views) runtime.views[id].closed = true;
    return { count: selected.length, views };
  });
  for (const { id, view } of result.views) {
    let failure: string | undefined;
    try { await closeView(view, hc.env); } catch (error) { failure = String(error); }
    await updateRuntime(session, hc, async runtime => {
      const stored = runtime.views[id];
      if (stored?.view?.marker === view.marker) stored.error = failure;
    });
  }
  const current = await listRuntime(session, hc);
  for (const frontend of current?.frontends ?? []) {
    const identity = frontendIdentity(frontend);
    await withStateLock(path.join(path.dirname(path.dirname(session.dir)), `.frontend-${identity.slice(0, 12)}.lock`),
      () => refreshFrontendNames(session, hc, frontend, hc.env));
  }
  // Keep the stop guard through view cleanup. A late writer may release
  // the execution only after the final stop transition has committed.
  await updateRuntime(session, hc, async runtime => {
    runtime.stopping = Object.values(runtime.providers).some(provider => provider.phase === 'stopping');
    if (includeAdvisor) releaseIfIdle(session, runtime);
  });
  return result.count;
}
