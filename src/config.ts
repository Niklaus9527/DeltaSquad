import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, realpathSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type RoleId = 'lead' | 'builder' | 'auditor';
export type RoleMode = 'lead' | 'worker';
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
export interface BuildRequest {
  role: RoleId;
  mode: RoleMode;
  writeScope: WriteScope;
  model: string;
  prompt: string;
  cwd: string;
  workspaceDir: string;
  sessionId: string;
  sessionDir: string;
  reportDir: string;
  contractPath: string;
  dsqCommand: string;
  parentTerminalId?: string;
}
export interface BuiltCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}
export interface Adapter {
  readonly id: string;
  readonly displayName: string;
  readonly familyHint: string;
  readonly installHint: string;
  readonly isolation: IsolationLevel;
  readonly leadHint?: string;
  checkBinary(model?: string): Promise<{ ok: boolean; path?: string; version?: string; bin?: string }>;
  listModels(role: RoleId): Promise<ModelOption[]>;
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
export function modelOptions(values: string[], recommendedCount = values.length): ModelOption[] {
  return [...new Set(values)].map((value, i) => ({
    value, label: value,
    ...(i < recommendedCount ? { hint: 'Recommended' } : {}),
  }));
}
export const roleIds: RoleId[] = ['lead', 'builder', 'auditor'];
export const ROLE_DEFS: Record<RoleId, { label: string; mode: RoleMode; writeScope: WriteScope }> = {
  lead: { label: 'α Lead', mode: 'lead', writeScope: 'session_dir' },
  builder: { label: 'β Builder', mode: 'worker', writeScope: 'workspace' },
  auditor: { label: 'γ Auditor', mode: 'worker', writeScope: 'report_dir' },
};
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
  return createHash('sha256').update(canonicalWorkspace(workspace, platform)).digest('hex').slice(0, 6);
}
export function validateConfig(value: unknown): GlobalConfig {
  const config = value as GlobalConfig;
  if (!config || config.version !== 1 || !config.roles || Object.keys(config).some(k => !['version', 'roles'].includes(k))) {
    throw new Error('Invalid configuration: expected version 1 and roles');
  }
  if (Object.keys(config.roles).length !== 3) throw new Error('Configuration requires exactly three roles');
  for (const role of roleIds) {
    const item = config.roles[role];
    if (!item || typeof item.cli !== 'string' || !/^[a-z][a-z0-9-]*$/.test(item.cli) || typeof item.model !== 'string') {
      throw new Error(`Invalid configuration for ${role}: cli and model strings required`);
    }
  }
  return config;
}
export function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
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
  while (!existsSync(path.join(dir, 'assets', 'roles', 'lead.md'))) {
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
