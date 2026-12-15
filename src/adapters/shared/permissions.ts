import path from 'node:path';
import type { RolePolicy } from '../../config.js';
import { advisorDrafts, assertDraftTarget, builderInputPath } from '../../shared/assignment-paths.js';

// A path is data inside a tool rule. Never let it introduce a glob or a second rule.
export function literalToolPath(value: string): boolean {
  return !/[(),*?[\]{}\x00-\x1f\x7f]/.test(value)
    && (!value.includes('\\') || /^[a-z]:\\/i.test(value));
}

export function canTargetFile(dir: string): boolean {
  return path.isAbsolute(dir) && path.resolve(dir) === dir && literalToolPath(dir)
    && (dir.startsWith('/') || /^[a-z]:\\/i.test(dir));
}

// Only the role contract can name a target. A handoff or model never supplies a rule.
export function roleFiles(req: RolePolicy): string[] {
  if (req.writeScope === 'readonly') return [];
  if (req.role === 'reviewer') {
    if (!req.reportDraft) return [];
    assertDraftTarget(req.reportDir, req.reportDraft);
    if (!canTargetFile(req.reportDir)) throw new Error('Invalid Reviewer draft path');
    return [req.reportDraft];
  }
  if (!req.fileRuleInstance) return [];
  if (!canTargetFile(req.sessionDir)) throw new Error('Invalid session file path');
  const paths = req.role === 'advisor' ? advisorDrafts : [builderInputPath(req.fileRuleInstance)];
  return paths.map(file => path.join(req.sessionDir, file));
}
