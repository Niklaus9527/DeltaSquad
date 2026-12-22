import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import path from 'node:path';
import { canonicalWorkspace } from '../config.js';
import { worktreeRoot } from '../scope.js';
import { resolveCommand } from '../shared/process.js';
import { sha256 } from '../shared/hash.js';

export { sha256 };

export interface Snapshot {
  workspace: string;
  git?: { head: string; branch: string; index: string; submodules: string[] };
  files: Record<string, string>;
}

function fileKey(file: string) {
  return process.platform === 'win32' ? file.replaceAll('\\', '/').toLowerCase() : file;
}

export function explicitPaths(files: string[]) {
  return files.map(fileKey).sort();
}

export function gitReader(workspace: string) {
  if (canonicalWorkspace(workspace) !== workspace || !lstatSync(workspace).isDirectory()) {
    throw new Error('The approved workspace has changed');
  }
  const root = worktreeRoot(workspace);
  if (!root) return;
  if (root !== workspace) throw new Error('Capture requires the full Git worktree root: ' + root);
  // A caller's GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE must not redirect our reads.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return (args: string[], missing = false) => {
    const command = resolveCommand('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { cwd: workspace, env });
    const result = spawnSync(command.bin, command.args, {
      cwd: workspace, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      shell: false, timeout: 10000, maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (missing && result.status === 1) return '';
    if (result.status !== 0) throw new Error(`Cannot inspect Git ${args[0]} in ${workspace}`);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout);
  };
}

// Both the worktree and the index may already be dirty before the first assignment.
// Hash the logical index, not the index file (its timestamp cache changes on read).
function scanWorkspace(workspace: string, visible: (name: string) => void): Snapshot['git'] {
  const read = gitReader(workspace);
  if (!read) return;
  const head = read(['rev-parse', '--quiet', '--verify', 'HEAD'], true).trim();
  const branch = read(['symbolic-ref', '--quiet', 'HEAD'], true).trim();
  if (!head && !branch) throw new Error('Cannot identify Git HEAD');
  const staged = read(['ls-files', '--stage', '-z']);
  const submodules: string[] = [];
  for (const row of staged.split('\0')) {
    if (!row) continue;
    const split = row.indexOf('\t');
    if (split < 0) throw new Error('Malformed Git index');
    const file = row.slice(split + 1);
    if (row.startsWith('160000 ')) submodules.push(file);
    else visible(file);
  }
  for (const name of read(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (!name) continue;
    if (name.endsWith('/')) submodules.push(name.slice(0, -1));
    else visible(name);
  }
  return { head, branch, index: sha256(staged), submodules };
}

// Follow no parent links, including dangling links and Windows junctions. A leaf
// link in the Git listing contributes its link text, never its target's bytes.
export function localPath(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes('\0')) throw new Error('Expected a relative file path');
  const parts = relative.split(process.platform === 'win32' ? /[\\/]/ : '/');
  if (parts.some(part => !part || part === '.' || part === '..' || (process.platform === 'win32' && part.includes(':')))) {
    throw new Error(`Expected a canonical file path: ${relative}`);
  }
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (!info) break;
    if (!info.isDirectory()) throw new Error(`Cannot safely inspect path: ${relative}`);
  }
  return path.join(root, ...parts);
}

export function fileHash(file: string, buffer = Buffer.allocUnsafe(64 * 1024)): string {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile()) throw new Error(`Expected a regular file: ${file}`);
  const descriptor = openSync(file, 'r');
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (before.dev !== opened.dev || before.ino !== opened.ino) throw new Error(`File replaced: ${file}`);
    const hash = createHash('sha256');
    for (;;) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
    const after = lstatSync(file, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs || after.size !== before.size) {
      throw new Error(`File changed during capture: ${file}`);
    }
    return hash.digest('hex');
  } finally { closeSync(descriptor); }
}

function hashFiles(workspace: string, names: Set<string>): Snapshot['files'] {
  const entries = new Map<string, string>();
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const relative of [...names].sort()) {
    const absolute = localPath(workspace, relative);
    const entry = lstatSync(absolute, { throwIfNoEntry: false });
    if (!entry) continue;
    const digest = entry.isSymbolicLink() ? sha256(readlinkSync(absolute, { encoding: 'buffer' })) : fileHash(absolute, buffer);
    entries.set(fileKey(relative), `${entry.mode}:${digest}`);
  }
  return Object.fromEntries(entries);
}

export function snapshot(workspace: string, files: string[]): Snapshot {
  const names = new Set(files.map(file => file.split(path.sep).join('/')));
  const git = scanWorkspace(workspace, name => names.add(name));
  return { workspace, git, files: hashFiles(workspace, names) };
}

// Git already covers visible paths, including files added after the baseline.
// Seed only unseen explicit paths so expanding scope cannot erase a change.
export function baselineAdditions(base: Snapshot, added: string[]) {
  const names = new Set(added.filter(name => !Object.hasOwn(base.files, name)));
  const git = scanWorkspace(base.workspace, name => names.delete(fileKey(name)));
  if (!!git !== !!base.git) throw new Error('Workspace Git status changed after the initial baseline');
  return hashFiles(base.workspace, names);
}

export function compareSnapshots(before: Snapshot, after: Snapshot, allowed: string[]) {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...names].filter(name => before.files[name] !== after.files[name]).sort();
  const changes = changed.map(file => ({
    file, kind: !Object.hasOwn(before.files, file) ? 'added' : !Object.hasOwn(after.files, file) ? 'deleted' : 'modified',
    before: Object.hasOwn(before.files, file) ? before.files[file] : null,
    after: Object.hasOwn(after.files, file) ? after.files[file] : null,
  }));
  const permitted = new Set(allowed.map(fileKey));
  const outside = changed.filter(file => !permitted.has(file));
  const issues: string[] = [];
  if (before.workspace !== after.workspace) issues.push('Workspace changed');
  const gitDrift: string[] = [];
  if (before.git?.head !== after.git?.head || before.git?.branch !== after.git?.branch) gitDrift.push('Git HEAD or branch changed');
  if (before.git?.index !== after.git?.index) gitDrift.push('Git index changed');
  if (JSON.stringify(before.git?.submodules) !== JSON.stringify(after.git?.submodules)) {
    gitDrift.push('Git submodules or nested repositories changed');
  }
  issues.push(...gitDrift);
  if (outside.length) issues.push(`Changes outside approved scope: ${JSON.stringify(outside)}`);
  return { changed, changes, outside, gitDrift, issues };
}
