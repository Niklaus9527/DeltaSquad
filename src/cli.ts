import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import * as p from '@clack/prompts';
import { existsSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { isWorkerRole, roleIds, type RoleConfig, type RoleId, type WorkerRole } from './core/ports/agent.js';
import { squadRoles } from './config.js';
import type { Frontend, Terminal, ViewerAttach, ViewerTarget } from './core/ports/host.js';
import { createHost, HostError, HostResponseError, redactDiagnosticsText, startViewerReporting } from './adapters/host/index.js';
import { observeRoles } from './session/observations.js';
import { hasWorkerView, observeWorker, workerTabHint } from './session/worker-input.js';
import { readRuntime, withinSession, type Binding } from './session/binding.js';
import { checkUpdate, prepareLaunch, resumeSession } from './session/continuity.js';
import { currentInstallation, getInstallation, resolveBuild } from './installation.js';
import {
  resolveRole, loadSession, loadExistingSession, listStoredSessions,
  appendEvent, type BlockNotice, type RoleOverrides, type Session, type SessionSummary,
  reconcileRole, dispatchAssignment, recoverAssignment, listSessions, publicSessionSummary, attachSession, listRuntime, readViewerTarget, stopManagedRoles,
  advisorConnection, roleDisplayLabel, verifiedAdvisorAddress,
  claimSessionWriter, releaseViewerTarget, isSessionWriter,
} from './session.js';
import { prependManagedBinPath, setup } from './setup.js';
import { renderContinuityPanel, renderStatus } from './cli/status.js';
import { hasContinuityState, localStatus, recentEvents, resumableDecision } from './control/status.js';
import { approvalListener, quoteCliArgument, registerControl, timeoutMs, manualDecision, reopenDecision } from './control/commands.js';
import { requestRepair, serialTools, serialView, waitForSerial } from './serial.js';
import { advisorActions } from './control/advisor.js';
import { advisorChannel, sendAdvisorAction } from './control/advisor-channel.js';
import { repairKey } from './control/repair-key.js';
import { localBatchConsent } from './control/local-checks.js';
import { pendingApproval } from './control/approvals.js';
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
  .description(`${squadRoles} → Δ DeltaSquad\nYou decide. Your squad delivers.\n\nRun dsq to open a session or start a task.`)
  .addHelpText('after', '\nFor recovery or approvals, run dsq status [session] and follow the next step.')
  .version('0.15.3');
const entry = fileURLToPath(import.meta.url);
const installation = () => getInstallation(entry, program.version()!);
function installedVersion() {
  try {
    const source = installation();
    return source?.pinned ? currentInstallation(source).version : program.version()!;
  } catch { return 'unavailable'; }
}
prependManagedBinPath();
const hc = createHost();
const viewerArgv = (sessionDir: string, id: string): string[] => [process.execPath, entry, '_view', sessionDir, id];
// A managed Advisor may run in its private inbox, outside the project.
const advisorWorkspace = process.env.DELTASQUAD_ROLE === 'advisor' ? process.env.DELTASQUAD_PROJECT_DIR : undefined;
const workspace = (options: Options) => path.resolve(String(options.dir || process.cwd()));
function coreDiagnostic(error: unknown): string {
  return error instanceof HostError || error instanceof HostResponseError ? error.message : 'Invalid Core response';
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

async function probeLiveRoles(session: Session, inspectViews = false) {
  const runtime = readRuntime(session);
  if (!runtime) return { lines: ['Activity: unknown · no runtime record'] };
  const observed = await observeRoles(session, hc, runtime);
  if (observed.mismatch) return { observed, lines: ['Activity: unknown · connect to the original Core'], mismatch: true };
  if (observed.error) return { observed, lines: ['Activity: unknown · Core unavailable'], error: coreDiagnostic(observed.error) };
  const providers = observed.roles.map(({ key, issue, error, state, status, folderTrust, live }) => {
    const [role, slot] = key.split('/');
    const label = Object.values(runtime.views).find(view => view.role === role && view.slot === Number(slot))?.target.label
      || roleDisplayLabel(session, role as RoleId, Number(slot));
    const base = { role, slot: Number(slot), label, ...runtime.providers[key] };
    if (issue === 'unavailable') return { ...base, state: 'unavailable', error: coreDiagnostic(error), live: 'Core unavailable' };
    if (issue) {
      const names = { gone: 'unavailable', reused_address: 'address reused', identity_mismatch: 'identity mismatch' };
      return { ...base, state: 'unavailable', identityMatches: false, reason: issue, live: names[issue] };
    }
    return { ...base, state, status, folderTrust, identityMatches: true, live: live ? 'live' : 'finished' };
  });
  const lines = providers.map(provider => {
    const label = `${provider.label} · ${provider.live}`;
    if (!('status' in provider) || provider.live !== 'live') return escapeTerminalText(label);
    const activity = provider.folderTrust ? 'blocked' : provider.status || 'unknown';
    const help = ['blocked', 'unknown'].includes(activity) && process.platform !== 'win32' && hasWorkerView(runtime, provider.instance)
      ? ' · Ctrl+\\ in the worker view for input options during a task' : '';
    return escapeTerminalText(`${label} · activity ${activity}${provider.folderTrust ? ' · folder trust required' : ''}${help}`);
  });
  if (inspectViews && providers.some(p => p.role === 'advisor' && p.live === 'live')) {
    const { input, views } = await advisorConnection(runtime);
    lines.push(escapeTerminalText(`Advisor input: ${input} · View: ${views.join(', ') || 'none confirmed'}`));
    if (input === 'disconnected') lines.push(`Reconnect with dsq attach ${session.sessionId} --write`);
    if (input === 'unverified') lines.push(`Check the original view before transferring input with dsq attach ${session.sessionId} --write`);
  }
  const activity = providers.some(p => p.live === 'live') ? 'live'
    : providers.some(p => p.live === 'Core unavailable' || p.live === 'identity mismatch') ? 'unknown' : 'stopped';
  return { observed, lines: [`Activity: ${activity}`, ...lines], runtime: { ...runtime, providers } };
}

const notifyBlocked: BlockNotice = ({ role, slot, id, instance }, runtime) => {
  const help = process.platform !== 'win32' && hasWorkerView(runtime, instance)
    ? ' Use Ctrl+\\ in the worker view for input options.' : '';
  console.error(escapeTerminalText(role + '/' + slot + ' remains blocked. Check the worker CLI.' + help
    + ' Still waiting for ' + id + '. Do not resend.'));
};

async function attachment(session: Session, id: string, address: string, observe: boolean,
  run: ViewerAttach, controller = new AbortController()): Promise<number> {
  const sessionDir = session.dir;
  const expected = readRuntime(session);
  if (!expected) throw new Error('Missing view session');
  if (observe && expected.views[id] && expected.views[id].role !== 'advisor') {
    return observeWorker(session, id, expected, hc, controller.signal, run);
  }
  if (expected.providers['advisor/1']?.address !== address) throw new Error('Approval view session mismatch');
  const input = new MenuInput();
  const ownsInput = () => {
    try { return !controller.signal.aborted && isSessionWriter(sessionDir, id, expected); }
    catch { return false; }
  };
  async function showProgress() {
    const live = await probeLiveRoles(session);
    const status = localStatus(session, undefined, live.observed);
    if (!hasContinuityState(status)) return;
    if (controller.signal.aborted || (!observe && !ownsInput())) return;
    const panel = renderContinuityPanel(status, live.lines);
    let interactive = process.platform !== 'win32';
    try { requireHuman(); } catch { interactive = false; }
    const request = !observe && resumableDecision(status);
    const reopen = interactive && await showContinuityPanel(input, panel, controller.signal, observe ? undefined : ownsInput, !!request);
    if (!interactive) console.log(panel.summary);
    if (!controller.signal.aborted && await verifiedAdvisorAddress(session, hc) !== address) {
      throw new Error('Advisor changed during continuity panel');
    }
    if (reopen && request) await reopenDecision(session, request.id, ownsInput);
  }
  if (observe) {
    await showProgress();
    return run(controller.signal);
  }
  const checkWriter = () => { if (!ownsInput()) controller.abort(); };
  const verify = async () => await verifiedAdvisorAddress(session, hc) === address && ownsInput();
  const options = { dsqCommand: invocation(), viewerArgv, env: process.env };
  const serial = serialView(session, options, hc, controller.signal, ownsInput, (role, workspace) => {
    console.error(escapeTerminalText(`Folder trust required in ${role}/1 for ${workspace}. Open the worker view and check the CLI prompt.`));
  }, notifyBlocked);
  const consent = localBatchConsent();
  const serviceGate = approvalListener(session, ownsInput, serial.prepare, consent);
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
    let channel: ReturnType<typeof advisorChannel> | undefined;
    return await interactiveAttachment(input, controller, run, verify, async ask => {
      if (expected.providers['advisor/1'].advisorRequests) await poll('advisor', async () => {
        channel ??= advisorChannel(session, ownsInput, advisorActions(session, options, hc, controller.signal, ownsInput, serial.files, notifyBlocked));
        channel.poll();
      });
      await poll('approval', () => serviceGate(ask));
      await poll('verification', () => serviceChecks(session, ask, controller.signal, ownsInput, serialTools, consent));
      await poll('serial', serial.poll);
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
    return await attachment(session, lease.id, address, lease.observe, signal => hc.attach(address, lease.observe, signal));
  } finally {
    await releaseViewerTarget(session.dir, lease.id);
  }
}
async function viewAttachment(session: Session, id: string, target: ViewerTarget, frontend?: Frontend): Promise<number> {
  // Release after the final input reader exits, before slow status cleanup.
  // A failed initial probe also needs to return the reserved lease.
  let released: Promise<void> | undefined;
  const hint = target.observe && process.platform !== 'win32' ? workerTabHint(session, id) : undefined;
  const release = () => released ??= (async () => {
    await hint?.close();
    await releaseViewerTarget(session.dir, id);
  })();
  try {
    return await startViewerReporting(target, frontend, (controller, attach) =>
      attachment(session, id, target.address, target.observe ?? true, attach, controller).finally(release), true, hint?.update);
  } finally {
    await release();
  }
}
async function attachAdvisor(session: Session, address: string | undefined, write = false): Promise<void> {
  const attached = await attachSession(session, { dsqCommand: invocation(), viewerArgv, env: process.env, write }, hc);
  if (attached?.target) {
    process.exitCode = await viewAttachment(session, attached.target.marker!.replace(/^dsq-/, ''), attached.target, attached.frontend);
  } else if (!attached) {
    if (!address) throw new Error('No live Advisor to attach');
    process.exitCode = await plainAttachment(session, write);
  }
}
function invocation(command = entry): string {
  const prefix = process.platform === 'win32' ? '& ' : '';
  return prefix + [process.execPath, command].map(quoteCliArgument).join(' ');
}
async function warnSessionModels(session: Session): Promise<void> {
  for (const warning of await modelWarnings({ version: 1, roles: session.roles })) console.warn(warning);
}
async function warnWorkerModel(role: RoleId, selected: RoleConfig): Promise<void> {
  const issue = await roleModelWarning(role, selected);
  if (issue) console.warn(issue);
  if (role === 'reviewer') console.warn('Reviewer tool access depends on the running CLI and its settings. It may require input.');
}
function existing(dir: string, id?: string, route = false): Session {
  if (id || selected.dir) return loadSession(dir, id ?? path.basename(selected.dir), process.env, route ? 'route' : 'load');
  const latest = listStoredSessions(dir, process.env, { strict: 'latest', route })[0];
  if (!latest) throw new Error('No session for this workspace; run dsq start');
  return latest;
}
function sessionTools(session: Session): string {
  return roleIds.map(role => session.roles[role].cli).join('/');
}
function activityLabel(session: SessionSummary): string {
  const input = session.advisorInput ? ' · input ' + session.advisorInput : '';
  return session.live ? `live (${session.liveRoles.join(', ')})${input}` : session.activity ?? 'unknown';
}

function sessionHint(session: SessionSummary): string {
  if (session.activity === 'unknown') return 'Check the original Core';
  // Do not scan every historical worktree and re-evaluate evidence to open the picker.
  try {
    const request = pendingApproval(session);
    if (request) return `Pending review · ${request.gate === 'lightweight' ? 'lightweight' : 'Gate ' + request.gate}`;
  } catch { return 'Inspect session details'; }
  return `${session.updatedAt} · ${sessionTools(session)}`;
}

async function pickSession(dir: string, mode: 'open' | 'resume' | 'attach') {
  const sessions = await listSessions(dir, process.env, hc);
  if (!sessions.length && mode !== 'open') throw new Error('No sessions for this workspace; run dsq start');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Specify a session ID (run dsq ls to list available sessions, or dsq start --last)');
  }
  if (mode !== 'resume') sessions.sort((a, b) => Number(b.live) - Number(a.live));
  const options: p.Option<string[]>[] = sessions.map(session => {
    const unknown = session.activity === 'unknown';
    const action = unknown ? 'Inspect' : mode === 'attach' ? 'Attach' : session.liveRoles.includes('advisor/1') ? 'Continue' : 'Resume';
    return {
      value: [unknown ? 'status' : mode === 'attach' ? 'attach' : 'resume', session.sessionId],
      label: `${action} ${session.sessionId} · ${activityLabel(session)}`,
      hint: escapeTerminalText(sessionHint(session)).replaceAll('\n', ' '),
    };
  });
  if (mode === 'open') options.push({ value: ['start'], label: 'New session' });
  const message = mode === 'open' ? `DeltaSquad · ${escapeTerminalText(path.basename(dir))}` : `Select session to ${mode}`;
  const selected = await p.select({ message, options });
  if (p.isCancel(selected)) {
    p.cancel('Session selection cancelled');
    return undefined;
  }
  if (mode !== 'open' && selected[0] === 'status') throw new Error(`Session activity unknown. Run dsq status ${selected[1]} --details`);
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
async function openSession(dir: string, id?: string, overrides: RoleOverrides = {}, workers: [WorkerRole, number][] = []) {
  const { session, execution, resume } = await prepareLaunch(dir, id, overrides, installation(), hc);
  const binding = { dir: session.dir, execution };
  const api = await runtimeApi(binding);
  return api.launch(binding, session, workers, resume);
}

export function launch(binding: Binding, session: Session, workers: [WorkerRole, number][], resume?: RoleOverrides) {
  return withinSession(binding, async () => launchSession(resume ? await resumeSession(session, resume) : session, workers));
}
async function launchSession(session: Session, workers: [WorkerRole, number][]): Promise<void> {
  await warnSessionModels(session);
  const dsqCommand = invocation();
  const advisor = await reconcileRole(session, 'advisor', 1, { dsqCommand }, hc);
  for (const [role, count] of workers) {
    for (let slot = 1; slot <= count; slot++) await reconcileRole(session, role, slot, { dsqCommand }, hc);
  }
  console.log(`Session: ${session.sessionId}\nSession dir: ${session.dir}`);
  await attachAdvisor(session, advisor.address);
}

program.commandsGroup('Sessions:');
const start = program.command('start [session]')
  .description('Create or open a session')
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
  const previous = options.last ? existing(dir, undefined, true) : id ? loadExistingSession(dir, id, process.env, 'route') : undefined;
  if (previous) confirmLegacyStopped(previous, options);
  await openSession(dir, previous?.sessionId ?? id, overrides, workers);
});
program.command('ls')
  .alias('sessions')
  .description('List sessions in this project')
  .option('--dir <path>')
  .option('--all', 'List sessions across all workspaces')
  .option('--json')
  .action(async (options: Options) => {
    const dir = workspace(options);
    const items = await listSessions(options.all ? undefined : dir, process.env, hc, { all: Boolean(options.all) });
    if (options.json) console.log(JSON.stringify(items.map(publicSessionSummary), null, 2));
    else if (!items.length) console.log(`No sessions found${options.all ? '' : ` for ${dir}`}; run dsq start`);
    else for (const session of items) {
      console.log(escapeTerminalText(`${session.sessionId} · ${activityLabel(session)} · ${session.updatedAt} · ${sessionTools(session)}${options.all ? ` · ${session.workspace}` : ''}`));
    }
  });
program.command('resume [session]')
  .description('Resume an existing session')
  .option('--dir <path>')
  .option('--confirm-legacy-advisor-stopped', 'Confirm the old foreground Advisor has exited')
  .action(async (id: string | undefined, options: Options) => {
    const dir = workspace(options);
    const selected = id ?? (await pickSession(dir, 'resume'))?.[1];
    if (!selected) return;
    confirmLegacyStopped(existing(dir, selected, true), options);
    await openSession(dir, selected);
  });
program.command('attach [session]', { hidden: true })
  .description('Attach existing roles to this terminal or host workspace')
  .option('--dir <path>')
  .option('--write', 'Explicitly transfer the Advisor input to this view')
  .action(async (id: string | undefined, options: Options) => {
    const dir = workspace(options);
    let selected = id;
    if (!selected) {
      if (process.stdin.isTTY && process.stdout.isTTY) selected = (await pickSession(dir, 'attach'))?.[1];
      else {
        selected = (await listSessions(dir, process.env, hc)).find(session => session.live)?.sessionId;
        if (!selected) throw new Error('Specify <session>; no live sessions for this workspace (run dsq ls or dsq start)');
      }
    }
    if (!selected) return;
    if (!id && await forward(existing(dir, selected, true), [...process.argv.slice(2), selected])) return;
    const session = existing(dir, selected);
    const runtime = await listRuntime(session, hc);
    if (!runtime) throw new Error('Use start to explicitly restore this legacy session');
    await attachAdvisor(session, runtime.providers['advisor/1']?.address, Boolean(options.write));
  });
registerControl(program, invocation(), waitForSerial);
registerVerification(program);
program.command('coordinate', { hidden: true })
  .description('Submit one scoped JSON action on stdin to this Advisor view')
  .requiredOption('--session <name>').option('--dir <path>', 'Session workspace', advisorWorkspace)
  .action(async options => {
    const session = existing(workspace(options), options.session);
    const input = JSON.parse(readFileSync(0, 'utf8'));
    if (!input || typeof input.action !== 'string' || process.env.DELTASQUAD_ROLE !== 'advisor'
      || process.env.DELTASQUAD_SESSION_DIR !== session.dir) throw new Error('Expected an action from this session’s Advisor');
    if (input.action === 'repair') {
      const result = await requestRepair(session, input.repairToken, input.note,
        request => sendAdvisorAction(session, { action: 'signed-repair', ...request }));
      console.log(JSON.stringify(result));
      return;
    }
    const key = input.action === 'gate' && input.start === true ? repairKey(session) : undefined;
    if (key) {
      delete input.start;
      input.publicKey = key.publicKey;
    }
    const result = await sendAdvisorAction(session, input);
    if (key && result && typeof result === 'object' && 'approved' in result && result.approved && 'id' in result) {
      Object.assign(result, { execution: await waitForSerial(session, String(result.id), key) });
    }
    console.log(JSON.stringify(result));
  });
program.command('dispatch', { hidden: true })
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
  .option('--repair <token>', 'Request one in-scope serial repair for the current evidence')
  .option('--note <text>', 'Advisor diagnosis for this repair')
  .option('--status <uuid>', 'Recover an existing assignment result')
  .action(async (options: WorkerCommandOptions) => {
    const session = existing(workspace(options), String(options.session));
    if (options.repair !== undefined || options.note !== undefined) {
      if (typeof options.repair !== 'string' || typeof options.note !== 'string'
        || Object.keys(options).some(key => !['session', 'dir', 'repair', 'note', 'wait'].includes(key)) || options.wait === false) {
        throw new Error('Use --repair <token> with --note <diagnosis> only');
      }
      console.log(JSON.stringify(await requestRepair(session, options.repair, options.note), diagnosticField, 2));
      return;
    }
    const timeout = timeoutMs(options.timeout);
    if (options.status !== undefined) {
      const result = await recoverAssignment(session, String(options.status), hc, timeout, { notifyBlocked });
      console.log(JSON.stringify(result, diagnosticField, 2));
      return;
    }
    if (!options.role) throw new Error('Dispatch requires --role builder or --role reviewer');
    const assignment = await dispatchAssignment(session, options.role, slotNumber(options.slot), {
      dsqCommand: invocation(), viewerArgv, cwd: options.cwd as string | undefined,
      cli: options.cli as string | undefined, model: options.model as string | undefined,
      timeoutMs: timeout, noWait: options.wait === false, preflight: warnWorkerModel, notifyBlocked,
    }, hc);
    // Offer a fresh ID for a possible repair without reserving work or changing recovery.
    const nextAssignmentId = assignment.role === 'reviewer' && assignment.state === 'completed' ? randomUUID() : undefined;
    console.log(JSON.stringify({ ...assignment, nextAssignmentId }, diagnosticField, 2));
  });
async function openViewer(sessionDir: string, id: string) {
  const session = JSON.parse(readFileSync(path.join(sessionDir, 'session.json'), 'utf8')) as Session;
  // Viewers are launched with the exact pinned entrypoint, never a PATH alias.
  const binding = { dir: sessionDir, execution: readRuntime({ dir: sessionDir, workspace: session.workspace })?.execution };
  if ((await runtimeApi(binding)).launch !== launch) throw new Error('Viewer build changed. Reconnect to the session.');
  return withinSession(binding, async () => {
    const loaded = loadSession(session.workspace, session.sessionId);
    if (loaded.dir !== sessionDir) throw new Error('View session mismatch');
    const { frontend, ...target } = await readViewerTarget(sessionDir, id);
    // GUI tabs report through their own stdout and can inherit stale TUI
    // variables from Core. TUI tabs must discover their own new pane.
    return viewAttachment(loaded, id, target, frontend.kind === 'gui' ? frontend : undefined);
  });
}
program.command('_view <sessionDir> <binding>', { hidden: true })
  .action(async (sessionDir: string, binding: string) => {
    process.exitCode = await openViewer(sessionDir, binding);
  });
program.command('_view-env', { hidden: true })
  .action(async () => {
    const args: unknown = JSON.parse(Buffer.from(process.env.DELTASQUAD_VIEW_ARGS || '', 'base64').toString('utf8'));
    if (!Array.isArray(args) || args.length !== 3 || args[0] !== '_view' || !args.every(arg => typeof arg === 'string')) throw new Error('Invalid viewer binding');
    process.exitCode = await openViewer(args[1], args[2]);
  });
program.command('worker <action>', { hidden: true })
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
  .description('Show progress and next steps')
  .option('--json', 'Local structured status without contacting Core')
  .option('--local', 'Inspect persisted status without contacting Core')
  .option('--details', 'Include full scopes, assignments and diagnostic details')
  .option('--all')
  .option('--dir <path>', 'Session workspace', advisorWorkspace)
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    const dir = workspace(options);
    const sessions = options.all ? listStoredSessions(dir) : [existing(dir, id)];
    if (options.json) {
      const statuses = sessions.map(session => localStatus(session, undefined, undefined, !!options.details));
      console.log(JSON.stringify(options.all ? statuses : statuses[0], null, 2));
      return;
    }
    for (const session of sessions) {
      const runtime = options.details ? readRuntime(session) : undefined;
      const ownSummary = !options.all && process.env.DELTASQUAD_ROLE === 'advisor'
        && process.env.DELTASQUAD_SESSION_DIR === session.dir
        && (!options.details || runtime?.providers['advisor/1']?.advisorRequests);
      const live = options.local || ownSummary ? undefined : await probeLiveRoles(session, true);
      const events = recentEvents(session);
      const status = localStatus(session, events, live?.observed, !!options.details);
      console.log(renderStatus(status, Boolean(options.details)));
      const execution = options.all && readRuntime(session)?.execution;
      const source = execution && installation();
      const decision = manualDecision(session, status, invocation(execution && source ? resolveBuild(source, execution) : entry));
      if (decision) console.log(decision);
      if (options.details) {
        const running = runtime?.execution?.version ?? 'unbound';
        console.log(escapeTerminalText(`DSQ running: ${running} · installed: ${installedVersion()}`));
      }
      if (!live) continue;
      console.log('Live (Core)\n' + live.lines.join('\n'));
      if (live.mismatch) throw new Error('Core identity mismatch. Connect to the original Core.');
      if (live.runtime && !live.runtime.stopping && live.runtime.providers.length && live.runtime.providers.every(row =>
        ['finished', 'unavailable', 'address reused'].includes(row.live))) console.log('Resume with dsq resume ' + session.sessionId);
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
  .description('Stop workers and keep Advisor running')
  .option('--all', 'Stop workers in all sessions in this project')
  .option('--include-advisor', 'Stop the Advisor in an explicitly named session')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    if (options.includeAdvisor && (!id || options.all)) throw new Error('--include-advisor requires one explicit session');
    const dir = workspace(options);
    const sessions = options.all ? listStoredSessions(dir, process.env, { strict: 'batch', route: true }) : [existing(dir, id, true)];
    const targets = await Promise.all(sessions.map(async session => {
      const runtime = readRuntime(session);
      if (!runtime) throw new Error(`Legacy session ${session.sessionId} requires verified restoration before stopping`);
      const binding = { dir: session.dir, execution: runtime.execution };
      return { session, binding, api: await runtimeApi(binding) };
    }));
    let stopped = 0;
    for (const { session, binding, api } of targets) {
      try { stopped += await api.stop(binding, session, Boolean(options.includeAdvisor)); }
      catch (error) {
        if (options.all) console.error(`Stopped: ${stopped}. Failed at ${session.sessionId}.`);
        throw error;
      }
    }
    console.log(`Stopped: ${stopped}`);
  });
