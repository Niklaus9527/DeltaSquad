import { binaryCheck } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
import { assertDraftTarget } from '../shared/assignment-paths.js';
import { canTargetFile } from './shared/permissions.js';

function reviewerPolicy(reportDir: string, draft?: string) {
  if (!draft) return [];
  assertDraftTarget(reportDir, draft);
  if (!canTargetFile(reportDir)) throw new Error('Invalid Reviewer draft path');
  // --add-dir also trusts skills and agents in that directory.
  return [`--allow-tool=write(${draft})`];
}
export const copilot: Adapter = {
  id: 'copilot', displayName: 'GitHub Copilot', familyHint: 'multi', isolation: 'tool-policy',
  builtin: true, reviewerPolicy, canStageReview: canTargetFile,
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
    if (req.writeScope === 'report_dir') argv.push(...reviewerPolicy(req.reportDir, req.reportDraft));
    argv.push('-i', req.prompt);
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
