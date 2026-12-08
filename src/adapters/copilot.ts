import { binaryCheck } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
export const copilot: Adapter = {
  id: 'copilot', displayName: 'GitHub Copilot', familyHint: 'multi', isolation: 'tool-policy',
  installHint: 'npm install -g @github/copilot',
  checkBinary: () => binaryCheck('copilot'),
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
