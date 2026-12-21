import path from 'node:path';
import { resolveAssetsDir } from '../../../config.js';
import type { RolePolicy } from '../../../core/ports/agent.js';
import { advisorDrafts, advisorFiles, assertDraftTarget, draftPath, workerInputPath } from '../../../shared/assignment-paths.js';

// A path is data inside a tool rule. Never let it introduce a glob or a second rule.
export function literalToolPath(value: string): boolean {
  return !/[(),*?[\]{}\x00-\x1f\x7f]/.test(value)
    && (!value.includes('\\') || /^[a-z]:\\/i.test(value));
}

export function canTargetFile(dir: string): boolean {
  return path.isAbsolute(dir) && path.resolve(dir) === dir && literalToolPath(dir)
    && (dir.startsWith('/') || /^[a-z]:\\/i.test(dir));
}

type FileRule = { file: string; access: 'read' | 'write' };

// Inputs are canonical absolute paths from an approved Builder reservation.
// Never interpolate a rule metacharacter or turn a missing exact match into
// a wildcard. Secrets, hooks and agent configuration require separate review.
export function builderTargets(workspace: string, scope: string[]): string[] {
  const files = scope.filter(file => {
    const relative = path.relative(workspace, file);
    return relative && !path.isAbsolute(relative) && canTargetFile(file) && !/[!|;&]/.test(file)
      && !relative.split(path.sep).some(part =>
        /^(?:\.{1,2}|\.git|\.hooks|\.husky|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.config|\.agents|\.claude|\.codex|\.gemini|\.github|\.mcp\.json|(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?|GEMINI)\.md|.*\.(?:pem|key|p12))$/i.test(part));
  }).sort();
  return Buffer.byteLength(JSON.stringify(files)) <= 16384 ? files : [];
}

// Only the role contract can name a target. A handoff or model never supplies a rule.
export function roleFiles(req: RolePolicy): FileRule[] {
  if (req.writeScope === 'readonly') return [];
  const rules: FileRule[] = [];
  if (req.role === 'reviewer' && req.reportDraft) {
    assertDraftTarget(req.reportDir, req.reportDraft);
    if (!canTargetFile(req.reportDir)) throw new Error('Invalid Reviewer draft path');
    rules.push({ file: req.reportDraft, access: 'write' });
  }
  if (!req.fileRuleInstance) return rules;
  if (!canTargetFile(req.sessionDir)) throw new Error('Invalid session file path');
  if (req.role === 'advisor') {
    for (const file of advisorDrafts) rules.push({ file: path.join(req.sessionDir, file), access: 'write' });
    if (req.advisorInstance) {
      const { request, response } = advisorFiles(req.advisorInstance);
      const guide = path.join(resolveAssetsDir(), 'guides', 'dispatch.md');
      if (canTargetFile(guide)) rules.push({ file: guide, access: 'read' });
      rules.push({ file: path.join(req.sessionDir, request), access: 'write' },
        { file: path.join(req.sessionDir, response), access: 'read' });
    }
    return rules;
  }
  if (req.role === 'reviewer' && req.reportDraft !== path.join(req.sessionDir, draftPath(req.fileRuleInstance))) {
    throw new Error('Invalid Reviewer input');
  }
  rules.push({ file: path.join(req.sessionDir, workerInputPath(req.fileRuleInstance)), access: 'read' });
  if (req.role === 'builder' && req.writeScope === 'workspace' && req.builderFiles) {
    for (const file of req.builderFiles) {
      if (!canTargetFile(file)) throw new Error('Invalid Builder file path');
      rules.push({ file, access: 'write' });
    }
  }
  return rules;
}