program.commandsGroup('Environment:');
program.command('setup')
  .description('Configure your squad')
  .option('--preset <name>')
  .option('--yes', 'Use a preset without interactive prompts')
  .option('--ui <mode>', 'Choose plain, tui or gui')
  .option('--install-deps', 'Install missing tools from the displayed plan')
  .action(options => setup(options));
program.command('doctor').description('Check dependencies and isolation').action(() => doctor());
program.command('update')
  .description('Update the current npm installation')
  .option('--check', 'Only compare the installed and latest stable versions')
  .action(options => update(program.version()!, options, checkUpdate));

// Enter a verified package in-process. This preserves the foreground PID,
// signal handling, terminal input and exit status across a version switch.
async function runtimeApi({ execution }: Binding) {
  const source = installation();
  if (!execution) {
    if (source?.pinned) throw new Error('Session is no longer bound. Use the installed dsq command.');
    return { launch, stop, runBound };
  }
  if (!source) throw new Error('Use the original DeltaSquad installation for this session.');
  const target = resolveBuild(source, execution);
  if (target === entry) return { launch, stop, runBound };
  if (source.pinned) throw new Error('Stale session command. Check dsq status before retrying.');
  return await import(pathToFileURL(target).href) as { launch: typeof launch; stop: typeof stop; runBound: typeof runBound };
}
export function stop(binding: Binding, session: Session, includeAdvisor: boolean) {
  return withinSession(binding, () => stopManagedRoles(loadSession(session.workspace, session.sessionId), hc, includeAdvisor));
}

