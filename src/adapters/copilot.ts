import { binaryCheck } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';

function reviewerPolicy(reportDir: string) {
  if (/[()\r\n]/.test(reportDir)) throw new Error('Path cannot be represented safely in tool policy');
  return ['--add-dir', reportDir, `--allow-tool=write(${reportDir})`];
}
export const copilot: Adapter = {
  id: 'copilot', displayName: 'GitHub Copilot', familyHint: 'multi', isolation: 'tool-policy',
  builtin: true, reviewerPolicy,
  install: {
    kind: 'npm', package: '@github/copilot', minimumNode: 22,
    hint: 'npm install -g @github/copilot',
    login: 'Launch copilot and complete its official sign-in',
    docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
  },
  checkBinary: (_model, env) => binaryCheck('copilot', env),
  async checkAuth() { return 'unknown'; },
  async listModels() { return modelOptions(['claude-sonnet-4.5', 'gpt-5', 'gemini-2.5-pro']); },
  build(req) {
    const argv = ['copilot', ...(req.model ? ['--model', req.model] : []), '--mode', 'interactive'];
    if (req.writeScope === 'report_dir') argv.push(...reviewerPolicy(req.reportDir));
    argv.push('-i', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
