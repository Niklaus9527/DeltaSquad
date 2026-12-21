import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withStateLock } from '../shared/files.js';
import type { RoleId } from '../core/ports/agent.js';
import { ROLE_DEFS, stateRoot, validateConfig, ws6 } from '../config.js';
import type { Frontend, ViewRecord, ViewerTarget } from '../core/ports/host.js';
import { createHost, hostViews } from '../adapters/host/index.js';
import { sha256 } from '../shared/hash.js';
import { isUuid, isWorkspaceHash } from '../shared/validation.js';
import { appendEvent, loadSession, validateSessionId } from './store.js';
import { releaseIfIdle } from './continuity.js';
import { advisorInput, assertBinding, readRuntime, sameExecution, withinSession } from './binding.js';
import { listRuntime, providerKey, processExists, runtimePath, updateRuntime, verifyProvider, writerActive } from './runtime.js';
import type { Session, Runtime, StoredView, AgentHost, AttachOptions, ProviderRecord } from './types.js';

function claimWriter(runtime: Runtime, id: string, pending = false): boolean {
  const current = runtime.writer;
  const sameProcess = current?.pid === process.pid && current.generation === performance.timeOrigin;
  if (current) {
    if (current.revoked && writerActive(current)) return false;
    if (current.id === id && sameProcess) return true;
    const childHandoff = current.id === id && current.pending;
    if (!childHandoff && writerActive(current)) return false;
  }
  runtime.writer = { id, pid: process.pid, generation: performance.timeOrigin, createdAt: Date.now(), pending };
  return true;
}
export async function claimSessionWriter(session: Session, hc: AgentHost = createHost(), id: string = randomUUID(), takeover = false): Promise<{ id: string; observe: boolean }> {
  if (takeover) {
    await updateRuntime(session, hc, async runtime => {
      if (runtime.writer && (runtime.writer.id !== id || runtime.writer.pid !== process.pid
        || runtime.writer.generation !== performance.timeOrigin)) runtime.writer.revoked = true;
    });
    const deadline = Date.now() + 15000;
    for (;;) {
      const acquired = await updateRuntime(session, hc, async runtime => {
        if (runtime.writer && !processExists(runtime.writer.pid)) delete runtime.writer;
        return claimWriter(runtime, id);
      });
      if (acquired) return { id, observe: false };
      if (Date.now() > deadline) throw new Error('Previous writer has not detached; write transfer remains blocked');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  return updateRuntime(session, hc, async runtime => ({ id, observe: !claimWriter(runtime, id) }));
}
export function isSessionWriter(sessionDir: string, id: string, expected?: Runtime): boolean {
  const runtime = JSON.parse(readFileSync(path.join(sessionDir, 'runtime.json'), 'utf8')) as Runtime;
  const prior = expected?.providers['advisor/1'];
  // The stop barrier serializes dispatch. Only the Advisor's own transition
  // (or a change of execution, identity or lease) ends an existing writer.
  if (expected && (!sameExecution(expected.execution, runtime.execution) || !prior || !sameProvider(runtime, 'advisor/1', prior, expected.core)
    || prior.proof !== runtime.providers['advisor/1'].proof)) return false;
  return runtime.writer?.id === id && runtime.writer.pid === process.pid
    && runtime.writer.generation === performance.timeOrigin && !runtime.writer.revoked;
}
export async function releaseSessionWriter(session: Session, id: string, hc: AgentHost = createHost()): Promise<void> {
  const tab = await updateRuntime(session, hc, async runtime => {
    if (runtime.writer?.id === id && runtime.writer.pid === process.pid && runtime.writer.generation === performance.timeOrigin) {
      delete runtime.writer;
      releaseIfIdle(session, runtime);
    }
    const binding = runtime.views[id];
    if (binding?.view?.processId !== process.pid) return;
    binding.closed = true;
    if (binding.view.context.kind === 'gui' && binding.view.managed && binding.target.label) {
      return { view: binding.view, label: binding.target.label };
    }
  });
  // Releasing input must never wait on GUI cleanup. Only relabel our
  // unchanged tab while this viewer is still the foreground process.
  if (tab) await hostViews.renameView(tab.view, `Detached · ${tab.view.terminal}`, hc.env, tab.label).catch(() => {});
}
export function frontendIdentity(frontend: Frontend): string {
  return sha256(JSON.stringify([frontend.kind, frontend.endpoint, frontend.session || '']));
}
const displayText = (text: string) => text.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
  character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
export function roleDisplayLabel(session: Session, role: RoleId, slot: number, project = path.basename(session.workspace) || path.parse(session.workspace).root): string {
  providerKey(role, slot);
  return `${ROLE_DEFS[role].label}${role === 'advisor' ? '' : ` ${slot}`} · ${displayText(session.sessionId)} @ ${displayText(project)}`;
}
function projectLabels(projects: string[]): Map<string, string> {
  const unique = [...new Set(projects)];
  const parts = new Map(unique.map(project => [project, project.split(path.sep).filter(Boolean)]));
  const labels = new Map<string, string>();
  for (const project of unique) {
    const segments = parts.get(project)!;
    let length = 1;
    let label = displayText(segments.slice(-length).join('/') || path.parse(project).root);
    while (unique.some(other => other !== project && displayText(parts.get(other)!.slice(-length).join('/') || path.parse(other).root) === label)
      && length < segments.length) {
      length++;
      label = displayText(segments.slice(-length).join('/'));
    }
    if (unique.some(other => other !== project && displayText(parts.get(other)!.slice(-length).join('/') || path.parse(other).root) === label)) {
      label += `~${sha256(project).slice(0, 12)}`;
    }
    labels.set(project, label);
  }
  return labels;
}
function knownSessions(session: Session): Session[] {
  const root = path.dirname(path.dirname(session.dir));
  const sessions: Session[] = [];
  for (const bucket of readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && isWorkspaceHash(entry.name))) {
    for (const entry of readdirSync(path.join(root, bucket.name), { withFileTypes: true }).filter(entry => entry.isDirectory())) {
      const directory = path.join(root, bucket.name, entry.name);
      if (!existsSync(path.join(directory, 'session.json')) || !existsSync(path.join(directory, 'runtime.json'))) continue;
      try {
        const metadata = JSON.parse(readFileSync(path.join(directory, 'session.json'), 'utf8')) as Session;
        validateConfig({ version: metadata.version, roles: metadata.roles });
        if (metadata.ws6 !== bucket.name || metadata.sessionId !== entry.name || ws6(metadata.workspace) !== bucket.name) continue;
        sessions.push({ ...metadata, dir: directory });
      } catch { continue; }
    }
  }
  return sessions;
}
function sameProvider(runtime: Runtime, key: string, expected: ProviderRecord, core: string): boolean {
  const provider = runtime.providers[key];
  return runtime.core === core && provider?.phase === 'running'
    && provider.instance === expected.instance && provider.address === expected.address;
}
export function currentView(runtime: Runtime, id: string, expected: StoredView): StoredView | undefined {
  const stored = runtime.views[id];
  if (stored?.target.marker !== expected.target.marker || stored?.view?.marker !== expected.view?.marker) return;
  if (!stored || !sameProvider(runtime, providerKey(stored.role, stored.slot), expected.provider, expected.target.core)) return;
  return stored;
}
const guiWarning = 'Provider activity is unknown. GUI shows the connection status of the DSQ view.';

// Only status probes the physical panes. A project listing needs just the
// input lease, and must stay usable when the original frontend is unavailable.
export async function advisorConnection(runtime: Runtime, env = process.env) {
  const views: string[] = [];
  const input = advisorInput(runtime.writer);
  let confirmed = false;
  for (const [id, stored] of Object.entries(runtime.views)) {
    if (stored.role !== 'advisor' || stored.closed || !stored.view || !currentView(runtime, id, stored)) continue;
    const { context, terminal } = stored.view;
    const label = context.kind.toUpperCase() + ' ' + terminal;
    try {
      if (await hostViews.getView(stored.view, env)) {
        const owns = runtime.writer?.id === id && stored.view.processId === runtime.writer.pid;
        if (owns) confirmed = true;
        views.push(label + (owns ? '' : ' (observer)'));
      }
    } catch { views.push(label + ' (unverified)'); }
  }
  if (input === 'writable' && runtime.writer && !runtime.views[runtime.writer.id]) {
    views.push('terminal');
    confirmed = true;
  }
  return { input: input === 'writable' && !confirmed ? 'unverified' : input, views };
}

// The caller serializes UI operations with the frontend lock. Each probe uses
// a snapshot. Only its matching provider and binding may receive the result.
export async function refreshFrontendNames(session: Session, hc: AgentHost, frontend: Frontend, env = process.env, keepRunning: () => boolean = () => true): Promise<void> {
  const identity = frontendIdentity(frontend);
  const own = readRuntime(session)?.execution;
  assertBinding(session.dir, own);
  const active: { session: Session; runtime: Runtime; id: string; view: StoredView }[] = [];
  const updateViews = (other: Session, snapshot: Runtime, change: (state: Runtime) => Promise<void>) =>
    withinSession({ dir: other.dir, execution: snapshot.execution }, () => updateRuntime(other, hc, change));
  for (const other of knownSessions(session)) {
    if (!keepRunning()) return;
    try {
      const runtime = readRuntime(other);
      if (!runtime || runtime.execution?.digest !== own?.digest || runtime.execution?.installation !== own?.installation) continue;
      const results = new Map<string, { open?: boolean; error?: string }>();
      for (const [id, stored] of Object.entries(runtime.views)) {
        if (!stored.view || stored.closed || frontendIdentity(stored.frontend) !== identity) continue;
        if (!currentView(runtime, id, stored)) continue;
        try { results.set(id, { open: await hostViews.getView(stored.view, env) }); }
        catch (error) { results.set(id, { error: String(error) }); }
      }
      if (!results.size) continue;
      await updateViews(other, runtime, async state => {
        for (const [id, result] of results) {
          const stored = currentView(state, id, runtime.views[id]);
          if (!stored || stored.closed) continue;
          if (result.error) { stored.error = result.error; continue; }
          stored.closed = !result.open;
          if (result.open) active.push({ session: other, runtime: state, id, view: stored });
        }
      });
    } catch { /* A stale or foreign session does not block this frontend. */ }
  }
  const labels = projectLabels(active.map(item => item.session.workspace));
  for (const { session: other, runtime, id, view } of active) {
    if (!keepRunning()) return;
    const label = roleDisplayLabel(other, view.role, view.slot, labels.get(other.workspace));
    if (view.target.label === label) continue;
    let failure: string | undefined;
    let warning: string | undefined;
    try {
      const terminal = await verifyProvider(other, hc, runtime, providerKey(view.role, view.slot), view.provider);
      await hostViews.renameView(view.view!, label, env);
      if (frontend.kind === 'gui' && !terminal.status) warning = guiWarning;
    } catch (error) { failure = String(error); }
    await updateViews(other, runtime, async state => {
      const stored = currentView(state, id, view);
      if (!stored || stored.closed || !keepRunning()) return;
      if (!failure) stored.target.label = label;
      stored.error = failure;
      stored.warning = warning;
    });
  }
}
/** @deprecated Frontend names are reconciled by lifecycle events. */
export async function watchSessionViews(_sessionDir: string, _id: string, _env = process.env): Promise<() => Promise<void>> { return async () => {}; }

async function syncRoleView(session: Session, hc: AgentHost, runtime: Runtime, key: string,
  frontend: Frontend, options: AttachOptions) {
  const identity = frontendIdentity(frontend);
  const provider = runtime.providers[key];
  const [role, rawSlot] = key.split('/') as [RoleId, string];
  const slot = Number(rawSlot);
  const previous = Object.entries(runtime.views).find(([, stored]) =>
    frontendIdentity(stored.frontend) === identity && providerKey(stored.role, stored.slot) === key);
  const same = previous && currentView(runtime, previous[0], previous[1]);
  const forceWriter = role === 'advisor' &&
    (options.write || (same?.target.observe && same.view?.managed && !writerActive(runtime.writer)));
  await verifyProvider(session, hc, runtime, key, provider);
  if (previous?.[1].view && !same?.closed) {
    const open = await hostViews.getView(previous[1].view, options.env);
    if (same && !forceWriter && open) return 'reused';
    // Keep the old binding until its owned pane has actually been released.
    if (open) await hostViews.closeView(previous[1].view, options.env);
  }
  const id = randomUUID();
  const marker = `dsq-${id}`;
  const useCaller = role === 'advisor' && frontend.kind === 'tui' && (!same || options.write);
  const label = roleDisplayLabel(session, role, slot);
  const binding = await updateRuntime(session, hc, async state => {
    if (!sameProvider(state, key, provider, runtime.core)) return;
    if (previous) {
      if (state.views[previous[0]]?.target.marker !== previous[1].target.marker) return;
      delete state.views[previous[0]];
      const writer = state.writer;
      if (writer?.id === previous[0] && writer.pid === process.pid && writer.generation === performance.timeOrigin
        && !writer.revoked) delete state.writer;
    }
    const observe = role !== 'advisor' || !claimWriter(state, id, !useCaller);
    const stored: StoredView = { role, slot, provider: { ...provider }, frontend,
      target: { address: provider.address, instance: provider.instance, core: state.core, observe, marker, label } };
    state.views[id] = stored;
    return stored;
  });
  if (!binding) return;

  // A viewer can start and claim input immediately. Publish the physical pane
  // only after the external launch and a second provider identity check.
  let view: ViewRecord | undefined;
  let published = false;
  let failure: string | undefined;
  let warning: string | undefined;
  try {
    try {
      view = await hostViews.createView(frontend, { label, argv: options.viewerArgv(session.dir, id), marker, useCaller }, options.env);
      const terminal = await verifyProvider(session, hc, runtime, key, provider);
      if (frontend.kind === 'gui' && !terminal.status) warning = guiWarning;
    } catch (error) { failure = String(error); }
    published = await updateRuntime(session, hc, async state => {
      const stored = state.views[id];
      if (!stored || stored.target.marker !== marker) return false;
      if (!view || failure || stored.closed || !currentView(state, id, binding)) {
        stored.closed = true;
        stored.error = failure || 'View target changed during creation';
        if (state.writer?.id === id) {
          if (state.writer.pid === process.pid || !processExists(state.writer.pid)) delete state.writer;
          else state.writer.revoked = true;
        }
        return false;
      }
      stored.view = view;
      stored.closed = false;
      stored.warning = warning;
      return true;
    });
  } finally {
    if (!published && view) await hostViews.closeView(view, options.env);
  }
  if (failure) appendEvent(session, role === 'advisor' ? 'view_failed' : 'view_warning', { role, slot, frontend: frontend.kind, message: failure });
  else if (published && warning) appendEvent(session, 'view_warning', { role, slot, frontend: frontend.kind, message: warning });
}

function frontendLock(session: Session, identity: string) {
  return path.join(path.dirname(path.dirname(session.dir)), `.frontend-${identity.slice(0, 12)}.lock`);
}
export async function syncSessionViews(session: Session, options: AttachOptions,
  hc: AgentHost = createHost(options.env), onlyFrontend?: string): Promise<void> {
  const runtime = await listRuntime(session, hc);
  if (!runtime) return;
  for (const frontend of runtime.frontends) {
    const identity = frontendIdentity(frontend);
    if (onlyFrontend && onlyFrontend !== identity) continue;
    await withStateLock(frontendLock(session, identity), async () => {
      const state = await listRuntime(session, hc);
      if (!state) return;
      const current = state.frontends.find(item => frontendIdentity(item) === identity);
      if (!current) return;
      const active = new Set(['advisor/1', ...Object.values(state.assignments)
        .filter(a => a.provider && a.state !== 'preparing' && a.state !== 'interrupted').map(a => providerKey(a.role, a.slot))]);
      for (const [key, provider] of Object.entries(state.providers)) {
        if (provider.phase !== 'running' || !active.has(key) || (options.reopenRole && key !== options.reopenRole)) continue;
        try {
          const result = await syncRoleView(session, hc, state, key, current, options);
          // A warm dispatch to an unchanged pane cannot add a project or
          // cause a name collision. Avoid probing every other workspace.
          if (options.reopenRole && result === 'reused') return;
        }
        catch (error) {
          if (key === 'advisor/1') throw error;
          const [role, slot] = key.split('/');
          appendEvent(session, 'view_warning', { role, slot: Number(slot), frontend: current.kind, message: String(error) });
        }
      }
      await refreshFrontendNames(session, hc, current, options.env);
    });
  }
}
async function verifyAdvisor(session: Session, hc: AgentHost, frontend?: Frontend, options?: AttachOptions) {
  if (!existsSync(runtimePath(session))) throw new Error('This session has no managed Advisor; run dsq start after ending the old Advisor');
  const snapshot = await listRuntime(session, hc);
  const advisor = snapshot?.providers['advisor/1'];
  if (!snapshot || advisor?.phase !== 'running') throw new Error('Session has no managed Advisor');
  await verifyProvider(session, hc, snapshot, 'advisor/1', advisor);
  const id = frontend && frontendIdentity(frontend);
  const previous = snapshot.frontends.find(item => frontendIdentity(item) === id);
  const moved = !!previous && previous.container !== frontend?.container;
  if (moved && frontend) {
    if (writerActive(snapshot.writer) || !await hostViews.canMoveFrontend(frontend, previous.container, options?.env)) {
      throw new Error('This session is already bound to another workspace in this frontend');
    }
    for (const [key, provider] of Object.entries(snapshot.providers)) {
      if (provider.phase !== 'running') throw new Error('Provider transition in progress. Retry frontend recovery.');
      if (key !== 'advisor/1') await verifyProvider(session, hc, snapshot, key, provider);
    }
  }
  return updateRuntime(session, hc, async runtime => {
    if (!sameProvider(runtime, 'advisor/1', advisor, snapshot.core)) throw new Error('Advisor changed during attach');
    if (frontend) {
      const current = runtime.frontends.find(item => frontendIdentity(item) === id);
      if (current?.container !== previous?.container) throw new Error('Frontend workspace changed during attach');
      if (moved) {
        if (writerActive(runtime.writer) || JSON.stringify(runtime.providers) !== JSON.stringify(snapshot.providers)) {
          throw new Error(`Writer or provider changed during ${frontend.kind.toUpperCase()} recovery`);
        }
        // The old space no longer exists. Retire only its bindings, never close panes.
        delete runtime.writer;
        for (const [key, view] of Object.entries(runtime.views)) {
          if (frontendIdentity(view.frontend) === id) delete runtime.views[key];
        }
      }
      if (!current) runtime.frontends.push(frontend);
      else if (moved || options?.write) Object.assign(current, frontend);
    }
    return { address: advisor.address, moved };
  });
}
export async function verifiedAdvisorAddress(session: Session, hc: AgentHost): Promise<string> {
  return (await verifyAdvisor(session, hc)).address;
}
export async function attachSession(session: Session, options: AttachOptions, hc: AgentHost = createHost(options.env)): Promise<{ frontend: Frontend; target?: ViewerTarget } | undefined> {
  const frontend = await hostViews.detectFrontend(options.env);
  if (!frontend) {
    await verifyAdvisor(session, hc);
    return;
  }
  const identity = frontendIdentity(frontend);
  const { moved } = await withStateLock(frontendLock(session, identity),
    () => verifyAdvisor(session, hc, frontend, options));
  const write = options.write && !moved;
  if (write) {
    const runtime = (await listRuntime(session, hc))!;
    const binding = Object.entries(runtime.views).find(([, stored]) => stored.role === 'advisor' && frontendIdentity(stored.frontend) === identity);
    if (binding) await claimSessionWriter(session, hc, binding[0], true);
    else {
      await updateRuntime(session, hc, async current => {
        if (current.writer) current.writer.revoked = true;
      });
      const deadline = Date.now() + 15000;
      while ((await listRuntime(session, hc))?.writer) {
        await updateRuntime(session, hc, async current => { if (current.writer && !processExists(current.writer.pid)) delete current.writer; });
        if (Date.now() > deadline) throw new Error('Previous writer has not detached; write transfer remains blocked');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }
  // Only the requesting frontend may reopen a view or claim a free writer.
  await syncSessionViews(session, { ...options, write }, hc, identity);
  const runtime = (await listRuntime(session, hc))!;
  const caller = Object.values(runtime.views).find(stored => stored.role === 'advisor' && !stored.closed && stored.view && !stored.view.managed
    && sameProvider(runtime, 'advisor/1', stored.provider, stored.target.core)
    && stored.frontend.caller === frontend.caller && frontendIdentity(stored.frontend) === identity);
  return { frontend, target: caller?.target };
}
export async function readViewerTarget(sessionDir: string, id: string, env = process.env): Promise<ViewerTarget & { frontend: Frontend }> {
  if (!isUuid(id)) throw new Error('Invalid view binding');
  const session = JSON.parse(readFileSync(path.join(sessionDir, 'session.json'), 'utf8')) as Session;
  const expected = path.join(stateRoot(env), ws6(session.workspace), validateSessionId(session.sessionId));
  if (realpathSync(expected) !== realpathSync(sessionDir)) throw new Error('View session is outside its canonical state directory');
  const loaded = loadSession(session.workspace, session.sessionId, env);
  return updateRuntime(loaded, createHost(env), async current => {
    const binding = current.views[id];
    if (!binding || binding.closed || !currentView(current, id, binding)
      || binding.provider.address !== binding.target.address || binding.provider.instance !== binding.target.instance) {
      throw new Error('View target is stale or belongs to another execution instance');
    }
    const observe = binding.role !== 'advisor' || binding.target.observe !== false || !claimWriter(current, id);
    return { ...binding.target, observe, frontend: binding.frontend };
  });
}
export async function releaseViewerTarget(sessionDir: string, id: string, env = process.env): Promise<void> {
  const session = JSON.parse(readFileSync(path.join(sessionDir, 'session.json'), 'utf8')) as Session;
  await releaseSessionWriter({ ...session, dir: sessionDir }, id, createHost(env));
}
