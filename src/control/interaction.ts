import { setTimeout as delay } from 'node:timers/promises';
import { escapeTerminalText as clean } from '../shared/validation.js';

type Choice = 'accept' | 'revise' | 'cancel';
type Panel = { summary: string; details: string; accept?: string; decline?: string; recovery?: string };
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

// A paste belongs to the attachment's input stream, not the menu currently
// reading it. An Escape can dismiss one menu and still start a paste.
export class MenuInput {
  private inPaste = false;
  private prefix = '';
  armed = 0;

  arm(now = Date.now()) { this.armed = now + 200; }
  get incomplete() { return this.inPaste || !!this.prefix; }

  startMenu() {
    // Another reader may have consumed bytes between menus. Carry the pause
    // across that gap, but only join marker fragments read by the same menu.
    this.arm();
    this.inPaste = this.incomplete;
    this.prefix = '';
    return this.inPaste;
  }

  pasted(key: string, now: number) {
    const open = '\x1b[200~', close = '\x1b[201~';
    // Debounce applies to keys, not to framing bytes. Only a non-continuation
    // can disprove a partial marker, however long the terminal took to send it.
    if (!this.inPaste && this.prefix && now >= this.armed) {
      const next = this.prefix + key;
      if (![open, close].some(marker => marker.startsWith(next) || next.startsWith(marker))) this.prefix = '';
    }
    const pending = this.incomplete;
    const chunk = this.prefix + key;
    const start = chunk.lastIndexOf(open), end = chunk.lastIndexOf(close);
    if (start >= 0 || end >= 0) this.inPaste = start > end;
    // Retain only a possible marker suffix. An isolated, armed Escape still
    // dismisses the menu immediately. Queued Escapes cannot act as keys.
    const escape = chunk.lastIndexOf('\x1b');
    const tail = escape < 0 ? '' : chunk.slice(escape);
    this.prefix = tail.length < open.length && (open.startsWith(tail) || close.startsWith(tail)) ? tail : '';
    if (!pending && key === '\x1b') return now < this.armed;
    if (!pending && !this.prefix && start < 0 && end < 0) return false;
    this.arm(now);
    return true;
  }
}

// No text entry, default selection or key forwarding. Ignore bracketed paste
// across reads, queued keys at handoff and any batch containing a Return.
export class DecisionMenu {
  selected = -1;
  details = false;
  page = 0;
  paused: boolean;
  constructor(private readonly input = new MenuInput()) { this.paused = input.startMenu(); }

