import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../shared/files.js';
import { roleIds, workerRoleIds, type RoleConfig, type RoleId } from '../core/ports/agent.js';
import { canonicalWorkspace, hasPreviousRoles, readGlobalConfig, stateRoot, validateConfig, ws6 } from '../config.js';
import { adapters, getAdapter, validateRoleConfig } from '../adapters/agent/index.js';
import { planTemplate, sessionDocumentTemplates } from '../control/approvals.js';
import { modelFingerprint, sha256 } from '../shared/hash.js';
import { isSlotText, isWorkspaceHash } from '../shared/validation.js';
import { advisorInput, readRuntime, withSessionState } from './binding.js';
import type { Terminal } from '../core/ports/host.js';
import type { Session, SessionRoles, RoleOverrides, AgentHost } from './types.js';

export const isLive = (terminal: Terminal) => !['finished', 'exited', 'done', 'dead', 'lost'].includes(terminal.state);
export function validateSessionId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) throw new Error('Invalid session ID: use 1–64 letters, numbers, dots, underscores or hyphens');
  return id;
}
export function effectiveRoles(global: Record<RoleId, RoleConfig>, saved?: Record<RoleId, RoleConfig>, overrides: RoleOverrides = {}, env = process.env): SessionRoles {
  const result = {} as SessionRoles;
  for (const role of roleIds) {
    const base = saved?.[role] ?? global[role];
    const override = overrides[role] ?? {};
    if (override.cli !== undefined && override.cli !== base.cli && override.model === undefined) {
      throw new Error(`Changing ${role} CLI requires --model or --${role}-model; use "" for its default`);
    }
    const config = { cli: override.cli ?? base.cli, model: override.model ?? base.model };
    validateConfig({ version: 1, roles: { ...global, [role]: config } });
    validateRoleConfig(config, env);
    result[role] = { ...config, isolation: getAdapter(config.cli, env).isolation };
  }
  return result;
}
// A bucket is trustworthy only after checking every readable workspace claim,
// even the ones whose session ID or role configuration is otherwise invalid.
function readBucket(root: string, workspace?: string, strict: boolean | 'update' = false) {
  const records = new Map<string, Session>();
  // Check components below the configured state root, which may itself be an alias.
  const bucket = lstatSync(root, { throwIfNoEntry: false });
  if (!bucket) return records;
  if (!bucket.isDirectory()) throw new Error('Invalid session bucket directory');
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      if (strict && entry.isSymbolicLink()) throw new Error(`Redirected session: ${entry.name}`);
      continue;
    }
    if (strict === 'update' && !lstatSync(path.join(root, entry.name, 'runtime.json'), { throwIfNoEntry: false })) continue;
    const metadata = path.join(root, entry.name, 'session.json');
    let data: Session;
    try {
      if (!lstatSync(metadata, { throwIfNoEntry: false })?.isFile()) throw new Error('Missing regular session.json');
      data = JSON.parse(readFileSync(metadata, 'utf8'));
      if (typeof data?.workspace !== 'string') throw new Error('Missing workspace');
    } catch (cause) {
      if (strict) throw new Error(`Unreadable session metadata: ${entry.name}. Specify a session explicitly.`, { cause });
      continue;
    }
    const owner = canonicalWorkspace(data.workspace);
    workspace ??= owner;
    if (owner !== workspace) throw new Error(`Workspace hash collision with ${data.workspace}`);
    records.set(entry.name, data);
  }
  return records;
}
function previousSessionError(id: string) {
  return new Error(`Session ${id} uses the previous role schema. Open it with its original version or choose a new session name.`);
}
function sessionFrom(data: Session, id: string, root: string, env: NodeJS.ProcessEnv, mode: 'load' | 'route' | 'update' = 'load'): Session | undefined {
  const dir = path.join(root, validateSessionId(id));
  if (data.sessionId !== id || data.ws6 !== path.basename(root) || ws6(data.workspace) !== data.ws6 || !data.createdAt || !data.updatedAt) {
    throw new Error('Session metadata does not match the requested workspace and ID');
  }
  if (mode === 'update') return { ...data, dir };
  if (data.version === 1 && hasPreviousRoles(data.roles)) return;
  validateConfig({ version: data.version, roles: data.roles });
  if (mode === 'route') return { ...data, dir };
  return { ...data, roles: effectiveRoles(data.roles, undefined, {}, env), dir };
}
export function loadExistingSession(workspace: string, id: string, env = process.env, mode: 'load' | 'route' = 'load'): Session | undefined {
  const canonical = canonicalWorkspace(workspace);
  const root = path.join(stateRoot(env), ws6(canonical));
  const dir = path.join(root, validateSessionId(id));
  const data = readBucket(root, canonical).get(id);
  if (data) {
    const session = sessionFrom(data, id, root, env, mode);
    if (!session) throw previousSessionError(id);
    return session;
  }
  // A malformed, incomplete or redirected entry still occupies its name.
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`Unreadable session metadata: ${id}`);
}
export function loadSession(workspace: string, id: string, env = process.env, mode: 'load' | 'route' = 'load'): Session {
  const session = loadExistingSession(workspace, id, env, mode);
  if (!session) throw new Error(`No session named ${id} for this workspace`);
  return session;
}
// Re-open the session on every transition. Do not hold the lock over a
// terminal interaction, provider call or verification process.
export function withCurrentSession<T>(session: Session, action: (current: Session) => T) {
  return withSessionState(session, async () => action(loadSession(session.workspace, session.sessionId)));
}
export interface SessionSummary extends Session {
  activity: 'live' | 'stopped' | 'unknown';
  advisorInput?: ReturnType<typeof advisorInput>;
  live: boolean;
  liveRoles: string[];
}
// Managed dispatch uses session selections. An older plan can name different
// workers, and command-backed models must never travel in prompts or replies.
export function managedWorkers(session: Session) {
  for (const role of workerRoleIds) {
    const driver = adapters[session.roles[role].cli];
    if (!driver?.builtin || driver.commandModel) return;
  }
  return planTemplate(session).roles;
}

