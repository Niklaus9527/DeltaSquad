import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSafe, resolveCommand } from '../shared/process.js';
import { nodeTest, type CheckSpec, type Context, type Plan } from './approvals.js';
import { copyInputs, executeCheck, inputs, outside, type Input } from './executor.js';

// Fixed policy and argv. Never interpolate a path into the policy or use the
// project PATH, home directory, loader flags, package scripts or credentials.
const policy = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow file-read-metadata sysctl-read)
(allow process-fork)
(allow process-exec file-read* file-map-executable (literal (param "NODE")))
(allow file-map-executable file-read* (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (literal "/dev/urandom") (literal "/dev/random") (subpath "/private/var/db/timezone") (subpath (param "WORK")))
(allow file-read* file-write* (literal "/dev/null") (subpath (param "TMP")))`;
const launcher = '/usr/bin/sandbox-exec';
const node = realpathSync(process.execPath);

function isolated(workspace: string, sessionDir: string) {
  if (process.platform !== 'darwin') throw new Error('The isolated node-test action requires macOS');
  if (![node, realpathSync(fileURLToPath(import.meta.url)), realpathSync(sessionDir), '/private/tmp'].every(file => outside(workspace, file))) {
    throw new Error('Use a trusted DSQ installation and Node runtime outside the target worktree');
  }
  const root = mkdtempSync('/private/tmp/dsq-check-');
  const cwd = path.join(root, 'source'), home = path.join(root, 'tmp');
  const env = { HOME: home, TMPDIR: home, PATH: path.dirname(node), LANG: 'en_US.UTF-8' };
  const args = ['-D', 'NODE=' + node, '-D', 'WORK=' + cwd, '-D', 'TMP=' + home, '-p', policy, node];
  return { root, cwd, home, env, args };
}

const probe = `
  const fs = require('node:fs'), net = require('node:net');
  const denied = e => e.code === 'EPERM' || e.code === 'EACCES';
  const check = require('node:assert/strict');
  fs.writeFileSync(process.env.TMPDIR + '/allowed', 'ok');
  check.throws(() => fs.readFileSync('../private'), denied);
  check.throws(() => fs.writeFileSync('forbidden', ''), denied);
  for (const endpoint of [{host:'127.0.0.1',port:0}, process.env.TMPDIR + '/probe.sock']) {
    net.createServer().once('error', e => check.ok(denied(e))).listen(endpoint, () => process.exit(1));
  }`;

// Do not run any project input until the host has actually enforced the policy.
async function inSandbox<T>(workspace: string, sessionDir: string, fn: (box: ReturnType<typeof isolated>) => Promise<T>,
  retryProbe?: () => Promise<void>) {
  const box = isolated(workspace, sessionDir);
  try {
    mkdirSync(box.cwd);
    mkdirSync(box.home);
    writeFileSync(path.join(box.root, 'private'), 'probe');
    const launch = () => execSafe(launcher, [...box.args, '-e', probe], { env: box.env, cwd: box.cwd, timeout: 10000 });
    let result = await launch();
    // Only this fixed probe can retry. No project inputs have been copied.
    if (result.spawnCode === 'EAGAIN' && retryProbe) {
      await retryProbe();
      result = await launch();
    }
    if (!result.ok) throw new Error('Isolation probe failed: ' + (result.spawnCode ?? result.stderr.slice(0, 300)));
    return await fn(box);
  } finally { rmSync(box.root, { recursive: true, force: true }); }
}

export function preflight(plan: Plan, sessionDir: string) {
  return inSandbox(plan.workspace, sessionDir, async () => {
    inputs(plan.workspace, plan.files);
    return { workspace: plan.workspace, projectCompatibility: 'unknown until tested', action: nodeTest.action, command: nodeTest.command, runtime: process.version, scope: nodeTest.scope,
      requires: 'Self-contained Node tests in a Git worktree. No package install, real Core, or nested sandbox.' };
  });
}

export function runNodeTests(ctx: Context, candidate: Input, check: CheckSpec, signal: AbortSignal,
  recheck: () => Promise<void>, retryProbe?: () => Promise<void>) {
  return inSandbox(candidate.workspace, ctx.dir, async box => {
    await recheck();
    const { cwd, env } = box;
    copyInputs(candidate, cwd);
    const command = resolveCommand(launcher, [...box.args, ...nodeTest.args], { cwd, env });
    return executeCheck(ctx, candidate, check, { ...command, cwd, env }, signal);
  }, retryProbe);
}
