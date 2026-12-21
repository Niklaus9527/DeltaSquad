import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { sha256 } from './shared/hash.js';
import { roleIds } from './config.js';
import { escapeTerminalText, isSlotNumber, isWorkspaceHash } from './shared/validation.js';
import path from 'node:path';

export interface ProcessOptions {
  cwd?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; timeout?: number; signal?: AbortSignal;
}
export interface ExecResult { ok: boolean; code: number; stdout: string; stderr: string; spawnCode?: string }
export interface CoreIdentity { id: string; pid: number }
export const formatCoreIdentity = (core: CoreIdentity) => `${core.id}/pid-${core.pid}`;
export interface Terminal {
  address: string; labels: Record<string, string>; cwd: string; state: string;
  status?: string; [key: string]: unknown;
}
// Some Core versions publish startup prompts as records without setting the
// aggregate terminal status. Never forward arbitrary record text to a client.
export function needsFolderTrust(terminal: Terminal) {
  const record = isObject(terminal.records) && terminal.records['startup/trust'];
  return isObject(record) && record.kind === 'permission' && record.state === 'blocked';
}
export interface WorkerInput {
  name: string; cwd: string; labels: Record<string, string>;
  argv: string[]; env: Record<string, string>;
  parentTerminalId?: string | null;
}
export function workerName(ws: string, session: string, role: string, slot: number): string {
  if (!isWorkspaceHash(ws) || !roleIds.some(id => id === role) || !isSlotNumber(slot)) {
    throw new Error('Invalid worker identity (slot must be 1–99)');
  }
  // Adjacent fixed-width hashes keep even reviewer slot 99 within 24 characters.
  return `${role}-${ws}${sha256(session).slice(0, 6)}-${slot}`;
}
function outsideProject(file: string, project: string) {
  return [file, realpathSync(file)].every(candidate => {
    const relative = path.relative(project, candidate);
    return relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
  });
}
function locate(bin: string, env = process.env, platform = process.platform): { file: string; project?: string } | undefined {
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
        return { file: candidate };
      }
    } catch { /* next PATH candidate */ }
  }
  // Some Advisor tools reset PATH before calling DSQ. Recover only the
  // original Core client, never its siblings or a workspace executable.
  const { DELTASQUAD_ROLE: role, DELTASQUAD_HC_BIN: client, DELTASQUAD_PROJECT_DIR: project } = env;
  if (bin !== 'hc' || role !== 'advisor' || !client || !project || !path.isAbsolute(client)
    || !path.isAbsolute(project) || !extensions.some(ext => path.basename(client) === 'hc' + ext)) return;
  try {
    const workspace = realpathSync(project);
    if (outsideProject(client, workspace) && locate(client, env, platform)) return { file: client, project: workspace };
  } catch { /* Missing or inaccessible client or project. */ }
}
export function resolveExecutable(bin: string, env = process.env, platform = process.platform) {
  return locate(bin, env, platform)?.file;
}
export async function binaryCheck(bin: string, env = process.env) {
  const path = resolveExecutable(bin, env);
  return { ok: Boolean(path), path, bin };
}
export function resolveCommand(bin: string, args: string[], opts: ProcessOptions = {}): { bin: string; args: string[] } {
  const platform = opts.platform ?? process.platform;
  const requested = opts.cwd && /[/\\]/.test(bin) && !path.isAbsolute(bin) ? path.resolve(opts.cwd, bin) : bin;
  const location = locate(requested, opts.env, platform);
  if (!location) throw new Error(`Executable not found: ${bin}`);
  const { file: found, project } = location;
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(found)) return { bin: found, args };
  const shim = readFileSync(found, 'utf8');
  const matches = [...shim.matchAll(/"((?:%dp0%|%~dp0)[^"\r\n]*\.(?:[cm]?js|exe))"\s+%\*\s*$/gim)];
  const targets = [...new Set(matches.map(m => m[1].replace(/^%dp0%|^%~dp0/i, '').replace(/^[/\\]+/, '')))];
  if (targets.length !== 1 || /[%\0\r\n]/.test(targets[0])) {
    throw new Error(`Unsafe or unsupported batch shim: ${found}`);
  }
  const target = path.resolve(path.dirname(found), ...targets[0].split(/[/\\]/));
  if (!statSync(target).isFile()) throw new Error(`Missing shim target: ${target}`);
  if (project && !outsideProject(target, project)) throw new Error('Refusing a project-local hc shim target');
  const runtime = project ? process.execPath : resolveExecutable('node', opts.env, platform) || process.execPath;
  if (/\.(?:cmd|bat)$/i.test(runtime)) throw new Error(`Unsupported Node runtime wrapper: ${runtime}`);
  return /\.[cm]?js$/i.test(target) ? { bin: runtime, args: [target, ...args] } : { bin: target, args };
}
// Distinguish an OS launch error from a command's exit code or diagnostic text.
function spawnCode(error: unknown) {
  const e = error as NodeJS.ErrnoException | null;
  if (typeof e?.code === 'string' && /^spawn(?: |$)/.test(e.syscall ?? '')) return e.code;
}
export async function execSafe(bin: string, args: string[], opts: ProcessOptions = {}): Promise<ExecResult> {
  let command;
  try { command = resolveCommand(bin, args, opts); }
  catch (error) { return { ok: false, code: 1, stdout: '', stderr: String(error) }; }
  try {
    return await new Promise(resolve => {
      execFile(command.bin, command.args, {
        cwd: opts.cwd, env: opts.env, shell: false, signal: opts.signal,
        timeout: opts.timeout ?? 20000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
      }, (error, stdout, stderr) => {
        // Node builds error.message from the entire command, including argv.
        // Only the actual streams and a process error code are diagnostics.
        resolve({ ok: !error, code: error ? typeof error.code === 'number' ? error.code : 1 : 0,
          stdout, stderr: stderr || (typeof error?.code === 'string' ? error.code : ''), spawnCode: spawnCode(error) });
      });
    });
  } catch (error) {
    return { ok: false, code: 1, stdout: '', stderr: 'Failed to start process', spawnCode: spawnCode(error) };
  }
}
// An abort emits "error" before the process has released the TTY. Never let
// another reader take over until the actual child has closed its descriptors.
function closed(child: ChildProcess, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    child.once('error', error => { if (!signal?.aborted || error.name !== 'AbortError') failure = error; });
    child.once('close', code => {
      if (failure) return reject(failure);
      // SIGTERM without a graceful exit is fine on lease loss, but cannot
      // prove restoration of the terminal for a same-window approval.
      resolve(code ?? (signal?.aborted && signal.reason !== 'handoff' ? 0 : 1));
    });
  });
}
export async function spawnInteractive(bin: string, args: string[], opts: ProcessOptions = {}): Promise<number> {
  if (opts.signal?.aborted) return 0;
  const command = resolveCommand(bin, args, opts);
  return closed(spawn(command.bin, command.args, { cwd: opts.cwd, env: opts.env, shell: false, stdio: 'inherit', signal: opts.signal }), opts.signal);
}
export class HcTargetError extends Error {
  constructor() { super('Core returned an unverifiable terminal identity'); }
}
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function isLabelMap(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(label => typeof label === 'string');
}
// A Core reply can repeat the target on the envelope and the terminal.
// Check both before a get, a listing or an absence error discards either.
function terminalTarget(raw: Record<string, unknown>, errorTarget?: string) {
  const value = 'terminal' in raw ? raw.terminal : raw;
  if (!isObject(value)) throw new HcTargetError();
  // Only an error may omit the address. An id is a fallback for id-only
  // terminal formats, never a replacement for an invalid explicit address.
  const address = errorTarget ?? raw.address ?? value.address ?? (Number.isSafeInteger(value.id) ? String(value.id) : value.id);
  if (typeof address !== 'string' || !address.trim()
    || ('address' in raw && raw.address !== address)
    || ('address' in value && value.address !== address)) throw new HcTargetError();
  if (value !== raw && 'cwd' in raw && raw.cwd !== value.cwd) throw new HcTargetError();
  const labels = value.labels === undefined ? {} : value.labels;
  if (!isLabelMap(labels)) throw new HcTargetError();
  if (value !== raw && raw.labels !== undefined) {
    if (!isLabelMap(raw.labels) || Object.entries(raw.labels).some(([k, v]) => labels[k] !== v)) throw new HcTargetError();
  }
  return { value, address, labels };
}
function terminal(raw: unknown, requested?: string): Terminal {
  if (!isObject(raw)) throw new HcTargetError();
  const { value, address, labels } = terminalTarget(raw);
  if (requested !== undefined && requested !== address) throw new HcTargetError();
  const status = isObject(value.status) ? value.status.state : value.status;
  const state = value.state ?? (value.exit_code === null || value.pid ? 'live' : 'finished');
  if (typeof state !== 'string') throw new HcTargetError();
  return {
    ...value, address, labels, state, cwd: typeof value.cwd === 'string' ? value.cwd : '',
    status: typeof status === 'string' ? status : undefined,
  };
}
// Older errors can contain a complete terminal, a truncated response or a
// JSON-escaped copy of either. Never try to trim just the individual values.
const privateOutput = /["'](?:argv|foreground|env)\\*["']|Command failed:/i;
export function redactDiagnosticsText(text: string): string {
  const header = /^(?:Error: )?hc ([a-z-]+) (?:failed \(-?\d+\)|returned invalid JSON)/.exec(text);
  // Older sessions appended both streams verbatim, even on a JSON parse
  // failure. Rebuild launch diagnostics with the same policy as new errors.
  if (header?.[1] === 'run') {
    const detail = text.slice(header[0].length).replace(/^:\s*/, '');
    const reason = launchDiagnostic([detail.split(':', 1)[0], ...errorKinds(detail.split('\n'))]);
    return header[0] + ': ' + reason;
  }
  if (!privateOutput.test(text)) return text;
  const kind = /"kind"\s*:\s*"([a-z][a-z0-9_]{0,63})"/.exec(text)?.[1];
  return [header?.[0], kind, '[redacted terminal output]'].filter(Boolean).join(' ');
}

export function safeHcDiagnostics(result: ExecResult): string {
  const streams = [result.stderr, result.stdout].filter(stream => stream.trim());
  // Treat both streams as a single response. A plain line or a structured
  // message on one stream can repeat arguments present only on the other.
  const sensitive = streams.some(stream => privateOutput.test(stream));
  const reasons: string[] = [];
  const concise = (text: string) => escapeTerminalText(text.replace(/\s+/g, ' ').trim().slice(0, 400));
  for (const stream of streams) {
    let data;
    try { data = JSON.parse(stream); }
    catch {
      if (!sensitive) reasons.push(concise(stream));
      continue;
    }
    const error = data?.error;
    const kind = typeof error?.kind === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.kind) ? error.kind : undefined;
    const message = !sensitive && typeof error?.message === 'string' ? concise(redactDiagnosticsText(error.message)) : undefined;
    if (kind || message) reasons.push([kind, message].filter(Boolean).join(': '));
  }
  return reasons.join('\n') || (streams.length ? '[redacted JSON output]' : 'Core command failed');
}
function errorKinds(streams: string[], address?: string) {
  const kinds: unknown[] = [];
  for (const stream of streams) {
    if (!stream.trim()) continue;
    let data;
    try { data = JSON.parse(stream); } catch { continue; }
    if (address !== undefined && isObject(data)) {
      terminalTarget(data, address);
      if (isObject(data.error)) terminalTarget(data.error, address);
    }
    kinds.push(data?.error?.kind);
  }
  return kinds;
}
function expectedTerminalError(result: ExecResult, finished: boolean, address?: string): boolean {
  const kinds = errorKinds([result.stderr, result.stdout], address);
  return kinds.length > 0 && kinds.every(kind => (result.code === 3 && kind === 'not_found') || (finished && result.code === 11 && kind === 'finished'));
}
// The launch command carries private arguments and environment values.
// Neither free text nor an arbitrary protocol string is safe to persist.
const launchKinds = new Set(['unavailable', 'permission_denied', 'not_found', 'invalid_argument', 'already_exists']);
function launchDiagnostic(kinds: unknown[]) {
  const kind = kinds.find(k => typeof k === 'string' && launchKinds.has(k));
  return (kind ? kind + ': ' : '') + 'Worker launch failed. Check the executable, permissions and working directory.';
}
export class HcError extends Error {
  constructor(readonly command: string, readonly result: ExecResult) {
    const reason = command === 'run' ? launchDiagnostic(errorKinds([result.stderr, result.stdout])) : safeHcDiagnostics(result);
    super(`hc ${command} failed (${result.code}): ${reason}`);
    if (command === 'run') this.result = { ...result, stdout: '', stderr: reason };
  }
}
export class HcResponseError extends Error {
  constructor(command: string) { super(`hc ${command} returned invalid JSON`); }
}
export function isTerminalNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('result' in error)) return false;
  const result = error.result as Partial<ExecResult> | null;
  return Boolean(result && result.ok === false && result.code === 3
    && typeof result.stdout === 'string' && typeof result.stderr === 'string'
    && expectedTerminalError(result as ExecResult, false));
}
export class HcClient {
  readonly env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv = process.env) { this.env = env; }
  async checkHc(): Promise<boolean> {
    return (await execSafe('hc', ['--version'], { env: this.env })).ok;
  }
  private async call(args: string[], address?: string, signal?: AbortSignal): Promise<unknown> {
    const result = await execSafe('hc', args, { env: this.env, signal });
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
    options: { confirmAbsence?: boolean; canExclude?: (current: Terminal, listed: Terminal) => boolean } = {}): Promise<Terminal[]> {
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
      ...(input.parentTerminalId === null ? ['--no-parent'] : input.parentTerminalId ? ['--parent', input.parentTerminalId] : []),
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
    return execSafe('hc', ['send', '--json', address, message], { env: this.env });
  }
  async waitForOutput(address: string, timeoutMs: number): Promise<void> {
    // This signal only covers output after the wait starts. Always re-read the terminal.
    await execSafe('hc', ['wait', '--json', '--output', 'DSQ_RESULT',
      '--timeout', String(Math.max(1, Math.floor(timeoutMs / 1000))), address],
    { env: this.env, timeout: Math.ceil(timeoutMs) });
  }
  async readOutput(address: string): Promise<string> {
    const result = await execSafe('hc', ['read', '--lines', '1000', address], { env: this.env });
    if (!result.ok) throw new HcError('read', result);
    return result.stdout;
  }
  async readScreen(address: string, signal: AbortSignal): Promise<string> {
    const result = await execSafe('hc', ['read', '--json', '--lines', '0', address],
      { env: this.env, signal, timeout: 3000 });
    if (!result.ok) throw new HcError('read', result);
    let frame: unknown;
    try { frame = JSON.parse(result.stdout); } catch { throw new HcResponseError('read'); }
    if (!isObject(frame) || typeof frame.text !== 'string') throw new HcResponseError('read');
    return frame.text;
  }
  async attach(address: string, observe = true, signal?: AbortSignal): Promise<number> {
    return spawnInteractive('hc', ['attach', ...(observe ? ['--observe'] : []), address], { env: this.env, signal });
  }
  async killAndRemove(address: string): Promise<void> {
    const failures: string[] = [];
    for (const command of ['kill', 'rm']) {
      const result = await execSafe('hc', [command, address], { env: this.env });
      if (!result.ok && !expectedTerminalError(result, command === 'kill', address)) failures.push(`${command} failed (${result.code}): ${safeHcDiagnostics(result)}`);
    }
    if (failures.length) throw new Error(`hc cleanup failed: ${failures.join('; ')}`);
  }
}

