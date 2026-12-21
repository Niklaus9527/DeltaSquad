import { needsFolderTrust } from '../adapters/host/index.js';
import type { WorkerSignal } from '../core/progress.js';
import type { Terminal } from '../core/ports/host.js';
import { readRuntime } from './binding.js';
import { inspectProvider, providerKey } from './runtime.js';
import type { AgentHost, Assignment, DispatchResult, Runtime, Session } from './types.js';

export function workerHint(terminal: Terminal): Pick<DispatchResult, 'cliBlocked' | 'cliError' | 'folderTrust'> | undefined {
  if (terminal.status === 'error') return { cliError: true };
  if (needsFolderTrust(terminal)) return { cliBlocked: true, folderTrust: true };
  if (terminal.status === 'blocked') return { cliBlocked: true };
}

// Keep live facts out of runtime.json. Never interpret the contents of a
// terminal or forward its command, environment or native prompt.
export async function observeRoles(session: Session, hc: AgentHost, runtime: Runtime, workersOnly = false) {
  try {
    if ((await hc.coreIdentity()).id !== runtime.coreId) return { runtime, roles: [], mismatch: true };
  } catch (error) { return { runtime, roles: [], error }; }
  const entries = Object.entries(runtime.providers)
    .filter(([key, role]) => !workersOnly || (key !== 'advisor/1' && role.phase === 'running'));
  const roles = await Promise.all(entries.map(async ([key, provider]) => {
    try {
      const result = await inspectProvider(session, hc, runtime, key, provider);
      if (result.kind !== 'match') return { key, issue: result.kind };
      const { live, terminal } = result;
      const hint = live ? workerHint(terminal) : undefined;
      return { key, live, state: terminal.state, status: terminal.status, folderTrust: !!hint?.folderTrust, hint };
    } catch (error) { return { key, issue: 'unavailable' as const, error }; }
  }));
  // A slow probe may have outlived a provider. Discard its prompt even
  // from the informational list displayed alongside the next step.
  const latest = roles.length ? readRuntime(session) : runtime;
  return { runtime, roles: roles.map(role => {
    const before = runtime.providers[role.key], after = latest?.providers?.[role.key];
    return latest?.coreId === runtime.coreId && before.instance === after?.instance && before.address === after?.address
      ? role : { key: role.key, issue: 'identity_mismatch' as const };
  }) };
}

export type Observations = Awaited<ReturnType<typeof observeRoles>>;

// The session can advance during an asynchronous probe. Never attribute a
// prior observation to a new task, even if the terminal address was reused.
export function workerSignal(task: Assignment, current: Runtime, observed?: Observations): WorkerSignal | undefined {
  if (task.state === 'preparing') return;
  const key = providerKey(task.role, task.slot);
  const original = task.provider, assigned = current.providers?.[key];
  if (original?.instance && (assigned?.instance !== original.instance || assigned.address !== original.address)) return 'unverified';
  if (!observed) return;
  const { runtime, roles } = observed;
  const role = roles.find(item => item.key === key);
  if (runtime.coreId !== current.coreId || !original?.instance || !role || role.issue ||
    [runtime.assignments?.[task.id]?.provider, runtime.providers[key]].some(provider =>
      provider?.instance !== original.instance || provider.address !== original.address)) return 'unverified';
  if (!role.live) return 'finished';
  if (role.folderTrust) return 'trust';
  if (role.hint?.cliError) return 'error';
  if (role.hint?.cliBlocked) return 'blocked';
  if (role.status && ['working', 'idle', 'done'].includes(role.status)) return 'responsive';
}
