import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { binaryCheck, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter, type ModelCatalog } from '../config.js';
import { assertDraftTarget } from '../shared/assignment-paths.js';
import { parseCatalog } from './shared/catalog.js';
const recommended = ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)'];

// Only this interactive combination has been exercised with a file-scoped grant.
// A session allow list replaces the CLI allow list. Never transmit user rules.
function safeDirectory(dir: string) {
  return path.isAbsolute(dir) && path.resolve(dir) === dir && !/[(),*?[\]\\\x00-\x1f\x7f]/.test(dir);
}
async function canStageReview(dir: string, model: string, env: NodeJS.ProcessEnv) {
  if (process.platform !== 'darwin' || !env.HOME || model !== 'gemini-4-hydrogen-high' || !safeDirectory(dir)) return false;
  const version = await execSafe('agy', ['--version'], { env, timeout: 3000 });
  if (!version.ok || version.stdout.trim() !== '1.5.31') return false;
  // This CLI can prefer Allow over an identical Ask target. Keep interactive
  // review if we cannot establish that the user's CLI policy has no Ask rules.
  try {
    const file = path.join(env.HOME, '.gemini', 'antigravity-cli', 'settings.json');
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return true;
    if (!entry.isFile()) return false;
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    const ask = settings.permissions?.ask;
    return (ask === undefined || (Array.isArray(ask) && !ask.length)) && settings.toolPermission !== 'strict';
  } catch { return false; }
}

function reviewerPolicy(dir: string, draft?: string): string[] {
  if (!draft) return [];
  assertDraftTarget(dir, draft);
  if (!safeDirectory(dir)) throw new Error('Invalid Reviewer draft path');
  return ['--settings', JSON.stringify({ permissions: { allow: [`write_file(${draft})`] } })];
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
  builtin: true, canStageReview, reviewerPolicy,
  install: {
    kind: 'manual', minimumNode: 20,
    hint: 'Install Antigravity CLI from https://antigravity.google/',
    login: 'Launch agy and complete Google sign-in',
    docs: 'https://antigravity.google/docs/getting-started/?tab=cli',
  },
  advisorHint: 'Allow hc in the CLI policy, or pre-launch workers: dsq start --with builder=1,reviewer=1',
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
    if (req.writeScope === 'report_dir') argv.push(...reviewerPolicy(req.reportDir, req.reportDraft));
    argv.push('--prompt-interactive', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