const selected: Binding = { dir: '' };
const forwarded = Symbol('forwarded');
export async function runBound(binding: Binding, args: string[]) {
  Object.assign(selected, binding);
  await withinSession(selected, () => program.parseAsync(args, { from: 'user' }));
}
async function forward(session: Session, args: string[], needsAdvisor = false) {
  const binding = { dir: session.dir, execution: readRuntime(session)?.execution };
  if (needsAdvisor && !binding.execution && installation()) throw new Error('Resume this session before starting workers.');
  const api = await runtimeApi(binding);
  if (api.runBound !== runBound) {
    await api.runBound(binding, args);
    return true;
  }
  Object.assign(selected, binding);
  return false;
}

program.hook('preAction', async (_, cmd) => {
  if (selected.dir) return;
  const options = cmd.opts();
  const name = cmd.name();
  if (options.all || !['attach', 'status', 'worker'].includes(name) && !options.session) return;
  const id = ['attach', 'status'].includes(name) ? cmd.processedArgs[0] : options.session;
  if (name === 'attach' && !id) return;
  const session = existing(workspace(options), id, true);
  const needsAdvisor = name === 'worker' && cmd.processedArgs[0] === 'start' || name === 'dispatch' && !options.status;
  if (await forward(session, process.argv.slice(2), needsAdvisor)) throw forwarded;
});

if (import.meta.main ?? realpathSync(process.argv[1]) === entry) try {
  if (process.argv.length === 2 && process.stdin.isTTY && process.stdout.isTTY) {
    const args = await pickSession(process.cwd(), 'open');
    if (!args) process.exit(0);
    process.argv.push(...args);
  }
  await withinSession(selected, () => program.parseAsync());
} catch (error) {
  if (error !== forwarded) {
    const message = error instanceof HostError ? coreDiagnostic(error) : error instanceof Error ? error.message : String(error);
    console.error(`dsq: ${message}`);
    const cause = error as NodeJS.ErrnoException;
    const session = process.env.DELTASQUAD_SESSION_DIR;
    if (process.env.DELTASQUAD_ROLE === 'advisor' && session && cause?.path
      && ['EACCES', 'EPERM', 'EROFS'].includes(cause.code ?? '')
      && path.resolve(cause.path).startsWith(path.resolve(session) + path.sep)) {
      console.error('Advisor session access denied. Check saved status before retrying. Only a saved request can be approved. '
        + 'Report the denied operation once and request only the access it needs.');
    }
    process.exitCode = 1;
  }
}
