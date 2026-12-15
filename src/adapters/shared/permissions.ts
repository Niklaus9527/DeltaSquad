import path from 'node:path';
import type { RolePolicy } from '../../config.js';
import { advisorDrafts, assertDraftTarget, draftPath, workerInputPath } from '../../shared/assignment-paths.js';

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
  if (req.role === 'advisor') return advisorDrafts.map(file => ({ file: path.join(req.sessionDir, file), access: 'write' }));
  if (req.role === 'reviewer' && req.reportDraft !== path.join(req.sessionDir, draftPath(req.fileRuleInstance))) {
    throw new Error('Invalid Reviewer input');
  }
  rules.push({ file: path.join(req.sessionDir, workerInputPath(req.fileRuleInstance)), access: 'read' });
  return rules;
}
