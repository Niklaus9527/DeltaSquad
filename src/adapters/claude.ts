import { resolveExecutable, execSafe } from '../hc.js';
import { baseDeltaSquadEnv, modelOptions, type Adapter } from '../config.js';
const readTools = 'Read,Glob,Grep,LS,Bash(git status*),Bash(git diff*),Bash(git log*),Bash(hc read *),Bash(hc send *)';
const policyPath = (value: string) => {
  const normalized = value.replace(/\\/g, '/').replace(/\/$/, '');
  if (/[(),*?\[\]\r\n]/.test(normalized)) throw new Error('Path cannot be represented safely in tool policy');
  return normalized;
};
export const claude: Adapter = {
  id: 'claude', displayName: 'Claude Code', familyHint: 'anthropic', isolation: 'tool-policy',
  builtin: true,
  install: {
    kind: 'npm', package: '@anthropic-ai/claude-code', minimumNode: 22,
    hint: 'npm install -g @anthropic-ai/claude-code',
    login: 'Launch claude and complete its official sign-in',
    docs: 'https://code.claude.com/docs/en/overview',
  },
  async checkBinary(_model, env = process.env) {
    const path = resolveExecutable('claude', env);
    return { ok: Boolean(path), path, bin: 'claude' };
  },
  async checkAuth(env = process.env) {
    const result = await execSafe('claude', ['auth', 'status', '--json'], { env, timeout: 5000 });
    if (result.ok) return 'verified';
    if (result.code === 1 && /not logged in|not authenticated|"loggedIn"\s*:\s*false/i.test(result.stdout + result.stderr)) return 'required';
    return 'unknown';
  },
  async listModels() { return modelOptions(['claude-opus-5-5', 'claude-sonnet-5-5']); },
  build(req) {
    const argv = ['claude', ...(req.model ? ['--model', req.model] : []), '--append-system-prompt', req.prompt];
    if (req.writeScope === 'report_dir') {
      const dir = policyPath(req.reportDir);
      argv.push('--disallowedTools', 'NotebookEdit', '--allowedTools', `${readTools},Write(${dir}/**),Edit(${dir}/**)`);
    } else if (req.writeScope === 'readonly') argv.push('--disallowedTools', 'Edit,Write,NotebookEdit', '--allowedTools', readTools);
    else if (req.mode === 'lead') {
      const dir = policyPath(req.sessionDir);
      argv.push('--allowedTools', `${readTools},Bash(hc *),Bash(herdr *),Bash(dsq *),Bash(deltasquad *),Write(${dir}/**),Edit(${dir}/**)`);
    }
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
