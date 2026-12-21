import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { withStateLock } from '../src/shared/files.js';

const filesModule = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/shared/files.js')).href;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-state-lock-'));
  return { root, lock: path.join(root, '.state.lock'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
function holder(changes: Record<string, unknown> = {}) {
  return { version: 1, pid: process.pid, birth: performance.timeOrigin, token: randomUUID(), createdAt: Date.now(), ...changes };
}
function completed(child: ChildProcess): Promise<void> {
  let errors = '';
  child.stderr?.on('data', data => { errors += data; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Child exited ${code}: ${errors}`)));
  });
}
async function waitFile(file: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!existsSync(file)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Lock child exited before holding its lock');
    if (Date.now() > deadline) throw new Error(`Lock child timed out: ${file}`);
    await pause(10);
  }
}
const contender = String.raw`
  import fs from 'node:fs';
  const { withStateLock } = await import(process.argv[1]);
  const [lock, root, count] = process.argv.slice(2);
  for (let n = 0; n < Number(count); n++) await withStateLock(lock, async () => {
    fs.mkdirSync(root + '/critical');
    fs.appendFileSync(root + '/entries.jsonl', JSON.stringify({ pid: process.pid, n }) + '\n');
    await new Promise(resolve => setTimeout(resolve, 3));
    fs.rmdirSync(root + '/critical');
  });
`;
async function contend(lock: string, root: string, processes: number, count: number): Promise<void> {
  const children = Array.from({ length: processes }, () => spawn(process.execPath,
    ['--input-type=module', '-e', contender, filesModule, lock, root, String(count)], { shell: false }));
  const results = children.map(completed);
  try {
    const settled = await Promise.allSettled(results);
    const failed = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed.length) {
      const errors = failed.map(result => result.reason);
      throw new AggregateError(errors, `Lock contenders failed\n${errors.join('\n')}`);
    }
  } finally {
    for (const child of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(results);
  }
}
function assertReleased(root: string, lock: string): void {
  assert.equal(existsSync(lock), false, 'released locks leave no lock file');
  assert.ok(!readdirSync(root).some(name => name.startsWith(path.basename(lock) + '.reap')));
  assert.ok(!readdirSync(root).some(name => name.startsWith('.lock-participants-')));
}

test('single-file lock serializes 48 same-process entries and leaves no participants directory', async () => {
  const f = fixture();
  try {
    let active = 0, entered = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let n = 0; n < 6; n++) await withStateLock(f.lock, async () => {
        assert.equal(active++, 0);
        const record = JSON.parse(readFileSync(f.lock, 'utf8'));
        assert.equal(record.version, 1);
        assert.equal(record.pid, process.pid);
        assert.equal(record.birth, performance.timeOrigin);
        assert.match(record.token, /^[a-f\d-]{36}$/i);
        assert.ok(record.createdAt <= Date.now());
        await pause(2);
        entered++;
        assert.equal(--active, 0);
      });
    }));
    assert.equal(entered, 48);
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});
test('single-file lock serializes 96 entries across 8 real child processes', async () => {
  const f = fixture();
  try {
    await contend(f.lock, f.root, 8, 12);
    const entries = readFileSync(path.join(f.root, 'entries.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(entries.length, 96);
    assert.equal(new Set(entries.map(entry => `${entry.pid}/${entry.n}`)).size, 96);
    assert.equal(existsSync(path.join(f.root, 'critical')), false);
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});
test('SIGKILL of an actual lock holder permits competing real processes to recover', async () => {
  const f = fixture();
  const source = String.raw`
    import fs from 'node:fs';
    const { withStateLock } = await import(process.argv[1]);
    await withStateLock(process.argv[2], async () => {
      fs.writeFileSync(process.argv[3] + '/held', String(process.pid));
      await new Promise(() => { setInterval(() => {}, 1000); });
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, filesModule, f.lock, f.root], { shell: false });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    await waitFile(path.join(f.root, 'held'), child);
    const record = JSON.parse(readFileSync(f.lock, 'utf8'));
    assert.equal(record.pid, child.pid);
    child.kill('SIGKILL');
    await exited;
    await contend(f.lock, f.root, 6, 3);
    assert.equal(readFileSync(path.join(f.root, 'entries.jsonl'), 'utf8').trim().split('\n').length, 18);
    assertReleased(f.root, f.lock);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    f.cleanup();
  }
});
test('interruption before writing owner data cannot leave an empty public lock', async () => {
  const f = fixture();
  try {
    // Terminate a separate process immediately after its real exclusive open.
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { withStateLock } = await import(process.argv[1]);
      const open = fs.openSync;
      fs.openSync = (...args) => {
        const fd = open(...args);
        if (args[1] === 'wx') process.exit(73);
        return fd;
      };
      syncBuiltinESMExports();
      await withStateLock(process.argv[2], async () => process.exit(74));
    `, filesModule, f.lock], { shell: false, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 73, child.stderr);
    assert.equal(existsSync(f.lock), false);
    await withStateLock(f.lock, async () => assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).pid, process.pid));
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});

test('single-file lock creates its parent and controls directory and file permissions', async () => {
  const f = fixture();
  const lock = path.join(f.root, 'new-parent', '.state.lock');
  try {
    assert.equal(await withStateLock(lock, async () => {
      assert.equal(lstatSync(lock).isFile(), true);
      if (process.platform !== 'win32') {
        assert.equal(lstatSync(lock).mode & 0o777, 0o600);
        assert.equal(lstatSync(path.dirname(lock)).mode & 0o777, 0o700);
      }
      return 'value';
    }), 'value');
    assertReleased(path.dirname(lock), lock);
  } finally { f.cleanup(); }
});
test('single-file lock releases on action failure and allows the next caller', async () => {
  const f = fixture();
  try {
    await assert.rejects(withStateLock(f.lock, async () => { throw new Error('action failed'); }), /action failed/);
    assertReleased(f.root, f.lock);
    await withStateLock(f.lock, async () => {});
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});
test('single-file lock preserves legacy directories and malformed foreign files', async () => {
  const f = fixture();
  try {
    for (const kind of ['empty-directory', 'owner-directory', 'malformed', 'invalid-owner']) {
      const file = path.join(f.root, kind);
      if (kind.endsWith('directory')) {
        mkdirSync(file);
        if (kind === 'owner-directory') writeFileSync(path.join(file, 'owner.json'), '{"pid":1}');
      } else {
        writeFileSync(file, kind === 'malformed' ? 'foreign data' : JSON.stringify(holder({ pid: -1 })));
        utimesSync(file, new Date(0), new Date(0));
      }
      const before = lstatSync(file);
      await assert.rejects(withStateLock(file, async () => { assert.fail('foreign lock must not be acquired'); }),
        kind.endsWith('directory') ? /Legacy or unknown state lock requires inspection/ : /Malformed state lock/);
      assert.equal(lstatSync(file).ino, before.ino);
      if (kind === 'malformed') assert.equal(readFileSync(file, 'utf8'), 'foreign data');
      if (kind === 'owner-directory') assert.equal(readFileSync(path.join(file, 'owner.json'), 'utf8'), '{"pid":1}');
    }
  } finally { f.cleanup(); }
});
test('single-file lock preserves symlinks and their targets', { skip: process.platform === 'win32' && 'Windows symlink privilege is not assumed' }, async () => {
  const f = fixture();
  try {
    const target = path.join(f.root, 'target');
    writeFileSync(target, JSON.stringify(holder()));
    for (const name of ['target', 'missing']) {
      const lock = path.join(f.root, `${name}.link`);
      symlinkSync(path.join(f.root, name), lock);
      await assert.rejects(withStateLock(lock, async () => {}), /Legacy or unknown state lock requires inspection/);
      assert.equal(lstatSync(lock).isSymbolicLink(), true);
    }
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).pid, process.pid);
  } finally { f.cleanup(); }
});
test('fresh partial lock records get a write grace period without deletion', async () => {
  const f = fixture();
  try {
    writeFileSync(f.lock, '');
    const before = lstatSync(f.lock);
    const waiting = withStateLock(f.lock, async () => { assert.fail('partial record must not be acquired'); });
    await pause(70);
    assert.equal(lstatSync(f.lock).ino, before.ino);
    assert.equal(readFileSync(f.lock, 'utf8'), '');
    await assert.rejects(waiting, /Malformed state lock/);
    assert.ok(Date.now() - before.mtimeMs >= 450);
    assert.equal(readFileSync(f.lock, 'utf8'), '');
  } finally { f.cleanup(); }
});
test('single-file lock retries if a partial publisher completes and then releases', async () => {
  const f = fixture();
  try {
    writeFileSync(f.lock, '{');
    const timer = setTimeout(() => writeFileSync(f.lock, JSON.stringify(holder())), 40);
    const release = setTimeout(() => unlinkSync(f.lock), 100);
    try { await withStateLock(f.lock, async () => {}); }
    finally { clearTimeout(timer); clearTimeout(release); }
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});
test('a reused same-process PID with a different birth is stale', async () => {
  const f = fixture();
  try {
    writeFileSync(f.lock, JSON.stringify(holder({ birth: performance.timeOrigin - 1 })));
    await withStateLock(f.lock, async () => {});
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});
test('a delayed reaper rechecks the owner after another process replaces a stale lock', async () => {
  const f = fixture();
  const stale = JSON.stringify(holder({ birth: performance.timeOrigin - 1 }));
  const live = JSON.stringify(holder());
  let entered = false;
  let waiting = true;
  let attempt: Promise<void> | undefined;
  try {
    writeFileSync(f.lock, stale);
    await withStateLock(f.lock + '.reap', async () => {
      attempt = withStateLock(f.lock, async () => { entered = true; }, () => waiting);
      await pause(40);
      assert.equal(entered, false);
      assert.equal(readFileSync(f.lock, 'utf8'), stale);
      unlinkSync(f.lock);
      writeFileSync(f.lock, live, { flag: 'wx' });
    });
    await pause(60);
    waiting = false;
    await assert.rejects(attempt!, /reconciliation stopped/);
    assert.equal(entered, false);
    assert.equal(readFileSync(f.lock, 'utf8'), live);
    assert.equal(existsSync(f.lock + '.reap'), false);
  } finally {
    waiting = false;
    await attempt?.catch(() => {});
    f.cleanup();
  }
});
test('concurrent processes recover an abandoned reaper as well as its stale lock', async () => {
  const f = fixture();
  try {
    for (const file of [f.lock, f.lock + '.reap']) {
      writeFileSync(file, JSON.stringify(holder({ pid: 99999999 })));
    }
    await contend(f.lock, f.root, 8, 3);
    assert.equal(readFileSync(path.join(f.root, 'entries.jsonl'), 'utf8').trim().split('\n').length, 24);
    assertReleased(f.root, f.lock);
  } finally { f.cleanup(); }
});
test('keepWaiting cancels promptly while preserving the live holder', async () => {
  const f = fixture();
  try {
    const original = JSON.stringify(holder());
    writeFileSync(f.lock, original);
    const start = Date.now();
    await assert.rejects(withStateLock(f.lock, async () => { assert.fail('live holder must block'); }, () => Date.now() - start < 75), /reconciliation stopped/);
    assert.ok(Date.now() - start < 1000);
    assert.equal(readFileSync(f.lock, 'utf8'), original);
  } finally { f.cleanup(); }
});
test('release preserves a replacement inode even if its token was copied', async () => {
  const f = fixture();
  try {
    await assert.rejects(withStateLock(f.lock, async () => {
      writeFileSync(f.lock + '.replacement', readFileSync(f.lock, 'utf8'));
      renameSync(f.lock + '.replacement', f.lock);
    }), /ownership changed/);
    assert.equal(lstatSync(f.lock).isFile(), true);
  } finally { f.cleanup(); }
});
test('release preserves changed owner tokens in the same inode', async () => {
  const f = fixture();
  const replacement = holder();
  try {
    await assert.rejects(withStateLock(f.lock, async () => {
      writeFileSync(f.lock, JSON.stringify(replacement));
    }), /ownership changed/);
    assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).token, replacement.token);
  } finally { f.cleanup(); }
});
