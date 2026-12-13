import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCommand } from '../hc.js';
import type { Context, Plan } from './approvals.js';
import { fileHash } from './candidate.js';
import type { ManagedCheck } from './evidence.js';
import { copyInputs, executeCheck, inputs, outside, verifyCopy, type Input } from './executor.js';

const scope = 'Trusted local code • runs as your account without a sandbox. Scripts can access files, credentials and the network.';
const scratch = () => mkdtempSync(path.join(realpathSync(homedir()), '.dsq-verify-'));

export function localTools(plan: Plan, sessionDir: string) {
  if (process.platform === 'win32') throw new Error('Local batches require a writable macOS or Linux view');
  const external = (file: string) => outside(plan.workspace, realpathSync(file));
  if (![fileURLToPath(import.meta.url), process.execPath, sessionDir, homedir()].every(external)) {
    throw new Error('Use a trusted DSQ installation, Node, home and session outside the target worktree');
  }
  inputs(plan.workspace, plan.files);
  rmdirSync(scratch()); // Probe the actual destination without running any project code.
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(dir => {
    try { return path.isAbsolute(dir) && external(dir); } catch { return false; }
  });
  const env = { PATH: dirs.join(path.delimiter), LANG: 'en_US.UTF-8' };
  const actions = plan.checks.filter(c => c.action === 'local').map(check => {
    const [tool, ...args] = check.argv!;
    const binary = realpathSync(resolveCommand(tool, args, { env }).bin);
    if (!external(binary)) throw new Error('Verification tools must come from outside the candidate');
    return { check, binary, sha256: fileHash(binary) };
  });
  return { workspace: plan.workspace, actions, env, scope, projectCompatibility: 'unknown until tested' };
}

// A disposable copy prevents accidental edits to the checkout. It is NOT a
// security boundary. The writable view must collect per-candidate trust.
export async function runLocalChecks(ctx: Context, candidate: Input, batch: string,
  tools: ReturnType<typeof localTools>, signal: AbortSignal, recheck: () => Promise<void>,
  record: (result: ManagedCheck) => Promise<boolean>) {
  const root = scratch();
  try {
    const cwd = path.join(root, 'source'), home = path.join(root, 'home');
    mkdirSync(cwd);
    mkdirSync(home);
    const env = { ...tools.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state') };
    const data = copyInputs(candidate, cwd);
    for (const { check, binary, sha256 } of tools.actions) {
      await recheck();
      const argv = check.argv!;
      if (realpathSync(resolveCommand(argv[0], [], { env }).bin) !== binary || fileHash(binary) !== sha256) {
        throw new Error('Verification tool changed after confirmation: ' + argv[0]);
      }
      verifyCopy(data, cwd);
      const result = await executeCheck(ctx, candidate, check, { bin: binary, args: argv.slice(1), cwd, env },
        signal, { batch, binary, sha256, argv });
      verifyCopy(data, cwd);
      if (!await record(result)) break;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
