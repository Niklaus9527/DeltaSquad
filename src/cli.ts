import { Command } from 'commander';
import * as p from '@clack/prompts';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { isWorkerRole, roleIds, squadRoles, withStateLock, type RoleConfig, type RoleId, type WorkerRole } from './config.js';
import { HcClient, HcError, HcResponseError, HcTargetError, redactDiagnosticsText, startViewerReporting, type Frontend, type Terminal, type ViewerTarget } from './hc.js';
import { inspectProvider } from './session/runtime.js';
import {
  resolveRole, initSession, loadSession, loadExistingSession, listStoredSessions,
  appendEvent, type RoleOverrides, type Runtime, type Session,
  reconcileRole, dispatchAssignment, recoverAssignment, listSessions, publicSessionSummary, attachSession, listRuntime, readViewerTarget, stopManagedRoles,
  roleDisplayLabel, verifiedAdvisorAddress,
  claimSessionWriter, releaseViewerTarget, isSessionWriter,
} from './session.js';
import { prependManagedBinPath, setup } from './setup.js';
import { approvalListener, hasContinuityState, localStatus, recentEvents, renderContinuityPanel, quoteCliArgument, registerControl, renderStatus, timeoutMs } from './control/commands.js';
import { interactiveAttachment, MenuInput, requireHuman, showContinuityPanel } from './control/interaction.js';
import { registerVerification, serviceChecks } from './control/verification.js';
import { isModelFingerprint } from './shared/hash.js';
import { escapeTerminalText, isSlotNumber, isSlotText } from './shared/validation.js';
import { update } from './update.js';
import { doctor, modelWarnings, roleModelWarning } from './doctor.js';

type Options = Record<string, string | boolean | undefined>;
type WorkerCommandOptions = Options & { role?: WorkerRole };
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('DeltaSquad requires Node.js 24 or newer. Use the release installer for a managed runtime.');
  process.exit(1);
}
const program = new Command()
  .name('dsq')
  .description(`${squadRoles} → Δ DeltaSquad\nYou decide. Your squad delivers.`)
  .version('0.10.0');
prependManagedBinPath();
const hc = new HcClient();
const viewerArgv = (sessionDir: string, id: string): string[] => [process.execPath, path.resolve(process.argv[1]), '_view', sessionDir, id];
const workspace = (options: Options) => path.resolve(String(options.dir || process.cwd()));
function coreDiagnostic(error: unknown): string {
  return error instanceof HcError || error instanceof HcResponseError ? error.message : 'Invalid Core response';
}
// Runtime and event history can predate redaction at the Core boundary.
function diagnosticField(key: string, value: unknown) {
  if (key === 'argv' || key === 'foreground' || key === 'env') return undefined;
  return typeof value === 'string' ? redactDiagnosticsText(value) : value;
}

// Core carries process details for internal identity checks. Only publish
// the session's routing labels and the fields needed to locate a worker.
const publicLabels = new Set(['ds_ws', 'ds_session', 'ds_role', 'ds_slot', 'ds_cli', 'ds_project', 'ds_instance']);
function printTerminals(terminals: Terminal[]) {
  const rows = terminals.map(({ address, state, status, cwd, labels }) => ({
    address, state, status, cwd,
    labels: Object.fromEntries(Object.entries(labels).filter(([key, value]) =>
      key === 'ds_model' ? isModelFingerprint(value) : publicLabels.has(key))),
  }));
  console.log(JSON.stringify(rows, diagnosticField, 2));
}

