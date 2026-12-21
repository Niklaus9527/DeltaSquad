import path from 'node:path';
import type { Frontend, ViewRecord, ViewerTarget, ViewerAttach, Terminal } from '../../../core/ports/host.js';
import { execSafe, type ExecResult } from '../../../shared/process.js';
import { HcClient } from './client.js';
import { isTerminalNotFound, needsFolderTrust, HcError, redactDiagnosticsText, errorKinds } from './protocol.js';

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
