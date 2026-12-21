import path from 'node:path';
import { localPath } from '../control/candidate.js';
import { launchSettings } from '../shared/assignment-paths.js';
import { existsSync, rmSync } from 'node:fs';
import { runtimePath, readRuntime, withSessionState, processExists } from './binding.js';
export { runtimePath, readRuntime, processExists, writerActive } from './binding.js';
import { atomicWriteJson } from '../shared/files.js';
import { roleIds, type RoleId } from '../core/ports/agent.js';
import { canonicalWorkspace } from '../config.js';
import { formatCoreIdentity, type CoreIdentity, type Terminal } from '../core/ports/host.js';
import { createHost, HostResponseError, HostTargetError, isTerminalNotFound } from '../adapters/host/index.js';
import { sha256 } from '../shared/hash.js';
import { isSlotNumber } from '../shared/validation.js';
import type { Runtime, AgentHost, Session, ProviderRecord, TerminalIdentity } from './types.js';
import { appendEvent, isLive } from './store.js';

export function newRuntime(session: Session, core: CoreIdentity): Runtime {
  return {
    version: 1, project: sha256(canonicalWorkspace(session.workspace)), coreId: core.id, corePid: core.pid,
    core: formatCoreIdentity(core), stopping: false, providers: {}, assignments: {}, views: {}, frontends: [],
  };
}
export function persistRuntime(session: Session, runtime: Runtime): void {
  atomicWriteJson(runtimePath(session), runtime);
}
export function hasUnresolved(runtime: Runtime, record: ProviderRecord) {
  return Object.values(runtime.assignments).some(task => task.provider?.address === record.address
    && task.provider.instance === record.instance && ['intent', 'dispatch_unknown', 'blocked'].includes(task.state));
}
export function workerInputActive(runtime: Runtime, instance: string) {
  const owner = runtime.workerInputs?.[instance];
  return !!owner && processExists(owner.pid);
}
export function discardProvider(session: Session, runtime: Runtime, key: string): void {
  const record = runtime.providers[key];
  if (!record || hasUnresolved(runtime, record)) return;
  for (const stored of Object.values(runtime.views)) {
    if (stored.provider.address === record.address && stored.provider.instance === record.instance) {
      stored.closed = true;
      if (runtime.writer?.id && runtime.views[runtime.writer.id] === stored) runtime.writer.revoked = true;
    }
  }
  if (record.sessionFiles === 'rules') rmSync(localPath(session.dir, launchSettings(record.instance)), { force: true });
  delete runtime.providers[key];
}
export async function updateRuntime<T>(session: Session, hc: AgentHost, action: (runtime: Runtime) => Promise<T>): Promise<T> {
  return (await prepareTransition(session, hc))(action);
}

