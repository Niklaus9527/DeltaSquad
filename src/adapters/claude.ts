import { binaryCheck, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';

const fileTools = 'Read,Glob,Grep,LS';
const readTools = `${fileTools},Bash(git status),Bash(git diff),Bash(git diff --cached),Bash(git log)`;
const policyPath = (value: string) => {
  const normalized = value.replace(/\\/g, '/').replace(/\/$/, '');
  if (/[(),*?\[\]\r\n]/.test(normalized)) throw new Error('Path cannot be represented safely in tool policy');
  return normalized;
};
function reviewerPolicy(reportDir: string) {
  const dir = policyPath(reportDir);
  return ['--disallowedTools', 'NotebookEdit', '--allowedTools', `${readTools},Write(${dir}/**),Edit(${dir}/**)`];
}
export const claude: Adapter = {
  id: 'claude', displayName: 'Claude Code', familyHint: 'anthropic', isolation: 'tool-policy',
  builtin: true, reviewerPolicy,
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
    if (req.writeScope === 'report_dir') argv.push(...reviewerPolicy(req.reportDir));
    else if (req.writeScope === 'readonly') argv.push('--disallowedTools', 'Edit,Write,NotebookEdit', '--allowedTools', readTools);
    else if (req.mode === 'advisor') {
      const dir = policyPath(req.sessionDir);
      const tools = `${fileTools},Bash(git status*),Bash(git diff*),Bash(git log*),Bash(hc *),Bash(herdr *),Bash(dsq *),Bash(deltasquad *)`;
      argv.push('--allowedTools', `${tools},Write(${dir}/**),Edit(${dir}/**)`);
    }
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
