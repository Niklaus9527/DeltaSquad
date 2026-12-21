import { binaryCheck, execSafe } from '../../shared/process.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { baseDeltaSquadEnv, modelOptions } from '../../config.js';
import { type AgentDriver, type ModelCatalog } from '../../core/ports/agent.js';
import { parseCatalog } from './shared/catalog.js';
import { advisorFiles, builderScratch } from '../../shared/assignment-paths.js';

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
export const codex: AgentDriver = {
  id: 'codex', displayName: 'Codex',
  familyHint: 'openai', isolation: 'os-sandbox',
  builtin: true, reviewerCwd: 'report_dir', builderCwd: 'scratch', advisorRequests: 'directory',
  install: {
    kind: 'npm', package: '@openai/codex', minimumNode: 20,
    hint: 'npm install -g @openai/codex',
    login: 'Launch codex and complete its official sign-in',
    docs: 'https://developers.openai.com/codex/auth/',
  },
  checkBinary: (_model, env) => binaryCheck('codex', env),
  async checkAuth(env = process.env) {
    const result = await execSafe('codex', ['login', 'status'], { env, timeout: 5000 });
    if (result.ok) return 'verified';
    if (result.code === 1 && /not logged in|not authenticated/i.test(result.stdout + result.stderr)) return 'required';
    return 'unknown';
  },
  modelCatalog,
  async listModels(role, env = process.env, catalog) {
    const recommended = role === 'reviewer'
      ? ['gpt-6.1-terra', 'gpt-6.1-sol'] : ['gpt-6.1-sol', 'gpt-6.1-terra'];
    return modelOptions(recommended, catalog ?? await modelCatalog(env));
  },
  build(req) {
    const argv = ['codex', '--no-daemon', '--no-alt-screen'];
    const report = req.writeScope === 'report_dir';
    const inbox = req.role === 'advisor' && req.advisorInstance && req.writeScope === 'session_dir'
      ? path.dirname(path.join(req.sessionDir, advisorFiles(req.advisorInstance).request)) : undefined;
    const approvalPolicy = req.mode === 'worker' || inbox ? 'never' : 'on-request';
    const scratch = req.role === 'builder' && req.writeScope === 'workspace' && req.builderInstance
      ? path.join(req.sessionDir, builderScratch(req.builderInstance)) : undefined;
    // The launch directory itself is writable. Anchor coordination in the
    // inbox so neither the project nor the approval ledger is a write root.
    const cwd = inbox ?? scratch ?? (report ? req.reportDir : req.cwd);
    if (report || scratch || inbox) argv.push('-C', cwd);
    // Open an empty DSQ directory, not a second trusted Git project. The
    // assigned worktree remains writable without loading its CLI startup files.
    if (scratch) argv.push('--add-dir', req.workspaceDir);
    argv.push('-s', req.writeScope === 'readonly' ? 'read-only' : 'workspace-write', '-a', approvalPolicy);
    argv.push('-c', 'check_for_update_on_startup=false');
    if (req.writeScope !== 'readonly') argv.push('-c', 'sandbox_workspace_write.network_access=false');
    argv.push('-c', `developer_instructions=${tomlQuote(req.prompt)}`);
    if (req.model) argv.push('-m', req.model);
    if (req.mode === 'advisor') argv.push('Start the DeltaSquad Advisor session.');
    return { argv, approvalPolicy, cwd, env: baseDeltaSquadEnv(req) };
  },
};
