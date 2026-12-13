import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { CheckSpec, Context } from './approvals.js';
import { fileHash, localPath, sha256, snapshot, type Snapshot } from './candidate.js';
import type { ManagedCheck } from './evidence.js';

export type Input = { workspace: string; files: string[]; revision: string };
export type Execution = { bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };

export function outside(root: string, filename: string) {
  const relative = path.relative(root, filename);
  return relative === '..' || relative.startsWith('..' + path.sep);
}

export function inputs(workspace: string, files: string[]) {
  const data = snapshot(workspace, files);
  if (!data.git || data.git.submodules.length) throw new Error('Verification requires a Git worktree without submodules');
  for (const name of Object.keys(data.files)) {
    if (/(^|\/)(\.git|node_modules|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|.*\.(?:pem|key|p12))($|\/)/i.test(name)
      || !lstatSync(localPath(workspace, name)).isFile()) {
      throw new Error('Unsafe or unsupported candidate input: ' + name);
    }
  }
  return data;
}

export function copyInputs(candidate: Input, cwd: string) {
  const data = inputs(candidate.workspace, candidate.files);
  if (sha256(JSON.stringify(data)) !== candidate.revision) throw new Error('Candidate changed before verification');
  for (const name of Object.keys(data.files)) {
    const target = localPath(cwd, name);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(localPath(data.workspace, name), target, constants.COPYFILE_EXCL);
  }
  verifyCopy(data, cwd);
  return data;
}

export function verifyCopy(data: Snapshot, cwd: string) {
  for (const [name, identity] of Object.entries(data.files)) {
    const target = localPath(cwd, name);
    if (identity !== lstatSync(target).mode + ':' + fileHash(target)) throw new Error('Candidate copy changed: ' + name);
  }
}

export function testCounts(tail: string) {
  const summary = /\n# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms [\d.]+\s*$/.exec(tail);
  if (!summary) return;
  const [tests, passed, failed, cancelled, skipped, todo] = summary.slice(1).map(Number);
  if (!Number.isSafeInteger(tests) || tests !== passed + failed + cancelled + skipped + todo) return;
  return { passed, failed: failed + cancelled, skipped: skipped + todo };
}

function reportedCounts(tail: string) {
  try {
    const { passed, failed, skipped } = JSON.parse(tail.trimEnd().split('\n').at(-1)!);
    if ([passed, failed, skipped].every(value => Number.isSafeInteger(value) && value >= 0)) {
      return { passed: Number(passed), failed: Number(failed), skipped: Number(skipped) };
    }
  } catch { /* No structured summary. */ }
}

// The parent owns the log and observes the exit code. Only a bounded suffix of
// stdout is kept in memory, even for long builds.
export async function executeCheck(ctx: Context, candidate: Input, check: CheckSpec,
  { bin, args, cwd, env }: Execution, signal: AbortSignal, local?: ManagedCheck['run']['local']): Promise<ManagedCheck> {
  signal.throwIfAborted();
  const output = 'logs/' + randomUUID() + '.log';
  mkdirSync(path.join(ctx.dir, 'logs'), { recursive: true, mode: 0o700 });
  const fd = openSync(localPath(ctx.dir, output), 'wx', 0o600);
  const hash = createHash('sha256');
  let tail = '', timedOut = false;
  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const stop = () => {
        if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already closed */ }
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, 600_000);
      signal.addEventListener('abort', stop, { once: true });
      let error: unknown;
      child.on('error', e => { error = e; });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk: Buffer) => {
          try {
            if (writeSync(fd, chunk) !== chunk.length) throw new Error('Incomplete verification log');
            hash.update(chunk);
            if (stream === child.stdout) tail = (tail + chunk.toString()).slice(-2048);
          } catch (e) { error = e; stop(); }
        });
      }
      child.on('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        if (error) reject(error);
        else resolve(code ?? 1);
      });
    });
    signal.throwIfAborted();
    const counts = testCounts(tail) ?? (local ? reportedCounts(tail) : undefined);
    const outcome = timedOut ? 'timeout' : exitCode !== 0 || counts || check.counts === false ? 'exited' : 'incomplete';
    return { id: check.id, command: check.command, cwd, source: 'dsq', output, exitCode, ...counts,
      run: { revision: candidate.revision, runtime: process.version, outcome, local, logDigest: hash.digest('hex') } };
  } finally { closeSync(fd); }
}
