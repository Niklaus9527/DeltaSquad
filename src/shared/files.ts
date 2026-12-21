import { randomUUID } from 'node:crypto';
import {
  mkdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
  openSync, closeSync, fsyncSync, lstatSync, linkSync, unlinkSync, type Stats,
} from 'node:fs';
import path from 'node:path';

function writeNewFile(file: string, text: string): void {
  const descriptor = openSync(file, 'wx', 0o600);
  try {
    writeFileSync(descriptor, text);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
export function atomicWriteText(file: string, text: string, mode: 'replace' | 'create' = 'replace'): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeNewFile(temp, text);
    if (mode === 'create') linkSync(temp, file);
    else renameSync(temp, file);
    if (process.platform !== 'win32') {
      const directory = openSync(path.dirname(file), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}
export function atomicWriteJson(file: string, value: unknown): void {
  atomicWriteText(file, JSON.stringify(value, null, 2) + '\n');
}

interface StateLockHolder {
  version: 1;
  pid: number;
  birth: number;
  token: string;
  createdAt: number;
}
function removeStateLock(file: string, identity: Stats, token: string): boolean {
  try {
    const current = lstatSync(file);
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
    if (JSON.parse(readFileSync(file, 'utf8'))?.token !== token) return false;
    const checked = lstatSync(file);
    if (checked.dev !== identity.dev || checked.ino !== identity.ino) return false;
    unlinkSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}
export async function withStateLock<T>(lockFile: string, action: () => Promise<T>, keepWaiting?: () => boolean): Promise<T> {
  const file = path.resolve(lockFile);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return acquireStateLock(file, action, keepWaiting, Date.now() + 15000);
}
async function acquireStateLock<T>(file: string, action: () => Promise<T>, keepWaiting: (() => boolean) | undefined, deadline: number): Promise<T> {
  const owner: StateLockHolder = {
    version: 1, pid: process.pid, birth: performance.timeOrigin,
    token: randomUUID(), createdAt: Date.now(),
  };
  // A killed viewer must never leave a partially written lock at the public name.
  const staged = `${file}.${owner.token}.tmp`;
  let identity: Stats;
  try {
    writeNewFile(staged, JSON.stringify(owner) + '\n');
    identity = lstatSync(staged);
    await publishLock(file, staged, keepWaiting, deadline);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  try {
    unlinkSync(staged);
    return await action();
  } finally {
    if (!removeStateLock(file, identity, owner.token)) throw new Error(`State lock ownership changed: ${file}`);
  }
}
async function publishLock(file: string, staged: string, keepWaiting: (() => boolean) | undefined, deadline: number): Promise<void> {
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let busyRetries = 0;
  // Windows can keep a deleted lock busy until the last reader closes its handle.
  const retryBusy = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
      || busyRetries >= 10 || Date.now() >= deadline) throw error;
    busyRetries++;
    return pause(20);
  };
  for (;;) {
    if (keepWaiting && !keepWaiting()) throw new Error('Background view reconciliation stopped');
    // Unlike rename, a hard link fails if another process already holds the lock.
    try { linkSync(staged, file); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        await retryBusy(error);
        continue;
      }
      let identity: Stats;
      let holder: StateLockHolder;
      try {
        identity = lstatSync(file);
        if (!identity.isFile()) throw new Error(`Legacy or unknown state lock requires inspection: ${file}`);
        const record = readFileSync(file, 'utf8');
        try {
          holder = JSON.parse(record) as StateLockHolder;
          if (!holder || holder.version !== 1 || !Number.isSafeInteger(holder.pid) || holder.pid < 1
            || !Number.isFinite(holder.birth) || typeof holder.token !== 'string' || !holder.token
            || !Number.isFinite(holder.createdAt)) throw new Error('Invalid holder record');
        } catch {
          const current = lstatSync(file);
          if (current.dev !== identity.dev || current.ino !== identity.ino) continue;
          if (Date.now() - current.mtimeMs >= 500) throw new Error(`Malformed state lock: ${file}`);
          await pause(20);
          continue;
        }
      } catch (inspectionError) {
        if ((inspectionError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        await retryBusy(inspectionError);
        continue;
      }
      busyRetries = 0;
      let alive = holder.pid !== process.pid || holder.birth === performance.timeOrigin;
      if (holder.pid !== process.pid) {
        try { process.kill(holder.pid, 0); }
        catch (livenessError) { alive = (livenessError as NodeJS.ErrnoException).code !== 'ESRCH'; }
      }
      if (!alive) {
        // Two reapers must never both pass the identity check before either
        // unlinks. Recover an abandoned reaper the same way, on the same deadline.
        if (Date.now() >= deadline) throw new Error(`State lock recovery timed out: ${file}`);
        await acquireStateLock(file + '.reap', async () => {
          removeStateLock(file, identity, holder.token);
        }, keepWaiting, deadline);
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`State is locked by PID ${holder.pid}: ${file}`);
      await pause(25);
      continue;
    }
  }
}
