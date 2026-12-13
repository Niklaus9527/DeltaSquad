import { setTimeout as delay } from 'node:timers/promises';
import { escapeTerminalText as clean } from '../shared/validation.js';

type Choice = 'accept' | 'revise' | 'cancel';
type Panel = { summary: string; details: string; accept?: string; decline?: string };
export type Ask = (panel: Panel, valid?: () => boolean) => Promise<Choice>;

export function requireHuman() {
  if (['DELTASQUAD_ROLE', 'DELTASQUAD_SESSION_DIR', 'DELTASQUAD_ROLE_CONTRACT'].some(key => process.env[key])) {
    throw new Error('Managed roles cannot approve. Use a separate human terminal.');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Approval requires an independent interactive terminal (TTY)');
}

// The alternate screen has no scrollback. Keep every line reachable, even
// on narrow panes and when an evidence record is a single long JSON line.
function screenLines(value: string, columns: number) {
  const rows: string[] = [];
  for (const line of clean(value).replaceAll('\t', '  ').split('\n')) {
    let row = '', width = 0;
    for (const character of line) {
      const cells = character.charCodeAt(0) < 128 ? 1 : 2;
      if (width + cells > columns) { rows.push(row); row = ''; width = 0; }
      row += character;
      width += cells;
    }
    rows.push(row);
  }
  return rows;
}

// No text entry, default selection or key forwarding. Ignore bracketed paste
// across reads, queued keys at handoff and any batch containing a Return.
export class DecisionMenu {
  selected = -1;
  details = false;
  page = 0;
  private paste?: string;
  private armed = Date.now() + 200;

  key(key: string, now = Date.now()): Choice | 'render' | undefined {
    // A partial opening marker disarms the menu. Retain just enough to
    // recognize a closing marker split across two reads.
    if (this.paste !== undefined || /\x1b\[(?:20[01]~|(?:2(?:0[01]?)?)?$)/.test(key)) {
      const tail = (this.paste ?? '') + key;
      this.paste = tail.endsWith('\x1b[201~') ? undefined : tail.slice(-5);
      this.armed = now + 200;
      if (this.selected === -1) return;
    } else if (key === '\x03' || key === '\x1b') return 'cancel';
    else if (now < this.armed) return;
    else if (key === '\x1b[B' || key === '\x1b[A') {
      this.selected = key === '\x1b[B' ? (this.selected + 1) % 3 : this.selected < 1 ? 2 : this.selected - 1;
      return 'render';
    } else if (key === '\x1b[C' || key === '\x1b[D') {
      this.page += key === '\x1b[C' ? 1 : -1;
    } else if (key === '\r' && this.selected !== -1) {
      if (this.selected !== 1) return this.selected === 0 ? 'accept' : 'revise';
      this.details = !this.details;
      this.page = 0;
    } else if (this.selected === -1) return;
    this.selected = -1;
    return 'render';
  }
}

async function select(panel: Panel, signal: AbortSignal, valid: () => boolean): Promise<Choice> {
  const input = process.stdin, output = process.stdout;
  if (signal.aborted || !valid() || input.isRaw || input.readableEnded || input.listenerCount('data')) return 'cancel';
  const menu = new DecisionMenu();
  const render = () => {
    const { details, selected } = menu;
    const options = [panel.accept ?? 'Approve and continue', details ? 'Show summary' : 'View details', panel.decline ?? 'Return to discussion'];
    const lines = screenLines(details ? panel.details : panel.summary, (output.columns || 80) - 1);
    const size = Math.max(1, (output.rows || 24) - 8);
    const pages = Math.ceil(lines.length / size);
    const page = menu.page = Math.max(0, Math.min(menu.page, pages - 1));
    output.write('\x1b[2J\x1b[H' + lines.slice(page * size, (page + 1) * size).join('\r\n') +
      (pages > 1 ? `\r\n← → page ${page + 1}/${pages}` : '') +
      '\r\n\r\n' + options.map((label, index) => (selected === index ? '▸ ' : '  ') + clean(label)).join('\r\n') +
      '\r\n↑ ↓ select · Enter confirm · Esc cancel\r\n');
  };
  input.setRawMode(true);
  try {
    output.write('\x1b[?1049h\x1b[?2004h');
    return await new Promise<Choice>(resolve => {
      const cancel = () => finish('cancel');
      const timer = setInterval(() => {
        try { if (!valid()) cancel(); }
        catch { cancel(); }
      }, 250);
      function finish(choice: Choice) {
        clearInterval(timer);
        signal.removeEventListener('abort', cancel);
        input.off('end', cancel).off('data', onKey).pause();
        resolve(choice);
      }
      function onKey(data: Buffer) {
        const choice = menu.key(data.toString());
        if (choice === 'render') render();
        else if (choice) finish(choice);
      }
      input.once('end', cancel).on('data', onKey).resume();
      signal.addEventListener('abort', cancel, { once: true });
      render();
    });
  } finally {
    input.setRawMode(false);
    output.write('\x1b[?2004l\x1b[?1049l');
  }
}

// Only the local attach client is suspended. Keep the Advisor process and
// writer lease, then reconnect before releasing the waiting tool invocation.
export async function interactiveAttachment(
  controller: AbortController, run: (signal: AbortSignal) => Promise<number>,
  verify: () => Promise<boolean>, service: (ask: Ask) => Promise<void>,
): Promise<number> {
  const { signal } = controller;
  try { requireHuman(); } catch { return run(signal); }
  if (process.platform === 'win32' || signal.aborted) return run(signal);
  let failure: unknown;
  function attach() {
    const client = new AbortController();
    const closed = run(client.signal).catch(error => { failure = error; return 1; })
      .finally(() => { if (!client.signal.aborted || failure) controller.abort(); });
    return { client, closed };
  }
  let active = attach();
  const detach = () => active.client.abort();
  signal.addEventListener('abort', detach, { once: true });
  const stillAttached = async () => {
    try { if (!signal.aborted && await verify()) return true; }
    catch (error) { failure = error; }
    controller.abort();
    return false;
  };
  const ask: Ask = async (panel, valid = () => true) => {
    if (signal.aborted || !valid()) return 'cancel';
    active.client.abort('handoff');
    const code = await active.closed;
    if (!await stillAttached()) return 'cancel';
    let choice: Choice = 'cancel';
    try {
      if (code === 0) choice = await select(panel, signal, valid);
    } finally {
      if (await stillAttached()) active = attach();
    }
    return signal.aborted || !valid() ? 'cancel' : choice;
  };
  try {
    while (!signal.aborted) {
      await delay(350, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
      if (!signal.aborted) await service(ask);
    }
  } finally {
    signal.removeEventListener('abort', detach);
    detach();
    await active.closed;
  }
  if (failure) throw failure;
  return active.closed;
}
