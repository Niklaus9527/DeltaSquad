import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson, withStateLock, canonicalWorkspace, configDir, readGlobalConfig, resolveAssetsDir, roleIds, ROLE_DEFS, stateRoot, validateConfig, ws6, type RoleConfig, type RoleId, type IsolationLevel } from './config.js';
import { getAdapter, validateRoleConfig, type BuiltCommand } from './adapters/index.js';
import { HcClient, modelFingerprint, workerName, detectFrontend, createView, getView, renameView, closeView, type Frontend, type ViewRecord, type ViewerTarget, isTerminalNotFound, formatCoreIdentity, type CoreIdentity, type Terminal } from './hc.js';
import { collectReceipt, reportMatches } from './receipts.js';
import { digest, prepareDispatch, writeApproval, type ApprovalInput } from './dispatch.js';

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
  timeoutMs?: number;
  noWait?: boolean;
}
type HcApi = Pick<HcClient, 'listTerminals' | 'runWorker' | 'killAndRemove'>;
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
  const roleConfig = effectiveRoles(session.roles, undefined, { [role]: { ...(overrides.cli !== undefined ? { cli: overrides.cli } : {}), ...(overrides.model !== undefined ? { model: overrides.model } : {}) } }, env)[role];
  const contract = roleContract(role, env);
  const reportDir = path.join(session.dir, 'reports');
  const slot = overrides.slot ?? 1;
  const handoff = role === 'lead' ? undefined : path.join(session.dir, 'handoffs', `${role === 'builder' ? 'b' : 'a'}${slot}.md`);
  if (handoff && (!Number.isSafeInteger(slot) || slot < 1 || slot > 99)) throw new Error('Worker slot must be 1–99');
  const startup = role === 'lead'
    ? `Begin Stage 0 immediately: establish task scope and human-gate state. Read the session's requirements and design.\nPrepare an exact-slot handoff with assignment_id UUID, role, slot and concrete files (or review round/lens/report), and record human approval with dsq approve --session <id> --gate 1|2 --evidence <evidence> (or the approved --lightweight path). Dispatch with ${dsqCommand} dispatch --session ${session.sessionId} --role <builder|auditor> --slot <n>. This command initializes the role and wraps hc send --wait <worker> with durable intent, identity and UI reconciliation. Optional ${dsqCommand} worker start only prewarms a waiting process. Auditor assignments require round, slot, review lens, and exact report path.`
    : `Worker startup only: load the role contract and await Lead dispatch via hc send --wait.\nRole: ${role}\nSlot: ${slot}\nHandoff path: ${handoff}\nDo not edit source or write reports on startup, even if this handoff exists. Read the assignment only after explicit dispatch.\nRemain in this interactive session while waiting; do not exit for lack of an assignment.\nThe dispatch and handoff must agree on scope; Auditor assignments require round, slot, review lens, and exact report path.`;
  const prompt = `${contract.text}\n\nWorkspace: ${session.workspace}\nSession: ${session.sessionId}\nSession directory: ${session.dir}\nReport directory: ${reportDir}\n${startup}\n`;
  const command = getAdapter(roleConfig.cli, env).build({ role, mode: ROLE_DEFS[role].mode, writeScope: ROLE_DEFS[role].writeScope,
    model: roleConfig.model, prompt,
    cwd: overrides.cwd ? canonicalWorkspace(overrides.cwd) : session.workspace, workspaceDir: session.workspace,
    sessionId: session.sessionId, sessionDir: session.dir, reportDir, contractPath: contract.path, dsqCommand, parentTerminalId });
  if (handoff) {
    command.env.DELTASQUAD_SLOT = String(slot);
    command.env.DELTASQUAD_HANDOFF = handoff;
  }
  return command;
}
export interface RuntimeHc extends HcApi {
  readonly env?: NodeJS.ProcessEnv;
  coreIdentity(): Promise<CoreIdentity>;
  getTerminal(address: string): Promise<Terminal>;
  runRole(input: import('./hc.js').WorkerInput, parent?: string): Promise<Terminal>;
  sendAssignment(address: string, message: string, timeoutMs?: number): Promise<{ ok: boolean; stdout: string; stderr: string }>;
  readOutput(address: string): Promise<string>;
}
export interface ProviderRecord {
  address: string;
  instance: string;
  cli: string;
  model: string;
  cwd: string;
  phase: 'starting' | 'running' | 'stopping';
  legacy?: boolean;
  proof?: string;
}
export interface Assignment {
  id: string;
  role: RoleId;
  slot: number;
  digest: string;
  scope: string[];
  owner: number;
  report?: string;
  documents?: { requirements: string; design: string };
  state: 'preparing' | 'intent' | 'dispatch_unknown' | 'completed' | 'failed' | 'blocked' | 'interrupted';
  provider?: ProviderRecord;
  error?: string;
}
interface Runtime {
  version: 1;
  project: string;
  coreId: string;
  corePid: number;
  core: string;
  stopping: boolean;
  providers: Record<string, ProviderRecord>;
  assignments: Record<string, Assignment>;
  views: Record<string, StoredView>;
  writer?: { id: string; pid: number; createdAt: number; generation: number; pending?: boolean; revoked?: boolean };
  frontends: Frontend[];
}
interface StoredView {
  role: RoleId;
  slot: number;
  provider: ProviderRecord;
  target: ViewerTarget;
  frontend: Frontend;
  view?: ViewRecord;
  closed?: boolean;
  error?: string;
}
export interface AttachOptions extends WorkerOptions {
  viewerArgv: (sessionDir: string, id: string) => string[];
  write?: boolean;
  writeFrontend?: string;
  reopenRole?: string;
}
const isLive = (terminal: Terminal) => !['finished', 'exited', 'done', 'dead', 'lost'].includes(terminal.state);
const runtimePath = (session: Session) => path.join(session.dir, 'runtime.json');
function persistRuntime(session: Session, runtime: Runtime): void {
  atomicWriteJson(runtimePath(session), runtime);
}
function discardProvider(session: Session, runtime: Runtime, key: string): void {
  const record = runtime.providers[key];
  if (!record) return;
  for (const assignment of Object.values(runtime.assignments)) {
    if (assignment.provider?.address === record.address && assignment.provider.instance === record.instance
      && ['preparing', 'intent', 'dispatch_unknown', 'blocked'].includes(assignment.state)) assignment.state = 'interrupted';
  }
  for (const stored of Object.values(runtime.views)) {
    if (stored.provider.address === record.address && stored.provider.instance === record.instance) {
      stored.closed = true;
      if (runtime.writer?.id && runtime.views[runtime.writer.id] === stored) runtime.writer.revoked = true;
    }
  }
  delete runtime.providers[key];
}
async function updateRuntime<T>(session: Session, hc: RuntimeHc, action: (runtime: Runtime) => Promise<T>): Promise<T> {
  return withStateLock(path.join(session.dir, '.state.lock'), async () => {
    const project = digest(canonicalWorkspace(session.workspace));
    const liveCore = await hc.coreIdentity();
    const runtime: Runtime = existsSync(runtimePath(session)) ? JSON.parse(readFileSync(runtimePath(session), 'utf8')) : {
      version: 1, project, coreId: liveCore.id, corePid: liveCore.pid, core: formatCoreIdentity(liveCore),
      stopping: false, providers: {}, assignments: {}, views: {}, frontends: [],
    };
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
      for (const [key, record] of Object.entries(runtime.providers)) {
        try {
          const terminal = await verifyProvider(session, hc, runtime, key, record, true);
          if (!isLive(terminal)) discardProvider(session, runtime, key);
        } catch (error) {
          if (!isTerminalNotFound(error) && !String(error).includes('Provider ownership or liveness mismatch')) throw error;
          discardProvider(session, runtime, key);
        }
      }
      appendEvent(session, 'core_restarted', { coreId: liveCore.id, previousPid, corePid: liveCore.pid });
      persistRuntime(session, runtime);
    }
    const result = await action(runtime);
    persistRuntime(session, runtime);
    return result;
  });
}
function providerKey(role: RoleId, slot: number): string {
  if (!roleIds.includes(role) || !Number.isInteger(slot) || slot < 1 || slot > 99 || (role === 'lead' && slot !== 1)) {
    throw new Error('Invalid role or slot');
  }
  return `${role}/${slot}`;
}
function roleLabels(session: Session, runtime: Runtime, key: string, record: ProviderRecord): Record<string, string> {
  const [role, slot] = key.split('/');
  const labels = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: slot, ds_cli: record.cli, ds_model: record.model };
  return record.legacy ? labels : { ...labels, ds_project: runtime.project, ds_instance: record.instance };
}
function terminalProof(terminal: Terminal): string {
  const stable = { id: terminal.id, pid: terminal.pid, created_ms: terminal.created_ms, created_at: terminal.created_at, started_at: terminal.started_at };
  if (!stable.created_ms && !stable.created_at && !stable.started_at) throw new Error('Legacy terminal lacks stable creation identity');
  return digest(JSON.stringify(stable));
}
async function verifyProvider(session: Session, hc: RuntimeHc, runtime: Runtime, key: string, record: ProviderRecord, allowFinished = false): Promise<Terminal> {
  const terminal = await hc.getTerminal(record.address);
  if (!Object.entries(roleLabels(session, runtime, key, record)).every(([k, value]) => terminal.labels[k] === value)
    || canonicalWorkspace(terminal.cwd) !== record.cwd || (!allowFinished && !isLive(terminal))
    || (record.legacy && terminalProof(terminal) !== record.proof)) throw new Error(`Provider ownership or liveness mismatch: ${key}`);
  return terminal;
}
function legacyRecord(session: Session, runtime: Runtime, terminal: Terminal, key: string, cli: string, model: string, cwd: string): ProviderRecord {
  const events = path.join(session.dir, 'events.jsonl');
  const attested = existsSync(events) && readFileSync(events, 'utf8').trim().split('\n').some(line => {
    try {
      const event = JSON.parse(line);
      return event.type === 'worker_start' && event.sessionId === session.sessionId && event.address === terminal.address
        && providerKey(event.role, event.slot) === key && event.core === runtime.core && event.proof === terminalProof(terminal);
    } catch { return false; }
  });
  if (!attested || !isLive(terminal) || terminal.labels.ds_cli !== cli || terminal.labels.ds_model !== model
    || canonicalWorkspace(terminal.cwd) !== cwd) throw new Error(`Unattested legacy provider: ${key}`);
  return { address: terminal.address, instance: '', cli, model, cwd, phase: 'running', legacy: true, proof: terminalProof(terminal) };
}
async function finishProviderStop(session: Session, hc: RuntimeHc, runtime: Runtime, key: string): Promise<void> {
  const record = runtime.providers[key];
  record.phase = 'stopping';
  persistRuntime(session, runtime);
  const rows = await hc.listTerminals({}, true);
  if (rows.some(row => row.address === record.address)) {
    await verifyProvider(session, hc, runtime, key, record, true);
    await hc.killAndRemove(record.address);
  }
  for (const assignment of Object.values(runtime.assignments)) {
    if (assignment.provider?.instance === record.instance && assignment.provider.address === record.address
      && !['completed', 'failed'].includes(assignment.state)) assignment.state = 'interrupted';
  }
  delete runtime.providers[key];
  persistRuntime(session, runtime);
  appendEvent(session, 'provider_stop', { key, address: record.address, instance: record.instance });
}
export async function reconcileRole(session: Session, role: RoleId, slot: number, options: WorkerOptions, hc: RuntimeHc = new HcClient(options.env)): Promise<Terminal> {
  const key = providerKey(role, slot);
  const selected = effectiveRoles(session.roles, undefined, { [role]: {
    ...(options.cli !== undefined ? { cli: options.cli } : {}), ...(options.model !== undefined ? { model: options.model } : {}),
  } }, options.env)[role];
  const cwd = canonicalWorkspace(options.cwd ?? session.workspace);
  const model = modelFingerprint(selected.model);
  return updateRuntime(session, hc, async runtime => {
    if (runtime.stopping) throw new Error('Session is stopping; resume the explicit stop operation');
    let record = runtime.providers[key];
    if (record?.phase === 'stopping') {
      await finishProviderStop(session, hc, runtime, key);
      record = undefined!;
    }
    if (record?.phase === 'starting') {
      const matching = await hc.listTerminals(roleLabels(session, runtime, key, record), true);
      if (matching.length > 1) throw new Error(`Ambiguous startup generation: ${key}`);
      if (matching.length === 1) {
        record.address = matching[0].address;
        record.phase = 'running';
        persistRuntime(session, runtime);
      }
    }
    if (record?.address) {
      let terminal: Terminal | undefined;
      try { terminal = await verifyProvider(session, hc, runtime, key, record, true); }
      catch (error) {
        if (!isTerminalNotFound(error)) throw error;
        discardProvider(session, runtime, key);
        persistRuntime(session, runtime);
        record = undefined!;
      }
      if (record && terminal && isLive(terminal) && record.cli === selected.cli && record.model === model && record.cwd === cwd) return terminal;
      if (record) {
        const busy = Object.values(runtime.assignments).some(a => a.provider?.address === record.address
          && ['intent', 'dispatch_unknown', 'blocked'].includes(a.state));
        if (busy) throw new Error(`Provider has an unresolved assignment: ${key}`);
        await finishProviderStop(session, hc, runtime, key);
        record = undefined!;
      }
    }
    const filters = { ds_ws: session.ws6, ds_session: session.sessionId, ds_role: role, ds_slot: String(slot) };
    if (!record) {
      const existing = await hc.listTerminals(filters, true);
      if (existing.length > 1) throw new Error(`Ambiguous existing providers: ${key}`);
      if (existing.length) {
        if (existing[0].labels.ds_project || role === 'lead') throw new Error(`Unattested existing provider: ${key}`);
        record = legacyRecord(session, runtime, existing[0], key, selected.cli, model, cwd);
        runtime.providers[key] = record;
        persistRuntime(session, runtime);
        return verifyProvider(session, hc, runtime, key, record);
      }
      record = { address: '', instance: randomUUID(), cli: selected.cli, model, cwd, phase: 'starting' };
      runtime.providers[key] = record;
      persistRuntime(session, runtime);
    }
    if (record.cli !== selected.cli || record.model !== model || record.cwd !== cwd) throw new Error('Pending startup configuration differs; recover or stop that generation first');
    const parent = role === 'lead' ? undefined : runtime.providers['lead/1'];
    if (role !== 'lead' && !parent?.address) throw new Error('A managed Lead is required before worker startup');
    if (parent) await verifyProvider(session, hc, runtime, 'lead/1', parent);
    const built = buildRoleCommand(session, role, options.dsqCommand, parent?.address, options.env, { ...options, slot });
    const terminal = await hc.runRole({ name: workerName(session.ws6, session.sessionId, role, slot), cwd, argv: built.argv,
      env: built.env, labels: roleLabels(session, runtime, key, record) }, parent?.address);
    record.address = terminal.address;
    record.phase = 'running';
    persistRuntime(session, runtime);
    await verifyProvider(session, hc, runtime, key, record);
    appendEvent(session, 'provider_start', { role, slot, address: terminal.address, instance: record.instance, core: runtime.core });
    return terminal;
  });
}
export function approveGate(session: Session, input: ApprovalInput) {
  const approval = writeApproval(session.dir, input);
  appendEvent(session, 'approval', { gate: input.gate, ...approval });
  return approval;
}
export async function dispatchAssignment(session: Session, role: RoleId, slot: number, options: AttachOptions | WorkerOptions, hc: RuntimeHc = new HcClient(options.env)): Promise<Assignment> {
  if (role === 'lead') throw new Error('Lead cannot receive worker dispatch');
  const key = providerKey(role, slot);
  const handoff = prepareDispatch(session, role, slot);
  const prepared = await updateRuntime(session, hc, async runtime => {
    if (runtime.stopping) throw new Error('Session is stopping');
    const previous = runtime.assignments[handoff.id];
    if (previous) {
      if (previous.digest !== handoff.digest || previous.role !== role || previous.slot !== slot) throw new Error('Assignment ID content conflict');
      return { fresh: false, assignment: previous };
    }
    const active = Object.values(runtime.assignments).filter(a => ['preparing', 'intent', 'dispatch_unknown', 'blocked'].includes(a.state));
    if (active.some(a => providerKey(a.role, a.slot) === key || a.scope.some(file => handoff.scope.some(other => file === other || file.startsWith(other + path.sep) || other.startsWith(file + path.sep))))) throw new Error('Worker slot or Builder file scope is busy');
    const assignment: Assignment = { id: handoff.id, role, slot, digest: handoff.digest, scope: handoff.scope, report: handoff.report, owner: process.pid, state: 'preparing' };
    runtime.assignments[handoff.id] = assignment;
    return { fresh: true, assignment };
  });
  if (!prepared.fresh) {
    if (prepared.assignment.provider && ['intent', 'dispatch_unknown', 'blocked'].includes(prepared.assignment.state)) return recoverAssignment(session, handoff.id, hc);
    return prepared.assignment;
  }
  try {
    const prewarmed = await updateRuntime(session, hc, async runtime => {
      if (options.cwd !== undefined || options.cli !== undefined || options.model !== undefined) return undefined;
      const record = runtime.providers[key];
      if (!record?.address || record.phase !== 'running') return undefined;
      try {
        const terminal = await verifyProvider(session, hc, runtime, key, record, true);
        return isLive(terminal) ? terminal : undefined;
      } catch (error) { if (isTerminalNotFound(error)) return undefined; throw error; }
    });
    const provider = prewarmed ?? await reconcileRole(session, role, slot, options, hc);
    await updateRuntime(session, hc, async runtime => {
      if (runtime.stopping) throw new Error('Session is stopping');
      const record = runtime.providers[key];
      if (!record || record.address !== provider.address
        || (record.legacy ? record.proof !== terminalProof(provider) : record.instance !== provider.labels.ds_instance)) {
        throw new Error('Provider changed before dispatch intent');
      }
      await verifyProvider(session, hc, runtime, key, record);
      handoff.seal();
      Object.assign(runtime.assignments[handoff.id], { state: 'intent', provider: { ...record }, documents: handoff.documents });
    });
    const [sent] = await Promise.all([
      hc.sendAssignment(provider.address, handoff.message, options.noWait ? 0 : options.timeoutMs),
      'viewerArgv' in options && syncSessionViews(session, { ...options, reopenRole: key }, hc, false)
        .catch(error => appendEvent(session, 'view_failed', { role, slot, message: String(error) })),
    ]);
    if (!sent.ok) throw new Error('Dispatch acknowledgement unavailable');
    if (options.noWait) return (await listRuntime(session, hc))!.assignments[handoff.id];
    return await recoverAssignment(session, handoff.id, hc);
  } catch (error) {
    const recovered = await updateRuntime(session, hc, async runtime => {
      const assignment = runtime.assignments[handoff.id];
      // A concurrent --status may already have collected the worker's reply.
      if (assignment.state !== 'preparing' && assignment.state !== 'intent') return assignment;
      assignment.state = assignment.state === 'preparing' ? 'failed' : 'dispatch_unknown';
      assignment.error = String(error);
      appendEvent(session, assignment.state, { assignment_id: assignment.id, role, slot, message: String(error) });
    });
    if (recovered && recovered.state !== 'dispatch_unknown') return recovered;
    throw error;
  }
}

