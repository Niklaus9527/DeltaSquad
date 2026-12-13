import { Command } from 'commander';
import * as p from '@clack/prompts';
import { existsSync, readFileSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { roleIds, stateRoot, withStateLock, ws6, type RoleConfig, type RoleId } from './config.js';
import { HcClient, runViewer, type Frontend, type ViewerTarget } from './hc.js';
import {
  effectiveRoles, initSession, loadSession, validateSessionId,
  type RoleOverrides, type Session,
  reconcileRole, dispatchAssignment, recoverAssignment, listSessions, attachSession, listRuntime, readViewerTarget, stopManagedRoles,
  roleDisplayLabel, verifiedLeadAddress,
  claimSessionWriter, releaseViewerTarget, isSessionWriter,
} from './session.js';
import { prependManagedBinPath, setup } from './setup.js';
import { localStatus, quoteCliArgument, registerControl, renderStatus } from './control/commands.js';
import { doctor, modelWarnings, roleModelWarning } from './doctor.js';

type Options = Record<string, string | boolean | undefined>;
const program = new Command()
  .name('dsq')
  .description('α Lead · β Builder · γ Auditor → Δ DeltaSquad')
  .version('0.4.0');
prependManagedBinPath();
const hc = new HcClient();
const viewerArgv = (sessionDir: string, id: string): string[] => [process.execPath, path.resolve(process.argv[1]), '_view', sessionDir, id];
const workspace = (options: Options) => path.resolve(String(options.dir || process.cwd()));
async function attachment(sessionDir: string, id: string, observe: boolean, run: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  const checkWriter = () => {
    try { if (!isSessionWriter(sessionDir, id)) controller.abort(); }
    catch { controller.abort(); }
  };
  let watcher: FSWatcher | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  try {
    if (!observe) {
      interval = setInterval(checkWriter, 1000);
      try {
        watcher = watch(sessionDir, (_event, filename) => {
          if (filename === null || filename === 'runtime.json') checkWriter();
        });
        watcher.on('error', checkWriter);
      } catch { /* The interval also covers filesystems without watch support. */ }
      checkWriter();
    }
    return await run(controller.signal);
  } finally {
    watcher?.close();
    if (interval) clearInterval(interval);
  }
}
async function plainAttachment(session: Session, takeover = false): Promise<number> {
  const lease = await claimSessionWriter(session, hc, undefined, takeover);
  try {
    const address = await verifiedLeadAddress(session, hc);
    return await attachment(session.dir, lease.id, lease.observe, signal => hc.attach(address, lease.observe, signal));
  } finally {
    await releaseViewerTarget(session.dir, lease.id);
  }
}
async function viewAttachment(sessionDir: string, id: string, target: ViewerTarget, frontend?: Frontend): Promise<number> {
  try {
    return await attachment(sessionDir, id, target.observe ?? true, signal => runViewer(target, frontend, target.observe, signal));
  } finally {
    await releaseViewerTarget(sessionDir, id);
  }
}
async function attachLead(session: Session, address: string | undefined, write = false): Promise<void> {
  const attached = await attachSession(session, { dsqCommand: invocation(), viewerArgv, env: process.env, write }, hc);
  if (attached?.target) {
    process.exitCode = await viewAttachment(session.dir, attached.target.marker!.replace(/^dsq-/, ''), attached.target, attached.frontend);
  } else if (!attached) {
    if (!address) throw new Error('No live Lead to attach');
    process.exitCode = await plainAttachment(session, write);
  }
}
function invocation(): string {
  const prefix = process.platform === 'win32' ? '& ' : '';
  return prefix + [process.execPath, path.resolve(process.argv[1])].map(quoteCliArgument).join(' ');
}
async function warnSessionModels(session: Session): Promise<void> {
  for (const warning of await modelWarnings({ version: 1, roles: session.roles })) console.warn(warning);
}
async function warnWorkerModel(role: RoleId, selected: RoleConfig): Promise<void> {
  const issue = await roleModelWarning(role, selected);
  if (issue) console.warn(issue);
}
function sessionIds(dir: string): string[] {
  const root = path.join(stateRoot(), ws6(dir));
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(id => existsSync(path.join(root, id, 'session.json'))).sort((a, b) => {
    const left = loadSession(dir, a);
    const right = loadSession(dir, b);
    return right.updatedAt.localeCompare(left.updatedAt) || b.localeCompare(a);
  });
}
function existing(dir: string, id?: string): Session {
  const selected = id || sessionIds(dir)[0];
  if (!selected) throw new Error('No session for this workspace; run dsq start');
  return loadSession(dir, validateSessionId(selected));
}
async function pickSession(dir: string, promptMessage: string, preferLive = false): Promise<string | undefined> {
  const sessions = await listSessions(dir, process.env, hc);
  if (!sessions.length) throw new Error('No sessions for this workspace; run dsq start');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Specify a session ID (run dsq sessions to list available sessions, or dsq start --last)');
  }
  if (preferLive) sessions.sort((a, b) => Number(b.live) - Number(a.live));
  const selected = await p.select({
    message: promptMessage,
    options: sessions.map(session => ({
      value: session.sessionId,
      label: `${session.sessionId} (${session.live ? `live: ${session.liveRoles.join(', ')}` : 'stopped'})`,
      hint: `${session.updatedAt} · ${session.roles.lead.cli}/${session.roles.builder.cli}/${session.roles.auditor.cli}`,
    })),
  });
  if (p.isCancel(selected)) {
    p.cancel('Session selection cancelled');
    return undefined;
  }
  return selected;
}
function confirmLegacyStopped(session: Session, options: Options): void {
  if (!existsSync(path.join(session.dir, 'runtime.json')) && !options.confirmLegacyLeadStopped) {
    throw new Error('Confirm the old foreground Lead has exited with --confirm-legacy-lead-stopped');
  }
}
function workerRole(value: unknown): RoleId {
  if (value !== 'builder' && value !== 'auditor') throw new Error('Worker role must be builder or auditor');
  return value;
}
function slotNumber(value: unknown): number {
  const slot = Number(value ?? 1);
  if (!Number.isInteger(slot) || slot < 1 || slot > 99) throw new Error('Slot/count must be an integer from 1 to 99');
  return slot;
}
function prelaunch(value: unknown): [RoleId, number][] {
  if (value === undefined) return [];
  const seen = new Set<string>();
  return String(value).split(',').map(item => {
    const match = /^(builder|auditor)=([1-9][0-9]?)$/.exec(item);
    if (!match || seen.has(match[1])) throw new Error('--with requires unique builder=N,auditor=N entries (1–99)');
    seen.add(match[1]);
    return [workerRole(match[1]), slotNumber(match[2])];
  });
}
program.command('setup')
  .description('Configure global role choices')
  .option('--preset <name>')
  .option('--yes', 'Use a preset without interactive prompts')
  .option('--ui <mode>', 'Choose plain, tui or gui')
  .option('--install-deps', 'Install missing tools from the displayed plan')
  .action(options => setup(options));
