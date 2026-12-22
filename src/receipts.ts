import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './shared/files.js';
import type { RoleId } from './core/ports/agent.js';
import { draftPath, isReviewReport } from './shared/assignment-paths.js';
import { isSingleLineText } from './shared/validation.js';

interface Identity {
  id: string;
  role: RoleId;
  slot: number;
  report?: string;
  round?: number;
  provider?: { reportDraft?: true; instance: string };
}

interface Receipt {
  assignment_id: string;
  role: RoleId;
  slot: number;
  status: 'completed' | 'failed' | 'blocked';
  summary?: string;
  reproduction?: unknown;
}

export interface Reproduction { baseline: string; before: string; after: string }

// Optional Builder testimony, never a check result or an instruction. Do not
// forward arbitrary summaries, extra keys, control sequences or partial notes.
export function builderReproduction(value: unknown): Reproduction | undefined {
  if (!value || typeof value !== 'object') return;
  const { baseline, before, after } = value as Record<string, unknown>;
  const field = (s: unknown): s is string => isSingleLineText(s) && s.length <= 240
    && !/[\x80-\x9f\u2028-\u202e\u2066-\u2069]/.test(s);
  if (field(baseline) && field(before) && field(after)) return { baseline, before, after };
}

function parseReceipt(json: string, task: Identity): Receipt | undefined {
  let reply: Receipt;
  try { reply = JSON.parse(json); } catch { return; }
  if (reply?.assignment_id === task.id && reply.role === task.role && reply.slot === task.slot
    && ['completed', 'failed', 'blocked'].includes(reply.status)) return reply;
}

function terminalReceipt(output: string, task: Identity): Receipt | undefined {
  const lines = output.split(/\r?\n/);
  const header = (line: string) => line.replace(/^[\s│┃║┆┊┋┌┐└┘├┤┬┴─━+*•●▪·>\-]+/u, '');
  for (let i = lines.length - 1; i >= 0; i--) {
    const start = header(lines[i]);
    if (!start.startsWith('DSQ_RESULT ')) continue;
    let json = start.slice('DSQ_RESULT '.length);
    // Narrow views wrap wide characters much sooner. Bound the assembled
    // record as well as the line count, and never splice adjacent replies.
    for (let next = i; next < Math.min(lines.length, i + 128); next++) {
      if (next > i) {
        if (header(lines[next]).startsWith('DSQ_RESULT ')) break;
        const line = lines[next].replace(/^\s*[│┃║┆┊┋] ?/u, '');
        // A bulleted terminal reply may indent a wrapped UUID after a hyphen.
        // Preserve spaces elsewhere, including inside a summary.
        const prefix = /"assignment_id"\s*:\s*"([^"]+-)$/.exec(json)?.[1];
        json += prefix && task.id.startsWith(prefix) ? line.replace(/^  /, '') : line;
      }
      if (json.length > 16_384) break;
      if (!json.trimEnd().endsWith('}')) continue;
      const reply = parseReceipt(json, task);
      if (reply) return reply;
    }
  }
}

function storedReceipt(file: string, task: Identity): Receipt | undefined {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile() || realpathSync(file) !== file) throw new Error('Result must be a canonical regular file inside this session');
  return parseReceipt(readFileSync(file, 'utf8'), task);
}

// The coordinator owns the receipt directory. Workers never need access outside
// their assigned write scope. A blocked reply may be followed by a final reply.
export async function collectReceipt(sessionDir: string, task: Identity, readOutput: () => Promise<string>) {
  const root = path.join(realpathSync(sessionDir), 'handoffs');
  const file = path.join(root, `result-${task.id}.json`);
  if (realpathSync(root) !== root || path.dirname(file) !== root) throw new Error('Invalid receipt directory');
  const definitive = (receipt: Receipt) => receipt.status === 'failed' ||
    (receipt.status === 'completed' && (task.role !== 'reviewer' || reportMatches(sessionDir, task)));
  const saved = storedReceipt(file, task);
  if (saved && definitive(saved)) return saved;
  const reply = terminalReceipt(await readOutput(), task);
  // A file can arrive during a terminal read even if the screen has no result.
  const latest = storedReceipt(file, task);
  if (!reply) return latest ?? saved;
  if (latest && definitive(latest)) return latest;
  if (realpathSync(root) !== root) throw new Error('Invalid receipt directory');
  if (!latest || reply.status !== latest.status) atomicWriteJson(file, reply);
  return reply;
}

export function reportMatches(sessionDir: string, task: Identity): boolean {
  if (!isReviewReport(task.report, task.round, task.slot)) return false;
  const { provider } = task;
  try {
    const file = path.join(realpathSync(sessionDir), provider?.reportDraft ? draftPath(provider.instance) : task.report);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry?.isFile() || (provider?.reportDraft && entry.nlink !== 1) || realpathSync(file) !== file) return false;
    return readFileSync(file, 'utf8').includes(task.id);
  } catch (error) {
    // An unreadable submission is incomplete. Explicit stop must still be able to drain it.
    if (provider?.reportDraft) return false;
    throw error;
  }
}