// Keep the original configuration for resume. A command-backed role stores
// its entire command in model, while other adapters use a displayable ID.
export function publicSessionSummary(summary: SessionSummary) {
  const { version, sessionId, workspace, ws6, createdAt, updatedAt, dir, activity, live, liveRoles } = summary;
  const entries = roleIds.map(name => {
    const { cli, model, isolation } = summary.roles[name];
    let visible = 'sha256-' + modelFingerprint(model);
    try { if (!getAdapter(cli).commandModel) visible = model; }
    catch { /* A retained adapter may no longer be installed in the current build. */ }
    return [name, { cli, model: visible, isolation }] as const;
  });
  return { version, sessionId, workspace, ws6, createdAt, updatedAt, dir, activity, live, liveRoles,
    advisorInput: summary.advisorInput, roles: Object.fromEntries(entries) };
}
const newestFirst = (a: Session, b: Session) => b.updatedAt.localeCompare(a.updatedAt) || b.sessionId.localeCompare(a.sessionId);
export function listStoredSessions(workspace = process.cwd(), env = process.env, options: { all?: boolean; strict?: 'latest' | 'batch' | 'update'; route?: boolean } = {}): Session[] {
  const root = stateRoot(env);
  if (!existsSync(root)) return [];
  const canonical = canonicalWorkspace(workspace);
  const buckets = options.all
    ? readdirSync(root, { withFileTypes: true }).filter(entry =>
      isWorkspaceHash(entry.name) && (entry.isDirectory() || options.strict === 'update' && entry.isSymbolicLink())).map(entry => entry.name)
    : [ws6(canonical)];
  const sessions: Session[] = [];
  let previous: Session | undefined;
  for (const bucket of buckets) {
    const directory = path.join(root, bucket);
    let records;
    // A history listing may skip broken records. Never silently select an older target for a mutation.
    try { records = readBucket(directory, options.all ? undefined : canonical, options.strict === 'update' ? 'update' : !!options.strict); }
    catch (error) {
      if (options.strict) throw error;
      continue;
    }
    for (const [id, data] of records) {
      try {
        if (typeof data.createdAt !== 'string' || typeof data.updatedAt !== 'string'
          || !Number.isFinite(Date.parse(data.createdAt)) || !Number.isFinite(Date.parse(data.updatedAt))) throw new Error('Invalid session timestamps');
        const mode = options.strict === 'update' ? 'update' : options.route ? 'route' : 'load';
        const session = sessionFrom(data, id, directory, env, mode);
        if (session) sessions.push(session);
        else if (!previous || newestFirst(data, previous) < 0) previous = data;
      } catch (cause) {
        if (options.strict) throw new Error(`Invalid session: ${id}. Specify a session explicitly.`, { cause });
      }
    }
  }
  sessions.sort(newestFirst);
  // A batch targets all supported sessions. An implicit target must be the actual latest session.
  if (options.strict === 'latest' && previous && (!sessions.length || newestFirst(previous, sessions[0]) <= 0)) {
    throw previousSessionError(previous.sessionId);
  }
  return sessions;
}
export async function listSessions(workspace = process.cwd(), env = process.env, hc?: Pick<AgentHost, 'listTerminals'> & Partial<Pick<AgentHost, 'coreIdentity'>>, options: { all?: boolean } = {}): Promise<SessionSummary[]> {
  const summaries = listStoredSessions(workspace, env, { ...options, route: true }).map<SessionSummary>(session => ({
    ...session, activity: 'unknown', live: false, liveRoles: [],
  }));
  if (hc && summaries.length) {
    try {
      const [rows, core] = await Promise.all([hc.listTerminals(options.all ? {} : { ds_ws: ws6(workspace) }), hc.coreIdentity?.()]);
      for (const summary of summaries) {
        let runtime;
        try { runtime = readRuntime(summary); } catch { continue; }
        if (runtime && core && runtime.coreId !== core.id) continue;
        summary.liveRoles = [...new Set(rows.filter(row => isLive(row) && row.labels.ds_ws === summary.ws6
          && row.labels.ds_session === summary.sessionId && roleIds.includes(row.labels.ds_role as RoleId)
          && isSlotText(row.labels.ds_slot)
          && (!row.labels.ds_project || row.labels.ds_project === sha256(canonicalWorkspace(summary.workspace))))
          .map(row => `${row.labels.ds_role}/${row.labels.ds_slot}`))].sort();
        summary.live = summary.liveRoles.length > 0;
        if (summary.liveRoles.includes('advisor/1')) {
          const advisor = runtime?.providers?.['advisor/1'];
          summary.advisorInput = advisor?.phase === 'running' && advisor.instance && rows.some(t => t.address === advisor.address
            && t.labels.ds_instance === advisor.instance && isLive(t)) ? advisorInput(runtime?.writer) : 'unknown';
        }
        if (summary.live) summary.activity = 'live';
        else if (runtime && !runtime.stopping && !Object.keys(runtime.providers ?? {}).length) summary.activity = 'stopped';
      }
    } catch { /* hc is optional for historical session discovery */ }
  }
  return summaries;
}
export function appendEvent(session: Session, type: string, detail: Record<string, unknown> = {}): void {
  appendFileSync(path.join(session.dir, 'events.jsonl'), JSON.stringify({ ...detail, ts: new Date().toISOString(), type, sessionId: session.sessionId }) + '\n', { mode: 0o600 });
}

