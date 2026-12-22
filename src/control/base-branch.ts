import path from 'node:path';
import { overlaps } from '../scope.js';
import { explicitPaths, gitReader } from './candidate.js';

export interface BaseBranch {
  ref?: string;
  planned?: string;
  observed?: string;
  status: 'recorded' | 'local_match' | 'changed' | 'unknown';
  remoteVerified: false;
  checkedAt: string;
  overlap?: string[];
  changedFiles?: number;
  reason?: string;
}

// Only branch names. Never accept a revision expression, option or refspec.
export function validBaseRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-') &&
    (!ref.startsWith('refs/') || /^refs\/(heads|remotes)\//.test(ref)) &&
    !/[\s\x00-\x1f\x7f~^:?*\[\\]/.test(ref) && !ref.includes('..') && !ref.includes('@{') &&
    ref.split('/').every(part => part && part !== 'HEAD' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
}

// Only inspect local objects. Remote tracking refs are a cache, even on a match.
// The target is independent of the development branch's upstream.
export function observeBase(plan: { workspace: string; files: string[]; baseRef?: string }, prior?: BaseBranch): BaseBranch | undefined {
  const result: BaseBranch = { ref: prior?.ref ?? plan.baseRef, planned: prior?.observed, status: 'unknown',
    remoteVerified: false, checkedAt: new Date().toISOString() };
  try {
    const read = gitReader(plan.workspace);
    if (!read) return result.ref ? { ...result, reason: 'Not a Git worktree' } : undefined;
    if (!result.ref && !prior) {
      const refs = read(['for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes/*/HEAD'])
        .trim().split('\n').filter(Boolean);
      if (refs.length === 1) result.ref = refs[0].split(' ')[1]?.replace(/^refs\/remotes\//, '');
    }
    const ref = result.ref;
    if (!validBaseRef(ref)) return { ...result, reason: 'No unique remote default. Specify baseRef in the plan.' };
    const target = ref.startsWith('refs/') ? ref : (ref.includes('/') ? 'refs/remotes/' : 'refs/heads/') + ref;
    const head = read(['rev-parse', '--quiet', '--verify', '--end-of-options', target + '^{commit}'], true).trim();
    if (!head) return { ...result, reason: 'Target unavailable locally' };
    result.observed = head;
    if (!prior) return { ...result, status: 'recorded' };
    if (!result.planned || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.planned)) return { ...result, reason: 'No planned revision' };
    if (result.planned === head) return { ...result, status: 'local_match' };
    result.status = 'changed';
    const files = read(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z',
      result.planned, head, '--']).split('\0').filter(Boolean);
    const scope = explicitPaths(plan.files).map(file => path.normalize(file));
    result.changedFiles = files.length;
    result.overlap = explicitPaths(files).filter(file => scope.some(name => overlaps(name, path.normalize(file))));
    return result;
  } catch {
    return { ...result, reason: 'Cannot inspect local base history' };
  }
}

export function describeBase(base: BaseBranch) {
  const change = base.status === 'changed'
    ? `changed · ${base.changedFiles ?? '?'} paths · ${base.overlap?.length ?? '?'} overlap · assess dependencies and regressions`
    : base.status === 'local_match' ? 'local match' : base.status;
  return ['Base', base.ref, base.observed?.slice(0, 10), change, base.reason, 'remote unverified'].filter(Boolean).join(' · ');
}
