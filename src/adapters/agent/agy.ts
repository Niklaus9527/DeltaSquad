import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { binaryCheck, execSafe } from '../../shared/process.js';
import { baseDeltaSquadEnv, modelOptions } from '../../config.js';
import { type AgentDriver, type ModelCatalog, type RoleId, type RolePolicy } from '../../core/ports/agent.js';
import { parseCatalog } from './shared/catalog.js';
import { launchSettings } from '../../shared/assignment-paths.js';
import { canTargetFile, roleFiles } from './shared/permissions.js';
const recommended = ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)'];

// Drive letters are discarded by this CLI's path matcher. Only grant a path
// that still identifies the same file after normalization.
function exactTarget(dir: string) {
  return dir.startsWith('/') && canTargetFile(dir);
}

// --settings replaces lists. Never let a generated Allow outrank an explicit Ask.
function permissions(env: NodeJS.ProcessEnv, role: RoleId) {
  if (!env.HOME || !path.isAbsolute(env.HOME)) return;
  try {
    const file = path.join(env.HOME, '.gemini', 'antigravity-cli', 'settings.json');
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return { allow: [], deny: [] };
    if (!entry.isFile()) return;
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) || settings.toolPermission === 'strict') return;
    const policy = settings.permissions === undefined ? {} : settings.permissions;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return;
    const { ask = [], allow = [], deny = [] } = policy;
    const valid = (list: unknown): list is string[] => Array.isArray(list)
      && list.every(rule => typeof rule === 'string' && rule.trim() && !/[\x00-\x1f\x7f]/.test(rule));
    if (!valid(ask) || ask.length || !valid(allow) || !valid(deny)) return;
    return { allow: role === 'reviewer' ? [] : allow, deny };
  } catch { return; }
}

async function canUseRoleFiles(dir: string, env: NodeJS.ProcessEnv, role: RoleId) {
  const policy = permissions(env, role);
  if (!exactTarget(dir) || !policy) return false;
  const help = await execSafe('agy', ['--help'], { env, timeout: 3000 });
  const flags = help.stdout + '\n' + help.stderr;
  const settings = flags.match(/^[ \t]*--settings(?:[ \t=].*)?$/m)?.[0];
  return help.ok && !!settings && (!(policy.allow.length || policy.deny.length) || /\bfile path\b/i.test(settings))
    && (role !== 'reviewer' || /^[ \t]*--mode[ \t=].*\bplan\b/m.test(flags));
}

function nativeRules(req: RolePolicy) {
  const files = roleFiles(req);
  if (!files.every(rule => exactTarget(rule.file))) throw new Error('Invalid role file path');
  return files.map(({ file, access }) => `${access}_file(${file})`);
}

function sessionSettings(req: RolePolicy, env: NodeJS.ProcessEnv) {
  const policy = permissions(env, req.role);
  if (!policy) throw new Error('Role policy changed during startup');
  if (!policy.allow.length && !policy.deny.length) return;
  const allow = [...new Set([...policy.allow, ...nativeRules(req)])];
  return JSON.stringify({ permissions: { allow, deny: policy.deny } });
}

function toolPolicy(req: RolePolicy) {
  const allow = nativeRules(req);
  if (!allow.length) return;
  if (req.settingsFile && (!req.fileRuleInstance || req.settingsFile !== path.join(req.sessionDir, launchSettings(req.fileRuleInstance)))) {
    throw new Error('Invalid role settings path');
  }
  return ['--settings', req.settingsFile ?? JSON.stringify({ permissions: { allow } })];
}

// Newer catalogs print ID<TAB>label. Older setups may have saved the
// entire row. Preserve plain names (including spaces) and custom IDs.
function modelId(value: string) {
  return /^([a-zA-Z0-9][\w./:-]*)\t[^\x00-\x1f\x7f]+$/.exec(value)?.[1] ?? value;
}

async function modelCatalog(env: NodeJS.ProcessEnv, timeout = 5000): Promise<ModelCatalog> {
  const result = await execSafe('agy', ['models'], { env, timeout });
  if (result.ok) {
    const catalog = parseCatalog(result.stdout, 'cli');
    if (catalog) return catalog;
    // Older versions print a plain list. Never treat a broken JSON object as model IDs.
    const text = result.stdout.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (text && !/^[\[{]/.test(text)) {
      const ids = text.split(/\r?\n/).map(line => modelId(line.replace(/^\s*[-*]\s*/, '').trim())).filter(Boolean);
      if (ids.length) return { source: 'cli', ids: [...new Set(ids)] };
    }
  }
  return { source: 'unknown', ids: [] };
}
export const agy: AgentDriver = {
  id: 'agy', displayName: 'Antigravity',
  familyHint: 'gemini', isolation: 'soft-policy',
  builtin: true, canUseRoleFiles, sessionSettings, toolPolicy, advisorRequests: 'files',
  install: {
    kind: 'manual', minimumNode: 20,
    hint: 'Install Antigravity CLI from https://antigravity.google/',
    login: 'Launch agy and complete Google sign-in',
    docs: 'https://antigravity.google/docs/getting-started/?tab=cli',
  },
  advisorHint: 'Use native file tools for drafts. CLI commands may still need confirmation.',
  checkBinary: (_model, env) => binaryCheck('agy', env),
  async checkAuth() { return 'unknown'; },
  modelCatalog, modelId,
  async listModels(_role, env = process.env, catalog) {
    return modelOptions(recommended, catalog ?? await modelCatalog(env));
  },
  build(req) {
    const argv = ['agy', ...(req.model ? ['--model', modelId(req.model)] : [])];
    if (req.writeScope === 'report_dir' || req.writeScope === 'readonly') {
      argv.push('--mode', 'plan');
    }
    argv.push(...(toolPolicy(req) ?? []));
    argv.push('--prompt-interactive', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
