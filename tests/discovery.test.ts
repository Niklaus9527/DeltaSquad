import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalWorkspace, stateRoot, writeGlobalConfig, ws6 } from '../src/config.js';
import { listStoredSessions, listSessions, loadExistingSession, loadSession, initSession } from '../src/session/store.js';

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(tmpdir(), 'dsq-discovery-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, 'config');
  const env = { HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: home, LOCALAPPDATA: home, APPDATA: config };
  const workspace = canonicalWorkspace(home);
  const hash = ws6(workspace);
  const root = path.join(stateRoot(env), hash);
  const role = { cli: 'codex', model: '' };
  const roles = { advisor: role, builder: role, reviewer: role };
  writeGlobalConfig({ version: 1, roles }, env);
  const createdAt = '2026-01-01T00:00:00.000Z';
  function save(id: string, fields: object = {}) {
    const directory = path.join(root, id);
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'session.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: id, workspace, ws6: hash,
      createdAt, updatedAt: createdAt, roles, ...fields }));
    return file;
  }
  return { env, workspace, root, save };
}

test('a historical listing reads each session once and enumerates its workspace once', async t => {
  const { env, workspace, root, save } = fixture(t);
  const files = new Set(Array.from({ length: 100 }, (_, i) => save(`task-${String(i).padStart(3, '0')}`)));
  // Observe real filesystem calls without replacing any I/O or validation.
  const reads = t.mock.method(fs, 'readFileSync');
  const scans = t.mock.method(fs, 'readdirSync');
  syncBuiltinESMExports();
  try {
    const sessions = await listSessions(workspace, env);
    assert.equal(sessions.length, files.size);
    assert.equal(sessions[0].sessionId, 'task-099');
    const paths = reads.mock.calls.map(call => String(call.arguments[0])).filter(file => files.has(file));
    assert.equal(paths.length, files.size);
    assert.deepEqual(new Set(paths), files);
    assert.equal(scans.mock.calls.filter(call => call.arguments[0] === root).length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('historical queries isolate corrupt records, explicit starts must not overwrite them', t => {
  const { env, workspace, save } = fixture(t);
  save('valid');
  save('bad-date', { updatedAt: 123 });
  save('bad-name', { sessionId: 'other' });
  save('bad-roles', { roles: {} });
  const broken = save('broken');
  fs.writeFileSync(broken, '{');
  assert.deepEqual(listStoredSessions(workspace, env).map(s => s.sessionId), ['valid']);
  assert.equal(loadExistingSession(workspace, 'new', env), undefined);
  assert.throws(() => loadSession(workspace, 'new', env));
  assert.throws(() => loadExistingSession(workspace, 'broken', env));
  assert.throws(() => initSession(workspace, 'broken', {}, env), /Unreadable session/);
  assert.equal(fs.readFileSync(broken, 'utf8'), '{');
});

test('redirected and dangling session names remain occupied and cannot receive writes', t => {
  const { env, workspace, root, save } = fixture(t);
  const original = save('valid');
  const outside = path.join(workspace, 'outside');
  const missing = path.join(workspace, 'missing');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'alias'), 'junction');
  fs.symlinkSync(missing, path.join(root, 'dangling'), 'junction');
  for (const [id, target] of [['redirect', original], ['absent', missing]]) {
    fs.mkdirSync(path.join(root, id));
    fs.symlinkSync(target, path.join(root, id, 'session.json'), 'file');
  }
  for (const id of ['alias', 'dangling', 'redirect', 'absent']) {
    assert.throws(() => loadExistingSession(workspace, id, env), /Unreadable session/);
    assert.throws(() => initSession(workspace, id, {}, env), /Unreadable session/);
  }
  assert.deepEqual(listStoredSessions(workspace, env).map(s => s.sessionId), ['valid']);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.existsSync(missing), false);
});

test('the configured state root may be aliased, an individual bucket cannot be redirected', t => {
  const { env, workspace, root } = fixture(t);
  const storage = path.join(workspace, 'storage');
  fs.mkdirSync(storage);
  fs.symlinkSync(storage, stateRoot(env), 'junction');
  const first = initSession(workspace, 'test', {}, env);
  assert.equal(listStoredSessions(workspace, env)[0].dir, first.dir);
  const other = path.join(storage, 'other');
  fs.renameSync(root, other);
  fs.symlinkSync(other, root, 'junction');
  assert.deepEqual(listStoredSessions(workspace, env), []);
  assert.throws(() => initSession(workspace, 'another', {}, env), /Invalid session bucket/);
  assert.deepEqual(fs.readdirSync(other), ['test']);
});

test('a fresh lookup rechecks even malformed sibling workspace claims before trusting a bucket', t => {
  const { env, workspace, save } = fixture(t);
  save('valid');
  assert.equal(listStoredSessions(workspace, env).length, 1);
  save('other', { workspace: path.dirname(workspace), roles: {} });
  assert.deepEqual(listStoredSessions(workspace, env), []);
  assert.deepEqual(listStoredSessions(undefined, env, { all: true }), []);
  assert.throws(() => loadSession(workspace, 'valid', env), /hash collision/);
  assert.throws(() => loadExistingSession(workspace, 'new', env), /hash collision/);
});