// The caller can probe Core before acquiring a worktree reservation lock.
export async function prepareTransition(session: Session, hc: AgentHost) {
  const liveCore = await hc.coreIdentity();
  // Probe restart candidates without the state lock. Only discard the exact
  // generation observed, never an unresolved assignment or a pending launch.
  const stale = new Map<string, string>();
  const prior = readRuntime(session);
  if (prior?.coreId === liveCore.id && prior.corePid !== liveCore.pid) {
    for (const [key, record] of Object.entries(prior.providers)) {
      if (record.phase !== 'running' || hasUnresolved(prior, record)) continue;
      const result = await inspectProvider(session, hc, prior, key, record);
      // An invalid response cannot establish that a provider became stale.
      if (result.kind === 'identity_mismatch' && result.error) throw result.error;
      if (result.kind !== 'match' || !result.live) stale.set(key, record.instance);
    }
  }
  return <T>(action: (runtime: Runtime) => Promise<T>) => withSessionState(session, async saved => {
    const runtime = saved ?? newRuntime(session, liveCore);
    let before = saved && JSON.stringify(saved);
    if (!runtime.coreId && typeof runtime.core === 'string') {
      const legacy = /^(.*)\/pid-(\d+)$/.exec(runtime.core);
      if (legacy) { runtime.coreId = legacy[1]; runtime.corePid = Number(legacy[2]); }
    }
    if (runtime.coreId !== liveCore.id) throw new Error(`Core identity mismatch (expected ${runtime.coreId}, got ${liveCore.id})`);
    runtime.views ??= {};
    runtime.frontends ??= [];
    // A crashed dispatcher can leave a slot reserved before it records a send.
    // Once intent exists, only worker evidence or an explicit stop may resolve it.
    for (const task of Object.values(runtime.assignments)) {
      if (task.state !== 'preparing' || task.provider || processExists(task.owner)) continue;
      task.state = 'failed';
      task.error = 'Preparation owner exited before any send intent';
    }
    if (runtime.corePid !== liveCore.pid) {
      const previousPid = runtime.corePid;
      runtime.corePid = liveCore.pid;
      runtime.core = formatCoreIdentity(liveCore);
      for (const [key, instance] of stale) {
        const record = runtime.providers[key];
        if (record?.phase === 'running' && record.instance === instance) discardProvider(session, runtime, key);
      }
      appendEvent(session, 'core_restarted', { coreId: liveCore.id, previousPid, corePid: liveCore.pid });
      persistRuntime(session, runtime);
      before = JSON.stringify(runtime);
    }
    const result = await action(runtime);
    if (before !== JSON.stringify(runtime)) persistRuntime(session, runtime);
    return result;
  });
}
export function providerKey(role: RoleId, slot: number): string {
  if (!roleIds.includes(role) || !isSlotNumber(slot) || (role === 'advisor' && slot !== 1)) {
    throw new Error('Invalid role or slot');
  }
  return `${role}/${slot}`;
}
export function roleLabels(session: Session, runtime: Runtime, key: string, record: ProviderRecord): Record<string, string> {
  const [role, slot] = key.split('/');
  const labels = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: slot, ds_cli: record.cli, ds_model: record.model };
  return record.legacy ? labels : { ...labels, ds_project: runtime.project, ds_instance: record.instance };
}
export function tryTerminalIdentity(terminal: Terminal): TerminalIdentity | undefined {
  const { id, pid, created_ms, created_at, started_at } = terminal;
  const identity: TerminalIdentity = {};
  if ((typeof id === 'string' && id.trim()) || (typeof id === 'number' && Number.isSafeInteger(id))) identity.id = id;
  if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) identity.pid = pid;
  if (typeof created_ms === 'number' && Number.isSafeInteger(created_ms)) identity.created_ms = created_ms;
  if (typeof created_at === 'string' && Number.isFinite(Date.parse(created_at))) identity.created_at = created_at;
  if (typeof started_at === 'string' && Number.isFinite(Date.parse(started_at))) identity.started_at = started_at;
  return Object.keys(identity).length ? identity : undefined;
}
// An absent creation time is optional. A conflict within one response (null)
// cannot prove either ownership or replacement. Check every supplied field
// before comparing the resulting instant, even when Core switches formats.
function creationTime(identity: TerminalIdentity): number | undefined | null {
  const { created_ms, created_at, started_at } = identity;
  const created = created_at === undefined ? undefined : Date.parse(created_at);
  const started = started_at === undefined ? undefined : Date.parse(started_at);
  const time = created_ms ?? created ?? started;
  if ((created_ms !== undefined && created_ms !== time) || (created !== undefined && created !== time)
    || (started !== undefined && started !== time)) return null;
  return time;
}
function differentProcess(saved: TerminalIdentity, current: TerminalIdentity) {
  return (saved.id !== undefined && current.id !== undefined && String(saved.id) !== String(current.id))
    || (saved.pid !== undefined && current.pid !== undefined && saved.pid !== current.pid);
}
function contradictsIdentity(saved: TerminalIdentity, current: TerminalIdentity) {
  const before = creationTime(saved), after = creationTime(current);
  if (before === null || after === null) return false;
  if (differentProcess(saved, current)) return true;
  if (before === undefined || after === undefined || before === after) return false;
  // A whole-second timestamp may just be a truncated copy of the other one.
  return (before % 1000 !== 0 && after % 1000 !== 0) || Math.floor(before / 1000) !== Math.floor(after / 1000);
}
export function tryTerminalProof(terminal: Terminal): string | undefined {
  const stable = { id: terminal.id, pid: terminal.pid, created_ms: terminal.created_ms, created_at: terminal.created_at, started_at: terminal.started_at };
  if (!stable.created_ms && !stable.created_at && !stable.started_at) return;
  return sha256(JSON.stringify(stable));
}
export function terminalProof(terminal: Terminal): string {
  const proof = tryTerminalProof(terminal);
  if (!proof) throw new Error('Legacy terminal lacks stable creation identity');
  return proof;
}
export function matchesProvider(session: Session, runtime: Runtime, key: string, record: ProviderRecord, terminal: Terminal): boolean {
  if (terminal.address !== record.address || typeof terminal.cwd !== 'string'
    || !terminal.cwd.length || !path.isAbsolute(terminal.cwd)) return false;
  if (!Object.entries(roleLabels(session, runtime, key, record)).every(([k, value]) => terminal.labels[k] === value)
    || canonicalWorkspace(terminal.cwd) !== record.cwd) return false;
  const current = tryTerminalIdentity(terminal) ?? {};
  const after = creationTime(current);
  if (after === null) return false;
  if (record.legacy || !record.identity) {
    return record.proof !== undefined ? tryTerminalProof(terminal) === record.proof : !record.legacy;
  }
  const before = creationTime(record.identity);
  if (before === null || differentProcess(record.identity, current)) return false;
  if (before !== undefined) return before === after;
  return record.proof === undefined || tryTerminalProof(terminal) === record.proof;
}

