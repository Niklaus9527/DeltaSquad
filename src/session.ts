import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, canonicalWorkspace, configDir, readGlobalConfig, resolveAssetsDir, roleIds, ROLE_DEFS, stateRoot, validateConfig, ws6, type RoleConfig, type RoleId, type IsolationLevel } from './config.js';
import { getAdapter, validateRoleConfig, type BuiltCommand } from './adapters/index.js';
import { HcClient, modelFingerprint, workerName, type Terminal } from './hc.js';

export type RoleOverrides = Partial<Record<RoleId, Partial<RoleConfig>>>;
export type SessionRoles = Record<RoleId, RoleConfig & { isolation: IsolationLevel }>;
export interface Session {
  version: 1;
  sessionId: string;
  workspace: string;
  ws6: string;
  createdAt: string;
  updatedAt: string;
  roles: SessionRoles;
  dir: string;
}
export interface WorkerOptions {
  dsqCommand: string;
  slot?: number;
  parentTerminalId?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  cli?: string;
  model?: string;
}
type HcApi = Pick<HcClient, 'listTerminals' | 'runWorker' | 'killAndRemove'>;
export function validateSessionId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) throw new Error('Invalid session ID: use 1–64 letters, numbers, dots, underscores or hyphens');
  return id;
}
export function effectiveRoles(global: Record<RoleId, RoleConfig>, saved?: Record<RoleId, RoleConfig>, overrides: RoleOverrides = {}): SessionRoles {
  const result = {} as SessionRoles;
  for (const role of roleIds) {
    const base = saved?.[role] ?? global[role];
    const override = overrides[role] ?? {};
    if (override.cli !== undefined && override.cli !== base.cli && override.model === undefined) {
      throw new Error(`Changing ${role} CLI requires --model or --${role}-model; use "" for its default`);
    }
    const config = { cli: override.cli ?? base.cli, model: override.model ?? base.model };
    validateConfig({ version: 1, roles: { ...global, [role]: config } });
    validateRoleConfig(config);
    result[role] = { ...config, isolation: getAdapter(config.cli).isolation };
  }
  return result;
}
export function loadSession(workspace: string, id: string, env = process.env): Session {
  const canonical = canonicalWorkspace(workspace);
  const hash = ws6(canonical);
  const dir = path.join(stateRoot(env), hash, validateSessionId(id));
  const data = JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')) as Session;
  validateConfig({ version: data.version, roles: data.roles });
  if (data.sessionId !== id || data.ws6 !== hash || canonicalWorkspace(data.workspace) !== canonical || !data.createdAt || !data.updatedAt) {
    throw new Error('Session metadata does not match the requested workspace and ID');
  }
  return { ...data, roles: effectiveRoles(data.roles), dir };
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
  if (id !== undefined) validateSessionId(id);
  const previous = id && existsSync(path.join(root, id, 'session.json')) ? loadSession(canonical, id, env) : undefined;
  const roles = effectiveRoles(readGlobalConfig(env).roles, previous?.roles, overrides);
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
  const { dir: _dir, ...metadata } = session;
  atomicWriteJson(path.join(dir, 'session.json'), metadata);
  appendEvent(session, 'start');
  return session;
}
export function roleContract(role: RoleId, env = process.env): { path: string; text: string } {
  const override = path.join(configDir(env), 'roles', `${role}.md`);
  const contractPath = existsSync(override) ? override : path.join(resolveAssetsDir(), 'roles', `${role}.md`);
  return { path: contractPath, text: readFileSync(contractPath, 'utf8') };
}
export function buildRoleCommand(session: Session, role: RoleId, dsqCommand: string, parentTerminalId?: string, env = process.env, overrides: Partial<WorkerOptions> = {}): BuiltCommand {
  if (!dsqCommand.trim()) throw new Error('A runnable command entrypoint is required');
  const roleConfig = effectiveRoles(session.roles, undefined, { [role]: { ...(overrides.cli !== undefined ? { cli: overrides.cli } : {}), ...(overrides.model !== undefined ? { model: overrides.model } : {}) } })[role];
  const contract = roleContract(role, env);
  const reportDir = path.join(session.dir, 'reports');
  const slot = overrides.slot ?? 1;
  const handoff = role === 'lead' ? undefined : path.join(session.dir, 'handoffs', `${role === 'builder' ? 'b' : 'a'}${slot}.md`);
  if (handoff && (!Number.isSafeInteger(slot) || slot < 1 || slot > 99)) throw new Error('Worker slot must be 1–99');
  const startup = role === 'lead'
    ? `Begin Stage 0 immediately: establish task scope and human-gate state. Read the session's requirements and design.\nLaunch workers with ${dsqCommand} worker, prepare each handoff, then dispatch with hc send --wait <worker> "...".`
    : `Worker startup only: load the role contract and await Lead dispatch via hc send --wait.\nRole: ${role}\nSlot: ${slot}\nHandoff path: ${handoff}\nDo not edit source or write reports on startup, even if this handoff exists. Read the assignment only after explicit dispatch.\nRemain in this interactive session while waiting; do not exit for lack of an assignment.\nThe dispatch and handoff must agree on scope; Auditor assignments require round, slot, review lens, and exact report path.`;
  const prompt = `${contract.text}\n\nWorkspace: ${session.workspace}\nSession: ${session.sessionId}\nSession directory: ${session.dir}\nReport directory: ${reportDir}\n${startup}\n`;
  const command = getAdapter(roleConfig.cli).build({ role, mode: ROLE_DEFS[role].mode, writeScope: ROLE_DEFS[role].writeScope,
    model: roleConfig.model, prompt,
    cwd: overrides.cwd ? canonicalWorkspace(overrides.cwd) : session.workspace, workspaceDir: session.workspace,
    sessionId: session.sessionId, sessionDir: session.dir, reportDir, contractPath: contract.path, dsqCommand, parentTerminalId });
  if (handoff) {
    command.env.DELTASQUAD_SLOT = String(slot);
    command.env.DELTASQUAD_HANDOFF = handoff;
  }
  return command;
}
async function withWorkerLock<T>(session: Session, role: RoleId, slot: number, action: () => Promise<T>): Promise<T> {
  const lock = path.join(session.dir, `.worker-${role}-${slot}.lock`);
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new Error(`Worker ${role}/${slot} is locked; inspect the owning process before removing ${lock}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  try {
    return await action();
  } finally {
    rmSync(lock, { recursive: true });
  }
}
export async function reconcileWorker(session: Session, role: RoleId, slot: number, options: WorkerOptions, hc: HcApi = new HcClient(options.env)): Promise<Terminal> {
  if (role === 'lead' || !Number.isSafeInteger(slot) || slot < 1 || slot > 99) throw new Error('Worker role and slot 1–99 required');
  const command = buildRoleCommand(session, role, options.dsqCommand, options.parentTerminalId, options.env, { ...options, slot });
  const selected = effectiveRoles(session.roles, undefined, { [role]: { ...(options.cli !== undefined ? { cli: options.cli } : {}), ...(options.model !== undefined ? { model: options.model } : {}) } })[role];
  const filters = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: String(slot) };
  const labels = { ...filters, ds_cli: selected.cli, ds_model: modelFingerprint(selected.model) };
  return withWorkerLock(session, role, slot, async () => {
    try {
      const owned = (await hc.listTerminals(filters, true)).filter(t => Object.entries(filters).every(([k, v]) => t.labels[k] === v));
      const live = owned.filter(t => !['finished', 'exited', 'done', 'dead', 'lost'].includes(t.state));
      for (const terminal of owned.filter(t => !live.includes(t))) {
        await hc.killAndRemove(terminal.address);
      }
      if (live.length === 1 && Object.entries(labels).every(([k, v]) => live[0].labels[k] === v)
        && canonicalWorkspace(live[0].cwd) === canonicalWorkspace(command.cwd)) return live[0];
      for (const terminal of live) {
        await hc.killAndRemove(terminal.address);
        appendEvent(session, 'worker_stop', { address: terminal.address, role, slot });
      }
      const terminal = await hc.runWorker({ name: workerName(session.ws6, session.sessionId, role, slot), cwd: command.cwd, labels, argv: command.argv, env: command.env });
      appendEvent(session, 'worker_start', { address: terminal.address, role, slot });
      return terminal;
    } catch (error) {
      appendEvent(session, 'error', { role, slot, message: String(error) });
      throw error;
    }
  });
}
export async function stopWorkers(session: Session, hc: HcApi = new HcClient(), all = false): Promise<number> {
  const filters = { ds_ws: session.ws6, ...(all ? {} : { ds_session: session.sessionId }) };
  const terminals = (await hc.listTerminals(filters, true)).filter(t => Object.entries(filters).every(([k, v]) => t.labels[k] === v));
  for (const terminal of terminals) {
    await hc.killAndRemove(terminal.address);
    appendEvent(session, 'worker_stop', { address: terminal.address });
  }
  appendEvent(session, 'stop', { count: terminals.length, all });
  return terminals.length;
}
