import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalWorkspace, withStateLock } from '../config.js';
import { isExecutionBuild } from '../installation.js';
import { sha256 } from '../shared/hash.js';
import { isUuid } from '../shared/validation.js';
import type { Execution, Runtime, Session } from './types.js';

export const runtimePath = (s: Pick<Session, 'dir'>) => path.join(s.dir, 'runtime.json');

// Inspection must never repair a stale launch, revoke a writer or persist changes.
export function readRuntime(s: Pick<Session, 'dir' | 'workspace'>): Runtime | undefined {
  const file = runtimePath(s);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Invalid session runtime file');
  const runtime: Runtime = JSON.parse(readFileSync(file, 'utf8'));
  if (runtime?.version !== 1 || runtime.project !== sha256(canonicalWorkspace(s.workspace))) throw new Error('Runtime workspace mismatch');
  const build = runtime.execution;
  if (build !== undefined && (!isExecutionBuild(build) || !isUuid(build.generation)
    || build.launching !== undefined && (!Number.isSafeInteger(build.launching) || build.launching < 1))) throw new Error('Invalid session execution binding');
  return runtime;
}

// One command can wait on human input or a provider and reload its session many
// times. Keep the original identity across those waits, including same-build restarts.
export type Binding = { dir: string; execution?: Execution };
const command = new AsyncLocalStorage<Binding>();
export function withinSession<T>(binding: Binding, action: () => T): T {
  return command.run(binding, action);
}
export function sameExecution(a?: Execution, b?: Execution) {
  return a?.generation === b?.generation && a?.digest === b?.digest
    && a?.version === b?.version && a?.installation === b?.installation;
}
export function assertBinding(dir: string, actual?: Execution) {
  const expected = command.getStore();
  if (!sameExecution(expected?.execution, actual) || (expected?.dir && expected.dir !== dir)) {
    throw new Error('Session execution changed. Check dsq status before retrying.');
  }
}

export function withSessionState<T>(s: Session, action: (runtime?: Runtime) => Promise<T>) {
  return withStateLock(path.join(s.dir, '.state.lock'), async () => {
    const runtime = readRuntime(s);
    assertBinding(s.dir, runtime?.execution);
    return action(runtime);
  });
}