export async function recoverAssignment(session: Session, id: string, hc: RuntimeHc = new HcClient()): Promise<Assignment> {
  return updateRuntime(session, hc, async runtime => {
    const task = runtime.assignments[id];
    if (!task || task.id !== id) throw new Error('Unknown assignment ID');
    if (['preparing', 'completed', 'failed', 'interrupted'].includes(task.state)) return task;
    const provider = task.provider;
    if (!provider) throw new Error('Assignment has no attested provider');
    const reply = await collectReceipt(session.dir, task, async () => {
      await verifyProvider(session, hc, runtime, providerKey(task.role, task.slot), provider, true);
      return hc.readOutput(provider.address);
    });
    if (reply?.status === 'completed' && task.role === 'auditor' && !reportMatches(session.dir, task)) {
      task.state = 'dispatch_unknown';
      task.error = 'Auditor completion requires the exact report with matching assignment identity';
    } else if (reply) {
      task.state = reply.status;
      delete task.error;
    } else if (task.state === 'intent') {
      task.state = 'dispatch_unknown';
    }
    appendEvent(session, 'dispatch_result', { assignment_id: id, role: task.role, slot: task.slot, state: task.state });
    return task;
  });
}
export async function stopManagedRoles(session: Session, hc: RuntimeHc = new HcClient(), includeLead = false, filters: { role?: RoleId; slot?: number } = {}): Promise<number> {
  const result = await updateRuntime(session, hc, async runtime => {
    runtime.stopping = true;
    persistRuntime(session, runtime);
    let count = 0;
    const keys = Object.keys(runtime.providers).filter(key => (includeLead || !key.startsWith('lead/'))
      && (!filters.role || key.startsWith(`${filters.role}/`)) && (!filters.slot || key.endsWith(`/${filters.slot}`)));
    for (const key of keys) {
      await finishProviderStop(session, hc, runtime, key);
      count++;
    }
    const views = Object.entries(runtime.views).filter(([, stored]) => !runtime.providers[providerKey(stored.role, stored.slot)] && stored.view)
      .map(([id, stored]) => ({ id, view: stored.view! }));
    for (const { id } of views) runtime.views[id].closed = true;
    runtime.stopping = false;
    return { count, views };
  });
  for (const { id, view } of result.views) {
    let failure: string | undefined;
    try { await closeView(view, hc.env); } catch (error) { failure = String(error); }
    await updateRuntime(session, hc, async runtime => {
      const stored = runtime.views[id];
      if (stored?.view?.marker === view.marker) stored.error = failure;
    });
  }
  const current = await listRuntime(session, hc);
  for (const frontend of current?.frontends ?? []) {
    const identity = frontendIdentity(frontend);
    await withStateLock(path.join(path.dirname(path.dirname(session.dir)), `.frontend-${identity.slice(0, 12)}.lock`),
      () => refreshFrontendNames(session, hc, frontend, hc.env));
  }
  return result.count;
}
function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}
function claimWriter(runtime: Runtime, id: string, pending = false): boolean {
  const current = runtime.writer;
  const sameProcess = current?.pid === process.pid && current.generation === performance.timeOrigin;
  if (current) {
    if (current.revoked) return false;
    if (current.id === id && sameProcess) return true;
    const childHandoff = current.id === id && current.pending;
    if (!childHandoff && (processExists(current.pid) || (current.pending && Date.now() - current.createdAt < 30000))) return false;
  }
  runtime.writer = { id, pid: process.pid, generation: performance.timeOrigin, createdAt: Date.now(), pending };
  return true;
}
export async function claimSessionWriter(session: Session, hc: RuntimeHc = new HcClient(), id: string = randomUUID(), takeover = false): Promise<{ id: string; observe: boolean }> {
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
export function isSessionWriter(sessionDir: string, id: string): boolean {
  const runtime = JSON.parse(readFileSync(path.join(sessionDir, 'runtime.json'), 'utf8')) as Runtime;
  return runtime.writer?.id === id && runtime.writer.pid === process.pid
    && runtime.writer.generation === performance.timeOrigin && !runtime.writer.revoked;
}
export async function releaseSessionWriter(session: Session, id: string, hc: RuntimeHc = new HcClient()): Promise<void> {
  await updateRuntime(session, hc, async runtime => {
    if (runtime.writer?.id === id && runtime.writer.pid === process.pid && runtime.writer.generation === performance.timeOrigin) delete runtime.writer;
  });
}
export async function listRuntime(session: Session, hc: RuntimeHc = new HcClient()): Promise<Runtime | undefined> {
  if (!existsSync(runtimePath(session))) return undefined;
  return updateRuntime(session, hc, async runtime => runtime);
}
function frontendIdentity(frontend: Frontend): string {
  return digest(JSON.stringify([frontend.kind, frontend.endpoint, frontend.session || '']));
}
const displayText = (text: string) => text.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
  character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
export function roleDisplayLabel(session: Session, role: RoleId, slot: number, project = path.basename(session.workspace) || path.parse(session.workspace).root): string {
  providerKey(role, slot);
  return `${ROLE_DEFS[role].label}${role === 'lead' ? '' : ` ${slot}`} · ${displayText(session.sessionId)} @ ${displayText(project)}`;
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
      label += `~${digest(project).slice(0, 12)}`;
    }
    labels.set(project, label);
  }
  return labels;
}
function knownSessions(session: Session): Session[] {
  const root = path.dirname(path.dirname(session.dir));
  const sessions: Session[] = [];
  for (const bucket of readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-f\d]{6}$/.test(entry.name))) {
    for (const entry of readdirSync(path.join(root, bucket.name), { withFileTypes: true }).filter(entry => entry.isDirectory())) {
      const directory = path.join(root, bucket.name, entry.name);
      if (!existsSync(path.join(directory, 'session.json')) || !existsSync(path.join(directory, 'runtime.json'))) continue;
      try {
        const metadata = JSON.parse(readFileSync(path.join(directory, 'session.json'), 'utf8')) as Session;
        if (metadata.ws6 !== bucket.name || metadata.sessionId !== entry.name || ws6(metadata.workspace) !== bucket.name) continue;
        sessions.push({ ...metadata, dir: directory });
      } catch { continue; }
    }
  }
  return sessions;
}
async function refreshFrontendNames(session: Session, hc: RuntimeHc, frontend: Frontend, env = process.env, keepRunning: () => boolean = () => true): Promise<void> {
  const identity = frontendIdentity(frontend);
  const active: { session: Session; id: string; view: StoredView }[] = [];
  for (const other of knownSessions(session)) {
    if (!keepRunning()) return;
    await updateRuntime(other, hc, async state => {
      for (const [id, stored] of Object.entries(state.views)) {
        if (frontendIdentity(stored.frontend) !== identity || !stored.view) continue;
        const provider = state.providers[providerKey(stored.role, stored.slot)];
        if (!provider || provider.instance !== stored.provider.instance) { stored.closed = true; continue; }
        try {
          stored.closed = !await getView(stored.view, env);
          if (!stored.closed) active.push({ session: other, id, view: stored });
        } catch (error) { stored.error = String(error); }
      }
    }).catch(() => { /* stale or foreign session does not block this frontend */ });
  }
  const labels = projectLabels(active.map(item => item.session.workspace));
  for (const item of active) {
    if (!keepRunning()) return;
    const label = roleDisplayLabel(item.session, item.view.role, item.view.slot, labels.get(item.session.workspace));
    if (item.view.target.label === label) continue;
    await updateRuntime(item.session, hc, async state => {
      const stored = state.views[item.id];
      if (!stored?.view || stored.closed || !keepRunning()) return;
      try {
        await renameView(stored.view, label, env);
        stored.target.label = label;
        const terminal = await verifyProvider(item.session, hc, state, providerKey(stored.role, stored.slot), stored.provider);
        stored.error = stored.frontend.kind === 'gui' && !terminal.status ? 'GUI cannot list providers whose status is unknown' : undefined;
      } catch (error) { stored.error = String(error); }
    });
  }
}
/** @deprecated Frontend names are reconciled by lifecycle events. */
export async function watchSessionViews(_sessionDir: string, _id: string, _env = process.env): Promise<() => Promise<void>> { return async () => {}; }
export async function syncSessionViews(session: Session, options: AttachOptions, hc: RuntimeHc = new HcClient(options.env), reopen = false): Promise<void> {
  const runtime = await listRuntime(session, hc);
  if (!runtime) return;
  for (const frontend of runtime.frontends) {
    const identity = frontendIdentity(frontend);
    const root = path.dirname(path.dirname(session.dir));
    await withStateLock(path.join(root, `.frontend-${identity.slice(0, 12)}.lock`), async () => {
      const plans = await updateRuntime(session, hc, async state => {
        const activeKeys = new Set(['lead/1', ...Object.values(state.assignments).filter(a => a.provider && a.state !== 'preparing' && a.state !== 'interrupted').map(a => providerKey(a.role, a.slot))]);
        const pending: { id: string; stored: StoredView; useCaller: boolean; replace?: ViewRecord }[] = [];
        for (const [key, provider] of Object.entries(state.providers)) {
          if (provider.phase !== 'running' || !activeKeys.has(key)) continue;
          await verifyProvider(session, hc, state, key, provider);
          const [role, rawSlot] = key.split('/') as [RoleId, string];
          const slot = Number(rawSlot);
          const previous = Object.entries(state.views).find(([, stored]) => frontendIdentity(stored.frontend) === identity && providerKey(stored.role, stored.slot) === key);
          const sameProvider = previous?.[1].provider.instance === provider.instance && previous?.[1].provider.address === provider.address;
          const forceWriter = role === 'lead' && Boolean(options.write) && options.writeFrontend === identity;
          if (!forceWriter && sameProvider && previous?.[1].view && await getView(previous[1].view, options.env)) continue;
          if (!forceWriter && sameProvider && previous && previous[1].view && !reopen && options.reopenRole !== key) { previous[1].closed = true; continue; }
          const id = previous?.[0] || randomUUID();
          const marker = `dsq-${id}`;
          const observe = role !== 'lead' || !claimWriter(state, id, frontend.kind === 'gui');
          if (!observe && frontend.kind === 'gui' && state.writer?.id === id) state.writer.pending = true;
          const stored: StoredView = { role, slot, provider: { ...provider }, frontend,
            target: { address: provider.address, instance: provider.instance, core: state.core, observe, marker,
              label: roleDisplayLabel(session, role, slot) } };
          state.views[id] = stored;
          pending.push({ id, stored, useCaller: role === 'lead' && frontend.kind === 'tui' && (!previous || forceWriter || !sameProvider),
            replace: forceWriter || !sameProvider ? previous?.[1].view : undefined });
        }
        return pending;
      });
      for (const plan of plans) {
        let view: ViewRecord | undefined;
        let failure: unknown;
        try {
          if (plan.replace && await getView(plan.replace, options.env)) await closeView(plan.replace, options.env);
          view = await createView(frontend, { label: plan.stored.target.label!, argv: options.viewerArgv(session.dir, plan.id),
            marker: plan.stored.target.marker!, useCaller: plan.useCaller }, options.env);
        } catch (error) { failure = error; }
        const discard = await updateRuntime(session, hc, async state => {
          const stored = state.views[plan.id];
          const provider = state.providers[providerKey(plan.stored.role, plan.stored.slot)];
          if (!stored || !provider || provider.instance !== plan.stored.provider.instance) {
            return true;
          }
          if (failure) {
            stored.error = String(failure);
            if (state.writer?.id === plan.id) state.writer.revoked = true;
            appendEvent(session, 'view_failed', { role: stored.role, slot: stored.slot, frontend: frontend.kind, message: String(failure) });
          } else {
            stored.view = view;
            stored.closed = false;
            const terminal = await verifyProvider(session, hc, state, providerKey(stored.role, stored.slot), provider);
            stored.error = frontend.kind === 'gui' && !terminal.status ? 'GUI cannot list providers whose status is unknown' : undefined;
            if (stored.error) appendEvent(session, 'view_failed', { role: stored.role, slot: stored.slot, frontend: frontend.kind, message: stored.error });
          }
          return false;
        });
        if (discard && view) await closeView(view, options.env);
      }
      await refreshFrontendNames(session, hc, frontend, options.env);
    });
  }
}
export async function attachSession(session: Session, options: AttachOptions, hc: RuntimeHc = new HcClient(options.env)): Promise<{ frontend: Frontend; target?: ViewerTarget } | undefined> {
  if (!existsSync(runtimePath(session))) throw new Error('This session has no managed Lead; run dsq start after ending the old Lead');
  const frontend = await detectFrontend(options.env);
  if (!frontend) return undefined;
  await updateRuntime(session, hc, async runtime => {
    const lead = runtime.providers['lead/1'];
    if (!lead) throw new Error('Session has no managed Lead');
    await verifyProvider(session, hc, runtime, 'lead/1', lead);
    const id = frontendIdentity(frontend);
    const previous = runtime.frontends.find(value => frontendIdentity(value) === id);
    if (previous && previous.container !== frontend.container) throw new Error('This session is already bound to another workspace in this frontend');
    if (!previous) runtime.frontends.push(frontend);
    else if (options.write) Object.assign(previous, frontend);
  });
  if (options.write) {
    const runtime = (await listRuntime(session, hc))!;
    const binding = Object.entries(runtime.views).find(([, stored]) => stored.role === 'lead' && frontendIdentity(stored.frontend) === frontendIdentity(frontend));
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
  await syncSessionViews(session, { ...options, writeFrontend: frontendIdentity(frontend) }, hc, true);
  const runtime = (await listRuntime(session, hc))!;
  const caller = Object.values(runtime.views).find(stored => stored.role === 'lead' && stored.view && !stored.view.managed
    && stored.frontend.caller === frontend.caller && frontendIdentity(stored.frontend) === frontendIdentity(frontend));
  return { frontend, target: caller?.target };
}
export async function readViewerTarget(sessionDir: string, id: string, env = process.env): Promise<ViewerTarget> {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) throw new Error('Invalid view binding');
  const session = JSON.parse(readFileSync(path.join(sessionDir, 'session.json'), 'utf8')) as Session;
  const expected = path.join(stateRoot(env), ws6(session.workspace), validateSessionId(session.sessionId));
  if (realpathSync(expected) !== realpathSync(sessionDir)) throw new Error('View session is outside its canonical state directory');
  loadSession(session.workspace, session.sessionId, env);
  const runtime = JSON.parse(readFileSync(path.join(sessionDir, 'runtime.json'), 'utf8')) as Runtime;
  const stored = runtime.views[id];
  const record = stored && runtime.providers[providerKey(stored.role, stored.slot)];
  if (!stored || stored.closed || !record || record.address !== stored.target.address || record.instance !== stored.target.instance
    || runtime.core !== stored.target.core || runtime.project !== digest(canonicalWorkspace(session.workspace))) throw new Error('View target is stale or belongs to another execution instance');
  return updateRuntime({ ...session, dir: sessionDir }, new HcClient(env), async current => {
    const binding = current.views[id];
    if (!binding || binding.closed) throw new Error('View binding was closed');
    const observe = binding.target.observe !== false || !claimWriter(current, id);
    return { ...binding.target, observe };
  });
}
export async function releaseViewerTarget(sessionDir: string, id: string, env = process.env): Promise<void> {
  const session = JSON.parse(readFileSync(path.join(sessionDir, 'session.json'), 'utf8')) as Session;
  await releaseSessionWriter({ ...session, dir: sessionDir }, id, new HcClient(env));
}
