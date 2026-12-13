import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { canonicalWorkspace, configDir, resolveAssetsDir, ROLE_DEFS, withStateLock, type RoleId } from '../config.js';
import { getAdapter, buildAdapterCommand, launchDirectory, type BuiltCommand } from '../adapters/index.js';
import { HcClient, modelFingerprint, workerName, isTerminalNotFound, type Terminal, closeView } from '../hc.js';
import { sha256 } from '../shared/hash.js';
import { isSlotNumber } from '../shared/validation.js';
import { appendEvent, effectiveRoles, isLive } from './store.js';
import { listRuntime, providerKey, terminalProof, roleLabels, hasUnresolved, discardProvider, updateRuntime, verifyProvider } from './runtime.js';
import { frontendIdentity, refreshFrontendNames } from './views.js';
import type { Session, Runtime, RuntimeHc, WorkerOptions, ProviderRecord } from './types.js';

export function roleContract(role: RoleId, env = process.env): { path: string; text: string } {
  const override = path.join(configDir(env), 'roles', `${role}.md`);
  const contractPath = existsSync(override) ? override : path.join(resolveAssetsDir(), 'roles', `${role}.md`);
  return { path: contractPath, text: readFileSync(contractPath, 'utf8') };
}

// Compute the selection the same way at preflight, launch and re-verification.
// An explicitly empty model selects the CLI default and is not an absent override.
export function resolveRole(session: Session, role: RoleId, options: Partial<WorkerOptions> = {}) {
  const { cli, model, env } = options;
  const selected = effectiveRoles(session.roles, undefined, { [role]: { cli, model } }, env)[role];
  const adapter = getAdapter(selected.cli, env);
  const workspace = canonicalWorkspace(options.cwd ?? session.workspace);
  const cwd = launchDirectory(adapter, role, workspace, path.join(session.dir, 'reports'));
  const selection = sha256(JSON.stringify([selected.cli, selected.model, workspace, cwd]));
  return { selected, adapter, workspace, cwd, model: modelFingerprint(selected.model), selection };
}

export function buildRoleCommand(session: Session, role: RoleId, dsqCommand: string, parentTerminalId?: string, env = process.env, overrides: Partial<WorkerOptions> = {}): BuiltCommand {
  const resolved = resolveRole(session, role, { ...overrides, env });
  return roleCommand(session, role, resolved, overrides.slot ?? 1, dsqCommand, parentTerminalId, env);
}

