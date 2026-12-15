import { binaryCheck, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
import { assertDraftTarget } from '../shared/assignment-paths.js';

const fileTools = 'Read,Glob,Grep,LS';
const readTools = `${fileTools},Bash(git status),Bash(git diff),Bash(git diff --cached),Bash(git log)`;
const policyPath = (value: string) => {
  const normalized = value.replace(/\\/g, '/').replace(/\/$/, '');
  if (/[(),*?\[\]\r\n]/.test(normalized)) throw new Error('Path cannot be represented safely in tool policy');
  return normalized;
};
function reviewerPolicy(reportDir: string, draft?: string) {
  // Keep the original fingerprint for already running direct-write processes.
  let target = policyPath(reportDir) + '/**';
  if (draft) {
    assertDraftTarget(reportDir, draft);
    if (process.platform !== 'win32' && draft.includes('\\')) throw new Error('Invalid Reviewer draft path');
    // Claude Code anchors / at the settings source and // at the filesystem root.
    const absolute = policyPath(draft).replace(/^([a-z]):\//i, (_, drive: string) => '/' + drive.toLowerCase() + '/');
    target = '/' + absolute;
  }
  return ['--disallowedTools', 'NotebookEdit', '--allowedTools', `${readTools},Write(${target}),Edit(${target})`];
}
export const claude: Adapter = {
  id: 'claude', displayName: 'Claude Code', familyHint: 'anthropic', isolation: 'tool-policy',
  builtin: true, reviewerPolicy,
  async canStageReview(dir) {
    return process.platform === 'win32' ? /^[A-Z]:\\/i.test(dir) : !dir.includes('\\');
  },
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
