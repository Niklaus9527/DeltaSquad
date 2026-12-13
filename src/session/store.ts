import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, canonicalWorkspace, readGlobalConfig, roleIds, stateRoot, validateConfig, ws6, type RoleConfig, type RoleId } from '../config.js';
import { getAdapter, validateRoleConfig } from '../adapters/index.js';
import { planTemplate } from '../control/approvals.js';
import { digest } from '../dispatch.js';
import type { Terminal } from '../hc.js';
import type { Session, SessionRoles, RoleOverrides, RuntimeHc } from './types.js';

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
function assertWorkspaceBucket(root: string, workspace: string): void {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metadata = path.join(root, entry.name, 'session.json');
    if (!existsSync(metadata)) continue;
    let other: Session;
    try { other = JSON.parse(readFileSync(metadata, 'utf8')) as Session; }
    catch { continue; }
    if (!other || typeof other.workspace !== 'string') continue;
    if (canonicalWorkspace(other.workspace) !== workspace) throw new Error(`Workspace hash collision with ${other.workspace}`);
  }
}
export function loadSession(workspace: string, id: string, env = process.env): Session {
  const canonical = canonicalWorkspace(workspace);
  const hash = ws6(canonical);
  const root = path.join(stateRoot(env), hash);
  assertWorkspaceBucket(root, canonical);
  const dir = path.join(root, validateSessionId(id));
  const data = JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')) as Session;
  validateConfig({ version: data.version, roles: data.roles });
  if (data.sessionId !== id || data.ws6 !== hash || canonicalWorkspace(data.workspace) !== canonical || !data.createdAt || !data.updatedAt) {
    throw new Error('Session metadata does not match the requested workspace and ID');
  }
  return { ...data, roles: effectiveRoles(data.roles, undefined, {}, env), dir };
}
export interface SessionSummary {
  sessionId: string;
  workspace: string;
  ws6: string;
  dir: string;
  createdAt: string;
  updatedAt: string;
  roles: SessionRoles;
  live: boolean;
  liveRoles: string[];
  corrupted?: boolean;
}
export async function listSessions(workspace?: string, env = process.env, hc?: Pick<RuntimeHc, 'listTerminals'>, options: { all?: boolean } = {}): Promise<SessionSummary[]> {
  const root = stateRoot(env);
  if (!existsSync(root)) return [];
  const canonical = canonicalWorkspace(workspace ?? process.cwd());
  const buckets = options.all
    ? readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-f\d]{6}$/.test(entry.name)).map(entry => entry.name)
    : [ws6(canonical)];
  const summaries: SessionSummary[] = [];
  for (const bucket of buckets) {
    let entries;
    try { entries = readdirSync(path.join(root, bucket), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const dir = path.join(root, bucket, entry.name);
        if (realpathSync(dir) !== path.join(realpathSync(root), bucket, entry.name)) continue;
        const metadata = JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')) as Session;
        if (metadata.ws6 !== bucket || metadata.sessionId !== entry.name || ws6(metadata.workspace) !== bucket
          || !Number.isFinite(Date.parse(metadata.createdAt)) || !Number.isFinite(Date.parse(metadata.updatedAt))
          || (!options.all && canonicalWorkspace(metadata.workspace) !== canonical)) continue;
        const session = loadSession(metadata.workspace, metadata.sessionId, env);
        summaries.push({ ...session, live: false, liveRoles: [] });
      } catch { continue; }
    }
  }
  if (hc) {
    try {
      const rows = await hc.listTerminals(options.all ? {} : { ds_ws: ws6(canonical) });
      for (const summary of summaries) {
        summary.liveRoles = [...new Set(rows.filter(row => isLive(row) && row.labels.ds_ws === summary.ws6
          && row.labels.ds_session === summary.sessionId && roleIds.includes(row.labels.ds_role as RoleId)
          && /^[1-9]\d?$/.test(row.labels.ds_slot)
          && (!row.labels.ds_project || row.labels.ds_project === digest(canonicalWorkspace(summary.workspace))))
          .map(row => `${row.labels.ds_role}/${row.labels.ds_slot}`))].sort();
        summary.live = summary.liveRoles.length > 0;
      }
    } catch { /* hc is optional for historical session discovery */ }
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.sessionId.localeCompare(a.sessionId));
}
export function appendEvent(session: Session, type: string, detail: Record<string, unknown> = {}): void {
  appendFileSync(path.join(session.dir, 'events.jsonl'), JSON.stringify({ ...detail, ts: new Date().toISOString(), type, sessionId: session.sessionId }) + '\n', { mode: 0o600 });
}
export function initSession(workspace: string, id?: string, overrides: RoleOverrides = {}, env = process.env): Session {
  const canonical = canonicalWorkspace(workspace);
  if (!existsSync(canonical) || !statSync(canonical).isDirectory()) {
    throw new Error(`Workspace must be an existing directory: ${workspace}`);
  }
  const hash = ws6(canonical);
  const root = path.join(stateRoot(env), hash);
  assertWorkspaceBucket(root, canonical);
  if (id !== undefined) validateSessionId(id);
  const previous = id && existsSync(path.join(root, id, 'session.json')) ? loadSession(canonical, id, env) : undefined;
  const roles = effectiveRoles(readGlobalConfig(env).roles, previous?.roles, overrides, env);
  const timestamp = new Date().toISOString();
  if (id === undefined) {
    const base = timestamp.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (let suffix = 0; ; suffix++) {
      id = base + (suffix ? `-${suffix}` : '');
      try {
        mkdirSync(path.join(root, id), { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }
  const dir = path.join(root, id);
  const session: Session = { version: 1, sessionId: id, workspace: canonical, ws6: hash,
    createdAt: previous?.createdAt ?? timestamp, updatedAt: timestamp, roles, dir };
  for (const child of ['handoffs', 'reports']) {
    mkdirSync(path.join(dir, child), { recursive: true, mode: 0o700 });
  }
  for (const [file, heading] of [['01-requirements.md', 'Requirements · Gate 1'], ['02-design.md', 'Design & Mandatory Test Matrix · Gate 2'], ['03-review.md', 'Independent Review · Gate 3']]) {
    try {
      writeFileSync(path.join(dir, file), `# ${heading}\n\nPending human approval.\n`, { flag: 'wx', mode: 0o600 });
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
