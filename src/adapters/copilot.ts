import { resolveExecutable } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
export const copilot: Adapter = {
  id: 'copilot', displayName: 'GitHub Copilot', familyHint: 'multi', isolation: 'tool-policy',
  builtin: true,
  install: {
    kind: 'npm', package: '@github/copilot', minimumNode: 22,
    hint: 'npm install -g @github/copilot',
    login: 'Launch copilot and complete its official sign-in',
    docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
  },
  async checkBinary(_model, env = process.env) {
    const path = resolveExecutable('copilot', env);
    return { ok: Boolean(path), path, bin: 'copilot' };
  },
  async checkAuth() { return 'unknown'; },
  async listModels() { return modelOptions(['claude-sonnet-4.5', 'gpt-5', 'gemini-2.5-pro']); },
  build(req) {
    const argv = ['copilot', ...(req.model ? ['--model', req.model] : []), '--mode', 'interactive'];
    if (req.writeScope === 'report_dir') {
      if (/[()\r\n]/.test(req.reportDir)) throw new Error('Path cannot be represented safely in tool policy');
      argv.push('--add-dir', req.reportDir, `--allow-tool=write(${req.reportDir})`);
      if (req.parentTerminalId && /^[a-zA-Z0-9/_-]+$/.test(req.parentTerminalId)) argv.push(`--allow-tool=shell(hc send ${req.parentTerminalId}:*)`);
    }
    argv.push('-i', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
