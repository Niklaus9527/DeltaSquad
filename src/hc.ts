import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export interface ProcessOptions {
  cwd?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; timeout?: number;
}
export interface ExecResult { ok: boolean; code: number; stdout: string; stderr: string }
export interface Terminal {
  address: string; labels: Record<string, string>; cwd: string; state: string;
  status?: string; [key: string]: unknown;
}
export interface WorkerInput {
  name: string; cwd: string; labels: Record<string, string>;
  argv: string[]; env: Record<string, string>;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const modelFingerprint = (model: string) => hash(model).slice(0, 12);
export function workerName(ws: string, session: string, role: string, slot: number): string {
  if (!/^[a-f0-9]{6}$/.test(ws) || !/^(lead|builder|auditor)$/.test(role) || !Number.isInteger(slot) || slot < 1 || slot > 99) {
    throw new Error('Invalid worker identity (slot must be 1–99)');
  }
  return `${role}-${ws}-${hash(session).slice(0, 6)}-${slot}`;
}
export function resolveExecutable(bin: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!bin || /[\0\r\n]/.test(bin)) return undefined;
  const win = platform === 'win32';
  const key = env.PATH !== undefined ? 'PATH' : Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  const directories = /[/\\]/.test(bin) ? [''] : (env[key ?? 'PATH'] ?? '').split(win ? ';' : path.delimiter).filter(Boolean);
  const extensions = win && !path.extname(bin) ? (env.PATHEXT ?? '.exe;.cmd;.bat;.com').split(';').filter(Boolean).map(v => v.toLowerCase()) : [''];
  for (const directory of directories) for (const extension of extensions) {
    const candidate = directory ? path.resolve(directory, bin + extension) : path.resolve(bin + extension);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, win ? constants.F_OK : constants.X_OK);
        return candidate;
      }
    } catch { /* next PATH candidate */ }
  }
  return undefined;
}
export async function binaryCheck(bin: string) {
  const path = resolveExecutable(bin);
  return { ok: Boolean(path), path, bin };
}
export function resolveCommand(bin: string, args: string[], opts: ProcessOptions = {}): { bin: string; args: string[] } {
  const platform = opts.platform ?? process.platform;
  const requested = opts.cwd && /[/\\]/.test(bin) && !path.isAbsolute(bin) ? path.resolve(opts.cwd, bin) : bin;
  const found = resolveExecutable(requested, opts.env, platform);
  if (!found) throw new Error(`Executable not found: ${bin}`);
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(found)) return { bin: found, args };
  const shim = readFileSync(found, 'utf8');
  const matches = [...shim.matchAll(/"((?:%dp0%|%~dp0)[^"\r\n]*\.(?:[cm]?js|exe))"\s+%\*\s*$/gim)];
  const targets = [...new Set(matches.map(m => m[1].replace(/^%dp0%|^%~dp0/i, '').replace(/^[/\\]+/, '')))];
  if (targets.length !== 1 || /[%\0\r\n]/.test(targets[0])) {
    throw new Error(`Unsafe or unsupported batch shim: ${found}`);
  }
  const target = path.resolve(path.dirname(found), ...targets[0].split(/[/\\]/));
  if (!statSync(target).isFile()) throw new Error(`Missing shim target: ${target}`);
  return /\.[cm]?js$/i.test(target) ? { bin: process.execPath, args: [target, ...args] } : { bin: target, args };
}
export async function execSafe(bin: string, args: string[], opts: ProcessOptions = {}): Promise<ExecResult> {
  try {
    const command = resolveCommand(bin, args, opts);
    return await new Promise(resolve => {
      execFile(command.bin, command.args, {
        cwd: opts.cwd, env: opts.env, shell: false,
        timeout: opts.timeout ?? 20000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
      }, (error, stdout, stderr) => {
        resolve({ ok: !error, code: error ? typeof error.code === 'number' ? error.code : 1 : 0,
          stdout, stderr: stderr || (error ? error.message : '') });
      });
    });
  } catch (error) {
    return { ok: false, code: 1, stdout: '', stderr: String(error) };
  }
}
export async function spawnInteractive(bin: string, args: string[], opts: ProcessOptions = {}): Promise<number> {
  const command = resolveCommand(bin, args, opts);
  return new Promise((resolve, reject) => {
    const child = spawn(command.bin, command.args, { cwd: opts.cwd, env: opts.env, shell: false, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}
function terminal(raw: Record<string, unknown>, fallback = ''): Terminal {
  const value = (raw.terminal ?? raw) as Record<string, unknown>;
  const status = typeof value.status === 'string' ? value.status : (value.status as { state?: string } | undefined)?.state;
  return {
    ...value, address: String(raw.address ?? value.address ?? value.id ?? fallback),
    labels: (value.labels ?? {}) as Record<string, string>, cwd: String(value.cwd ?? ''),
    state: String(value.state ?? (value.exit_code === null || value.pid ? 'live' : 'finished')), status
  };
}
const diagnostics = (result: ExecResult) => [result.stderr, result.stdout].filter(Boolean).join('\n');
function expectedTerminalError(result: ExecResult, finished: boolean): boolean {
  const kinds: unknown[] = [result.stderr, result.stdout].flatMap(output => {
    try { return [JSON.parse(output).error?.kind]; } catch { return []; }
  });
  return kinds.length > 0 && kinds.every(kind => (result.code === 3 && kind === 'not_found') || (finished && result.code === 11 && kind === 'finished'));
}
class HcError extends Error {
  constructor(command: string, readonly result: ExecResult) {
    super(`hc ${command} failed (${result.code}): ${diagnostics(result)}`);
  }
}
export class HcClient {
  readonly env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv = process.env) { this.env = env; }
  async checkHc(): Promise<boolean> {
    return (await execSafe('hc', ['--version'], { env: this.env })).ok;
  }
  private async call(args: string[]): Promise<unknown> {
    const result = await execSafe('hc', args, { env: this.env });
    if (!result.ok) throw new HcError(args[0], result);
    try { return JSON.parse(result.stdout); }
    catch { throw new Error(`hc ${args[0]} returned invalid JSON: ${result.stdout}`); }
  }
  async getTerminal(address: string): Promise<Terminal> {
    return terminal(await this.call(['get', '--json', address]) as Record<string, unknown>, address);
  }
  async listTerminals(filters: Record<string, string> = {}, includeAll = false): Promise<Terminal[]> {
    const raw = await this.call(['ls', '--json', ...(includeAll ? ['--all'] : []), ...Object.entries(filters).flatMap(([k, v]) => ['--label', `${k}=${v}`])]);
    const rows = (Array.isArray(raw) ? raw : (raw as { terminals?: unknown[] }).terminals);
    if (!Array.isArray(rows)) throw new Error('hc ls returned no terminal list');
    const terminals: Terminal[] = [];
    for (const row of rows) {
      const address = terminal(row as Record<string, unknown>).address;
      if (!address) throw new Error('hc ls returned a terminal without an address');
      try { terminals.push(await this.getTerminal(address)); }
      catch (error) {
        if (!(error instanceof HcError && expectedTerminalError(error.result, false))) throw error;
      }
    }
    return terminals.filter(t => Object.entries(filters).every(([k, v]) => t.labels[k] === v));
  }
  async runWorker(input: WorkerInput): Promise<Terminal> {
    if (!input.argv.length) throw new Error('Worker command is empty');
    for (const [key, value] of Object.entries(input.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('\0')) {
        throw new Error('Invalid worker environment');
      }
    }
    const command = resolveCommand(input.argv[0], input.argv.slice(1), { env: { ...this.env, ...input.env }, cwd: input.cwd });
    let argv = [command.bin, ...command.args];
    if (Object.keys(input.env).length) {
      argv = process.platform === 'win32'
        ? [process.execPath, '-e', `const{spawnSync}=require('node:child_process');const[e,,b,...a]=process.argv.slice(1);const r=spawnSync(b,a,{env:{...process.env,...JSON.parse(e)},stdio:'inherit',shell:false});process.exit(r.status??1)`, JSON.stringify(input.env), '--', ...argv]
        : ['env', ...Object.entries(input.env).map(([k, v]) => `${k}=${v}`), ...argv];
    }
    const raw = await this.call([
      'run', '--bg', '--json', '--outlive-parent', '--name', input.name, '--cwd', input.cwd,
      ...Object.entries(input.labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), '--', ...argv
    ]);
    const started = terminal(raw as Record<string, unknown>, input.name);
    return this.getTerminal(started.address);
  }
  async killAndRemove(address: string): Promise<void> {
    const failures: string[] = [];
    for (const command of ['kill', 'rm']) {
      const result = await execSafe('hc', [command, address], { env: this.env });
      if (!result.ok && !expectedTerminalError(result, command === 'kill')) failures.push(`${command} failed (${result.code}): ${diagnostics(result)}`);
    }
    if (failures.length) throw new Error(`hc cleanup failed: ${failures.join('; ')}`);
  }
}
