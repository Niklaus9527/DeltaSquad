import { resolveExecutable, execSafe } from '../hc.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { baseDeltaSquadEnv, modelOptions, type Adapter, type ModelCatalog } from '../config.js';
import { parseCatalog } from './shared/catalog.js';

async function modelCatalog(env: NodeJS.ProcessEnv, timeout = 5000): Promise<ModelCatalog> {
  const result = await execSafe('codex', ['debug', 'models'], { env, timeout });
  const current = result.ok && parseCatalog(result.stdout, 'cli');
  if (current) return current;
  const home = env.CODEX_HOME || path.join(env.HOME || env.USERPROFILE || homedir(), '.codex');
  try {
    const cached = parseCatalog(readFileSync(path.join(home, 'models_cache.json'), 'utf8'), 'cache');
    if (cached) return cached;
  } catch { /* A cache is optional. Never create or repair it here. */ }
  return { source: 'unknown', ids: [] };
}

export function tomlQuote(value: string): string {
  return '"' + value.replace(/["\\\x00-\x1f\x7f]/g, char => {
    const escapes: Record<string, string> = {
      '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t',
    };
    return escapes[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  }) + '"';
}
export const codex: Adapter = {
  id: 'codex', displayName: 'Codex',
  familyHint: 'openai', isolation: 'os-sandbox',
  builtin: true, auditorCwd: 'report_dir',
  install: {
    kind: 'npm', package: '@openai/codex', minimumNode: 20,
    hint: 'npm install -g @openai/codex',
    login: 'Launch codex and complete its official sign-in',
    docs: 'https://developers.openai.com/codex/auth/',
  },
  async checkBinary(_model, env = process.env) {
    const path = resolveExecutable('codex', env);
    return { ok: Boolean(path), path, bin: 'codex' };
  },
  async checkAuth(env = process.env) {
    const result = await execSafe('codex', ['login', 'status'], { env, timeout: 5000 });
    if (result.ok) return 'verified';
    if (result.code === 1 && /not logged in|not authenticated/i.test(result.stdout + result.stderr)) return 'required';
    return 'unknown';
  },
  modelCatalog,
  async listModels(role, env = process.env, catalog) {
    const recommended = role === 'auditor'
      ? ['gpt-6.1-terra', 'gpt-6.1-sol'] : ['gpt-6.1-sol', 'gpt-6.1-terra'];
    return modelOptions(recommended, catalog ?? await modelCatalog(env));
  },
  build(req) {
    const argv = ['codex', '--no-daemon', '--no-alt-screen'];
    const report = req.writeScope === 'report_dir';
    if (report) argv.push('-C', req.reportDir);
    argv.push('-s', req.writeScope === 'readonly' ? 'read-only' : 'workspace-write',
      '-a', 'on-request', '-c', 'check_for_update_on_startup=false');
    if (req.writeScope !== 'readonly') argv.push('-c', 'sandbox_workspace_write.network_access=false');
    argv.push('-c', `developer_instructions=${tomlQuote(req.prompt)}`);
    if (req.model) argv.push('-m', req.model);
    if (req.mode === 'lead') argv.push(req.prompt);
    return { argv, cwd: report ? req.reportDir : req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
