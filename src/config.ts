import { randomUUID } from 'node:crypto';
import { sha256 } from './shared/hash.js';
import { isAdapterId } from './shared/validation.js';
import {
  existsSync, mkdirSync, readFileSync, realpathSync,
  readdirSync, renameSync, rmSync, writeFileSync,
  openSync, closeSync, fsyncSync, lstatSync, linkSync, unlinkSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const workerRoleIds = ['builder', 'reviewer'] as const;
export const roleIds = ['advisor', ...workerRoleIds] as const;
export type RoleId = typeof roleIds[number];
export type WorkerRole = typeof workerRoleIds[number];
export const isWorkerRole = (value: unknown): value is WorkerRole => workerRoleIds.some(role => role === value);
export type RoleMode = 'advisor' | 'worker';
export type WriteScope = 'session_dir' | 'workspace' | 'report_dir' | 'readonly';
export type IsolationLevel = 'os-sandbox' | 'tool-policy' | 'soft-policy' | 'prompt-only';
export interface RoleConfig {
  cli: string;
  model: string;
}
export interface GlobalConfig {
  version: 1;
  roles: Record<RoleId, RoleConfig>;
}
export interface Preset extends Omit<GlobalConfig, 'version'> {
  name: string;
  title: string;
  description: string;
  order?: number;
  default?: boolean;
}
export interface ModelOption {
  value: string;
  label: string;
  hint?: string;
}
/** Catalog visibility is independent of authentication and model access. */
export interface ModelCatalog {
  source: 'cli' | 'cache' | 'unknown';
  ids: string[];
  hidden?: string[];
}
export interface RolePolicy {
  role: RoleId;
  writeScope: WriteScope;
  sessionDir: string;
  reportDir: string;
  reportDraft?: string;
  /** Opt in to the fixed Advisor drafts or a worker's own read-only input. */
  fileRuleInstance?: string;
  advisorInstance?: string;
  autoReview?: true;
  builderInstance?: string;
  builderFiles?: string[];
}
export interface BuildRequest extends RolePolicy {
  mode: RoleMode;
  model: string;
  prompt: string;
  cwd: string;
  workspaceDir: string;
  sessionId: string;
  contractPath: string;
  dsqCommand: string;
}
export interface BuiltCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  approvalPolicy?: 'never' | 'on-request' | 'auto-review';
}
export type AuthStatus = 'verified' | 'required' | 'unknown';
export interface AdapterInstallSpec {
  readonly kind: 'npm' | 'manual';
  readonly package?: string;
  readonly minimumNode?: number;
  readonly hint: string;
  readonly login: string;
  readonly docs?: string;
}
export interface DeclarativeAdapterManifest {
  version: 1;
  id: string;
  displayName: string;
  familyHint: string;
  isolation: IsolationLevel;
  binary: string;
  install: AdapterInstallSpec;
  auth?: { args: string[]; requiredPattern?: string };
  models?: string[];
  argv: {
    base: string[];
    modelFlag?: string;
    advisor?: string[];
    builder?: string[];
    reviewer?: string[];
    readonly?: string[];
  };
}
export interface Adapter {
  readonly id: string;
  readonly displayName: string;
  readonly familyHint: string;
  readonly isolation: IsolationLevel;
  readonly install: AdapterInstallSpec;
  readonly advisorHint?: string;
  readonly builtin?: boolean;
  readonly reviewerCwd?: 'report_dir';
  readonly builderCwd?: 'scratch';
  supportsAutoReview?(env: NodeJS.ProcessEnv): Promise<boolean>;
  readonly advisorRequests?: 'files' | 'directory';
  /** Launch rules and selection identity. An explicit [] revokes prior grants, undefined retains CLI defaults. */
  toolPolicy?(request: RolePolicy): string[] | undefined;
  /** Optional process-local rules. Model selection never grants a tool permission. */
  canUseRoleFiles?(dir: string, env: NodeJS.ProcessEnv, role: RoleId): boolean | Promise<boolean>;
  readonly commandModel?: boolean;
  validateModel?(model: string): void;
  checkBinary(model?: string, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; path?: string; version?: string; bin?: string }>;
  checkAuth(env?: NodeJS.ProcessEnv): Promise<AuthStatus>;
  modelCatalog?(env: NodeJS.ProcessEnv, timeout?: number): Promise<ModelCatalog>;
  listModels(role: RoleId, env?: NodeJS.ProcessEnv, catalog?: ModelCatalog): Promise<ModelOption[]>;
  build(req: BuildRequest): BuiltCommand;
}
export function baseDeltaSquadEnv(req: BuildRequest): Record<string, string> {
  return {
    DELTASQUAD_PROJECT_DIR: req.workspaceDir,
    DELTASQUAD_SESSION: req.sessionId,
    DELTASQUAD_SESSION_DIR: req.sessionDir,
    DELTASQUAD_REPORT_DIR: req.reportDir,
    DELTASQUAD_ROLE: req.role,
    DELTASQUAD_ROLE_CONTRACT: req.contractPath,
    DELTASQUAD_DSQ_BIN: req.dsqCommand,
  };
}
export function modelOptions(suggestions: string[], catalog?: ModelCatalog): ModelOption[] {
  const visible = new Set(catalog?.ids);
  const choices = new Set([...suggestions, ...visible]);
  for (const id of catalog?.hidden ?? []) choices.delete(id);
  return [...choices].filter(id => catalog?.source !== 'cli' || visible.has(id)).map(value => ({
    value, label: value,
    hint: !visible.has(value) ? 'Static suggestion · unverified'
      : catalog?.source === 'cli' ? 'Listed by CLI' : 'Cached · unverified',
  }));
}
export const ROLE_DEFS: Record<RoleId, { label: string; mode: RoleMode; writeScope: WriteScope }> = {
  advisor: { label: 'α Advisor', mode: 'advisor', writeScope: 'session_dir' },
  builder: { label: 'β Builder', mode: 'worker', writeScope: 'workspace' },
  reviewer: { label: 'γ Reviewer', mode: 'worker', writeScope: 'report_dir' },
};
export const squadRoles = roleIds.map(role => ROLE_DEFS[role].label).join(' · ');
export function configDir(env = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  return platform === 'win32' ? path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'deltasquad')
    : path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'deltasquad');
}
export function stateRoot(env = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  return platform === 'win32' ? path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'deltasquad')
    : path.posix.join(env.XDG_STATE_HOME || path.posix.join(home, '.local', 'state'), 'deltasquad');
}
export function canonicalWorkspace(workspace: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const resolved = platform === process.platform && existsSync(workspace) ? realpathSync(workspace) : p.resolve(workspace);
  return platform === 'win32' ? (resolved.length > p.parse(resolved).root.length ? resolved.replace(/[\\/]+$/, '') : resolved).toLowerCase() : resolved;
}
export function ws6(workspace: string, platform: NodeJS.Platform = process.platform): string {
  return sha256(canonicalWorkspace(workspace, platform)).slice(0, 6);
}
function validRoleConfig(item: RoleConfig | undefined): boolean {
  return !!item && isAdapterId(item.cli) && typeof item.model === 'string';
}
// Only identify complete old records. Translating their keys would invalidate approved plans.
export function hasPreviousRoles(roles: unknown): boolean {
  return !!roles && typeof roles === 'object' && Object.keys(roles).length === 3
    && ['lead', 'builder', 'auditor'].every(key => validRoleConfig((roles as Record<string, RoleConfig>)[key]));
}
export function validateConfig(value: unknown): GlobalConfig {
  const config = value as GlobalConfig;
  if (!config || config.version !== 1 || !config.roles || Object.keys(config).some(k => !['version', 'roles'].includes(k))) {
    throw new Error('Invalid configuration: expected version 1 and roles');
  }
  if (hasPreviousRoles(config.roles)) throw new Error('Configuration uses the previous role schema. Expected advisor, builder and reviewer.');
  if (Object.keys(config.roles).length !== roleIds.length) throw new Error('Configuration requires exactly three roles');
  for (const role of roleIds) {
    if (!validRoleConfig(config.roles[role])) {
      throw new Error(`Invalid configuration for ${role}: cli and model strings required`);
    }
  }
  return config;
}
function writeNewFile(file: string, text: string): void {
  const descriptor = openSync(file, 'wx', 0o600);
  try {
    writeFileSync(descriptor, text);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
export function atomicWriteText(file: string, text: string, mode: 'replace' | 'create' = 'replace'): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeNewFile(temp, text);
    if (mode === 'create') linkSync(temp, file);
    else renameSync(temp, file);
    if (process.platform !== 'win32') {
      const directory = openSync(path.dirname(file), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}
export function atomicWriteJson(file: string, value: unknown): void {
  atomicWriteText(file, JSON.stringify(value, null, 2) + '\n');
}
export function readGlobalConfig(env = process.env): GlobalConfig {
  const file = path.join(configDir(env), 'config.json');
  try {
    return validateConfig(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    throw new Error(`Cannot read ${file}; run dsq setup. ${String(error)}`);
  }
}
export function writeGlobalConfig(config: GlobalConfig, env = process.env): void {
  atomicWriteJson(path.join(configDir(env), 'config.json'), validateConfig(config));
}
export function resolveAssetsDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, 'assets', 'roles', 'advisor.md'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Cannot locate DeltaSquad assets');
    dir = parent;
  }
  return path.join(dir, 'assets');
}
export function loadPresets(): Preset[] {
  const dir = path.join(resolveAssetsDir(), 'presets');
  return readdirSync(dir).filter(file => file.endsWith('.json')).map(file => {
    const preset = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as Preset;
    validateConfig({ version: 1, roles: preset.roles });
    if (!preset.name || !preset.title || !preset.description) throw new Error(`Invalid preset ${file}`);
    return preset;
  }).sort((a, b) => Number(Boolean(b.default)) - Number(Boolean(a.default)) || (a.order ?? 99) - (b.order ?? 99) || a.name.localeCompare(b.name));
}

interface StateLockHolder {
  version: 1;
  pid: number;
  birth: number;
  token: string;
  createdAt: number;
}
function removeStateLock(file: string, identity: Stats, token: string): boolean {
  try {
    const current = lstatSync(file);
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
    if (JSON.parse(readFileSync(file, 'utf8'))?.token !== token) return false;
    const checked = lstatSync(file);
    if (checked.dev !== identity.dev || checked.ino !== identity.ino) return false;
    unlinkSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}
export async function withStateLock<T>(lockFile: string, action: () => Promise<T>, keepWaiting?: () => boolean): Promise<T> {
  const file = path.resolve(lockFile);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return acquireStateLock(file, action, keepWaiting, Date.now() + 15000);
}
async function acquireStateLock<T>(file: string, action: () => Promise<T>, keepWaiting: (() => boolean) | undefined, deadline: number): Promise<T> {
  const owner: StateLockHolder = {
    version: 1, pid: process.pid, birth: performance.timeOrigin,
    token: randomUUID(), createdAt: Date.now(),
  };
  // A killed viewer must never leave a partially written lock at the public name.
  const staged = `${file}.${owner.token}.tmp`;
  let identity: Stats;
  try {
    writeNewFile(staged, JSON.stringify(owner) + '\n');
    identity = lstatSync(staged);
    await publishLock(file, staged, keepWaiting, deadline);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  try {
    unlinkSync(staged);
    return await action();
  } finally {
    if (!removeStateLock(file, identity, owner.token)) throw new Error(`State lock ownership changed: ${file}`);
  }
}
async function publishLock(file: string, staged: string, keepWaiting: (() => boolean) | undefined, deadline: number): Promise<void> {
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let busyRetries = 0;
  // Windows can keep a deleted lock busy until the last reader closes its handle.
  const retryBusy = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
      || busyRetries >= 10 || Date.now() >= deadline) throw error;
    busyRetries++;
    return pause(20);
  };
  for (;;) {
    if (keepWaiting && !keepWaiting()) throw new Error('Background view reconciliation stopped');
    // Unlike rename, a hard link fails if another process already holds the lock.
    try { linkSync(staged, file); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        await retryBusy(error);
        continue;
      }
      let identity: Stats;
      let holder: StateLockHolder;
      try {
        identity = lstatSync(file);
        if (!identity.isFile()) throw new Error(`Legacy or unknown state lock requires inspection: ${file}`);
        const record = readFileSync(file, 'utf8');
        try {
          holder = JSON.parse(record) as StateLockHolder;
          if (!holder || holder.version !== 1 || !Number.isSafeInteger(holder.pid) || holder.pid < 1
            || !Number.isFinite(holder.birth) || typeof holder.token !== 'string' || !holder.token
            || !Number.isFinite(holder.createdAt)) throw new Error('Invalid holder record');
        } catch {
          const current = lstatSync(file);
          if (current.dev !== identity.dev || current.ino !== identity.ino) continue;
          if (Date.now() - current.mtimeMs >= 500) throw new Error(`Malformed state lock: ${file}`);
          await pause(20);
          continue;
        }
      } catch (inspectionError) {
        if ((inspectionError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        await retryBusy(inspectionError);
        continue;
      }
      busyRetries = 0;
      let alive = holder.pid !== process.pid || holder.birth === performance.timeOrigin;
      if (holder.pid !== process.pid) {
        try { process.kill(holder.pid, 0); }
        catch (livenessError) { alive = (livenessError as NodeJS.ErrnoException).code !== 'ESRCH'; }
      }
      if (!alive) {
        // Two reapers must never both pass the identity check before either
        // unlinks. Recover an abandoned reaper the same way, on the same deadline.
        if (Date.now() >= deadline) throw new Error(`State lock recovery timed out: ${file}`);
        await acquireStateLock(file + '.reap', async () => {
          removeStateLock(file, identity, holder.token);
        }, keepWaiting, deadline);
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`State is locked by PID ${holder.pid}: ${file}`);
      await pause(25);
      continue;
    }
  }
}
