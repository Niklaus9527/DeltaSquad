import { binaryCheck, execSafe } from '../../shared/process.js';
import { baseDeltaSquadEnv, modelOptions } from '../../config.js';
import { type AgentDriver, type RolePolicy } from '../../core/ports/agent.js';
import { canTargetFile, roleFiles } from './shared/permissions.js';

const fileTools = 'Read,Glob,Grep,LS';
const readTools = `${fileTools},Bash(git status),Bash(git diff),Bash(git diff --cached),Bash(git log)`;
function toolPolicy(req: RolePolicy) {
  if (req.writeScope === 'readonly') return ['--disallowedTools', 'Edit,Write,NotebookEdit', '--allowedTools', readTools];
  // Edit covers both edits and writes. A leading // anchors the rule at the filesystem root.
  const rules = roleFiles(req).map(({ file, access }) => {
    const absolute = file.replace(/\\/g, '/').replace(/^([a-z]):\//i, (_, drive: string) => '/' + drive.toLowerCase() + '/');
    return `${access === 'read' ? 'Read' : 'Edit'}(/${absolute})`;
  });
  if (req.role === 'builder' && !rules.length) return;
  // Project context is wider than the edit list. The role contract confines
  // inspection to task inputs, and native edits still name reserved files.
  if (req.role !== 'builder' || req.builderFiles?.length) rules.unshift(readTools);
  const flags = req.role === 'reviewer' ? ['--disallowedTools', 'NotebookEdit'] : [];
  // Managed work has exact file grants. Return an ungranted tool to the
  // agent for recovery instead of opening a second human decision loop.
  if (req.advisorInstance || req.builderFiles?.length || req.reportDraft && req.fileRuleInstance) {
    flags.push('--permission-mode', 'dontAsk');
  }
  return [...flags, '--allowedTools', rules.join(',')];
}
export const claude: AgentDriver = {
  id: 'claude', displayName: 'Claude Code', familyHint: 'anthropic', isolation: 'tool-policy',
  builtin: true, toolPolicy, canUseRoleFiles: canTargetFile, advisorRequests: 'files',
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
    argv.push(...(toolPolicy(req) ?? []));
    return { argv, cwd: req.cwd, env: baseDeltaSquadEnv(req) };
  },
};