export interface Frontend {
  kind: 'tui' | 'gui'; endpoint: string; container: string; caller: string; session?: string;
}
export interface ViewRecord {
  context: Frontend; tab: string; pane: string; terminal: string; marker: string; managed: boolean;
  argv?: string[]; created?: number; processId?: number;
}
export interface ViewerTarget {
  address: string; instance: string; core: string; observe?: boolean; marker?: string; label?: string;
}
type UiObject = Record<string, any>;
class FrontendError extends Error {
  constructor(readonly context: Frontend, readonly operation: string, readonly result: ExecResult) {
    super(`Herdr ${context.kind} operation failed: ${redactDiagnosticsText([result.stderr, result.stdout].filter(Boolean).join('\n'))}`);
  }
}
function missingPane(error: unknown): boolean {
  if (!(error instanceof FrontendError) || error.context.kind !== 'tui' || error.result.code !== 1) return false;
  const id = error.operation === 'pane get' ? 'cli:pane:get'
    : error.operation === 'pane process-info' ? 'cli:pane:process_info' : undefined;
  if (!id) return false;
  const outputs = [error.result.stdout, error.result.stderr].filter(output => output.trim());
  return outputs.length > 0 && outputs.every(output => {
    try {
      const response = JSON.parse(output);
      return response.id === id && response.error?.code === 'pane_not_found';
    } catch { return false; }
  });
}
function frontendEnv(context: Frontend, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, ...(context.kind === 'gui' ? { HERDR_APP_HOME: context.endpoint }
    : { HERDR_SOCKET_PATH: context.endpoint, HERDR_ENV: '1' }) };
}
async function frontendCall(context: Frontend, args: string[], env = process.env): Promise<UiObject> {
  const prefix = context.kind === 'tui' && context.session ? ['--session', context.session] : [];
  const result = await execSafe(context.kind === 'tui' ? 'herdr' : 'herdr-app', [...prefix, ...args], { env: frontendEnv(context, env) });
  if (!result.ok) throw new FrontendError(context, args.slice(0, 2).join(' '), result);
  if (!result.stdout.trim()) return {};
  return JSON.parse(result.stdout);
}
function guiTabs(snapshot: UiObject): UiObject[] {
  return (snapshot.spaces ?? []).flatMap((space: UiObject) => (space.tabs ?? []).map((tab: UiObject) => ({ ...tab, space: space.id })));
}
function guiCallerSpace(snapshot: UiObject, caller: string): string | undefined {
  const matches = guiTabs(snapshot).filter(tab => tab.terminals?.some((t: UiObject) => t.terminal === caller));
  if (matches.length > 1) throw new Error('Ambiguous GUI caller');
  return matches[0]?.space;
}
// Recheck both spaces in one fresh listing. A missing or malformed listing
// cannot establish that the previous workspace has gone away.
export async function canMoveFrontend(context: Frontend, previous: string, env = process.env): Promise<boolean> {
  if (!previous) return false;
  const tui = context.kind === 'tui';
  const snapshot = await frontendCall(context, tui ? ['workspace', 'list'] : ['ls'], env);
  const spaces = tui ? snapshot.result?.workspaces : snapshot.spaces;
  if (!Array.isArray(spaces)) return false;
  const ids = new Set<string>();
  for (const space of spaces) {
    const id = tui ? space?.workspace_id : space?.id;
    if (typeof id !== 'string' || !id.trim() || id === previous || ids.has(id)) return false;
    ids.add(id);
  }
  if (tui) {
    if (!ids.has(context.container)) return false;
    const pane = (await frontendCall(context, ['pane', 'get', context.caller], env)).result?.pane;
    return pane?.pane_id === context.caller && pane.workspace_id === context.container
      && await ownsTuiPane(context, context.caller, env);
  }
  return guiCallerSpace(snapshot, context.caller) === context.container;
}
async function awaitViewProcess(read: () => Promise<number | undefined>): Promise<number> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const pid = await read();
    if (pid) return pid;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Role viewer did not enter the expected foreground process');
}
async function ownsTuiPane(context: Frontend, caller: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const info = (await frontendCall(context, ['pane', 'process-info', '--pane', caller], env)).result?.process_info;
  return info?.pane_id === caller && Array.isArray(info.foreground_processes)
    && info.foreground_processes.some((p: UiObject) => p.pid === process.pid);
}
// A restored shell can retain the old pane and workspace IDs. Focus and cwd
// are shared or mutable, so only the foreground dsq process identifies us.
async function recoverTuiCaller(context: Frontend, env: NodeJS.ProcessEnv): Promise<Frontend> {
  const panes = (await frontendCall(context, ['pane', 'list'], env)).result?.panes;
  if (!Array.isArray(panes)) throw new Error('Invalid Herdr TUI pane list');
  let match: Frontend | undefined;
  for (const pane of panes) {
    const { pane_id: caller, workspace_id: container } = pane;
    if (typeof caller !== 'string' || !caller || typeof container !== 'string' || !container) {
      throw new Error('Invalid Herdr TUI pane identity');
    }
    try {
      if (!await ownsTuiPane(context, caller, env)) continue;
      if (match) throw new Error('Ambiguous Herdr TUI caller');
      match = { ...context, caller, container };
    } catch (error) {
      if (!missingPane(error)) throw error;
    }
  }
  if (!match) throw new Error('Herdr TUI caller pane expired. Open a new Herdr tab and run dsq resume.');
  return match;
}
export async function detectFrontend(env = process.env): Promise<Frontend | undefined> {
  if (env.HERDR_ENV !== '1') return detectGui(env);
  // A GUI shell can inherit a complete TUI environment, even after its
  // server has stopped. A stale GUI terminal ID must not steal a TUI caller.
  if (env.HC_TERMINAL_ID) {
    const gui = await detectGui(env);
    if (gui) {
      try {
        const hc = new HcClient(env);
        // Core can still report the shell or no foreground process just
        // after tab creation. Only retry while this is our own shell.
        const deadline = Date.now() + 1500;
        for (;;) {
          const terminal = await hc.getTerminal(gui.caller);
          if (terminal.state !== 'live') break;
          if ((terminal.foreground as { pid?: number } | undefined)?.pid === process.pid) return gui;
          if (terminal.pid !== process.ppid || Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } catch (error) {
        if (!isTerminalNotFound(error)) throw error;
      }
    }
  }
  return detectTui(env);
}
async function detectTui(env: NodeJS.ProcessEnv): Promise<Frontend> {
  if (!env.HERDR_SOCKET_PATH || !env.HERDR_PANE_ID || !env.HERDR_WORKSPACE_ID) throw new Error('Incomplete Herdr TUI caller identity');
  const context: Frontend = { kind: 'tui', endpoint: env.HERDR_SOCKET_PATH, container: env.HERDR_WORKSPACE_ID,
    caller: env.HERDR_PANE_ID, ...(env.HERDR_SESSION ? { session: env.HERDR_SESSION } : {}) };
  try {
    const pane = (await frontendCall(context, ['pane', 'get', context.caller], env)).result?.pane;
    if (pane?.pane_id === context.caller && pane.workspace_id === context.container
      && await ownsTuiPane(context, context.caller, env)) return context;
  } catch (error) {
    if (!missingPane(error)) throw error;
  }
  return recoverTuiCaller(context, env);
}
async function detectGui(env: NodeJS.ProcessEnv): Promise<Frontend | undefined> {
  if (!env.HC_TERMINAL_ID) return undefined;
  const endpoint = env.HERDR_APP_HOME || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || env.USERPROFILE || '', '.config'), 'herdr-app');
  const context: Frontend = { kind: 'gui', endpoint, container: '', caller: env.HC_TERMINAL_ID };
  const result = await execSafe('herdr-app', ['ls'], { env: frontendEnv(context, env) });
  if (!result.ok) return undefined;
  const container = guiCallerSpace(JSON.parse(result.stdout), context.caller);
  return container ? { ...context, container } : undefined;
}
export async function createView(context: Frontend, input: { label: string; argv: string[]; marker: string; useCaller?: boolean }, env = process.env): Promise<ViewRecord> {
  if (input.argv.length < 2 || !input.marker || /[\0\r\n\x1b]/.test(input.label)) throw new Error('Invalid role view command or label');
  if (context.kind === 'gui') {
    const snapshot = await frontendCall(context, ['ls'], env);
    if (!snapshot.spaces?.some((space: UiObject) => space.id === context.container)) throw new Error('GUI target space disappeared');
    const created = await frontendCall(context, ['do', 'tab.new', JSON.stringify({ space: context.container,
      name: input.label, argv: input.argv, focus: false })], env);
    const tab = guiTabs(await frontendCall(context, ['ls'], env)).find(tab => tab.id === created.tab && tab.space === context.container);
    const pane = tab?.terminals?.find((terminal: UiObject) => terminal.terminal === created.terminal);
    if (!pane?.pane) throw new Error('GUI role view could not be verified');
    const hc = new HcClient(env);
    const processId = await awaitViewProcess(async () => {
      const terminal = await hc.getTerminal(created.terminal);
      const foreground = terminal.foreground as { argv?: string[]; pid?: number } | undefined;
      return JSON.stringify(foreground?.argv) === JSON.stringify(input.argv) ? foreground?.pid : undefined;
    });
    const terminal = await hc.getTerminal(created.terminal);
    return { context, tab: created.tab, pane: pane.pane, terminal: created.terminal, marker: input.marker,
      managed: true, argv: input.argv, created: terminal.created_ms as number, processId };
  }
  if (input.useCaller) {
    const pane = (await frontendCall(context, ['pane', 'get', context.caller], env)).result?.pane;
    if (pane?.workspace_id !== context.container) throw new Error('TUI caller pane moved');
    return { context, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id, marker: input.marker,
      managed: false, processId: process.pid };
  }
  const variables = { DELTASQUAD_VIEW_NODE: input.argv[0], DELTASQUAD_VIEW_ENTRY: input.argv[1],
    DELTASQUAD_VIEW_ARGS: Buffer.from(JSON.stringify(input.argv.slice(2))).toString('base64') };
  const created = await frontendCall(context, ['tab', 'create', '--workspace', context.container, '--label', input.label, '--no-focus',
    ...Object.entries(variables).flatMap(([key, value]) => ['--env', `${key}=${value}`])], env);
  const pane = created.result?.root_pane;
  if (!pane?.pane_id || pane.workspace_id !== context.container) throw new Error('TUI role pane could not be verified');
  const info = (await frontendCall(context, ['pane', 'process-info', '--pane', pane.pane_id], env)).result?.process_info;
  const shell = info?.foreground_processes?.find((entry: UiObject) => entry.pid === info.shell_pid)?.name;
  const posix = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'].includes(shell);
  const powershell = ['pwsh', 'powershell', 'powershell.exe', 'pwsh.exe'].includes(shell);
  if (!posix && !powershell) throw new Error(`Unsupported TUI bootstrap shell: ${shell}`);
  const text = posix ? '"$DELTASQUAD_VIEW_NODE" "$DELTASQUAD_VIEW_ENTRY" _view-env'
    : '& $env:DELTASQUAD_VIEW_NODE $env:DELTASQUAD_VIEW_ENTRY _view-env';
  await frontendCall(context, ['pane', 'run', pane.pane_id, text], env);
  const argv = [input.argv[0], input.argv[1], '_view-env'];
  const processId = await awaitViewProcess(async () => {
    const info = (await frontendCall(context, ['pane', 'process-info', '--pane', pane.pane_id], env)).result?.process_info;
    return info?.foreground_processes?.find((entry: UiObject) => JSON.stringify(entry.argv) === JSON.stringify(argv))?.pid;
  });
  await awaitViewProcess(async () => {
    const current = (await frontendCall(context, ['pane', 'get', pane.pane_id], env)).result?.pane;
    return current?.agent === 'dsq' && current.display_agent === input.label ? processId : undefined;
  });
  return { context, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id,
    marker: input.marker, managed: true, argv, processId };
}
export async function getView(view: ViewRecord, env = process.env, expectedLabel?: string): Promise<boolean> {
  if (view.context.kind === 'gui') {
    const tab = guiTabs(await frontendCall(view.context, ['ls'], env)).find(tab => tab.id === view.tab && tab.space === view.context.container);
    if (expectedLabel !== undefined && (tab?.name !== expectedLabel || tab.terminals?.length !== 1)) return false;
    if (!tab?.terminals?.some((terminal: UiObject) => terminal.pane === view.pane && terminal.terminal === view.terminal)) return false;
    const terminal = await new HcClient(env).getTerminal(view.terminal);
    const foreground = terminal.foreground as { pid?: number; argv?: string[] } | undefined;
    return terminal.created_ms === view.created && foreground?.pid === view.processId
      && JSON.stringify(foreground?.argv) === JSON.stringify(view.argv);
  }
  try {
    const pane = (await frontendCall(view.context, ['pane', 'get', view.pane], env)).result?.pane;
    if (pane?.terminal_id !== view.terminal || pane.workspace_id !== view.context.container || pane.tab_id !== view.tab) return false;
    const info = (await frontendCall(view.context, ['pane', 'process-info', '--pane', view.pane], env)).result?.process_info;
    return info?.foreground_processes?.some((entry: UiObject) => entry.pid === view.processId
      && (!view.managed || JSON.stringify(entry.argv) === JSON.stringify(view.argv))) ?? false;
  } catch (error) {
    if (missingPane(error)) return false;
    throw error;
  }
}
export async function renameView(view: ViewRecord, label: string, env = process.env, expectedLabel?: string): Promise<void> {
  if (!await getView(view, env, expectedLabel)) throw new Error('View ownership changed before rename');
  if (view.context.kind === 'gui') await frontendCall(view.context, ['do', 'tab.rename', JSON.stringify({ id: view.tab, name: label })], env);
  else await frontendCall(view.context, ['pane', 'report-metadata', view.pane, '--source', `${view.marker}-display`,
    '--applies-to-source', view.marker, '--display-agent', label, '--seq', String(Date.now())], env);
}
export async function closeView(view: ViewRecord, env = process.env): Promise<void> {
  if (!await getView(view, env)) throw new Error('View ownership changed before close');
  if (view.context.kind === 'gui') await frontendCall(view.context, ['do', 'pane.close', JSON.stringify({ pane: view.pane })], env);
  else if (view.managed) await frontendCall(view.context, ['pane', 'close', view.pane], env);
  else await frontendCall(view.context, ['pane', 'release-agent', view.pane, '--source', view.marker, '--agent', 'dsq'], env);
}
export type ViewerAttach = (signal: AbortSignal, onTerminal?: (terminal: Terminal) => void) => Promise<number>;