program.command('doctor').description('Show dependencies and isolation declarations').action(() => doctor());
const start = program.command('start [session]')
  .description('Create or resume a task and launch Lead')
  .option('--dir <path>')
  .option('--last', 'Resume the latest session')
  .option('--confirm-legacy-lead-stopped', 'Confirm the old foreground Lead has exited')
  .option('--with <roles>', 'Pre-launch worker slots');
for (const role of roleIds) start.option(`--${role}-cli <id>`).option(`--${role}-model <model>`);
start.action(async (id: string | undefined, options: Options) => {
  if (id && options.last) throw new Error('Choose a session name or --last');
  const workers = prelaunch(options.with);
  const dir = workspace(options);
  const overrides: RoleOverrides = {};
  for (const role of roleIds) {
    const cli = options[`${role}Cli`];
    const model = options[`${role}Model`];
    overrides[role] = { ...(cli !== undefined ? { cli: String(cli) } : {}), ...(model !== undefined ? { model: String(model) } : {}) };
  }
  const selected = options.last ? existing(dir).sessionId : id;
  const previous = selected && sessionIds(dir).includes(selected) ? loadSession(dir, selected) : undefined;
  if (previous) confirmLegacyStopped(previous, options);
  const session = initSession(dir, selected, overrides);
  await warnSessionModels(session);
  const dsqCommand = invocation();
  const lead = await reconcileRole(session, 'lead', 1, { dsqCommand }, hc);
  for (const [role, count] of workers) for (let slot = 1; slot <= count; slot++) {
    await reconcileRole(session, role, slot, { dsqCommand }, hc);
  }
  console.log(`Session: ${session.sessionId}\nSession dir: ${session.dir}`);
  await attachLead(session, lead.address);
});
program.command('sessions')
  .alias('ls')
  .description('List historical and live sessions')
  .option('--dir <path>')
  .option('--all', 'List sessions across all workspaces')
  .option('--json')
  .action(async (options: Options) => {
    const dir = workspace(options);
    const items = await listSessions(options.all ? undefined : dir, process.env, hc, { all: Boolean(options.all) });
    if (options.json) console.log(JSON.stringify(items, null, 2));
    else if (!items.length) console.log(`No sessions found${options.all ? '' : ` for ${dir}`}; run dsq start`);
    else for (const session of items) {
      const status = session.live ? `live (${session.liveRoles.join(', ')})` : 'stopped';
      const roles = `${session.roles.lead.cli}/${session.roles.builder.cli}/${session.roles.auditor.cli}`;
      console.log(`${session.sessionId} · ${status} · ${session.updatedAt} · ${roles}${options.all ? ` · ${session.workspace}` : ''}`);
    }
  });
