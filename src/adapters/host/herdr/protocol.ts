import type { Terminal } from '../../../core/ports/host.js';
import type { ExecResult } from '../../../shared/process.js';
import { escapeTerminalText } from '../../../shared/validation.js';

// Some Core versions publish startup prompts as records without setting the
// aggregate terminal status. Never forward arbitrary record text to a client.
export function needsFolderTrust(terminal: Terminal) {
  const record = isObject(terminal.records) && terminal.records['startup/trust'];
  return isObject(record) && record.kind === 'permission' && record.state === 'blocked';
}
export class HcTargetError extends Error {
  constructor() { super('Core returned an unverifiable terminal identity'); }
}
export function isObject(value: unknown): value is Record<string, unknown> {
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
export function terminal(raw: unknown, requested?: string): Terminal {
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
export function errorKinds(streams: string[], address?: string) {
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
export function expectedTerminalError(result: ExecResult, finished: boolean, address?: string): boolean {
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