// One report source spans the recovery panel, attachment and any temporary
// detach for a human decision. Only the outer viewer releases that source.
export async function startViewerReporting(target: ViewerTarget, frontend: Frontend | undefined,
  use: (controller: AbortController, attach: ViewerAttach) => Promise<number>,
  observe = true, guiStatus?: (state: string) => void): Promise<number> {
  const controller = new AbortController();
  const hc = new HcClient();
  const targetCore = target.core.split('/pid-')[0];
  if ((await hc.coreIdentity()).id !== targetCore) throw new Error('Viewer core identity mismatch');
  const context = frontend ?? await detectFrontend();
  const source = target.marker || `dsq-${process.pid}`;
  let seq = 0;
  let previous = '';
  let failed = false;
  let active = true;
  const heartbeat = new AbortController();
  const verify = async (signal?: AbortSignal) => {
    let terminal: Terminal;
    try {
      terminal = await hc.getTerminal(target.address, signal);
    } catch (error) {
      // Retry one transport outage against the same Core. Mixed output,
      // malformed replies and identity failures must never trigger a retry.
      if (signal?.aborted || !(error instanceof HcError)) throw error;
      const { stderr, stdout } = error.result;
      const streams = [stderr, stdout].filter(s => s.trim());
      if (streams.length !== 1 || errorKinds(streams, target.address)[0] !== 'unavailable') throw error;
      if ((await hc.coreIdentity(signal)).id !== targetCore) throw new Error('Viewer core identity changed');
      terminal = await hc.getTerminal(target.address, signal);
    }
    if (terminal.labels.ds_instance !== target.instance) throw new Error('Viewer provider instance mismatch');
    return terminal;
  };
  let onTerminal: ((terminal: Terminal) => void) | undefined;
  const report = async () => {
    const terminal = await verify(heartbeat.signal);
    if (!active) return;
    // A second frontend can resize the provider without changing its status.
    onTerminal?.(terminal);
    const state = needsFolderTrust(terminal) ? 'blocked' : terminal.status || 'unknown';
    if (context?.kind !== 'tui') guiStatus?.(state);
    if (state === previous) return;
    previous = state;
    if (context?.kind === 'tui') {
      const lifecycle = state === 'done' ? 'idle' : state === 'error' ? 'blocked' : state;
      await frontendCall(context, ['pane', 'report-agent', context.caller, '--source', source,
        '--agent', 'dsq', '--state', ['idle', 'working', 'blocked'].includes(lifecycle) ? lifecycle : 'unknown', '--seq', String(++seq)]);
      if (target.label && seq === 1) await frontendCall(context, ['pane', 'report-metadata', context.caller,
        '--source', `${source}-display`, '--applies-to-source', source, '--display-agent', target.label, '--seq', String(Date.now())]);
    } else {
      // The GUI row belongs to the connected viewer. Some CLIs never
      // publish their activity. Keep the view reachable in that case.
      const display = ['idle', 'working', 'done', 'blocked', 'error'].includes(state) ? state : 'idle';
      process.stdout.write(`\x1b]7501;state=${display}:app=dsq-view\x1b\\`);
    }
  };
  let reporting: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const attach: ViewerAttach = async (signal, observeTerminal) => {
    if (signal.aborted || controller.signal.aborted) return 0;
    const terminal = await verify();
    observeTerminal?.(terminal);
    onTerminal = observeTerminal;
    try {
      return await hc.attach(target.address, target.observe ?? observe, AbortSignal.any([signal, controller.signal]));
    } finally { onTerminal = undefined; }
  };
  try {
    await report();
    timer = setInterval(() => {
      if (reporting || controller.signal.aborted) return;
      reporting = report().catch(error => {
        if (!active) return;
        failed = true;
        console.error(String(error));
        controller.abort();
      }).finally(() => { reporting = undefined; });
    }, 1000);
    const code = await use(controller, attach);
    return code || (failed ? 1 : 0);
  } finally {
    active = false;
    clearInterval(timer);
    heartbeat.abort();
    await reporting;
    if (context?.kind === 'gui') process.stdout.write('\x1b]7501;state=clear\x1b\\');
    if (context?.kind === 'tui' && seq) await frontendCall(context, ['pane', 'release-agent', context.caller,
      '--source', source, '--agent', 'dsq', '--seq', String(++seq)]).catch(() => {});
  }
}

export async function runViewer(target: ViewerTarget, frontend?: Frontend, observe = true, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return 0;
  return startViewerReporting(target, frontend, (controller, attach) => attach(signal ?? controller.signal), observe);
}
