import { resolveExecutable, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
const recommended = ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)'];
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
  async listModels(_role, env = process.env) {
    const result = await execSafe('agy', ['models'], { env, timeout: 10000 });
    let discovered: string[] = [];
    if (result.ok) {
      try {
        const parsed = JSON.parse(result.stdout);
        const items = Array.isArray(parsed) ? parsed : parsed.models;
        if (Array.isArray(items)) {
          discovered = items.map(item => typeof item === 'string' ? item : item.id ?? item.name)
            .filter((v): v is string => typeof v === 'string' && Boolean(v));
        }
      } catch {
        discovered = result.stdout.split(/\r?\n/)
          .map(line => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/^\s*[-*]\s*/, '').trim())
          .filter(Boolean);
      }
    }
    return modelOptions([...recommended, ...discovered], recommended.length);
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
