import { binaryCheck } from '../../shared/process.js';
import { baseDeltaSquadEnv } from '../../config.js';
import { type AgentDriver } from '../../core/ports/agent.js';
export function tokenizeCommand(raw: string): string[] {
  const args: string[] = [];
  let token = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char === '\\' && quote !== "'") {
      if (++i >= raw.length) throw new Error('Trailing backslash in custom command');
      token += raw[i];
      started = true;
    } else if (quote) {
      if (char === quote) quote = ''; else token += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) {
        args.push(token);
        token = '';
        started = false;
      }
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) throw new Error('Unmatched quote in custom command');
  if (started) args.push(token);
  return args;
}
export const custom: AgentDriver = {
  id: 'custom', displayName: 'Custom command',
  familyHint: 'custom', isolation: 'prompt-only',
  builtin: true, commandModel: true,
  install: {
    kind: 'manual',
    hint: 'Install the executable used by your custom command and add it to PATH.',
    login: 'Authenticate directly with your custom tool if required.',
  },
  validateModel(model) {
    if (!tokenizeCommand(model)[0]) throw new Error('Custom command requires an executable');
  },
  async checkBinary(model = '', env = process.env) {
    try {
      const [bin] = tokenizeCommand(model);
      if (!bin) return { ok: false };
      return await binaryCheck(bin, env);
    } catch {
      return { ok: false };
    }
  },
  async checkAuth() { return 'unknown'; },
  async listModels() { return []; },
  build(req) {
    const argv = tokenizeCommand(req.model).map(token => token.replaceAll('{PROMPT}', req.prompt));
    if (!argv[0]) throw new Error('Custom command requires an executable');
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