// Once work is reserved, a missing timing record must never change its outcome.
export function recordDiagnostic(session: Session, type: string, detail: Record<string, unknown>) {
  try { appendEvent(session, type, detail); } catch { /* diagnostics are best effort */ }
}

export function initSession(workspace: string, id?: string, overrides: RoleOverrides = {}, env = process.env): Session {
  const canonical = canonicalWorkspace(workspace);
  if (!existsSync(canonical) || !statSync(canonical).isDirectory()) {
    throw new Error(`Workspace must be an existing directory: ${workspace}`);
  }
  const hash = ws6(canonical);
  const root = path.join(stateRoot(env), hash);
  if (id === undefined) readBucket(root, canonical);
  const previous = id === undefined ? undefined : loadExistingSession(canonical, id, env);
  const roles = effectiveRoles(readGlobalConfig(env).roles, previous?.roles, overrides, env);
  // Normalize new plans before freezing their identities. Never rewrite an
  // existing session's model bindings when loading or resuming it.
  if (!previous) for (const role of roleIds) {
    const selection = roles[role];
    selection.model = getAdapter(selection.cli, env).modelId?.(selection.model) ?? selection.model;
  }
  const timestamp = new Date().toISOString();
  if (!previous) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (id === undefined) {
    const base = timestamp.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    for (let suffix = 0; ; suffix++) {
      id = base + (suffix ? `-${suffix}` : '');
      try {
        mkdirSync(path.join(root, id), { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  } else if (!previous) mkdirSync(path.join(root, id), { mode: 0o700 });
  const dir = path.join(root, id);
  const session: Session = { version: 1, sessionId: id, workspace: canonical, ws6: hash,
    createdAt: previous?.createdAt ?? timestamp, updatedAt: timestamp, roles, dir };
  for (const child of ['handoffs', 'reports']) {
    mkdirSync(path.join(dir, child), { recursive: true, mode: 0o700 });
  }
  for (const [file, template] of Object.entries(sessionDocumentTemplates)) {
    try {
      writeFileSync(path.join(dir, file), template, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const plan = path.join(dir, 'plan.json');
  if (!existsSync(plan)) {
    try { writeFileSync(plan, JSON.stringify(planTemplate(session), null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const { dir: _dir, ...metadata } = session;
  atomicWriteJson(path.join(dir, 'session.json'), metadata);
  appendEvent(session, 'start');
  return session;
}
