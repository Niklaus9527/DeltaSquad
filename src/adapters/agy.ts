import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { binaryCheck, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter, type ModelCatalog, type RoleId, type RolePolicy } from '../config.js';
import { parseCatalog } from './shared/catalog.js';
import { canTargetFile, roleFiles } from './shared/permissions.js';
const recommended = ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)'];

// Drive letters are discarded by this CLI's path matcher. Only grant a path
// that still identifies the same file after normalization.
function exactTarget(dir: string) {
  return dir.startsWith('/') && canTargetFile(dir);
}

function permitsSessionRule(home: string, role: RoleId) {
  // This CLI can prefer Allow over an identical Ask target. Keep interactive
  // review if we cannot establish that the user's CLI policy has no Ask rules.
  try {
    const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return true;
    if (!entry.isFile()) return false;
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
    if (settings.permissions !== undefined && (!settings.permissions
      || typeof settings.permissions !== 'object' || Array.isArray(settings.permissions))) return false;
    const ask = settings.permissions?.ask;
    // Session settings replace the allow list. Preserve existing choices for
    // planning and development instead of silently removing working grants.
    const allow = settings.permissions?.allow;
    if (role !== 'reviewer' && allow !== undefined && (!Array.isArray(allow) || allow.length)) return false;
    return (ask === undefined || (Array.isArray(ask) && !ask.length)) && settings.toolPermission !== 'strict';
  } catch { return false; }
}

async function canUseRoleFiles(dir: string, env: NodeJS.ProcessEnv, role: RoleId) {
  if (!exactTarget(dir) || !env.HOME || !path.isAbsolute(env.HOME) || !permitsSessionRule(env.HOME, role)) return false;
  // Probe optional switches at launch. Help can be printed on either stream.
  const help = await execSafe('agy', ['--help'], { env, timeout: 3000 });
  const flags = help.stdout + '\n' + help.stderr;
  return help.ok && /^[ \t]*--settings(?:[ \t=]|$)/m.test(flags)
    && (role !== 'reviewer' || /^[ \t]*--mode[ \t=].*\bplan\b/m.test(flags));
}

function toolPolicy(req: RolePolicy) {
  const files = roleFiles(req);
  if (!files.length) return;
  if (!files.every(rule => exactTarget(rule.file))) throw new Error('Invalid role file path');
  const allow = files.map(({ file, access }) => `${access}_file(${file})`);
  return ['--settings', JSON.stringify({ permissions: { allow } })];
}

async function modelCatalog(env: NodeJS.ProcessEnv, timeout = 5000): Promise<ModelCatalog> {
  const result = await execSafe('agy', ['models'], { env, timeout });
  if (result.ok) {
    const catalog = parseCatalog(result.stdout, 'cli');
    if (catalog) return catalog;
    // Older versions print a plain list. Never treat a broken JSON object as model IDs.
    const text = result.stdout.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (text && !/^[\[{]/.test(text)) {
      const ids = text.split(/\r?\n/).map(line => line.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean);
      if (ids.length) return { source: 'cli', ids: [...new Set(ids)] };
    }
  }
  return { source: 'unknown', ids: [] };
}
export const agy: Adapter = {
  id: 'agy', displayName: 'Antigravity',
  familyHint: 'gemini', isolation: 'soft-policy',
  builtin: true, canUseRoleFiles, toolPolicy, advisorRequests: 'files',
  install: {
    kind: 'manual', minimumNode: 20,
    hint: 'Install Antigravity CLI from https://antigravity.google/',
    login: 'Launch agy and complete Google sign-in',
    docs: 'https://antigravity.google/docs/getting-started/?tab=cli',
  },
  advisorHint: 'Use native file tools for drafts. CLI commands may still need confirmation.',
  checkBinary: (_model, env) => binaryCheck('agy', env),
  async checkAuth() { return 'unknown'; },
  modelCatalog,
  async listModels(_role, env = process.env, catalog) {
    return modelOptions(recommended, catalog ?? await modelCatalog(env));
  },
  build(req) {
    const argv = ['agy', ...(req.model ? ['--model', req.model] : [])];
    if (req.writeScope === 'report_dir' || req.writeScope === 'readonly') {
      argv.push('--mode', 'plan');
    }
    argv.push(...(toolPolicy(req) ?? []));
    argv.push('--prompt-interactive', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
