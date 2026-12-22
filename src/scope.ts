import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Assignment, Runtime, Session } from './session/types.js';
import { atomicWriteJson, withStateLock } from './shared/files.js';
import { isWorkerRole, type WorkerRole } from './core/ports/agent.js';
import { canonicalWorkspace, hasPreviousRoles, ws6 } from './config.js';
import { isSlotNumber, isUuid, isWorkspaceHash } from './shared/validation.js';

// Validate even uncreated files. Never resolve a symlink before checking its component.
export function assertScopedFile(workspace: string, relative: string): string {
  if (!statSync(workspace).isDirectory() || canonicalWorkspace(workspace) !== workspace) {
    throw new Error('Builder workspace must remain a canonical directory');
  }
  const parts = relative.split(/[\\/]/);
  if (path.isAbsolute(relative) || parts.some(p => !p || p === '..' || p === '.' || /^\.git$/i.test(p)
    || /[\x00-\x1f]/.test(p) || (process.platform === 'win32' && (/[<>:"|?*]|[. ]$/.test(p)
      || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))))) throw new Error('Scope requires concrete workspace-relative files');
  if (process.platform !== 'win32' && relative.includes('\\')) throw new Error('Use forward slashes for file paths');
  const target = path.join(workspace, ...parts);
  let current = workspace;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) break;
    if (entry.isSymbolicLink()) throw new Error('Builder scope must not contain symlink aliases');
    if (index === parts.length - 1 ? !entry.isFile() || entry.nlink > 1 : !entry.isDirectory()) {
      throw new Error('Builder scope requires concrete files without hard-link aliases');
    }
    if (entry.isDirectory() && lstatSync(path.join(current, '.git'), { throwIfNoEntry: false })) {
      throw new Error('A nested worktree needs its own approved workspace');
    }
    if (canonicalWorkspace(current) !== (process.platform === 'win32' ? current.toLowerCase() : current)) {
      throw new Error('Scope contains a path alias');
    }
  }
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

export function overlaps(a: string, b: string): boolean {
  // On a case-insensitive volume even an uncreated name may alias another reservation.
  const key = (s: string) => process.platform === 'linux' ? s : s.normalize('NFC').toLowerCase();
  const left = key(a), right = key(b);
  return left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
}

export function scopedFiles(workspace: string, files: string[]): string[] {
  const paths = files.map(file => assertScopedFile(workspace, file));
  for (const [index, file] of paths.entries()) {
    for (let i = 0; i < index; i++) {
      if (overlaps(file, paths[i])) throw new Error('Duplicate or overlapping files in scope');
    }
  }
  return paths;
}

type Claim = { session: string; workspace: string; createdAt: string; role?: WorkerRole };
export const pending = (task: {state: string}) => ['preparing', 'intent', 'dispatch_unknown', 'blocked'].includes(task.state);

// Status, evidence and worker input must agree on which assignment a
// receipt belongs to. Never treat unreadable history as an empty session.
export function verifiedAssignments(rows: Runtime['assignments']): Assignment[] | undefined {
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return;
  const tasks: Assignment[] = [];
  for (const [id, task] of Object.entries(rows)) {
    if (!isUuid(id) || task?.id !== id || !isWorkerRole(task.role) || !isSlotNumber(task.slot)
      || (task.error !== undefined && typeof task.error !== 'string')
      || (!pending(task) && !['completed', 'failed', 'interrupted'].includes(task.state))) return;
    tasks.push(task);
  }
  return tasks;
}

function holdsWorkspace(task: Assignment): boolean {
  if (['completed', 'failed', 'interrupted'].includes(task.state)) return false;
  if (task.state === 'preparing' && !task.provider && Number.isSafeInteger(task.owner) && task.owner > 0) {
    try { process.kill(task.owner, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; }
  }
  return true;
}

// A broken file gives no evidence that its owner has stopped. Read its
// siblings independently so a damaged session can still be attributed.
function readState<T>(file: string): T | undefined {
  try {
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) return;
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Treat missing, redirected and unreadable records as unknown. */ }
}
const absolute = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);

