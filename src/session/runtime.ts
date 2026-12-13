import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, canonicalWorkspace, roleIds, withStateLock, type RoleId } from '../config.js';
import { HcClient, formatCoreIdentity, isTerminalNotFound, type Terminal } from '../hc.js';
import { sha256 } from '../shared/hash.js';
import { isSlotNumber } from '../shared/validation.js';
import type { Runtime, RuntimeHc, Session, ProviderRecord } from './types.js';
import { appendEvent, isLive } from './store.js';

export const runtimePath = (session: Session) => path.join(session.dir, 'runtime.json');
export function persistRuntime(session: Session, runtime: Runtime): void {
  atomicWriteJson(runtimePath(session), runtime);
}
export function hasUnresolved(runtime: Runtime, record: ProviderRecord) {
  return Object.values(runtime.assignments).some(task => task.provider?.address === record.address
    && task.provider.instance === record.instance && ['intent', 'dispatch_unknown', 'blocked'].includes(task.state));
}
export function discardProvider(runtime: Runtime, key: string): void {
  const record = runtime.providers[key];
  if (!record || hasUnresolved(runtime, record)) return;
  for (const stored of Object.values(runtime.views)) {
    if (stored.provider.address === record.address && stored.provider.instance === record.instance) {
      stored.closed = true;
      if (runtime.writer?.id && runtime.views[runtime.writer.id] === stored) runtime.writer.revoked = true;
    }
  }
  delete runtime.providers[key];
}
export async function updateRuntime<T>(session: Session, hc: RuntimeHc, action: (runtime: Runtime) => Promise<T>): Promise<T> {
  return (await prepareTransition(session, hc))(action);
}

// The caller can probe Core before acquiring a worktree reservation lock.
export async function prepareTransition(session: Session, hc: RuntimeHc) {
  const liveCore = await hc.coreIdentity();
  // Probe restart candidates without the state lock. Only discard the exact
  // generation observed, never an unresolved assignment or a pending launch.
  const stale = new Map<string, string>();
  if (existsSync(runtimePath(session))) {
    const prior: Runtime = JSON.parse(readFileSync(runtimePath(session), 'utf8'));
    if (prior.coreId === liveCore.id && prior.corePid !== liveCore.pid) {
      for (const [key, record] of Object.entries(prior.providers)) {
        if (record.phase !== 'running' || hasUnresolved(prior, record)) continue;
        try {
          if (isLive(await verifyProvider(session, hc, prior, key, record, true))) continue;
        } catch (error) {
          if (!isTerminalNotFound(error) && !String(error).includes('Provider ownership or liveness mismatch')) throw error;
        }
        stale.set(key, record.instance);
      }
    }
  }
  return <T>(action: (runtime: Runtime) => Promise<T>) => withStateLock(path.join(session.dir, '.state.lock'), async () => {
    const project = sha256(canonicalWorkspace(session.workspace));
    const saved = existsSync(runtimePath(session)) ? readFileSync(runtimePath(session), 'utf8') : undefined;
    const runtime: Runtime = saved !== undefined ? JSON.parse(saved) : {
      version: 1, project, coreId: liveCore.id, corePid: liveCore.pid, core: formatCoreIdentity(liveCore),
      stopping: false, providers: {}, assignments: {}, views: {}, frontends: [],
    };
    let before = saved === undefined ? undefined : JSON.stringify(runtime);
    if (runtime.version !== 1 || runtime.project !== project) throw new Error('Runtime workspace mismatch');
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
        if (record?.phase === 'running' && record.instance === instance) discardProvider(runtime, key);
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
export function terminalProof(terminal: Terminal): string {
  const stable = { id: terminal.id, pid: terminal.pid, created_ms: terminal.created_ms, created_at: terminal.created_at, started_at: terminal.started_at };
  if (!stable.created_ms && !stable.created_at && !stable.started_at) throw new Error('Legacy terminal lacks stable creation identity');
  return sha256(JSON.stringify(stable));
}
export function matchesProvider(session: Session, runtime: Runtime, key: string, record: ProviderRecord, terminal: Terminal): boolean {
  return Object.entries(roleLabels(session, runtime, key, record)).every(([k, value]) => terminal.labels[k] === value)
    && canonicalWorkspace(terminal.cwd) === record.cwd && (!record.legacy || terminalProof(terminal) === record.proof);
}
export async function verifyProvider(session: Session, hc: RuntimeHc, runtime: Runtime, key: string, record: ProviderRecord, allowFinished = false): Promise<Terminal> {
  const terminal = await hc.getTerminal(record.address);
  if (!matchesProvider(session, runtime, key, record, terminal) || (!allowFinished && !isLive(terminal))) {
    throw new Error(`Provider ownership or liveness mismatch: ${key}`);
  }
  return terminal;
}
export function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}
export async function listRuntime(session: Session, hc: RuntimeHc = new HcClient()): Promise<Runtime | undefined> {
  if (!existsSync(runtimePath(session))) return undefined;
  return updateRuntime(session, hc, async runtime => runtime);
}