// An address is reusable. A failed label match alone tells us nothing about
// the original instance. Transport errors must escape both probes for retry.
export async function inspectProvider(session: Session, hc: AgentHost, runtime: Runtime, key: string, record: ProviderRecord) {
  const [role, slot] = key.split('/');
  const identity = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: slot };
  const entries = Object.entries(identity);
  const sameSlot = (row: Terminal) => entries.every(([name, value]) => row.labels[name] === value);
  // Apply one ownership rule to the direct get and every enriched search
  // result. A different instance label alone cannot clear a reservation.
  function foreign(row: Terminal, listed?: Terminal): boolean {
    const labels = row.labels;
    if ((!record.legacy && labels.ds_instance === record.instance) || sameSlot(row) || (listed && sameSlot(listed))) return false;
    const current = tryTerminalIdentity(row) ?? {};
    if (creationTime(current) === null || (record.proof && !tryTerminalProof(row))) return false;
    if (record.identity && contradictsIdentity(record.identity, current)) return true;
    return !record.proof && !record.legacy && !!labels.ds_instance?.trim()
      && entries.some(([name, value]) => labels[name]?.trim() && labels[name] !== value);
  }
  const mismatch = (error?: HostTargetError | HostResponseError) => ({ kind: 'identity_mismatch', error } as const);
  const confirmLoss = async (loss: { kind: 'gone'; error: unknown } | { kind: 'reused_address' }) => {
    const filters = record.legacy ? identity : { ds_instance: record.instance };
    try {
      const rows = await hc.listTerminals(filters, true, { confirmAbsence: true, canExclude: foreign });
      return rows.length === 0 ? loss : mismatch();
    } catch (error) {
      if (error instanceof HostTargetError || error instanceof HostResponseError) return mismatch(error);
      throw error;
    }
  };
  let terminal: Terminal;
  try { terminal = await hc.getTerminal(record.address); }
  catch (error) {
    if (error instanceof HostTargetError) return mismatch(error);
    if (!isTerminalNotFound(error)) throw error;
    return confirmLoss({ kind: 'gone', error });
  }
  // A response for a different address proves nothing about this target,
  // even if its labels and creation metadata identify a foreign process.
  if (terminal.address !== record.address) return mismatch(new HostTargetError());
  if (matchesProvider(session, runtime, key, record, terminal)) {
    return { kind: 'match', terminal, live: isLive(terminal) } as const;
  }
  return foreign(terminal) ? confirmLoss({ kind: 'reused_address' }) : mismatch();
}
export async function verifyProvider(session: Session, hc: AgentHost, runtime: Runtime, key: string, record: ProviderRecord, allowFinished = false): Promise<Terminal> {
  const result = await inspectProvider(session, hc, runtime, key, record);
  if (result.kind === 'gone') throw result.error;
  if (result.kind !== 'match' || (!allowFinished && !result.live)) {
    throw new Error(`Provider ownership or liveness mismatch: ${key}`);
  }
  return result.terminal;
}
export async function listRuntime(session: Session, hc: AgentHost = createHost()): Promise<Runtime | undefined> {
  if (!existsSync(runtimePath(session))) return undefined;
  return updateRuntime(session, hc, async runtime => runtime);
}