// A restored or pre-v0.4 session can contain live assignments without a
// registry entry. Reconcile read-only snapshots while new reservations are
// excluded. Sessions without runtime state cannot have managed send intent.
function liveClaims(root: string, previous: Claim[], targetBucket: string, conflicts: (workspace: string) => boolean): Claim[] {
  const claims: Claim[] = [];
  const registered = new Map(previous.map(claim => [claim.session, claim.createdAt]));
  for (const bucket of readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory() || !isWorkspaceHash(bucket.name)) continue;
    const base = path.join(root, bucket.name);
    for (const item of readdirSync(base, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const dir = path.join(base, item.name);
      const file = path.join(dir, 'runtime.json');
      if (!lstatSync(file, { throwIfNoEntry: false })) continue;
      const session = readState<Session>(path.join(dir, 'session.json'));
      const runtime = readState<Runtime>(file);
      const assignments = runtime?.assignments;
      const tasks = assignments && typeof assignments === 'object' ? Object.values(assignments) : undefined;
      let damaged = runtime?.version !== 1 || !tasks || Array.isArray(assignments);
      const workspaces = new Map<string, WorkerRole>();
      for (const task of tasks ?? []) {
        if (!task) { damaged = true; continue; }
        // Read old reservations without treating past reviews as writers or dropping active Builders.
        const role: unknown = task.role;
        if (role === 'auditor' && hasPreviousRoles(session?.roles)) continue;
        if (!isWorkerRole(role)) damaged = true;
        else if (!holdsWorkspace(task)) continue;
        const target = task.workspace ?? task.provider?.workspace ?? session?.workspace;
        if (!absolute(target)) damaged = true;
        else if (workspaces.get(target) !== 'builder') workspaces.set(target, task.role === 'reviewer' ? 'reviewer' : 'builder');
        // A Reviewer's cwd may be the report directory. Only legacy Builders
        // used the provider cwd as their sole worktree override.
        if (role === 'builder' && absolute(task.provider?.cwd)) workspaces.set(task.provider.cwd, 'builder');
      }
      if (damaged || typeof session?.createdAt !== 'string' || !session.createdAt || !absolute(session.workspace)) {
        const plan = readState<{workspace: string}>(path.join(dir, 'plan.json'));
        const hints = [session?.workspace, plan?.workspace, ...workspaces.keys()];
        for (const [key, provider] of Object.entries(runtime?.providers ?? {})) {
          if (key.startsWith('builder/') || key.startsWith('reviewer/')) hints.push(provider?.workspace, provider?.cwd);
        }
        if (bucket.name === targetBucket || hints.some(hint => absolute(hint) && conflicts(hint))) {
          throw new Error('Cannot verify workspace assignments: ' + dir);
        }
        // Keep any registered overrides until both records can be reconciled.
        continue;
      }
      if (registered.get(dir) === session.createdAt) registered.delete(dir);
      for (const [workspace, role] of workspaces) claims.push({ session: dir, workspace, role, createdAt: session.createdAt });
    }
  }
  // A missing owner blocks its own tree, not unrelated checkouts. Preserve
  // the pointer for manual recovery instead of assuming the process exited.
  for (const claim of previous) {
    if (!registered.has(claim.session)) continue;
    if (conflicts(claim.workspace)) throw new Error('Cannot verify previous workspace owner: ' + claim.session);
    claims.push(claim);
  }
  return claims;
}

// Fixed lock order: registry then session. Install the pointer first. A crash
// before preparation leaves no live assignment, so the next check can recover.
export async function reserveWorkspace<T>(session: {dir: string; createdAt: string}, workspace: string,
  reserve: () => Promise<T>, role: WorkerRole = 'builder'): Promise<T> {
  const dir = realpathSync(session.dir);
  const root = path.dirname(path.dirname(dir));
  const registry = path.join(root, '.worktrees');
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  if (realpathSync(registry) !== registry) throw new Error('Invalid workspace registry');
  const file = path.join(registry, 'writers.json');
  const tree = worktreeRoot(workspace);
  return withStateLock(file + '.lock', async () => {
    const previous: Claim[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    const conflicts = (candidate: string) => {
      if (!overlaps(tree ?? workspace, candidate)) return false;
      const other = worktreeRoot(candidate);
      return tree && other ? tree === other : overlaps(tree ?? workspace, other ?? candidate);
    };
    const claims = liveClaims(root, previous, ws6(workspace), conflicts);
    for (const claim of claims) {
      if (claim.session === dir && claim.createdAt === session.createdAt) continue;
      if (role === 'reviewer' && claim.role === 'reviewer') continue;
      if (conflicts(claim.workspace)) {
        throw new Error('Workspace busy in session ' + path.basename(claim.session) + '. Recover its assignment or confirm it has stopped.');
      }
    }
    if (!claims.some(claim => claim.session === dir && claim.workspace === workspace)) {
      claims.push({ session: dir, workspace, role, createdAt: session.createdAt });
    }
    atomicWriteJson(file, claims);
    return reserve();
  });
}

export function worktreeRoot(workspace: string): string | undefined {
  for (let dir = workspace; ; dir = path.dirname(dir)) {
    const entry = lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false });
    if (entry) {
      if (!entry.isFile() && !entry.isDirectory()) throw new Error('Invalid .git worktree marker');
      return dir;
    }
    if (path.dirname(dir) === dir) return;
  }
}