  key(key: string, now = Date.now()): Choice | 'render' | undefined {
    if (this.paused) {
      if (key === '\x03') return 'cancel';
      this.input.pasted(key, now);
      if (this.input.incomplete) return;
      this.paused = false;
      this.input.arm(now);
      return 'render';
    }
    if (this.input.pasted(key, now)) {
      if (this.selected === -1) return;
    } else if (key === '\x03' || key === '\x1b') return 'cancel';
    else if (now < this.input.armed) return;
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

// Reopening hands off to a separate DecisionMenu with no selection. This
// panel never records consent and only a writer may request that handoff.
export class ContinuityMenu {
  selected = 0;
  details = false;
  page = 0;
  reopen = false;
  constructor(private readonly input = new MenuInput(), readonly canReopen = false) { input.startMenu(); }

  key(key: string, now = Date.now()): 'continue' | 'render' | undefined {
    if (this.input.pasted(key, now) || now < this.input.armed) return;
    if (key === '\x1b' || key === '\x03' || (key === '\r' && !this.selected)) return 'continue';
    if (key === '\x1b[B' || key === '\x1b[A') {
      const count = this.canReopen ? 3 : 2;
      this.selected = (this.selected + (key === '\x1b[B' ? 1 : count - 1)) % count;
    }
    else if (key === '\x1b[C' || key === '\x1b[D') this.page += key === '\x1b[C' ? 1 : -1;
    else if (key === '\r') {
      if (this.selected === 2 && this.canReopen) {
        this.reopen = true;
        return 'continue';
      }
      this.details = !this.details;
      this.selected = this.page = 0;
    } else return;
    return 'render';
  }
}

export async function showContinuityPanel(input: MenuInput, panel: Panel, signal: AbortSignal,
  valid: () => boolean = () => true, canReopen = false) {
  const menu = new ContinuityMenu(input, canReopen);
  await showMenu(panel, signal, valid, menu);
  return menu.reopen && !signal.aborted && valid();
}

export function workerInputMenu(input: MenuInput, signal: AbortSignal, worker: string, assignment: string, valid: () => boolean) {
  return showMenu({
    summary: `${worker} · observing\nCheck the prompt before responding. Ctrl+\\ ends control. Esc here detaches the view.`,
    details: `Assignment ${assignment}\nTemporary input goes directly to the worker CLI. It ends when you detach or this assignment ends. The Advisor keeps its own input.`,
    accept: 'Take temporary control', decline: 'Continue observing',
    recovery: 'Reconnect to the session and open the worker view again.\r\n',
  }, signal, valid, new DecisionMenu(input));
}

async function showMenu(panel: Panel, signal: AbortSignal, valid: () => boolean, menu: DecisionMenu | ContinuityMenu) {
  const input = process.stdin, output = process.stdout;
  if (signal.aborted || !valid() || input.isRaw || input.readableEnded || input.listenerCount('data')) return 'cancel';
  const readOnly = menu instanceof ContinuityMenu;
  const render = () => {
    if (menu instanceof DecisionMenu && menu.paused) {
      output.write('\x1b[2J\x1b[HDecision paused. A paste may still be in progress.\r\n' +
        'If this persists, press Ctrl+C to leave the request undecided.\r\n' +
        (panel.recovery ?? ('In another terminal run dsq attach --write, then press Enter to continue.\r\n' +
        'Ask the Advisor to reopen the request or retry the checks.\r\n')));
      return;
    }
    const { details, selected } = menu;
    const toggle = details ? 'Show summary' : 'View details';
    const options = readOnly ? [panel.accept ?? 'Continue to Advisor', toggle]
      : [panel.accept ?? 'Approve and continue', toggle, panel.decline ?? 'Return to discussion'];
    if (readOnly && menu.canReopen) options.push('Reopen pending decision');
    const lines = screenLines(details ? panel.details : panel.summary, (output.columns || 80) - 1);
    const size = Math.max(1, (output.rows || 24) - (readOnly ? 4 + options.length : 8));
    const pages = Math.ceil(lines.length / size);
    const page = menu.page = Math.max(0, Math.min(menu.page, pages - 1));
    output.write('\x1b[2J\x1b[H' + lines.slice(page * size, (page + 1) * size).join('\r\n') +
      (pages > 1 ? `\r\n← → page ${page + 1}/${pages}` : '') +
      '\r\n\r\n' + options.map((label, index) => (selected === index ? '▸ ' : '  ') + clean(label)).join('\r\n') +
      (readOnly ? '\r\n↑ ↓ select · Enter open · Esc continue' : '\r\n↑ ↓ select · Enter confirm · Esc cancel\r\n'));
  };
  input.setRawMode(true);
  try {
    output.write('\x1b[?1049h\x1b[?2004h');
    return await new Promise<Choice | 'continue'>(resolve => {
      const cancel = () => finish('cancel');
      const timer = setInterval(() => {
        try { if (!valid()) cancel(); }
        catch { cancel(); }
      }, 250);
      function finish(choice: Choice | 'continue') {
        clearInterval(timer);
        output.off('resize', render);
        signal.removeEventListener('abort', cancel);
        input.off('end', cancel).off('data', onKey).pause();
        resolve(choice);
      }
      function onKey(data: Buffer) {
        const choice = menu.key(data.toString());
        if (choice === 'render') render();
        else if (choice) finish(choice);
      }
      output.on('resize', render);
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
  input: MenuInput, controller: AbortController, run: (signal: AbortSignal) => Promise<number>,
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
    let choice: Choice | 'continue' = 'cancel';
    try {
      if (code === 0) choice = await showMenu(panel, signal, valid, new DecisionMenu(input));
    } finally {
      if (await stillAttached()) active = attach();
    }
    return signal.aborted || !valid() || choice === 'continue' ? 'cancel' : choice;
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
