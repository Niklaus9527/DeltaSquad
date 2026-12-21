import { randomUUID } from 'node:crypto';
import { pendingApproval } from '../control/approvals.js';
import { hasPendingVerification } from '../control/verification.js';
import { createHost } from '../adapters/host/index.js';
import { pinBuild, resolveBuild, withInstallationLock, type Installation } from '../installation.js';
import { pending } from '../scope.js';
import { readRuntime, sameExecution, withinSession, withSessionState } from './binding.js';
import { initSession, listStoredSessions, loadExistingSession, withCurrentSession } from './store.js';
import { inspectProvider, newRuntime, persistRuntime, processExists, writerActive } from './runtime.js';
import type { RoleOverrides, Runtime, AgentHost, Session } from './types.js';

// Do not confuse a pending document in a stopped pre-binding session with
// a running old process. Such documents can be reopened on first adoption.
function hasWork(session: Session, runtime: Runtime) {
  const build = runtime.execution;
  return runtime.stopping || writerActive(runtime.writer) || Object.values(runtime.assignments).some(pending)
    || !!(build && (processExists(build.launching ?? 0) || pendingApproval(session)))
    || hasPendingVerification(session, !!build);
}

function inspectRuntime(session: Session) {
  const runtime = readRuntime(session);
  if (!runtime) return;
  const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!record(runtime.providers) || !record(runtime.assignments) || typeof runtime.stopping !== 'boolean'
    || typeof runtime.coreId !== 'string' || !runtime.coreId || !Number.isSafeInteger(runtime.corePid) || runtime.corePid < 1
    || Object.values(runtime.providers).some(p => !['starting', 'running', 'stopping'].includes(p?.phase))
    || Object.values(runtime.assignments).some(t => !t || !pending(t) && !['completed', 'failed', 'interrupted'].includes(t.state))) {
    throw new Error('Cannot establish session activity. Check the original Core and runtime record.');
  }
  return runtime;
}

// A dead Advisor alone is not a handover. Keep the same build for recovery
// whenever a worker, writer or unresolved decision still needs that build.
async function canSwitch(session: Session, runtime: Runtime, hc: AgentHost) {
  if (hasWork(session, runtime)) return false;
  for (const [key, record] of Object.entries(runtime.providers)) {
    if (record.phase !== 'running') return false;
    const result = await inspectProvider(session, hc, runtime, key, record);
    if (result.kind === 'identity_mismatch') throw new Error('Cannot verify ' + key + '. Inspect dsq status --details.');
    if (result.kind === 'match' && result.live) return false;
  }
  return true;
}

// Start and resume are the only operations that can create a new generation.
// Probe Core first. Never hold either lock over a Core call or a user prompt.
export async function prepareLaunch(workspace: string, id: string | undefined, overrides: RoleOverrides,
  installation: Installation | undefined, hc: AgentHost) {
  const previous = id ? loadExistingSession(workspace, id, process.env, 'route') : undefined;
  const snapshot = previous && inspectRuntime(previous);
  if (installation?.pinned && installation.pinned.digest !== snapshot?.execution?.digest) {
    throw new Error('Stale session command. Check dsq status before retrying.');
  }
  if (snapshot?.execution && !installation) throw new Error('Use the original DeltaSquad installation for this session.');
  const core = await hc.coreIdentity();
  if (snapshot && snapshot.coreId !== core.id) throw new Error('Core identity mismatch. Reconnect to the original Core.');
  if (previous && snapshot && !await canSwitch(previous, snapshot, hc)) {
    if (installation && !snapshot.execution) throw new Error('Unpinned session. Finish this task in its original installation first.');
    // The retained build alone may load configuration and rewrite session metadata.
    return { session: previous, execution: snapshot.execution, resume: overrides };
  }
  const commit = async (current?: Runtime) => {
    if (JSON.stringify(current) !== JSON.stringify(snapshot) || (previous && current && hasWork(previous, current))) {
      throw new Error('Session activity changed. Retry opening the session.');
    }
    const execution = installation ? { ...pinBuild(installation), generation: randomUUID(), launching: process.pid } : undefined;
    const session = initSession(workspace, id, overrides);
    if (execution) {
      const runtime = current ?? newRuntime(session, core);
      runtime.execution = execution;
      persistRuntime(session, runtime);
    }
    return { session, execution, resume: undefined };
  };
  const save = () => previous
    ? withinSession({ dir: previous.dir, execution: snapshot?.execution }, () => withSessionState(previous, commit))
    : commit();
  if (!installation) return save();
  if (installation.pinned) throw new Error('Start a new session from the installed dsq command.');
  return withInstallationLock(installation, async () => {
    if (id && !previous && loadExistingSession(workspace, id)) throw new Error('Session created concurrently. Retry opening it.');
    return save();
  });
}

export function resumeSession(session: Session, overrides: RoleOverrides) {
  return withCurrentSession(session, current => initSession(current.workspace, current.sessionId, overrides));
}

export function releaseIfIdle(session: Session, runtime: Runtime) {
  if (runtime.execution && !Object.keys(runtime.providers).length && !hasWork(session, runtime)) delete runtime.execution;
}

// Compare only the safety-relevant identities. A new receipt, a changed result
// or a worker starting on a verified build must not delay a compatible update.
export async function checkUpdate(installation: Installation, compatible: boolean, hc: AgentHost = createHost()) {
  function scan() {
    const sessions = listStoredSessions(undefined, process.env, { all: true, strict: 'update' });
    const active = new Map<string, Runtime>();
    for (const session of sessions) {
      try {
        const runtime = inspectRuntime(session);
        if (!runtime || !Object.keys(runtime.providers).length && !hasWork(session, runtime)) continue;
        if (!runtime.execution) throw new Error('Unpinned session. Finish this task in the original installation first.');
        if (!compatible) throw new Error('Incompatible session protocol. Retry when this task finishes.');
        active.set(session.dir, runtime);
      } catch (cause) {
        throw new Error(`${session.workspace} · ${session.sessionId}: ${cause}`);
      }
    }
    return active;
  }
  const before = scan();
  const checked = new Set<string>();
  let entry: string | undefined;
  if (before.size) {
    const core = await hc.coreIdentity();
    for (const [dir, runtime] of before) {
      if (core.id !== runtime.coreId) throw new Error(`${dir}: reconnect to the original Core and retry.`);
      const build = runtime.execution!;
      const identity = [build.installation, build.digest, build.version].join('/');
      if (!checked.has(identity)) {
        entry = resolveBuild(installation, build);
        checked.add(identity);
      }
    }
  }
  return () => {
    const after = scan();
    for (const [dir, runtime] of after) {
      const prior = before.get(dir);
      if (!prior || runtime.coreId !== prior.coreId || !sameExecution(runtime.execution, prior.execution)) {
        throw new Error(`${dir}: session changed. Retry the update.`);
      }
    }
    return { active: after.size, entry };
  };
}