program.command('resume [session]')
  .description('Resume a session and attach its managed Lead')
  .option('--dir <path>')
  .option('--confirm-legacy-lead-stopped', 'Confirm the old foreground Lead has exited')
  .action(async (id: string | undefined, options: Options) => {
    const dir = workspace(options);
    const selected = id ?? await pickSession(dir, 'Select session to resume');
    if (!selected) return;
    confirmLegacyStopped(existing(dir, selected), options);
    const session = initSession(dir, selected, {});
    await warnSessionModels(session);
    const lead = await reconcileRole(session, 'lead', 1, { dsqCommand: invocation() }, hc);
    console.log(`Session: ${session.sessionId}\nSession dir: ${session.dir}`);
    await attachLead(session, lead.address);
  });
program.command('attach [session]')
  .description('Attach existing roles to this terminal or Herdr workspace')
  .option('--dir <path>')
  .option('--write', 'Explicitly transfer the Lead input to this view')
  .action(async (id: string | undefined, options: Options) => {
    const dir = workspace(options);
    let selected = id;
    if (!selected) {
      if (process.stdin.isTTY && process.stdout.isTTY) selected = await pickSession(dir, 'Select session to attach', true);
      else {
        selected = (await listSessions(dir, process.env, hc)).find(session => session.live)?.sessionId;
        if (!selected) throw new Error('Specify <session>; no live sessions for this workspace (run dsq sessions or dsq start)');
      }
    }
    if (!selected) return;
    const session = existing(dir, selected);
    const runtime = await listRuntime(session, hc);
    if (!runtime) throw new Error('Use start to explicitly restore this legacy session');
    await attachLead(session, runtime.providers['lead/1']?.address, Boolean(options.write));
  });
registerControl(program, invocation());
program.command('dispatch')
  .description('Dispatch the assignment in the selected slot handoff')
  .requiredOption('--session <name>')
  .option('--role <role>')
  .option('--slot <number>')
  .option('--dir <path>')
  .option('--cwd <path>')
  .option('--cli <id>')
  .option('--model <model>')
  .option('--timeout <seconds>')
  .option('--no-wait', 'Send without waiting for completion')
  .option('--status <uuid>', 'Recover an existing assignment result')
  .action(async (options: Options) => {
    const session = existing(workspace(options), String(options.session));
    if (options.status !== undefined) {
      console.log(JSON.stringify(await recoverAssignment(session, String(options.status), hc), null, 2));
      return;
    }
    let timeoutMs: number | undefined;
    if (options.timeout !== undefined) {
      const seconds = Number(options.timeout);
      if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000)) {
        throw new Error('--timeout must be a positive integer in seconds');
      }
      timeoutMs = seconds * 1000;
    }
    const assignment = await dispatchAssignment(session, workerRole(options.role), slotNumber(options.slot), {
      dsqCommand: invocation(), viewerArgv, cwd: options.cwd as string | undefined,
      cli: options.cli as string | undefined, model: options.model as string | undefined,
      timeoutMs, noWait: options.wait === false, preflight: warnWorkerModel,
    }, hc);
    console.log(JSON.stringify(assignment, null, 2));
  });
program.command('_view <sessionDir> <binding>', { hidden: true })
  .action(async (sessionDir: string, binding: string) => {
    process.exitCode = await viewAttachment(sessionDir, binding, await readViewerTarget(sessionDir, binding));
  });
program.command('_view-env', { hidden: true })
  .action(async () => {
    const args: unknown = JSON.parse(Buffer.from(process.env.DELTASQUAD_VIEW_ARGS || '', 'base64').toString('utf8'));
    if (!Array.isArray(args) || args.length !== 3 || args[0] !== '_view' || !args.every(arg => typeof arg === 'string')) throw new Error('Invalid viewer binding');
    process.exitCode = await viewAttachment(args[1], args[2], await readViewerTarget(args[1], args[2]));
  });
