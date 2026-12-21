import type { CoreIdentity, InteractiveHost, Terminal, WorkerInput, ListOptions } from '../../../core/ports/host.js';
import { execSafe, resolveCommand, resolveExecutable, spawnInteractive, type ExecResult, type ProcessOptions } from '../../../shared/process.js';
import { HcError, HcTargetError, HcResponseError, isObject, terminal, errorKinds, expectedTerminalError, safeHcDiagnostics, isTerminalNotFound } from './protocol.js';
import { sha256 } from '../../../shared/hash.js';
import { roleIds } from '../../../core/ports/agent.js';
import { isSlotNumber, isWorkspaceHash } from '../../../shared/validation.js';

export function workerName(ws: string, session: string, role: string, slot: number): string {
  if (!isWorkspaceHash(ws) || !roleIds.some(id => id === role) || !isSlotNumber(slot)) {
    throw new Error('Invalid worker identity (slot must be 1–99)');
  }
  // Adjacent fixed-width hashes keep even reviewer slot 99 within 24 characters.
  return `${role}-${ws}${sha256(session).slice(0, 6)}-${slot}`;
}

// Some Advisor tools reset PATH. Recover only the exact client recorded by the launcher.
export function clientOptions(env: NodeJS.ProcessEnv): ProcessOptions {
  const { DELTASQUAD_ROLE: role, DELTASQUAD_HC_BIN: file, DELTASQUAD_PROJECT_DIR: project } = env;
  return { env, fallback: role === 'advisor' && file && project ? { file, project } : undefined };
}

