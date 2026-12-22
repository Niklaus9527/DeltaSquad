import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pendingApproval } from '../control/approvals.js';
import { hasPendingVerification } from '../control/verification.js';
import { createHost } from '../adapters/host/index.js';
import { pinBuild, resolveBuild, withInstallationLock, type Installation } from '../installation.js';
import { pending } from '../scope.js';
import { isSingleLineText, isUuid } from '../shared/validation.js';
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
    const identified = isSingleLineText(record.address) && (record.legacy ? isSingleLineText(record.proof) : isUuid(record.instance));
    const result = identified && await inspectProvider(session, hc, runtime, key, record);
    if (!result || result.kind === 'identity_mismatch') throw new Error('Cannot verify ' + key + '. Inspect dsq status --details.');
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

// Probe the original Core before taking the installation lock. A stopped
// unpinned session may still have provider records from before build pinning.
export async function checkUpdate(installation: Installation, compatible: boolean, hc: AgentHost = createHost()) {
  const unpinned = 'Unpinned session. Finish this task in the original installation first.';
  const sessionError = (s: Session, cause: unknown) =>
    new Error(`${s.workspace} · ${s.sessionId}: ${cause instanceof Error ? cause.message : cause}`, { cause });
  function scan() {
    const sessions = listStoredSessions(undefined, process.env, { all: true, strict: 'update' });
    const candidates = new Map<string, { session: Session; runtime: Runtime }>();
    for (const session of sessions) {
      try {
        const runtime = inspectRuntime(session);
        if (!runtime) continue;
        const hasRoles = Object.keys(runtime.providers).length > 0;
        if (runtime.execution) {
          if (!hasRoles && !hasWork(session, runtime)) continue;
          if (!compatible) throw new Error('Incompatible session protocol. Retry when this task finishes.');
        } else {
          if (hasWork(session, runtime)) throw new Error(unpinned);
          if (!hasRoles) continue;
        }
        candidates.set(session.dir, { session, runtime });
      } catch (cause) {
        throw sessionError(session, cause);
      }
    }
    return candidates;
  }
  const before = scan();
  const checked = new Set<string>();
  let entry: string | undefined;
  if (before.size) {
    const core = await hc.coreIdentity();
    let probed = false;
    for (const [dir, { session, runtime }] of before) {
      if (core.id !== runtime.coreId) throw new Error(`${dir}: reconnect to the original Core and retry.`);
      const build = runtime.execution;
      if (!build) {
        try {
          if (!await canSwitch(session, runtime, hc)) throw new Error(unpinned);
          probed = true;
        } catch (cause) {
          throw sessionError(session, cause);
        }
        continue;
      }
      const identity = [build.installation, build.digest, build.version].join('/');
      if (!checked.has(identity)) {
        entry = resolveBuild(installation, build);
        checked.add(identity);
      }
    }
    // A replacement Core can return an empty list for the original role.
    if (probed && !isDeepStrictEqual(core, await hc.coreIdentity())) {
      throw new Error('Core changed during the session check. Reconnect to the original Core and retry.');
    }
  }
  return () => {
    let active = 0;
    for (const [dir, { runtime }] of scan()) {
      const prior = before.get(dir)?.runtime;
      // A verified build can make progress. An unpinned record is safe to
      // ignore only while it still matches the snapshot proven idle above.
      if (!prior || runtime.coreId !== prior.coreId || !sameExecution(runtime.execution, prior.execution)
        || (!runtime.execution && !isDeepStrictEqual(runtime, prior))) {
        throw new Error(`${dir}: session changed. Retry the update.`);
      }
      if (runtime.execution) active++;
    }
    return { active, entry };
  };
}