program.command('worker <action>')
  .description('Start, stop or list task workers')
  .option('--session <name>')
  .option('--role <role>')
  .option('--slot <number>')
  .option('--cwd <path>')
  .option('--cli <id>')
  .option('--model <model>')
  .option('--dir <path>')
  .action(async (action: string, options: Options) => {
    if (!['start', 'stop', 'list'].includes(action)) throw new Error('Worker action must be start, stop or list');
    const session = existing(workspace(options), options.session as string | undefined);
    const filters: Record<string, string> = { ds_ws: session.ws6, ds_session: session.sessionId };
    if (options.role !== undefined) filters.ds_role = workerRole(options.role);
    if (options.slot !== undefined) filters.ds_slot = String(slotNumber(options.slot));
    if (action === 'start') {
      const role = workerRole(options.role || 'builder');
      const slot = slotNumber(options.slot);
      if (!existsSync(path.join(session.dir, 'runtime.json'))) throw new Error('Restore the legacy session with start before managing workers');
      const override = { cli: options.cli as string | undefined, model: options.model as string | undefined };
      const selected = effectiveRoles(session.roles, undefined, { [role]: override })[role];
      await warnWorkerModel(role, selected);
      const terminal = await reconcileRole(session, role, slot, { dsqCommand: invocation(), parentTerminalId: process.env.HC_TERMINAL_ID,
        cwd: options.cwd as string | undefined, cli: selected.cli, model: selected.model }, hc);
      console.log(`${role}/${slot}: ${terminal.address}`);
    } else {
      const runtime = await listRuntime(session, hc);
      const owned = runtime && new Set(Object.entries(runtime.providers).filter(([key]) => !key.startsWith('lead/')).map(([, provider]) => provider.address));
      const terminals = (await hc.listTerminals(filters, action === 'stop')).filter(terminal =>
        ['builder', 'auditor'].includes(terminal.labels.ds_role) && (!owned || owned.has(terminal.address)));
      if (action === 'stop') {
        if (!runtime) throw new Error('Legacy workers require verified ownership; restore the session before stopping');
        await stopManagedRoles(session, hc, false, {
          role: options.role === undefined ? undefined : workerRole(options.role),
          slot: options.slot === undefined ? undefined : slotNumber(options.slot),
        });
      }
      console.log(JSON.stringify(terminals, null, 2));
    }
  });
program.command('status [session]')
  .description('Show approvals, evidence, next steps and live workers')
  .option('--json', 'Local structured status without contacting Core')
  .option('--local', 'Inspect persisted status without contacting Core')
  .option('--all')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    const dir = workspace(options);
    const sessions = options.all ? sessionIds(dir).map(name => loadSession(dir, name)) : [existing(dir, id)];
    if (options.json) {
      const statuses = sessions.map(localStatus);
      console.log(JSON.stringify(options.all ? statuses : statuses[0], null, 2));
      return;
    }
    for (const session of sessions) {
      console.log(renderStatus(localStatus(session)));
      if (options.local) continue;
      const runtime = await listRuntime(session, hc);
      if (runtime) {
        const providers = await Promise.all(Object.entries(runtime.providers).map(async ([key, provider]) => {
          const [role, slot] = key.split('/');
          const label = Object.values(runtime.views).find(view => view.role === role && view.slot === Number(slot))?.target.label
            || roleDisplayLabel(session, role as RoleId, Number(slot));
          try {
            const terminal = await hc.getTerminal(provider.address);
            return { role, slot: Number(slot), label, ...provider, state: terminal.state, status: terminal.status,
              identityMatches: terminal.labels.ds_instance === provider.instance };
          } catch (error) {
            return { role, slot: Number(slot), label, ...provider, state: 'unavailable', error: String(error) };
          }
        }));
        console.log(JSON.stringify({ ...runtime, providers }, null, 2));
      }
      console.log(JSON.stringify(await hc.listTerminals({ ds_ws: session.ws6, ds_session: session.sessionId }), null, 2));
      const events = path.join(session.dir, 'events.jsonl');
      console.log(existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n').slice(-8).join('\n') : 'No events');
    }
  });
program.command('stop [session]')
  .description('Stop workers scoped to this workspace and session')
  .option('--all')
  .option('--include-lead', 'Stop the Lead in an explicitly named session')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    if (options.includeLead && (!id || options.all)) throw new Error('--include-lead requires one explicit session');
    const dir = workspace(options);
    const sessions = options.all ? sessionIds(dir).map(name => loadSession(dir, name)) : [existing(dir, id)];
    let stopped = 0;
    for (const session of sessions) {
      if (!existsSync(path.join(session.dir, 'runtime.json'))) throw new Error(`Legacy session ${session.sessionId} requires verified restoration before stopping`);
      stopped += await stopManagedRoles(session, hc, Boolean(options.includeLead));
    }
    console.log(`Stopped: ${stopped}`);
  });
try {
  await program.parseAsync();
} catch (error) {
  console.error(`dsq: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