export class HcClient implements InteractiveHost {
  readonly env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv = process.env) { this.env = env; }
  async checkHc(): Promise<boolean> {
    return (await execSafe('hc', ['--version'], clientOptions(this.env))).ok;
  }
  private async call(args: string[], address?: string, signal?: AbortSignal): Promise<unknown> {
    const result = await execSafe('hc', args, { ...clientOptions(this.env), signal });
    if (!result.ok) {
      if (address !== undefined) errorKinds([result.stderr, result.stdout], address);
      throw new HcError(args[0], result);
    }
    try { return JSON.parse(result.stdout); }
    catch { throw new HcResponseError(args[0]); }
  }
  async getTerminal(address: string, signal?: AbortSignal): Promise<Terminal> {
    return terminal(await this.call(['get', '--json', address], address, signal), address);
  }
  async listTerminals(filters: Record<string, string> = {}, includeAll = false,
    options: ListOptions = {}): Promise<Terminal[]> {
    const raw = await this.call(['ls', '--json', ...(includeAll ? ['--all'] : []), ...Object.entries(filters).flatMap(([k, v]) => ['--label', `${k}=${v}`])]);
    const rows = Array.isArray(raw) ? raw : isObject(raw) && raw.terminals;
    if (!Array.isArray(rows)) throw new HcTargetError();
    const entries = Object.entries(filters);
    const matches = (row: Terminal) => entries.every(([k, v]) => row.labels[k] === v);
    const contradicts = (row: Terminal) => entries.some(([key, expected]) => {
      const label = row.labels[key];
      return typeof label === 'string' && label.trim() && label !== expected;
    });
    const terminals: Terminal[] = [];
    for (const row of rows) {
      const listed = terminal(row);
      let current: Terminal;
      try { current = await this.getTerminal(listed.address); }
      catch (error) {
        if (!isTerminalNotFound(error)) throw error;
        if (options.confirmAbsence) throw new HcTargetError();
        continue;
      }
      if (matches(current)) terminals.push(current);
      // A normal listing can omit nonmatches. A negative identity search
      // needs evidence that each omitted row is actually a different one.
      else if (options.confirmAbsence && (matches(listed) || !contradicts(current)
        || options.canExclude?.(current, listed) === false)) throw new HcTargetError();
    }
    return terminals;
  }
  async runWorker(input: WorkerInput): Promise<Terminal> {
    if (!input.argv.length) throw new Error('Worker command is empty');
    const inheritedPathKey = Object.keys(this.env).find(key => key.toUpperCase() === 'PATH');
    const builtPathKey = Object.keys(input.env).find(key => key.toUpperCase() === 'PATH');
    const childEnv: Record<string, string> = { ...input.env };
    if (childEnv.DELTASQUAD_ROLE === 'advisor') {
      const client = resolveExecutable('hc', this.env);
      if (client) childEnv.DELTASQUAD_HC_BIN = client;
    }
    const childPath = builtPathKey ? input.env[builtPathKey] : inheritedPathKey ? this.env[inheritedPathKey] : undefined;
    if (childPath !== undefined) {
      for (const key of Object.keys(childEnv).filter(key => key.toUpperCase() === 'PATH')) delete childEnv[key];
      childEnv.PATH = childPath;
    }
    for (const [key, value] of Object.entries(childEnv)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('\0')) {
        throw new Error('Invalid worker environment');
      }
    }
    const command = resolveCommand(input.argv[0], input.argv.slice(1), { env: { ...this.env, ...childEnv }, cwd: input.cwd });
    let argv = [command.bin, ...command.args];
    if (Object.keys(childEnv).length) {
      argv = process.platform === 'win32'
        ? [process.execPath, '-e', `const { spawnSync } = require('node:child_process');
const [encoded, , executable, ...args] = process.argv.slice(1);
const environment = { ...process.env };
for (const [key, value] of Object.entries(JSON.parse(encoded))) {
  for (const existing of Object.keys(environment)) {
    if (existing.toUpperCase() === key.toUpperCase()) delete environment[existing];
  }
  environment[key] = value;
}
const result = spawnSync(executable, args, { env: environment, stdio: 'inherit', shell: false });
process.exit(result.status ?? 1);`, JSON.stringify(childEnv), '--', ...argv]
        : ['env', ...Object.entries(childEnv).map(([k, v]) => `${k}=${v}`), ...argv];
    }
    const raw = await this.call([
      'run', '--bg', '--json', '--outlive-parent', '--name', input.name, '--cwd', input.cwd,
      // DSQ observes the worker directly. A delayed host note typed into the
      // Advisor can turn an already resolved sign-in into a user interruption.
      ...(input.parentTerminalId === null ? ['--no-parent'] : input.parentTerminalId ? ['--parent', input.parentTerminalId, '--no-notify'] : []),
      ...Object.entries(input.labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), '--', ...argv
    ]);
    const started = terminal(raw);
    return this.getTerminal(started.address);
  }
  async coreIdentity(signal?: AbortSignal): Promise<CoreIdentity> {
    const status = await this.call(['server', 'status', '--json'], undefined, signal) as { core?: { id?: string }; pid?: number };
    if (typeof status.core?.id !== 'string' || !status.core.id || !Number.isInteger(status.pid) || status.pid! <= 0) throw new Error('Core identity is unavailable');
    return { id: status.core.id, pid: status.pid! };
  }
  async runRole(input: WorkerInput, parent?: string): Promise<Terminal> {
    return this.runWorker({ ...input, parentTerminalId: parent ?? null });
  }
  async sendAssignment(address: string, message: string): Promise<ExecResult> {
    return execSafe('hc', ['send', '--json', address, message], clientOptions(this.env));
  }
  async waitForOutput(address: string, timeoutMs: number): Promise<void> {
    // This signal only covers output after the wait starts. Always re-read the terminal.
    await execSafe('hc', ['wait', '--json', '--output', 'DSQ_RESULT',
      '--timeout', String(Math.max(1, Math.floor(timeoutMs / 1000))), address],
    { ...clientOptions(this.env), timeout: Math.ceil(timeoutMs) });
  }
  async readScreen(address: string, signal: AbortSignal): Promise<string> {
    const result = await execSafe('hc', ['read', '--json', '--lines', '0', address],
      { ...clientOptions(this.env), signal, timeout: 3000 });
    if (!result.ok) throw new HcError('read', result);
    let frame: unknown;
    try { frame = JSON.parse(result.stdout); } catch { throw new HcResponseError('read'); }
    if (!isObject(frame) || typeof frame.text !== 'string') throw new HcResponseError('read');
    return frame.text;
  }
  async readOutput(address: string): Promise<string> {
    const result = await execSafe('hc', ['read', '--lines', '1000', address], clientOptions(this.env));
    if (!result.ok) throw new HcError('read', result);
    return result.stdout;
  }
  async attach(address: string, observe = true, signal?: AbortSignal): Promise<number> {
    return spawnInteractive('hc', ['attach', ...(observe ? ['--observe'] : []), address], { ...clientOptions(this.env), signal });
  }
  async killAndRemove(address: string): Promise<void> {
    const failures: string[] = [];
    for (const command of ['kill', 'rm']) {
      const result = await execSafe('hc', [command, address], clientOptions(this.env));
      if (!result.ok && !expectedTerminalError(result, command === 'kill', address)) failures.push(`${command} failed (${result.code}): ${safeHcDiagnostics(result)}`);
    }
    if (failures.length) throw new Error(`hc cleanup failed: ${failures.join('; ')}`);
  }
}
