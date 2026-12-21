import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { resolveCommand } from '../hc.js';
import { localCheckScope as scope, planBatch, type Context, type Plan } from './approvals.js';
import { repairLimit } from './decisions.js';
import { fileHash } from './candidate.js';
import type { ManagedCheck } from './evidence.js';
import { copyInputs, executeCheck, inputs, outside, verifyCopy, type Input } from './executor.js';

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

// This grant lives only in the view that presented and accepted the plan.
// No file or CLI argument can restore a grant after reconnecting.
export function localBatchConsent() {
  let grant: { approval: string; tools: ReturnType<typeof localTools>; revisions: Set<string> } | undefined;
  return {
    preview(s: Context, plan: Plan, approval: string) {
      if (!planBatch(plan)) return;
      const tools = localTools(plan, s.dir);
      const details = tools.actions.map(({ binary, sha256, check }) =>
        JSON.stringify([binary, ...check.argv!.slice(1)]) + ' · SHA-256 ' + sha256).join('\n');
      return { details, accept: () => { grant = { approval, tools, revisions: new Set() }; } };
    },
    claim(approval: string, revision: string, tools: ReturnType<typeof localTools>) {
      if (approval !== grant?.approval || grant.revisions.has(revision) || grant.revisions.size > repairLimit) return false;
      if (!isDeepStrictEqual(grant.tools, tools)) throw new Error('Local tools changed since plan approval. Review a fresh plan.');
      grant.revisions.add(revision);
      return true;
    },
  };
}
export type BatchConsent = ReturnType<typeof localBatchConsent>;

// A disposable copy prevents accidental edits to the checkout. It is NOT a
// security boundary. The writable view must collect explicit trust.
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
