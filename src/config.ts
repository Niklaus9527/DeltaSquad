import { atomicWriteJson } from './shared/files.js';
import { roleIds, type RoleId, type RoleConfig, type RoleMode, type WriteScope, type BuildRequest, type ModelCatalog, type ModelOption } from './core/ports/agent.js';
import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { sha256 } from './shared/hash.js';
import { isAdapterId } from './shared/validation.js';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
