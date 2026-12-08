import { binaryCheck } from '../hc.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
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
  installHint: 'npm install -g @openai/codex',
  checkBinary: () => binaryCheck('codex'),
  async listModels(role) {
    const recommended = role === 'auditor'
      ? ['gpt-6.1-terra', 'gpt-6.1-sol'] : ['gpt-6.1-sol', 'gpt-6.1-terra'];
    let discovered: string[] = [];
    try {
      const parsed = JSON.parse(readFileSync(path.join(homedir(), '.codex', 'models_cache.json'), 'utf8'));
      const items: unknown = Array.isArray(parsed) ? parsed : parsed.models;
      if (Array.isArray(items)) {
        discovered = items.map(item => item?.slug ?? item?.id)
          .filter((value): value is string => typeof value === 'string' && Boolean(value));
      }
    } catch { /* Missing or malformed cache leaves the recommended models available. */ }
    return modelOptions([...recommended, ...discovered], recommended.length);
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
