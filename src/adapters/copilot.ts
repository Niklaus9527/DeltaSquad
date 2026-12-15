import { binaryCheck } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter, type RolePolicy } from '../config.js';
import { canTargetFile, roleFiles } from './shared/permissions.js';

function toolPolicy(req: RolePolicy) {
  const files = roleFiles(req);
  if (!files.length && req.role !== 'reviewer') return;
  // --add-dir also trusts skills and agents in that directory.
  const tool = req.role === 'builder' ? 'read' : 'write';
  return files.map(file => `--allow-tool=${tool}(${file})`);
}
export const copilot: Adapter = {
  id: 'copilot', displayName: 'GitHub Copilot', familyHint: 'multi', isolation: 'tool-policy',
  builtin: true, toolPolicy, canUseRoleFiles: canTargetFile,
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
    argv.push(...(toolPolicy(req) ?? []));
    argv.push('-i', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