async function probeLiveRoles(session: Session) {
  let runtime: Runtime | undefined;
  try { runtime = await listRuntime(session, hc); }
  catch (error) {
    if (!(error instanceof HcError || error instanceof HcResponseError || error instanceof HcTargetError)) throw error;
    return { lines: ['Core unavailable'], error: coreDiagnostic(error) };
  }
  if (!runtime) return { lines: ['No managed providers'] };
  const providers = await Promise.all(Object.entries(runtime.providers).map(async ([key, provider]) => {
    const [role, slot] = key.split('/');
    const label = Object.values(runtime.views).find(view => view.role === role && view.slot === Number(slot))?.target.label
      || roleDisplayLabel(session, role as RoleId, Number(slot));
    const base = { role, slot: Number(slot), label, ...provider };
    try {
      const result = await inspectProvider(session, hc, runtime, key, provider);
      if (result.kind === 'match') {
        return { ...base, state: result.terminal.state, status: result.terminal.status, identityMatches: true,
          live: result.live ? 'live' : 'finished' };
      }
      const live = { gone: 'unavailable', reused_address: 'address reused', identity_mismatch: 'identity mismatch' };
      return { ...base, state: 'unavailable', identityMatches: false, reason: result.kind, live: live[result.kind] };
    } catch (error) {
      return { ...base, state: 'unavailable', error: coreDiagnostic(error), live: 'Core unavailable' };
    }
  }));
  const lines = providers.map(provider => escapeTerminalText(`${provider.label} · ${provider.live}`));
  return { lines: lines.length ? lines : ['No managed providers'], runtime: { ...runtime, providers } };
}

