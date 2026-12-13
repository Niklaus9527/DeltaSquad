import { resolveExecutable, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter, type ModelCatalog } from '../config.js';
import { parseCatalog } from './shared/catalog.js';
const recommended = ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)'];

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
  builtin: true,
  install: {
    kind: 'manual', minimumNode: 20,
    hint: 'Install Antigravity CLI from https://antigravity.google/',
    login: 'Launch agy and complete Google sign-in',
    docs: 'https://antigravity.google/docs/getting-started/?tab=cli',
  },
  leadHint: 'Allow hc in the CLI policy, or pre-launch workers: dsq start --with builder=1,auditor=1',
  async checkBinary(_model, env = process.env) {
    const path = resolveExecutable('agy', env);
    return { ok: Boolean(path), path, bin: 'agy' };
  },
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
    argv.push('--prompt-interactive', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
