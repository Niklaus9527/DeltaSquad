import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { baseDeltaSquadEnv, canonicalWorkspace, configDir, modelOptions, ROLE_DEFS } from '../../config.js';
import { roleIds, type AgentDriver, type AuthStatus, type BuildRequest, type BuiltCommand, type DeclarativeAdapterManifest, type RoleConfig, type RoleId } from '../../core/ports/agent.js';
import { isAdapterId, isInstallableNpmName } from '../../shared/validation.js';
import { advisorFiles, builderScratch } from '../../shared/assignment-paths.js';
import { execSafe, binaryCheck } from '../../shared/process.js';
import { agy } from './agy.js';
import { codex } from './codex.js';
import { claude } from './claude.js';
import { copilot } from './copilot.js';
import { custom } from './custom.js';
import { builderTargets } from './shared/permissions.js';

export type { ModelOption, BuildRequest, BuiltCommand, AgentDriver, AuthStatus, AdapterInstallSpec, DeclarativeAdapterManifest } from '../../core/ports/agent.js';
export { baseDeltaSquadEnv, modelOptions } from '../../config.js';
export { binaryCheck, builderTargets };
export const adapters: Record<string, AgentDriver> = { agy, codex, claude, copilot, custom };

export function launchDirectory(adapter: AgentDriver, role: RoleId, worktree: string, reportDir: string, instance?: string): string {
  if (instance && role === 'advisor' && adapter.advisorRequests === 'directory') {
    return path.dirname(path.join(path.dirname(reportDir), advisorFiles(instance).request));
  }
  if (instance && role === 'builder' && adapter.builderCwd === 'scratch') {
    return path.join(path.dirname(reportDir), builderScratch(instance));
  }
  return canonicalWorkspace(role === 'reviewer' && adapter.reviewerCwd === 'report_dir' ? reportDir : worktree);
}

