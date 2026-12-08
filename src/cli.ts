import { Command } from 'commander';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { roleIds, stateRoot, ws6, type RoleId } from './config.js';
import { HcClient, spawnInteractive } from './hc.js';
import {
  appendEvent, buildRoleCommand, initSession, loadSession,
  reconcileWorker, stopWorkers, validateSessionId,
  type RoleOverrides, type Session,
} from './session.js';
import { setup } from './setup.js';
import { doctor } from './doctor.js';

type Options = Record<string, string | boolean | undefined>;
const program = new Command()
  .name('dsq')
  .description('α Lead · β Builder · γ Auditor → Δ DeltaSquad')
  .version('0.2.0');
const hc = new HcClient();
const workspace = (options: Options) => path.resolve(String(options.dir || process.cwd()));
function invocation(): string {
  const quote = (value: string) => process.platform === 'win32' ? `"${value}"` : `'${value.replace(/'/g, `'"'"'`)}'`;
  return [process.execPath, path.resolve(process.argv[1])].map(quote).join(' ');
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
  .action(options => setup(options));
program.command('doctor').description('Show dependencies and isolation declarations').action(() => doctor());
const start = program.command('start [session]')
  .description('Create or resume a task and launch Lead')
  .option('--dir <path>')
  .option('--last', 'Resume the latest session')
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
  const session = initSession(dir, options.last ? existing(dir).sessionId : id, overrides);
  const dsqCommand = invocation();
  for (const [role, count] of workers) for (let slot = 1; slot <= count; slot++) {
    await reconcileWorker(session, role, slot, { dsqCommand, parentTerminalId: process.env.HC_TERMINAL_ID }, hc);
  }
  const command = buildRoleCommand(session, 'lead', dsqCommand, process.env.HC_TERMINAL_ID);
  console.log(`Session: ${session.sessionId}\nSession dir: ${session.dir}`);
  try {
    process.exitCode = await spawnInteractive(command.argv[0], command.argv.slice(1), {
      cwd: command.cwd, env: { ...process.env, ...command.env },
    });
    if (process.exitCode) appendEvent(session, 'error', { role: 'lead', code: process.exitCode });
  } catch (error) {
    appendEvent(session, 'error', { role: 'lead', message: String(error) });
    throw error;
  }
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
      const terminal = await reconcileWorker(session, role, slot, { dsqCommand: invocation(), parentTerminalId: process.env.HC_TERMINAL_ID,
        cwd: options.cwd as string | undefined, cli: options.cli as string | undefined, model: options.model as string | undefined }, hc);
      console.log(`${role}/${slot}: ${terminal.address}`);
    } else {
      const terminals = await hc.listTerminals(filters, action === 'stop');
      if (action === 'stop') {
        for (const terminal of terminals) {
          await hc.killAndRemove(terminal.address);
          appendEvent(session, 'worker_stop', { address: terminal.address });
        }
      }
      console.log(JSON.stringify(terminals, null, 2));
    }
  });
program.command('status [session]')
  .description('Show session path, live workers and recent events')
  .option('--all')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    const dir = workspace(options);
    const sessions = options.all ? sessionIds(dir).map(name => loadSession(dir, name)) : [existing(dir, id)];
    for (const session of sessions) {
      console.log(`Session: ${session.sessionId}\nSession dir: ${session.dir}`);
      console.log(JSON.stringify(await hc.listTerminals({ ds_ws: session.ws6, ds_session: session.sessionId }), null, 2));
      const events = path.join(session.dir, 'events.jsonl');
      console.log(existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n').slice(-8).join('\n') : 'No events');
    }
  });
program.command('stop [session]')
  .description('Stop workers scoped to this workspace and session')
  .option('--all')
  .option('--dir <path>')
  .action(async (id: string | undefined, options: Options) => {
    if (id && options.all) throw new Error('Choose a session name or --all');
    console.log(`Stopped: ${await stopWorkers(existing(workspace(options), id), hc, Boolean(options.all))}`);
  });
try {
  await program.parseAsync();
} catch (error) {
  console.error(`dsq: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
