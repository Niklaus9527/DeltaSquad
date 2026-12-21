import { MenuInput, requireHuman, showContinuityPanel, workerInputMenu } from '../control/interaction.js';
import { getView, renameView, type HcClient } from '../hc.js';
import { readRuntime, sameExecution, withSessionState } from './binding.js';
import { persistRuntime, providerKey, updateRuntime, verifyProvider, workerInputActive } from './runtime.js';
import { currentView } from './views.js';
import { differentGrid, observeScreen } from './worker-screen.js';
import { appendEvent, isLive } from './store.js';
import type { Runtime, Session, StoredView } from './types.js';

// A worker can have observers in several frontends. Only the original pane
// may request input, and a new assignment must never inherit that input.
function workerTask(runtime: Runtime, view: StoredView) {
  return Object.values(runtime.assignments).find(task =>
    (task.state === 'intent' || task.state === 'dispatch_unknown')
    && task.role === view.role && task.slot === view.slot
    && task.provider?.instance === view.provider.instance && task.provider.address === view.provider.address);
}

export function hasWorkerView(runtime: Runtime, instance: string) {
  return Object.entries(runtime.views).some(([id, view]) => view.provider.instance === instance && view.role !== 'advisor'
    && view.view?.managed && !view.closed && currentView(runtime, id, view) && workerTask(runtime, view));
}

// Herdr needs a connected GUI row even when a provider gives no activity.
// Show the distinction on the owned tab without interpreting terminal text.
export function workerTabHint(session: Session, id: string) {
  let applied: { base: string; name: string } | undefined;
  let pending: Promise<void> | undefined;
  let retryAt = 0;
  let closed = false;
  async function refresh(status: string) {
    const waiting = status === 'blocked' || status === 'unknown';
    if (!waiting && !applied) return;
    const state = readRuntime(session);
    const stored = state?.views[id];
    const label = stored?.target.label;
    if (!state || !stored?.view || stored.frontend.kind !== 'gui' || !label || stored.closed || stored.role === 'advisor'
      || stored.view.processId !== process.pid || !currentView(state, id, stored)) return;
    const owner = state.workerInputs?.[stored.provider.instance];
    const hint = status === 'blocked' ? 'Blocked' : 'Activity unknown';
    const key = owner?.view === id ? 'Ctrl+\\ observe' : 'Ctrl+\\ input';
    // Narrow tabs truncate the project suffix. Keep the role and shortcut together.
    const next = waiting && workerTask(state, stored) ? label.replace(' · ', ` · ${key} · ${hint} · `) : label;
    // A project name refresh also resets the tab to its new base label.
    if (applied?.base !== label) applied = undefined;
    const previous = applied?.name ?? label;
    if (next === previous) return;
    try {
      await renameView(stored.view, next, process.env, previous);
      applied = next === label ? undefined : { base: label, name: next };
      retryAt = 0;
    } catch {
      const warn = !retryAt;
      retryAt = Date.now() + 5000;
      if (warn) appendEvent(session, 'view_warning', { role: stored.role, slot: stored.slot, message: 'Unable to update worker tab hint.' });
    }
  }
  return {
    // A slow GUI must not delay the provider identity heartbeat.
    update(status: string) {
      if (closed || pending || Date.now() < retryAt) return;
      pending = refresh(status).catch(() => {}).finally(() => { pending = undefined; });
    },
    async close() {
      closed = true;
      await pending;
      if (applied) await refresh('idle').catch(() => {});
    },
  };
}

export async function observeWorker(session: Session, id: string, original: Runtime, hc: HcClient,
  signal: AbortSignal, observe: (signal: AbortSignal) => Promise<number>) {
  try { requireHuman(); } catch { return observe(signal); }
  if (process.platform === 'win32') return observe(signal);
  const input = new MenuInput();
  const target = original.views[id];
  const key = providerKey(target.role, target.slot);
  const { instance } = target.provider;
  const watch = async () => {
    const verify = () => verifyProvider(session, hc, original, key, target.provider, true);
    const provider = await verify();
    if (!isLive(provider)) return 'closed';
    const mismatch = () => differentGrid(provider, process.stdout.columns, process.stdout.rows);
    if (!mismatch()) {
      const resize = new AbortController();
      const resized = () => { if (mismatch()) resize.abort(); };
      process.stdout.on('resize', resized);
      try {
        const code = await observe(AbortSignal.any([signal, resize.signal]));
        if (code || signal.aborted) return code;
        if (!resize.signal.aborted) return isLive(await verify()) ? 0 : 'closed';
      } finally { process.stdout.off('resize', resized); }
    }
    return observeScreen(input, signal, async stop => {
      const text = await hc.readScreen(provider.address, stop);
      // read has no identity fields. Discard the frame on address reuse.
      if (stop.aborted || !isLive(await verify())) return;
      return text;
    });
  };
  for (;;) {
    const code = await watch();
    if (code === 'closed') return 0;
    if (code || signal.aborted) return code;
    const snapshot = readRuntime(session);
    const view = snapshot?.views[id];
    if (!snapshot || !view?.view || view.view.processId !== process.pid || view.role === 'advisor'
      || view.provider.instance !== target.provider.instance || view.provider.address !== target.provider.address) return 0;
    const task = workerTask(snapshot, view);
    if (!task) return 0;

    const bound = (state?: Runtime) => {
      if (!state || !sameExecution(original.execution, state.execution)) return;
      const active = currentView(state, id, view);
      if (active && !active.closed && active.view?.processId === process.pid && active.target.observe
        && active.role === target.role && active.slot === target.slot && workerTask(state, active)?.id === task.id) return active;
    };
    const valid = () => !!bound(readRuntime(session));
    if (workerInputActive(snapshot, instance)) {
      const message = `${key} already has input in another view. Detach there before taking control.`;
      await showContinuityPanel(input, { summary: message, details: task.id, accept: 'Continue observing' }, signal, valid);
      continue;
    }
    const choice = await workerInputMenu(input, signal, key, task.id, valid);
    if (signal.aborted || (choice === 'cancel' && valid())) return 0;
    if (choice !== 'accept') continue;
    if (!await getView(view.view, hc.env)) return 0;
    await verifyProvider(session, hc, snapshot, key, target.provider);
    const acquired = await updateRuntime(session, hc, async state => {
      const current = bound(state);
      if (!current || workerInputActive(state, view.provider.instance)) return false;
      // A refresh can retire the pane before its input process closes.
      // Keep exclusion independent of the frontend's current pane list.
      (state.workerInputs ??= {})[instance] = { view: id, assignment: task.id, pid: process.pid };
      return true;
    });
    if (!acquired) continue;
    const owns = (state?: Runtime) => {
      const owner = state?.workerInputs?.[instance];
      return owner?.view === id && owner.pid === process.pid && owner.assignment === task.id;
    };
    const client = new AbortController();
    const timer = setInterval(() => {
      try {
        const state = readRuntime(session);
        if (!owns(state) || !bound(state)) client.abort();
      }
      catch { client.abort(); }
    }, 250);
    try {
      const result = await hc.attach(view.provider.address, false, AbortSignal.any([signal, client.signal]));
      if (result || signal.aborted) return result;
    } finally {
      clearInterval(timer);
      await withSessionState(session, async state => {
        if (state?.workerInputs && owns(state)) {
          delete state.workerInputs[instance];
          persistRuntime(session, state);
        }
      });
    }
  }
}
