import { setTimeout as delay } from 'node:timers/promises';
import type { MenuInput } from '../control/interaction.js';
import type { Terminal, ViewerAttach } from '../core/ports/host.js';
import { escapeTerminalText } from '../shared/validation.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Core's cursor movements target the provider's grid. On a different grid,
// paint only plain screen text, never a partial provider escape sequence.
export function workerFrame(text: string, columns: number, rows: number) {
  const width = columns <= 2 ? Math.max(1, columns) : columns - 1;
  const lines: string[] = [];
  for (const line of escapeTerminalText(text).replaceAll('\t', '  ').trimEnd().split('\n')) {
    let row = '', used = 0;
    for (const { segment } of graphemes.segment(line)) {
      // Reserve two cells conservatively for wide or ambiguous clusters.
      const cells = /^[\x20-\x7e]\p{Mn}*$/u.test(segment) && !segment.includes('\ufe0f') ? 1 : 2;
      if (used && used + cells > width) {
        lines.push(row);
        row = '';
        used = 0;
      }
      row += cells <= width ? segment : '?';
      used += Math.min(cells, width);
    }
    lines.push(row);
  }
  return '\x1b[H\x1b[2J' + lines.slice(-Math.max(1, rows)).join('\r\n');
}

export function differentGrid(provider: Terminal, columns: number, rows: number) {
  return typeof provider.cols === 'number' && typeof provider.rows === 'number'
    && (provider.cols !== columns || provider.rows !== rows);
}

// Match both ends of the native cursor stream. Switch only after the child
// releases its TTY. A resize is never a request for worker input.
export async function observeGrid(provider: Terminal, signal: AbortSignal, attach: ViewerAttach,
  viewport: NodeJS.EventEmitter & Pick<NodeJS.WriteStream, 'columns' | 'rows'> = process.stdout) {
  const resize = new AbortController();
  const check = () => {
    if (differentGrid(provider, viewport.columns, viewport.rows)) resize.abort();
  };
  check();
  if (resize.signal.aborted) return 'reflow';
  viewport.on('resize', check);
  try {
    const code = await attach(AbortSignal.any([signal, resize.signal]), current => {
      provider = current;
      check();
    });
    return resize.signal.aborted && !signal.aborted ? 'reflow' : code;
  } finally { viewport.off('resize', check); }
}

// The observer never writes, sends keys or resizes the worker. Leave raw mode
// before returning Ctrl+\ to the existing assignment-bound input menu.
export async function observeScreen(menu: MenuInput, signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<string | undefined>) {
  const input = process.stdin, output = process.stdout;
  if (signal.aborted || input.readableEnded || input.isRaw || input.listenerCount('data')) return 1;
  const detach = new AbortController();
  const stop = AbortSignal.any([signal, detach.signal]);
  const end = () => detach.abort('closed');
  const key = (data: Buffer) => {
    const value = data.toString();
    if (!menu.pasted(value, Date.now()) && value === '\x1c') detach.abort('menu');
  };
  let last: string | undefined;
  let previous = '';
  const paint = () => {
    if (stop.aborted || last === undefined) return;
    const frame = workerFrame(last, output.columns, output.rows);
    if (frame !== previous) output.write(frame);
    previous = frame;
  };
  const resize = () => { previous = ''; paint(); };
  input.setRawMode(true);
  try {
    output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?7l');
    output.on('resize', resize);
    input.once('end', end).on('data', key).resume();
    while (!stop.aborted) {
      const next = await read(stop);
      if (next === undefined) break;
      const changed = next !== last;
      if (changed) { last = next; paint(); }
      await delay(changed ? 250 : 750, undefined, { signal: stop });
    }
  } catch (error) {
    if (!stop.aborted) throw error;
  } finally {
    output.off('resize', resize);
    input.off('end', end).off('data', key).pause();
    input.setRawMode(false);
    output.write('\x1b[?7h\x1b[?2004l\x1b[?25h\x1b[?1049l');
  }
  return detach.signal.reason === 'menu' ? 0 : 'closed';
}
