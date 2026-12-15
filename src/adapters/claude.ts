import { binaryCheck, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
import { assertDraftTarget } from '../shared/assignment-paths.js';
import { canTargetFile, literalToolPath } from './shared/permissions.js';

const fileTools = 'Read,Glob,Grep,LS';
const readTools = `${fileTools},Bash(git status),Bash(git diff),Bash(git diff --cached),Bash(git log)`;
const policyPath = (value: string) => {
  if (!literalToolPath(value)) throw new Error('Path cannot be represented safely in tool policy');
  return value.replace(/\\/g, '/').replace(/\/$/, '');
};
function reviewerPolicy(reportDir: string, draft?: string) {
  const flags = ['--disallowedTools', 'NotebookEdit', '--allowedTools'];
  if (!draft) return [...flags, readTools];
  assertDraftTarget(reportDir, draft);
  // Edit covers both edits and writes. A leading // anchors the rule at the filesystem root.
  const absolute = policyPath(draft).replace(/^([a-z]):\//i, (_, drive: string) => '/' + drive.toLowerCase() + '/');
  return [...flags, `${readTools},Edit(/${absolute})`];
}
export const claude: Adapter = {
  id: 'claude', displayName: 'Claude Code', familyHint: 'anthropic', isolation: 'tool-policy',
  builtin: true, reviewerPolicy, canStageReview: canTargetFile,
  install: {
    kind: 'npm', package: '@anthropic-ai/claude-code', minimumNode: 22,
    hint: 'npm install -g @anthropic-ai/claude-code',
    login: 'Launch claude and complete its official sign-in',
    docs: 'https://code.claude.com/docs/en/overview',
  },
  checkBinary: (_model, env) => binaryCheck('claude', env),
  async checkAuth(env = process.env) {
    const result = await execSafe('claude', ['auth', 'status', '--json'], { env, timeout: 5000 });
    if (result.ok) return 'verified';
    if (result.code === 1 && /not logged in|not authenticated|"loggedIn"\s*:\s*false/i.test(result.stdout + result.stderr)) return 'required';
    return 'unknown';
  },
  async listModels() { return modelOptions(['claude-opus-5-5', 'claude-sonnet-5-5']); },
  build(req) {
    const argv = ['claude', ...(req.model ? ['--model', req.model] : []), '--append-system-prompt', req.prompt];
    if (req.writeScope === 'report_dir') argv.push(...reviewerPolicy(req.reportDir, req.reportDraft));
    else if (req.writeScope === 'readonly') argv.push('--disallowedTools', 'Edit,Write,NotebookEdit', '--allowedTools', readTools);
    else if (req.mode === 'advisor') {
      const dir = policyPath(req.sessionDir);
      const tools = `${fileTools},Bash(git status*),Bash(git diff*),Bash(git log*),Bash(hc *),Bash(herdr *),Bash(dsq *),Bash(deltasquad *)`;
      argv.push('--allowedTools', `${tools},Write(${dir}/**),Edit(${dir}/**)`);
    }
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