async function attachment(sessionDir: string, id: string, address: string, observe: boolean,
  run: (signal: AbortSignal) => Promise<number>, controller = new AbortController()): Promise<number> {
  const expected: Runtime = JSON.parse(readFileSync(path.join(sessionDir, 'runtime.json'), 'utf8'));
  if (observe && expected.views[id] && expected.views[id].role !== 'advisor') return run(controller.signal);
  const metadata: Session = JSON.parse(readFileSync(path.join(sessionDir, 'session.json'), 'utf8'));
  const session = loadSession(metadata.workspace, metadata.sessionId);
  if (session.dir !== sessionDir || expected.providers['advisor/1']?.address !== address) throw new Error('Approval view session mismatch');
  const input = new MenuInput();
  const ownsInput = () => {
    try { return !controller.signal.aborted && isSessionWriter(sessionDir, id, expected); }
    catch { return false; }
  };
  async function showProgress() {
    const status = localStatus(session);
    if (!hasContinuityState(status)) return;
    const live = await probeLiveRoles(session);
    if (controller.signal.aborted || (!observe && !ownsInput())) return;
    const panel = renderContinuityPanel(status, live.lines);
    let interactive = process.platform !== 'win32';
    try { requireHuman(); } catch { interactive = false; }
    if (interactive) await showContinuityPanel(input, panel, controller.signal, observe ? undefined : ownsInput);
    else console.log(panel.summary);
    if (!controller.signal.aborted && await verifiedAdvisorAddress(session, hc) !== address) {
      throw new Error('Advisor changed during continuity panel');
    }
  }
  if (observe) {
    await showProgress();
    return run(controller.signal);
  }
  const checkWriter = () => { if (!ownsInput()) controller.abort(); };
  const verify = async () => await verifiedAdvisorAddress(session, hc) === address && ownsInput();
  const serviceGate = approvalListener(session, ownsInput);
  const warnings = new Set<string>();
  async function poll(source: string, action: () => Promise<void>) {
    if (!ownsInput()) return;
    try { await action(); warnings.delete(source); }
    catch (error) {
      if (!warnings.has(source)) appendEvent(session, 'view_warning', { source, error: String(error) });
      warnings.add(source);
    }
  }
  let watcher: FSWatcher | undefined;
  const interval = setInterval(checkWriter, 1000);
  try {
    try {
      watcher = watch(sessionDir, (_event, filename) => {
        if (filename === null || filename === 'runtime.json') checkWriter();
      });
      watcher.on('error', checkWriter);
    } catch { /* The interval also covers filesystems without watch support. */ }
    checkWriter();
    if (!controller.signal.aborted) await showProgress();
    if (!ownsInput()) return 0;
    return await interactiveAttachment(input, controller, run, verify, async ask => {
      await poll('approval', () => serviceGate(ask));
      await poll('verification', () => serviceChecks(session, ask, controller.signal, ownsInput));
    });
  } finally {
    watcher?.close();
    clearInterval(interval);
  }
}
async function plainAttachment(session: Session, takeover = false): Promise<number> {
  const lease = await claimSessionWriter(session, hc, undefined, takeover);
  try {
    const address = await verifiedAdvisorAddress(session, hc);
    return await attachment(session.dir, lease.id, address, lease.observe, signal => hc.attach(address, lease.observe, signal));
  } finally {
    await releaseViewerTarget(session.dir, lease.id);
  }
}
async function viewAttachment(sessionDir: string, id: string, target: ViewerTarget, frontend?: Frontend): Promise<number> {
  try {
    return await startViewerReporting(target, frontend, (controller, attach) =>
      attachment(sessionDir, id, target.address, target.observe ?? true, attach, controller));
  } finally {
    await releaseViewerTarget(sessionDir, id);
  }
}
async function attachAdvisor(session: Session, address: string | undefined, write = false): Promise<void> {
  const attached = await attachSession(session, { dsqCommand: invocation(), viewerArgv, env: process.env, write }, hc);
  if (attached?.target) {
    process.exitCode = await viewAttachment(session.dir, attached.target.marker!.replace(/^dsq-/, ''), attached.target, attached.frontend);
  } else if (!attached) {
    if (!address) throw new Error('No live Advisor to attach');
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
  if (role === 'reviewer') console.warn('Reviewer tool access depends on the running CLI and its settings. It may require input.');
}
function existing(dir: string, id?: string): Session {
  if (id) return loadSession(dir, id);
  const latest = listStoredSessions(dir, process.env, { strict: 'latest' })[0];
  if (!latest) throw new Error('No session for this workspace; run dsq start');
  return latest;
}
function sessionTools(session: Session): string {
  return roleIds.map(role => session.roles[role].cli).join('/');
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
      hint: `${session.updatedAt} · ${sessionTools(session)}`,
    })),
  });
  if (p.isCancel(selected)) {
    p.cancel('Session selection cancelled');
    return undefined;
  }
  return selected;
}
function confirmLegacyStopped(session: Session, options: Options): void {
  if (!existsSync(path.join(session.dir, 'runtime.json')) && !options.confirmLegacyAdvisorStopped) {
    throw new Error('Confirm the old foreground Advisor has exited with --confirm-legacy-advisor-stopped');
  }
}
function workerRole(value: unknown): WorkerRole {
  if (!isWorkerRole(value)) throw new Error('Worker role must be builder or reviewer');
  return value;
}
function slotNumber(value: unknown): number {
  const slot = Number(value ?? 1);
  if (!isSlotNumber(slot)) throw new Error('Slot/count must be an integer from 1 to 99');
  return slot;
}
function prelaunch(value: unknown): [WorkerRole, number][] {
  if (value === undefined) return [];
  const seen = new Set<string>();
  return String(value).split(',').map(item => {
    const [role, count, extra] = item.split('=');
    if (!isWorkerRole(role) || !isSlotText(count) || extra !== undefined || seen.has(role)) {
      throw new Error('--with requires unique builder=N,reviewer=N entries (1–99)');
    }
    seen.add(role);
    return [role, Number(count)];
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
program.command('update')
  .description('Check GitHub Releases and update the current npm installation after confirmation')
  .option('--check', 'Only compare the installed and latest stable versions')
  .action(options => update(program.version()!, options));

async function launchSession(session: Session, workers: [WorkerRole, number][] = []): Promise<void> {
  await warnSessionModels(session);
  const dsqCommand = invocation();
  const advisor = await reconcileRole(session, 'advisor', 1, { dsqCommand }, hc);
  for (const [role, count] of workers) {
    for (let slot = 1; slot <= count; slot++) await reconcileRole(session, role, slot, { dsqCommand }, hc);
  }
  console.log(`Session: ${session.sessionId}\nSession dir: ${session.dir}`);
  await attachAdvisor(session, advisor.address);
}

const start = program.command('start [session]')
  .description('Create or resume a task and launch Advisor')
  .option('--dir <path>')
  .option('--last', 'Resume the latest session')
  .option('--confirm-legacy-advisor-stopped', 'Confirm the old foreground Advisor has exited')
  .option('--with <roles>', 'Pre-launch workers, e.g. builder=1,reviewer=1');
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
  const previous = options.last ? existing(dir) : id ? loadExistingSession(dir, id) : undefined;
  if (previous) confirmLegacyStopped(previous, options);
  await launchSession(initSession(dir, previous?.sessionId ?? id, overrides), workers);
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
    if (options.json) console.log(JSON.stringify(items.map(publicSessionSummary), null, 2));
    else if (!items.length) console.log(`No sessions found${options.all ? '' : ` for ${dir}`}; run dsq start`);
    else for (const session of items) {
      const status = session.live ? `live (${session.liveRoles.join(', ')})` : 'stopped';
      console.log(`${session.sessionId} · ${status} · ${session.updatedAt} · ${sessionTools(session)}${options.all ? ` · ${session.workspace}` : ''}`);
    }
  });
program.command('resume [session]')
  .description('Resume a session and attach its managed Advisor')
  .option('--dir <path>')
  .option('--confirm-legacy-advisor-stopped', 'Confirm the old foreground Advisor has exited')
  .action(async (id: string | undefined, options: Options) => {
    const dir = workspace(options);
    const selected = id ?? await pickSession(dir, 'Select session to resume');
    if (!selected) return;
    confirmLegacyStopped(existing(dir, selected), options);
    await launchSession(initSession(dir, selected));
  });
program.command('attach [session]')
  .description('Attach existing roles to this terminal or Herdr workspace')
  .option('--dir <path>')
  .option('--write', 'Explicitly transfer the Advisor input to this view')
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
    await attachAdvisor(session, runtime.providers['advisor/1']?.address, Boolean(options.write));
  });