/** The registry independently validates the worktree or private role directory. */
export function buildAdapterCommand(adapter: AgentDriver, req: BuildRequest): BuiltCommand {
  const role = ROLE_DEFS[req.role];
  if (req.mode !== role.mode || (req.writeScope !== 'readonly' && req.writeScope !== role.writeScope)
    || (req.builderInstance !== undefined && (req.role !== 'builder' || req.writeScope !== 'workspace'
      || !adapter.builderCwd || req.workspaceDir !== req.cwd || req.reportDir !== path.join(req.sessionDir, 'reports')))
    || (req.builderFiles && (req.role !== 'builder' || req.writeScope !== 'workspace' || !req.fileRuleInstance
      || req.workspaceDir !== req.cwd || JSON.stringify(builderTargets(req.workspaceDir, req.builderFiles)) !== JSON.stringify(req.builderFiles)))
    || (req.advisorInstance !== undefined && (req.role !== 'advisor' || req.writeScope !== 'session_dir'
      || req.reportDir !== path.join(req.sessionDir, 'reports')
      || !adapter.advisorRequests || (adapter.advisorRequests === 'files' && req.advisorInstance !== req.fileRuleInstance)))
    || (req.reportDraft !== undefined && (req.writeScope !== 'report_dir' || !adapter.canUseRoleFiles))
    || (req.fileRuleInstance !== undefined && (!adapter.canUseRoleFiles || req.writeScope === 'readonly'
      || (req.role === 'reviewer' && !req.reportDraft)))) {
    throw new Error('AgentDriver permissions do not match the role');
  }
  if (req.writeScope === 'report_dir' && canonicalWorkspace(req.reportDir) !== path.join(canonicalWorkspace(req.sessionDir), 'reports')) {
    throw new Error('AgentDriver report directory must remain inside the session');
  }
  const cwd = req.writeScope === 'readonly' ? canonicalWorkspace(req.cwd)
    : launchDirectory(adapter, req.role, req.cwd, req.reportDir, req.builderInstance ?? req.advisorInstance);
  const command = adapter.build(req);
  if (!path.isAbsolute(command.cwd) || canonicalWorkspace(command.cwd) !== cwd) {
    throw new Error('AgentDriver launch directory differs from the resolved role directory');
  }
  return { ...command, cwd };
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${field} must be a non-empty string without NUL`);
  }
}
function tokens(value: unknown, field: string, nonempty = false): asserts value is string[] {
  if (!Array.isArray(value) || (nonempty && !value.length)
    || !value.every(token => typeof token === 'string' && !token.includes('\0'))) {
    throw new Error(`${field} must be ${nonempty ? 'a non-empty' : 'a'} string array without NUL`);
  }
}
function validateManifest(value: unknown): DeclarativeAdapterManifest {
  const item = object(value, 'manifest');
  if (item.version !== 1) throw new Error('version must be 1');
  text(item.id, 'id');
  if (!isAdapterId(item.id)) throw new Error('id must contain lowercase letters, digits and hyphens');
  if (Object.hasOwn(adapters, item.id)) throw new Error(`id ${item.id} is reserved for a built-in adapter`);
  text(item.displayName, 'displayName');
  text(item.familyHint, 'familyHint');
  if (typeof item.isolation !== 'string' || !['os-sandbox', 'tool-policy', 'soft-policy', 'prompt-only'].includes(item.isolation)) {
    throw new Error('isolation must be a supported isolation level');
  }
  text(item.binary, 'binary');
  if (!/^[a-zA-Z0-9._-]+$/.test(item.binary) || ['.', '..'].includes(item.binary)) {
    throw new Error('binary must be a plain executable name without paths');
  }
  const install = object(item.install, 'install');
  if (typeof install.kind !== 'string' || !['npm', 'manual'].includes(install.kind)) throw new Error('install.kind must be npm or manual');
  if (install.kind === 'npm' || install.package !== undefined) {
    text(install.package, 'install.package');
    if (!isInstallableNpmName(install.package)) {
      throw new Error('install.package must be a valid npm package name');
    }
  }
  text(install.hint, 'install.hint');
  text(install.login, 'install.login');
  if (install.minimumNode !== undefined && (!Number.isInteger(install.minimumNode) || Number(install.minimumNode) < 20)) {
    throw new Error('install.minimumNode must be an integer >= 20');
  }
  if (install.docs !== undefined) {
    text(install.docs, 'install.docs');
    let url: URL;
    try { url = new URL(install.docs); } catch { throw new Error('install.docs must be an HTTPS URL'); }
    if (url.protocol !== 'https:') throw new Error('install.docs must be an HTTPS URL');
  }
  if (item.auth !== undefined) {
    const auth = object(item.auth, 'auth');
    tokens(auth.args, 'auth.args', true);
    if (auth.args.some(arg => !arg.length)) throw new Error('auth.args must contain non-empty strings');
    if (auth.requiredPattern !== undefined) {
      if (typeof auth.requiredPattern !== 'string' || auth.requiredPattern.length > 200) {
        throw new Error('auth.requiredPattern must be a string of at most 200 characters');
      }
      try { new RegExp(auth.requiredPattern, 'i'); }
      catch { throw new Error('auth.requiredPattern must be a valid regular expression'); }
    }
  }
  if (item.models !== undefined) tokens(item.models, 'models');
  const argv = object(item.argv, 'argv');
  tokens(argv.base, 'argv.base', true);
  if (argv.base[0] !== item.binary) throw new Error('argv.base[0] must equal binary');
  if (argv.modelFlag !== undefined) text(argv.modelFlag, 'argv.modelFlag');
  // Dropping an unrecognized role could silently drop its isolation flags too.
  const variants = [...roleIds, 'readonly'];
  for (const key of Object.keys(argv)) {
    if (key !== 'base' && key !== 'modelFlag' && !variants.includes(key)) throw new Error(`Unsupported argv field: ${key}`);
  }
  for (const role of variants) {
    if (argv[role] !== undefined) tokens(argv[role], `argv.${role}`);
  }
  return item as unknown as DeclarativeAdapterManifest;
}

function compileAdapter(manifest: DeclarativeAdapterManifest, env: NodeJS.ProcessEnv): AgentDriver {
  const pattern = manifest.auth?.requiredPattern === undefined ? undefined : new RegExp(manifest.auth.requiredPattern, 'i');
  return {
    id: manifest.id, displayName: manifest.displayName, familyHint: manifest.familyHint,
    isolation: manifest.isolation, install: manifest.install, builtin: false,
    checkBinary: (_model, callEnv = env) => binaryCheck(manifest.binary, callEnv),
    async checkAuth(callEnv = env) {
      if (!manifest.auth) return 'unknown';
      const result = await execSafe(manifest.binary, manifest.auth.args, { env: callEnv, timeout: 5000 });
      if (result.ok) return 'verified';
      return result.code === 1 && pattern?.test(result.stdout + result.stderr) ? 'required' : 'unknown';
    },
    async listModels() { return modelOptions(manifest.models ?? []); },
    build(req) {
      const argv = [...manifest.argv.base];
      if (manifest.argv.modelFlag && req.model) argv.push(manifest.argv.modelFlag, req.model);
      argv.push(...(req.writeScope === 'readonly' ? manifest.argv.readonly ?? [] : manifest.argv[req.role] ?? []));
      const replacements: Record<string, string> = {
        PROMPT: req.prompt, MODEL: req.model, CWD: req.cwd, WORKSPACE_DIR: req.workspaceDir,
        SESSION_DIR: req.sessionDir, REPORT_DIR: req.reportDir,
      };
      return {
        argv: argv.map(token => token.replace(/\{(PROMPT|MODEL|CWD|WORKSPACE_DIR|SESSION_DIR|REPORT_DIR)\}/g,
          (_match, name: string) => replacements[name])),
        cwd: req.cwd, env: baseDeltaSquadEnv(req),
      };
    },
  };
}

export function loadUserAdapters(env = process.env): { adapters: Record<string, AgentDriver>; errors: string[] } {
  const loaded: Record<string, AgentDriver> = {};
  const errors: string[] = [];
  const directory = path.join(configDir(env), 'adapters');
  let files: string[];
  try { files = readdirSync(directory).filter(file => file.endsWith('.json')).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(`Cannot read adapters in ${directory}: ${String(error)}`);
    return { adapters: loaded, errors };
  }
  for (const name of files) {
    const file = path.join(directory, name);
    try {
      const manifest = validateManifest(JSON.parse(readFileSync(file, 'utf8')));
      if (Object.hasOwn(loaded, manifest.id)) throw new Error(`Duplicate adapter id: ${manifest.id}`);
      loaded[manifest.id] = compileAdapter(manifest, env);
    } catch (error) { errors.push(`${file}: ${String(error)}`); }
  }
  return { adapters: loaded, errors };
}
export function listAdapters(env = process.env): AgentDriver[] {
  return [...Object.values(adapters), ...Object.values(loadUserAdapters(env).adapters)];
}
export function adapterErrors(env = process.env): string[] {
  return loadUserAdapters(env).errors;
}
export function getAdapter(id: string, env = process.env): AgentDriver {
  if (Object.hasOwn(adapters, id)) return adapters[id];
  const loaded = loadUserAdapters(env);
  if (Object.hasOwn(loaded.adapters, id)) return loaded.adapters[id];
  throw new Error(`Unsupported CLI: ${id}${loaded.errors.length ? `; ${loaded.errors.join('; ')}` : ''}`);
}
export function validateRoleConfig(config: RoleConfig, env = process.env): void {
  getAdapter(config.cli, env).validateModel?.(config.model);
}
export async function authenticationStatus(id: string, env = process.env): Promise<AuthStatus> {
  return getAdapter(id, env).checkAuth(env);
}