function roleCommand(session: Session, role: RoleId, { selected, adapter, workspace }: ReturnType<typeof resolveRole>,
  slot: number, dsqCommand: string, parentTerminalId?: string, env = process.env): BuiltCommand {
  if (!dsqCommand.trim()) throw new Error('A runnable command entrypoint is required');
  const contract = roleContract(role, env);
  const reportDir = path.join(session.dir, 'reports');
  const handoff = role === 'lead' ? undefined : path.join(session.dir, 'handoffs', `${role === 'builder' ? 'b' : 'a'}${slot}.md`);
  if (handoff && !isSlotNumber(slot)) throw new Error('Worker slot must be 1–99');
  const startup = role === 'lead'
    ? `Begin Stage 0 immediately: establish task scope and human-gate state. Read the session's requirements and design.\nPrepare an exact-slot handoff with assignment_id UUID, role, slot and concrete files (or review round/lens/report), and a plan.json. Use ${dsqCommand} request-approval and ask the user to approve the request in an independent terminal. Never approve your own request. Dispatch with ${dsqCommand} dispatch --session ${session.sessionId} --role <builder|auditor> --slot <n>. This command initializes the role and wraps hc send --wait <worker> with durable intent, identity and UI reconciliation. Optional ${dsqCommand} worker start only prewarms a waiting process. Auditor assignments require round, slot, review lens, and exact report path.`
    : `Worker startup only: load the role contract and await Lead dispatch via hc send --wait.\nRole: ${role}\nSlot: ${slot}\nHandoff path: ${handoff}\nDo not edit source or write reports on startup, even if this handoff exists. Read the assignment only after explicit dispatch.\nRemain in this interactive session while waiting; do not exit for lack of an assignment.\nThe dispatch and handoff must agree on scope; Auditor assignments require round, slot, review lens, and exact report path.`;
  const prompt = `${contract.text}\n\nWorkspace: ${workspace}\nSession: ${session.sessionId}\nSession directory: ${session.dir}\nReport directory: ${reportDir}\n${startup}\n`;
  const command = buildAdapterCommand(adapter, { role, mode: ROLE_DEFS[role].mode, writeScope: ROLE_DEFS[role].writeScope,
    model: selected.model, prompt,
    cwd: workspace, workspaceDir: workspace,
    sessionId: session.sessionId, sessionDir: session.dir, reportDir, contractPath: contract.path, dsqCommand, parentTerminalId });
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
  return { address: terminal.address, instance: '', cli, model, cwd, phase: 'running', legacy: true, proof: terminalProof(terminal) };
}
// The slot lock serializes external operations for one provider. The shared
// state lock is only used for a transition, never while waiting on Core.
async function findLaunch(session: Session, hc: RuntimeHc, runtime: Runtime, key: string, record: ProviderRecord) {
  const labels = roleLabels(session, runtime, key, record);
  const matches = (await hc.listTerminals(labels, true)).filter(row =>
    Object.entries(labels).every(([name, value]) => row.labels[name] === value));
  if (matches.length > 1) throw new Error('Ambiguous startup generation: ' + key);
  return matches[0]?.address;
}
async function finishProviderStop(session: Session, hc: RuntimeHc, key: string, explicit = false) {
  const state = await updateRuntime(session, hc, async runtime => {
    const record = runtime.providers[key];
    if (!record) return;
    if (!explicit && hasUnresolved(runtime, record)) throw new Error('Provider has an unresolved assignment: ' + key);
    record.phase = 'stopping';
    return runtime;
  });
  if (!state) return;
  const record = state.providers[key];
  const address = record.address || await findLaunch(session, hc, state, key, record);
  if (address && (await hc.listTerminals({}, true)).some(row => row.address === address)) {
    await verifyProvider(session, hc, state, key, { ...record, address }, true);
    await hc.killAndRemove(address);
  }
  await updateRuntime(session, hc, async runtime => {
    const current = runtime.providers[key];
    if (current?.instance !== record.instance || current.phase !== 'stopping' || state.core !== runtime.core) {
      throw new Error('Provider changed during stop. Retry the explicit stop.');
    }
    for (const task of Object.values(runtime.assignments)) {
      if (task.provider?.instance === record.instance && task.provider.address === address
        && !['completed', 'failed'].includes(task.state)) task.state = 'interrupted';
    }
    discardProvider(runtime, key);
    appendEvent(session, 'provider_stop', { key, address, instance: record.instance });
  });
}
export async function reconcileRole(session: Session, role: RoleId, slot: number, options: WorkerOptions, hc: RuntimeHc = new HcClient(options.env)): Promise<Terminal> {
  const key = providerKey(role, slot);
  const resolved = resolveRole(session, role, options);
  const { selected, workspace, cwd, model, selection } = resolved;
  return withStateLock(slotLock(session, key), async () => {
    const state = await updateRuntime(session, hc, async runtime => runtime);
    if (state.stopping) throw new Error('Session is stopping; resume the explicit stop operation');
    let record: ProviderRecord | undefined = state.providers[key];
    if (record?.phase === 'stopping') {
      await finishProviderStop(session, hc, key);
      record = undefined;
    }
    if (record?.phase === 'starting') {
      const address = await findLaunch(session, hc, state, key, record);
      if (address) {
        const instance = record.instance;
        record = await updateRuntime(session, hc, async runtime => {
          const current = runtime.providers[key];
          if (runtime.stopping || current?.instance !== instance) throw new Error('Startup generation changed');
          current.address = address;
          current.phase = 'running';
          return current;
        });
      }
    }
    if (record?.address) {
      let terminal: Terminal | undefined;
      try { terminal = await verifyProvider(session, hc, state, key, record, true); }
      catch (error) { if (!isTerminalNotFound(error)) throw error; }
      if (terminal && isLive(terminal) && record.cli === selected.cli && record.model === model && record.cwd === cwd
        && (record.workspace ?? record.cwd) === workspace && (record.selection === selection || (!record.selection && role === 'lead'))) {
        return terminal;
      }
      await finishProviderStop(session, hc, key);
      record = undefined;
    }
    if (!record) {
      const filters = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: String(slot) };
      const existing = await hc.listTerminals(filters, true);
      if (existing.length > 1) throw new Error('Ambiguous existing providers: ' + key);
      if (existing.length) {
        if (existing[0].labels.ds_project || role === 'lead') throw new Error('Unattested existing provider: ' + key);
        record = legacyRecord(session, state, existing[0], key, selected.cli, model, cwd);
      } else {
        record = { address: '', instance: randomUUID(), cli: selected.cli, model, cwd, workspace, selection, phase: 'starting' };
      }
      const next = record;
      await updateRuntime(session, hc, async runtime => {
        if (runtime.stopping || runtime.providers[key] || runtime.core !== state.core) throw new Error('Provider changed during startup');
        runtime.providers[key] = next;
      });
      if (record.legacy) return verifyProvider(session, hc, state, key, record);
    }
    if (record.cli !== selected.cli || record.model !== model || record.cwd !== cwd || (record.workspace ?? record.cwd) !== workspace
      || record.selection !== selection) throw new Error('Pending startup configuration differs; recover or stop that generation first');
    const parent = role === 'lead' ? undefined : state.providers['lead/1'];
    if (role !== 'lead' && !parent?.address) throw new Error('A managed Lead is required before worker startup');
    if (parent) await verifyProvider(session, hc, state, 'lead/1', parent);
    const built = roleCommand(session, role, resolved, slot, options.dsqCommand, parent?.address, options.env);
    if (built.cwd !== cwd) throw new Error('Launch directory changed during startup');
    const labels = roleLabels(session, state, key, record);
    const terminal = await hc.runRole({ name: workerName(session.ws6, session.sessionId, role, slot), cwd: built.cwd, argv: built.argv,
      env: built.env, labels }, parent?.address);
    await verifyProvider(session, hc, state, key, { ...record, address: terminal.address });
    const instance = record.instance;
    return updateRuntime(session, hc, async runtime => {
      const current = runtime.providers[key];
      if (runtime.stopping || runtime.core !== state.core || current?.instance !== instance || current.phase !== 'starting'
        || (parent && runtime.providers['lead/1']?.instance !== parent.instance)) throw new Error('Provider changed during startup');
      current.address = terminal.address;
      current.phase = 'running';
      appendEvent(session, 'provider_start', { role, slot, address: terminal.address, instance, core: runtime.core });
      return terminal;
    });
  });
}
function slotLock(session: Session, key: string) {
  return path.join(session.dir, '.slot-' + key.replace('/', '-') + '.lock');
}
export async function stopManagedRoles(session: Session, hc: RuntimeHc = new HcClient(), includeLead = false, filters: { role?: RoleId; slot?: number } = {}): Promise<number> {
  const keys = await updateRuntime(session, hc, async runtime => {
    runtime.stopping = true;
    return Object.keys(runtime.providers).filter(key => (includeLead || !key.startsWith('lead/'))
      && (!filters.role || key.startsWith(`${filters.role}/`)) && (!filters.slot || key.endsWith(`/${filters.slot}`)));
  });
  for (const key of keys) {
    await withStateLock(slotLock(session, key), () => finishProviderStop(session, hc, key, true));
  }
  const result = await updateRuntime(session, hc, async runtime => {
    const views = Object.entries(runtime.views).filter(([, stored]) => !runtime.providers[providerKey(stored.role, stored.slot)] && stored.view)
      .map(([id, stored]) => ({ id, view: stored.view! }));
    for (const { id } of views) runtime.views[id].closed = true;
    runtime.stopping = false;
    return { count: keys.length, views };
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
  return result.count;
}