registerControl(program, invocation());
registerVerification(program);
program.command('dispatch')
  .description('Dispatch the assignment in the selected slot handoff')
  .requiredOption('--session <name>')
  .option('--role <role>', 'Worker to dispatch (builder or reviewer)', workerRole)
  .option('--slot <number>')
  .option('--dir <path>')
  .option('--cwd <path>')
  .option('--cli <id>')
  .option('--model <model>')
  .option('--timeout <seconds>')
  .option('--no-wait', 'Send without waiting for completion')
  .option('--status <uuid>', 'Recover an existing assignment result')
  .action(async (options: WorkerCommandOptions) => {
    const session = existing(workspace(options), String(options.session));
    const timeout = timeoutMs(options.timeout);
    if (options.status !== undefined) {
      console.log(JSON.stringify(await recoverAssignment(session, String(options.status), hc, timeout), diagnosticField, 2));
      return;
    }
    if (!options.role) throw new Error('Dispatch requires --role builder or --role reviewer');
    const assignment = await dispatchAssignment(session, options.role, slotNumber(options.slot), {
      dsqCommand: invocation(), viewerArgv, cwd: options.cwd as string | undefined,
      cli: options.cli as string | undefined, model: options.model as string | undefined,
      timeoutMs: timeout, noWait: options.wait === false, preflight: warnWorkerModel,
    }, hc);
    console.log(JSON.stringify(assignment, diagnosticField, 2));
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
  .option('--role <role>', 'Worker role (builder or reviewer)', workerRole)
  .option('--slot <number>')
  .option('--cwd <path>')
  .option('--cli <id>')
  .option('--model <model>')
  .option('--dir <path>')
  .action(async (action: string, options: WorkerCommandOptions) => {
    if (!['start', 'stop', 'list'].includes(action)) throw new Error('Worker action must be start, stop or list');
    const session = existing(workspace(options), options.session as string | undefined);
    const filters: Record<string, string> = { ds_ws: session.ws6, ds_session: session.sessionId };
    if (options.role !== undefined) filters.ds_role = options.role;
    if (options.slot !== undefined) filters.ds_slot = String(slotNumber(options.slot));
    if (action === 'start') {
      const role = options.role ?? 'builder';
      const slot = slotNumber(options.slot);
      if (!existsSync(path.join(session.dir, 'runtime.json'))) throw new Error('Restore the legacy session with start before managing workers');
      const override = { cli: options.cli as string | undefined, model: options.model as string | undefined };
      const { selected } = resolveRole(session, role, override);
      await warnWorkerModel(role, selected);
      const terminal = await reconcileRole(session, role, slot, { dsqCommand: invocation(),
        cwd: options.cwd as string | undefined, cli: selected.cli, model: selected.model }, hc);
      console.log(`${role}/${slot}: ${terminal.address}`);
    } else {
      const runtime = await listRuntime(session, hc);
      const owned = runtime && new Set(Object.entries(runtime.providers).filter(([key]) => !key.startsWith('advisor/')).map(([, provider]) => provider.address));
      const terminals = (await hc.listTerminals(filters, action === 'stop')).filter(terminal =>
        isWorkerRole(terminal.labels.ds_role) && (!owned || owned.has(terminal.address)));
      if (action === 'stop') {
        if (!runtime) throw new Error('Legacy workers require verified ownership; restore the session before stopping');
        await stopManagedRoles(session, hc, false, {
          role: options.role,
          slot: options.slot === undefined ? undefined : slotNumber(options.slot),
        });
      }
      printTerminals(terminals);
    }
  });
program.command('status [session]')
  .description('Show approvals, evidence, next steps and live workers')
  .option('--json', 'Local structured status without contacting Core')
  .option('--local', 'Inspect persisted status without contacting Core')
  .option('--details', 'Include full scopes, assignments and diagnostic details')
  .option('--all')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    const dir = workspace(options);
    const sessions = options.all ? listStoredSessions(dir) : [existing(dir, id)];
    if (options.json) {
      const statuses = sessions.map(session => localStatus(session));
      console.log(JSON.stringify(options.all ? statuses : statuses[0], null, 2));
      return;
    }
    for (const session of sessions) {
      const events = recentEvents(session);
      console.log(renderStatus(localStatus(session, events), Boolean(options.details)));
      if (options.local) continue;
      const live = await probeLiveRoles(session);
      console.log('Live (Core)\n' + live.lines.join('\n'));
      if (!options.details) continue;
      if (live.error) { console.log(escapeTerminalText(live.error)); continue; }
      if (live.runtime) console.log(JSON.stringify(live.runtime, diagnosticField, 2));
      try {
        printTerminals(await hc.listTerminals({ ds_ws: session.ws6, ds_session: session.sessionId }));
      } catch (error) { console.log(coreDiagnostic(error)); }
      const lines = events.slice(-8).map(event => JSON.stringify(event, diagnosticField));
      console.log(escapeTerminalText(lines.join('\n') || 'No events'));
    }
  });
program.command('stop [session]')
  .description('Stop workers scoped to this workspace and session')
  .option('--all')
  .option('--include-advisor', 'Stop the Advisor in an explicitly named session')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    if (options.includeAdvisor && (!id || options.all)) throw new Error('--include-advisor requires one explicit session');
    const dir = workspace(options);
    const sessions = options.all ? listStoredSessions(dir, process.env, { strict: 'batch' }) : [existing(dir, id)];
    let stopped = 0;
    for (const row of sessions) {
      const session = options.all ? loadSession(dir, row.sessionId) : row;
      if (!existsSync(path.join(session.dir, 'runtime.json'))) throw new Error(`Legacy session ${session.sessionId} requires verified restoration before stopping`);
      stopped += await stopManagedRoles(session, hc, Boolean(options.includeAdvisor));
    }
    console.log(`Stopped: ${stopped}`);
  });
try {
  await program.parseAsync();
} catch (error) {
  const message = error instanceof HcError ? coreDiagnostic(error) : error instanceof Error ? error.message : String(error);
  console.error(`dsq: ${message}`);
  process.exitCode = 1;
}
