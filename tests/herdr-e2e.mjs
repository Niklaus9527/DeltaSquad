import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { stage, A, B } from './upgrade-fixture.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let cli = path.join(repository, 'dist', 'cli.js');
const gui = process.argv.includes('--gui');
const temporaryRoot = process.platform === 'darwin' ? '/private/tmp' : tmpdir();
const scratch = realpathSync(mkdtempSync(path.join(temporaryRoot, 'dsq-ui-')));
const evidence = path.resolve(process.env.DSQ_QA_EVIDENCE || path.join(scratch, 'evidence'));
mkdirSync(evidence, { recursive: true });
const name = `dsq-${process.pid}`;
const inherited = { ...process.env };
const executionKeys = ['PATH', 'PATHEXT', 'LANG', 'LC_ALL', 'TERM', 'SHELL', 'USER', 'LOGNAME',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'DISPLAY', 'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY', 'XDG_SESSION_TYPE', '__CF_USER_TEXT_ENCODING'];
const env = { ...Object.fromEntries(executionKeys.filter(key => inherited[key] !== undefined).map(key => [key, inherited[key]])), HOME: scratch, USERPROFILE: scratch,
  XDG_CONFIG_HOME: path.join(scratch, 'config'), XDG_STATE_HOME: path.join(scratch, 'state'),
  XDG_DATA_HOME: path.join(scratch, 'data'), XDG_RUNTIME_DIR: path.join(scratch, 'runtime'),
  APPDATA: path.join(scratch, 'roaming'), LOCALAPPDATA: path.join(scratch, 'local'),
  HC_SESSION: name, HC_SOCKET: path.join(scratch, 'core.sock'),
  HERDR_APP_HOME: path.join(scratch, 'app'), HERDR_CONFIG_PATH: path.join(scratch, 'herdr.toml') };
for (const key of ['HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_PARENT', 'HERDR_ENV', 'HERDR_PANE_ID',
  'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SESSION', 'HERDR_SOCKET_PATH']) delete env[key];
for (const key of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'APPDATA', 'LOCALAPPDATA', 'HERDR_APP_HOME']) {
  mkdirSync(env[key], { recursive: true, mode: 0o700 });
}
const project = path.join(scratch, 'a', 'api');
const secondProject = path.join(scratch, 'b', 'api');
for (const dir of [project, secondProject]) mkdirSync(dir, { recursive: true });
const hash = value => createHash('sha256').update(value).digest('hex');
const sessionDir = directory => path.join(process.platform === 'win32' ? env.LOCALAPPDATA : env.XDG_STATE_HOME,
  'deltasquad', hash(directory).slice(0, 6), 'login');
const runtime = directory => JSON.parse(readFileSync(path.join(sessionDir(directory), 'runtime.json'), 'utf8'));
const results = [];
const launched = [];
let coreTouched = false;
let crossCoreTouched = false;
let tuiTouched = false;
let guiProcess;
let inputDispatch;
let parserRoot;
let productionHc;
let approvals;
const commands = {};
const toolPaths = {};
async function resolveTools() {
  parserRoot = mkdtempSync(path.join(temporaryRoot, 'dsq-tool-parser-'));
  execFileSync(process.execPath, [path.join(repository, 'node_modules/typescript/lib/tsc.js'), '-p',
    path.join(repository, 'tsconfig.test.json'), '--outDir', parserRoot], { cwd: repository, shell: false, stdio: 'pipe' });
  writeFileSync(path.join(parserRoot, 'package.json'), '{"type":"module"}\n');
  for (const dependency of ['@clack', 'picocolors', 'sisteransi', 'commander']) {
    cpSync(path.join(repository, 'node_modules', dependency), path.join(parserRoot, 'node_modules', dependency), { recursive: true });
  }
  const { prependManagedBinPath } = await import(pathToFileURL(path.join(parserRoot, 'src', 'setup.js')).href);
  const module = file => import(pathToFileURL(path.join(parserRoot, 'src', file)).href);
  productionHc = { ...await module('shared/process.js'), ...await module('adapters/host/herdr/client.js'),
    ...await module('adapters/host/herdr/views.js') };
  approvals = await import(pathToFileURL(path.join(parserRoot, 'src', 'control', 'approvals.js')).href);
  const configured = { ...inherited };
  prependManagedBinPath(configured);
  for (const tool of ['hc', 'herdr', ...(gui ? ['herdr-app'] : [])]) {
    const selected = productionHc.resolveExecutable(tool, configured);
    assert.ok(selected, `Missing ${tool}; install the selected Herdr tools first`);
    toolPaths[tool] = realpathSync(selected);
    commands[tool] = productionHc.resolveCommand(toolPaths[tool], [], { env: configured });
  }
  toolPaths.node = productionHc.resolveExecutable('node', configured) || process.execPath;
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  env[pathKey] = [...new Set([...Object.values(toolPaths).map(value => path.dirname(value)),
    ...(env[pathKey] || '').split(path.delimiter).filter(Boolean)])].join(path.delimiter);
  prependManagedBinPath(env);
  const sources = ['shared/process', ...['client', 'protocol', 'views'].map(name => 'adapters/host/herdr/' + name)];
  const sourceHashes = Object.fromEntries(sources.map(name => [name, hash(readFileSync(path.join(repository, 'src', name + '.ts')))]));
  save('resolved-tools.json', { executables: toolPaths, sourceHashes });
}
function execute(binary, args, extra = {}, timeout = 195000) {
  const command = commands[binary] || { bin: binary, args: [] };
  return execFileSync(command.bin, [...command.args, ...args], { env: { ...env, ...extra }, encoding: 'utf8', shell: false, timeout,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
}
function tui(args) {
  const value = execute('herdr', ['--session', name, ...args]);
  return value.trim() ? JSON.parse(value) : undefined;
}
const app = args => JSON.parse(execute('herdr-app', args));
const appDo = (command, args) => app(['do', command, JSON.stringify(args)]);
const dsq = (directory, args, extra = {}) => execute(process.execPath, [cli, ...args, '--dir', directory], extra);
function save(filename, data) { writeFileSync(path.join(evidence, filename), JSON.stringify(data, null, 2)); }
async function waitUntil(check, description) {
  const deadline = Date.now() + 30000;
  let lastError;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`${description} timed out${lastError ? `: ${lastError.message}` : ''}`);
}
function passed(test, detail) { results.push({ test, status: 'pass', detail }); }
async function runInPane(pane) {
  const info = tui(['pane', 'process-info', '--pane', pane]).result.process_info;
  const shell = info.foreground_processes.find(entry => entry.pid === info.shell_pid)?.name;
  const windowsShell = ['pwsh', 'powershell', 'pwsh.exe', 'powershell.exe'].includes(shell);
  assert.ok(windowsShell || ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'].includes(shell), `Unsupported QA shell ${shell}`);
  tui(['pane', 'run', pane, windowsShell ? '& $env:DSQ_QA_NODE $env:DSQ_QA_START' : '"$DSQ_QA_NODE" "$DSQ_QA_START"']);
}
async function attachTui(target, write) {
  const label = write ? 'write-transfer' : 'reopen';
  const starter = path.join(scratch, label + '.mjs');
  const args = [cli, 'attach', 'login', ...(write ? ['--write'] : []), '--dir', project];
  writeFileSync(starter, `import{spawnSync}from'node:child_process';const r=spawnSync(process.execPath,${JSON.stringify(args)},{stdio:'inherit',shell:false});process.exit(r.status??1);`);
  const tab = tui(['tab', 'create', '--workspace', target.workspace, '--label', label, '--no-focus',
    '--env', `DSQ_QA_NODE=${process.execPath}`, '--env', `DSQ_QA_START=${starter}`]);
  const pane = tab.result.root_pane.pane_id;
  await runInPane(pane);
  return pane;
}
function agentRows(workspace) { return tui(['agent', 'list']).result.agents.filter(row => row.workspace_id === workspace); }
function guiRows(space) {
  return app(['ls']).spaces.find(value => value.id === space)?.tabs.flatMap(tab =>
    tab.terminals.filter(terminal => terminal.status).map(terminal => ({ label: tab.name, ...terminal }))) || [];
}
async function startTui(directory, returningFrom) {
  const starter = path.join(scratch, `start-${launched.length}.mjs`);
  // Simulate a restored shell on the second launch, with another workspace live.
  const stale = launched.length ? { HERDR_PANE_ID: 'w999:p1', HERDR_WORKSPACE_ID: 'w999' } : {};
  if (returningFrom) stale.HC_TERMINAL_ID = returningFrom;
  writeFileSync(starter, `import{spawnSync}from'node:child_process';const r=spawnSync(process.execPath,${JSON.stringify([cli, 'start', 'login', '--dir', directory])},{env:{...process.env,...${JSON.stringify(stale)}},stdio:'inherit',shell:false});process.exit(r.status??1);`);
  const result = tui(['workspace', 'create', '--cwd', directory, '--label', 'api', '--no-focus',
    '--env', `DSQ_QA_NODE=${process.execPath}`, '--env', `DSQ_QA_START=${starter}`]).result;
  const pane = result.root_pane.pane_id;
  await runInPane(pane);
  const target = { directory, workspace: result.workspace.workspace_id, pane };
  if (!returningFrom) launched.push(target);
  coreTouched = true;
  await waitUntil(() => agentRows(result.workspace.workspace_id).some(row => row.display_agent?.startsWith('α Advisor · login @')), 'Advisor role row');
  return target;
}
async function switchFrontends(target) {
  const before = runtime(target.directory);
  const old = before.frontends.find(item => item.kind === 'tui');
  const released = () => {
    const writer = runtime(target.directory).writer;
    if (!writer) return true;
    try { process.kill(writer.pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  };
  await waitUntil(released, 'Closed TUI writer exits');
  const preload = path.join(scratch, 'stale-tui.mjs');
  // Core launches the tab without the test app's custom home.
  writeFileSync(preload, `Object.assign(process.env, ${JSON.stringify({
    HERDR_APP_HOME: env.HERDR_APP_HOME,
    HERDR_ENV: '1', HERDR_PANE_ID: old.caller, HERDR_WORKSPACE_ID: old.container,
    HERDR_SESSION: name, HERDR_SOCKET_PATH: old.endpoint
  })});`);
  const tab = appDo('tab.new', { space: target.space, name: 'resume', focus: false,
    argv: [process.execPath, '--import', preload, cli, 'resume', 'login', '--dir', target.directory] });
  const writable = kind => {
    const state = runtime(target.directory);
    return state.writer && !state.writer.pending && state.views[state.writer.id]?.frontend.kind === kind
      && state.views[state.writer.id].view;
  };
  await waitUntil(() => writable('gui'), 'GUI resumes despite stale TUI variables');
  assert.deepEqual(runtime(target.directory).providers, before.providers);
  appDo('space.close', { id: target.space, confirmed: true });
  await waitUntil(released, 'Closed GUI writer exits');
  const next = await startTui(target.directory, tab.terminal);
  await waitUntil(() => writable('tui'), 'TUI resumes after closing GUI');
  assert.equal(writable('tui').pane, next.pane);
  assert.deepEqual(runtime(target.directory).providers, before.providers);
  tui(['workspace', 'close', next.workspace]);
  passed('TUI-GUI-TUI-resume', { from: target.workspace, to: next.workspace });
}
async function attachGui(target, count = 1) {
  if (!gui) return;
  const created = appDo('space.new', { name: 'api', folder: target.directory, tab: 'launcher',
    argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], focus: false });
  target.space = created.space;
  target.launcher = created.terminal;
  dsq(target.directory, ['attach', 'login'], { HC_TERMINAL_ID: created.terminal });
  await waitUntil(() => guiRows(created.space).length === count, 'GUI Advisor role row');
}
function verifyView(directory) {
  const probe = JSON.parse(dsq(directory, ['verify', '--session', 'login', '--preflight']));
  assert.equal(probe.status, 'available');
  return probe.id;
}
function approve(directory) {
  const docs = { '01-requirements.md': '# Isolated requirements fixture\n', '02-design.md': '# Isolated design fixture\n' };
  const dest = sessionDir(directory);
  for (const [filename, text] of Object.entries(docs)) writeFileSync(path.join(dest, filename), text);
  const ctx = { ...JSON.parse(readFileSync(path.join(dest, 'session.json'), 'utf8')), dir: dest };
  const plan = { ...approvals.planTemplate(ctx), files: ['slot-1.txt', 'slot-2.txt'],
    checks: [{ id: 'runtime', command: 'node --version', source: 'independent' }] };
  if (process.platform === 'darwin') {
    execute('git', ['init', '--quiet', directory]);
    writeFileSync(path.join(directory, 'example.test.cjs'), "require('node:test')('sample', () => {})");
    const { action, command } = approvals.nodeTest;
    plan.checks.push({ id: 'unit', action, command });
  }
  writeFileSync(path.join(dest, 'plan.json'), JSON.stringify(plan));
  if (process.platform === 'darwin') verifyView(directory);
  for (const gate of ['1', '2']) {
    const request = JSON.parse(dsq(directory, ['request-approval', '--session', 'login', '--gate', gate, '--json']));
    assert.equal(request.approved, false);
    assert.throws(() => dsq(directory, ['approve', '--session', 'login', '--request', request.id]), /interactive|terminal|TTY/i);
    // A stand-in decision is confined to this disposable test workspace. There is no CLI test bypass.
    const decision = approvals.confirmApproval(ctx, request.id, undefined, request.digest);
    assert.equal(decision.gate, Number(gate));
    assert.ok(decision.approved);
  }
}
function handoff(directory, role, slot, note = '') {
  const id = randomUUID();
  const fields = role === 'builder' ? `files: ["slot-${slot}.txt"]\n` : `round: 1\nlens: behavior\nreport: reports/round-1-r${slot}.md\n`;
  writeFileSync(path.join(sessionDir(directory), 'handoffs', `${role === 'builder' ? 'b' : 'r'}${slot}.md`),
    `assignment_id: ${id}\nrole: ${role}\nslot: ${slot}\n${fields}\nReturn this task's unique assignment marker.\n${note}`);
  return id;
}
// Only the disposable echo process accepts this nonce. No CLI or Gate
// permission prompt is part of the input transfer test.
async function testWorkerInput(target, provider) {
  const { directory } = target;
  const id = handoff(directory, 'builder', 1, 'QA_INPUT');
  const before = runtime(directory);
  const kind = gui ? 'gui' : 'tui';
  const [key, binding] = Object.entries(before.views).find(([, view]) =>
    view.frontend.kind === kind && view.provider.instance === provider.instance && !view.closed);
  const { terminal, pane } = binding.view;
  const screen = () => gui ? execute('hc', ['read', terminal])
    : execute('herdr', ['--session', name, 'pane', 'read', pane, '--source', 'visible', '--raw']);
  const press = key => gui ? execute('hc', ['keys', terminal, key]) : tui(['pane', 'send-keys', pane, key]);
  const current = () => runtime(directory).views[key];
  const owner = () => runtime(directory).workerInputs?.[provider.instance];
  inputDispatch = promisify(execFile)(process.execPath, [cli, 'dispatch', '--dir', directory,
    '--session', 'login', '--role', 'builder', '--slot', '1', '--timeout', '60'],
  { env, shell: false, timeout: 75000 }).catch(error => ({ error }));
  await waitUntil(() => screen().includes('WAITING FOR TEST MARKER'), 'Worker awaiting test input');
  assert.equal(screen().split('处理构建任务').length, 2, 'One intact CJK status row after repeated repaints');
  assert.match(dsq(directory, ['status', 'login']), /activity blocked.*input options/);
  const tabHas = text => guiRows(target.space).some(row => row.terminal === terminal && row.label.includes(text));
  if (gui) await waitUntil(() => tabHas('Builder 1 · Ctrl+\\ input · Blocked'), 'GUI worker input hint');
  press('ctrl+\\');
  await waitUntil(() => screen().includes('Take temporary control'), 'Input options in the worker view');
  assert.equal(owner(), undefined);
  if (gui) appDo('agent.focus', { terminal });
  await new Promise(resolve => setTimeout(resolve, 350));
  if (gui) execute('herdr-app', ['shot', path.join(evidence, 'input-options.png')]);
  press('down');
  await waitUntil(() => screen().includes('▸ Take temporary control'), 'Temporary control selection');
  press('enter');
  await waitUntil(() => owner()?.assignment === id && screen().includes('WAITING FOR TEST MARKER'), 'Worker input active');
  assert.equal(owner().view, key);
  assert.deepEqual(runtime(directory).writer, before.writer);
  passed('worker-temporary-control', { kind, id });
  if (gui) {
    const other = Object.values(before.views).find(view => view.frontend.kind === 'tui'
      && view.provider.instance === provider.instance && !view.closed).view;
    const otherScreen = () => execute('herdr', ['--session', name, 'pane', 'read', other.pane, '--source', 'visible', '--raw']);
    await waitUntil(() => otherScreen().split('处理构建任务').length === 2, 'Intact CJK in the second observer during takeover');
    tui(['pane', 'send-keys', other.pane, 'ctrl+\\']);
    await waitUntil(() => otherScreen().includes('already has input'), 'Concurrent observer sees the current owner');
    assert.equal(owner().view, key);
    await new Promise(resolve => setTimeout(resolve, 350));
    tui(['pane', 'send-keys', other.pane, 'enter']);
    passed('worker-exclusive-across-frontends', id);
  }
  // Core refuses to send text to a blocked terminal. Let the fixture
  // return to ordinary input before testing its data path.
  writeFileSync(path.join(sessionDir(directory), 'resume-probe'), id);
  await waitUntil(() => screen().includes('READING TEST MARKER'), 'Ready for ordinary input');
  if (gui) {
    await waitUntil(() => tabHas('Ctrl+\\ observe · Activity unknown'), 'GUI distinguishes missing activity from idle');
    assert.match(dsq(directory, ['status', 'login']), /activity unknown.*input options/);
    passed('worker-missing-activity-hint', id);
  }
  const marker = JSON.stringify({ probe: id });
  if (gui) execute('hc', ['send', terminal, marker]);
  else { tui(['pane', 'send-text', pane, marker]); press('enter'); }
  const reply = await inputDispatch;
  if (reply.error) throw reply.error;
  const task = JSON.parse(reply.stdout);
  assert.equal(task.id, id);
  assert.equal(task.state, 'completed');
  await waitUntil(() => !owner() && screen().includes('MARK builder/1 ' + id), 'Worker returns to observation');
  const probe = randomUUID();
  execute('hc', ['send', provider.address, JSON.stringify({ writer_probe: probe })]);
  await waitUntil(() => screen().includes('WRITER_MARK ' + probe), 'Fresh output reaches the same observer');
  if (gui) await waitUntil(() => guiRows(target.space).some(row =>
    row.terminal === terminal && row.label === binding.target.label), 'Original GUI label restored');
  assert.ok(current().target.observe && !current().closed);
  assert.deepEqual(runtime(directory).writer, before.writer);
  passed('worker-receipt-resumes-observation', { kind, id });
  return id;
}
async function dispatch(target, role, slot, count) {
  const id = handoff(target.directory, role, slot);
  const started = performance.now();
  const assignment = JSON.parse(dsq(target.directory, ['dispatch', '--session', 'login', '--role', role, '--slot', String(slot)]));
  assert.equal(assignment.id, id);
  assert.equal(assignment.state, 'completed');
  const receipt = JSON.parse(readFileSync(path.join(sessionDir(target.directory), 'handoffs', `result-${id}.json`), 'utf8'));
  assert.equal(receipt.assignment_id, id);
  assert.equal(receipt.status, 'completed');
  await waitUntil(() => agentRows(target.workspace).length === count, 'TUI role count');
  if (gui) await waitUntil(() => guiRows(target.space).length === count, 'GUI role count');
  const state = runtime(target.directory);
  const provider = state.providers[`${role}/${slot}`];
  const output = execute('hc', ['read', '--lines', '100', provider.address]);
  assert.ok(output.includes(`MARK ${role}/${slot} ${id}`), 'Exact provider result marker');
  const views = Object.values(state.views).filter(view => view.role === role && view.slot === slot);
  assert.ok(views.every(view => view.target.address === provider.address && view.target.instance === provider.instance));
  save(`dispatch-${role}-${slot}.json`, { assignment, tui: agentRows(target.workspace), gui: gui ? guiRows(target.space) : [], provider, views });
  passed(`dispatch-${role}-${slot}`, { id, elapsedMs: Math.round(performance.now() - started), provider: provider.address, tui: count, gui: gui ? count : undefined });
  return { id, provider };
}

try {
  assert.ok(existsSync(cli), 'Run npm run build first');
  await resolveTools();
  Object.assign(env, { npm_config_offline: 'true', npm_config_cache: path.join(scratch, 'npm-cache'),
    npm_config_userconfig: path.join(scratch, 'npmrc') });
  const packagePair = stage(scratch, (args, cwd = project) => execFileSync(process.execPath, args,
    { cwd, env, shell: false, encoding: 'utf8', timeout: 60000, stdio: 'pipe' }).trim());
  cli = packagePair.cli;
  const localRelease = packagePair.release('valid');
  execute('hc', ['--version']);
  execute('herdr', ['--version']);
  if (gui) execute('herdr-app', ['--version']);
  writeFileSync(env.HERDR_CONFIG_PATH, '[ui]\nsidebar_width = 70\nsidebar_min_width = 70\nsidebar_max_width = 70\n');
  const dummy = path.join(scratch, 'agent.mjs');
  writeFileSync(dummy, `import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const role = process.env.DELTASQUAD_ROLE;
const slot = Number(process.env.DELTASQUAD_SLOT || 1);
const dir = process.env.DELTASQUAD_SESSION_DIR;
const snapshot = name => readFileSync(path.join(dir, name), 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');
const status = s => process.stdout.write('\\x1b]7501;state=' + s + ':app=dsq-test\\x1b\\\\');
// The Advisor intentionally never advertises a provider status.
if (role !== 'advisor') status('idle');
let pending;
console.log('READY ' + role + '/' + slot);
createInterface({ input: process.stdin }).on('line', line => {
  try {
    let task = JSON.parse(line);
    if (pending && task.probe === pending.assignment_id) {
      task = pending;
      pending = undefined;
    } else if (task.assignment_id && snapshot(task.handoff).includes('QA_INPUT')) {
      pending = task;
      for (let paint = 0; paint < 6; paint++) process.stdout.write('\\r\\x1b[2K处理构建任务 ' + paint);
      console.log();
      console.log('WAITING FOR TEST MARKER');
      status('blocked');
      const timer = setInterval(() => {
        try { if (snapshot('resume-probe') !== pending.assignment_id) return; }
        catch { return; }
        clearInterval(timer);
        status('clear');
        console.log('READING TEST MARKER');
      }, 100);
      return;
    }
    if (task.writer_probe) { console.log('WRITER_MARK ' + task.writer_probe); return; }
    if (!task.assignment_id) return;
    status('working');
    if (hash(snapshot(task.handoff)) !== task.digest || task.role !== role || task.slot !== slot) throw Error('identity mismatch');
    for (const key of ['requirements', 'design']) {
      const digest = hash(snapshot(task[key]));
      if (task[key] !== 'handoffs/' + key + '-' + digest + '.md') throw Error('document mismatch');
    }
    if (role === 'reviewer') {
      if (task.round !== 1 || task.lens !== 'behavior' || task.report !== 'reports/round-1-r' + slot + '.md') throw Error('review mismatch');
      if (!task.candidateId) throw Error('missing review candidate');
      const evidence = snapshot('handoffs/evidence-' + task.evidence + '.json');
      const basis = JSON.parse(evidence);
      if (hash(evidence) !== task.evidence || basis.candidateId !== task.candidateId ||
        !basis.checks.every(c => c.status === 'passed' && hash(snapshot(c.output)) === c.digest)) throw Error('evidence mismatch');
      const {assignment_id, candidateId, round, lens} = task;
      writeFileSync(path.join(dir, task.report), 'DSQ_REVIEW ' + JSON.stringify({
        assignment_id, candidateId, round, lens, slot, findings: []
      }) + '\\n');
    }
    console.log('MARK ' + role + '/' + slot + ' ' + task.assignment_id);
    console.log('DSQ_RESULT ' + JSON.stringify({ assignment_id: task.assignment_id, role, slot, status: 'completed' }));
    status('idle');
  } catch (error) { console.log('IGNORED ' + error.message); }
});`);
  const config = process.platform === 'win32' ? path.join(env.APPDATA, 'deltasquad') : path.join(env.XDG_CONFIG_HOME, 'deltasquad');
  mkdirSync(config, { recursive: true });
  const model = JSON.stringify(process.execPath) + ' ' + JSON.stringify(dummy);
  writeFileSync(path.join(config, 'config.json'), JSON.stringify({ version: 1, roles: Object.fromEntries(
    ['advisor', 'builder', 'reviewer'].map(role => [role, { cli: 'custom', model }])) }));
  const log = path.join(evidence, 'server.log');
  const { openSync } = await import('node:fs');
  const server = spawn(commands.herdr.bin, [...commands.herdr.args, '--session', name, 'server'], { env, shell: false, stdio: ['ignore', openSync(log, 'a'), openSync(log, 'a')] });
  server.unref();
  tuiTouched = true;
  await waitUntil(() => tui(['workspace', 'list']).result.workspaces, 'Private TUI server');
  if (gui) {
    writeFileSync(path.join(env.HERDR_APP_HOME, 'shared.json'), JSON.stringify({ 'frame.welcomed': 'skipped' }));
    guiProcess = spawn(commands['herdr-app'].bin, commands['herdr-app'].args, { env, shell: false, stdio: ['ignore', openSync(path.join(evidence, 'gui.log'), 'a'), openSync(path.join(evidence, 'gui.log'), 'a')] });
    guiProcess.unref();
    await waitUntil(() => app(['ls']).spaces, 'Private GUI window');
  }
  const target = await startTui(project);
  await attachGui(target);
  const initialRuntime = runtime(project);
  const identity = await new productionHc.HcClient(env).coreIdentity();
  assert.equal(initialRuntime.coreId, identity.id);
  assert.equal(initialRuntime.corePid, identity.pid);
  assert.equal(Object.keys(initialRuntime.providers).length, 1);
  passed('structured-core-identity', { coreId: initialRuntime.coreId, corePid: initialRuntime.corePid });
  passed('lazy-start', { providers: 1, tui: 1, gui: gui ? 1 : undefined });
  approve(project);
  const b1 = await dispatch(target, 'builder', 1, 2);
  await dispatch(target, 'builder', 2, 3);
  if (process.platform !== 'win32') b1.id = await testWorkerInput(target, b1.provider);
  const candidate = JSON.parse(dsq(project, ['candidate', '--session', 'login']));
  const beforeReview = JSON.parse(dsq(project, ['status', 'login', '--json'])).delivery;
  assert.equal(beforeReview.ready, false, 'Unrecorded test evidence must prevent delivery');
  assert.equal(beforeReview.checks[0].status, 'missing');
  const output = 'node-version.log';
  writeFileSync(path.join(sessionDir(project), output), execute(process.execPath, ['--version']));
  writeFileSync(path.join(sessionDir(project), 'checks.json'), JSON.stringify({
    candidateId: candidate.id, checks: [{ id: 'runtime', command: 'node --version', cwd: project,
      source: 'independent', exitCode: 0, output }],
  }));
  dsq(project, ['record-checks', '--session', 'login', '--file', 'checks.json']);
  if (process.platform === 'darwin') {
    const run = JSON.parse(dsq(project, ['verify', '--session', 'login', '--candidate', candidate.id]));
    assert.equal(run.status, 'passed');
    assert.equal(run.details.source, 'dsq');
    assert.equal(run.details.passed, 1);
    passed('writable-verified-candidate', run.details.digest);
  }
  const review = await dispatch(target, 'reviewer', 1, 4);
  const local = JSON.parse(dsq(project, ['status', 'login', '--json']));
  assert.equal(local.delivery.reports.find(row => row.assignmentId === review.id)?.status, 'verified');
  assert.equal(local.delivery.ready, true, JSON.stringify(local.delivery.issues));
  assert.equal(local.approvals.gate3, false);
  const expected = ['α Advisor · login @ api', 'β Builder 1 · login @ api', 'β Builder 2 · login @ api', 'γ Reviewer 1 · login @ api'];
  assert.deepEqual(agentRows(target.workspace).map(row => row.display_agent).sort(), [...expected].sort());
  if (gui) assert.deepEqual(guiRows(target.space).map(row => row.label).sort(), [...expected].sort());
  passed('exact-role-labels', expected);
  const again = JSON.parse(dsq(project, ['dispatch', '--session', 'login', '--role', 'builder', '--slot', '1']));
  assert.equal(again.id, b1.id);
  assert.equal(runtime(project).providers['builder/1'].address, b1.provider.address);
  passed('retry-reuses-instance', b1.provider.address);
  const before = JSON.parse(execute('hc', ['get', '--json', b1.provider.address]));
  const stored = Object.values(runtime(project).views).filter(view => view.role === 'builder' && [1, 2].includes(view.slot));
  for (const view of stored) {
    if (view.frontend.kind === 'tui') {
      tui(['pane', 'close', view.view.pane]);
      let response;
      try { tui(['pane', 'get', view.view.pane]); }
      catch (error) { response = { status: error.status, stdout: error.stdout?.toString(), stderr: error.stderr?.toString() }; }
      assert.ok(response, 'The real TUI rejects the deleted pane lookup');
      save(`missing-${view.slot}.json`, response);
      assert.equal(await productionHc.getView(view.view, env), false, 'Real pane_not_found means an absent view');
    }
    else appDo('pane.close', { pane: view.view.pane });
  }
  const after = JSON.parse(execute('hc', ['get', '--json', b1.provider.address]));
  assert.equal(after.state, 'live');
  assert.equal(after.pid, before.pid);
  assert.deepEqual([after.cols, after.rows], [before.cols, before.rows]);
  await dispatch(target, 'builder', 1, 3);
  assert.ok(!agentRows(target.workspace).some(row => row.display_agent.includes('Builder 2')));
  if (gui) assert.ok(!guiRows(target.space).some(row => row.label.includes('Builder 2')));
  passed('only-dispatched-slot-reopens', { reopened: 'builder/1', remainsClosed: 'builder/2' });
  await dispatch(target, 'builder', 2, 4);
  assert.equal(runtime(project).providers['builder/1'].address, b1.provider.address);
  const observed = JSON.parse(execute('hc', ['get', '--json', b1.provider.address]));
  assert.deepEqual([observed.cols, observed.rows], [before.cols, before.rows]);
  passed('close-and-reopen-views', { address: after.address, pid: after.pid, size: [after.cols, after.rows] });
  crossCoreTouched = true;
  assert.throws(() => dsq(project, ['status', 'login'], { HC_SESSION: `${name}-other`, HC_SOCKET: path.join(scratch, 'other.sock') }), /core identity|runtime workspace/i);
  assert.equal(JSON.parse(execute('hc', ['get', '--json', b1.provider.address])).pid, before.pid);
  passed('cross-core-rejected', b1.provider.address);
  const second = await startTui(secondProject);
  await attachGui(second);
  await waitUntil(() => agentRows(target.workspace).every(row => row.display_agent.endsWith('@ a/api'))
    && agentRows(second.workspace).every(row => row.display_agent.endsWith('@ b/api')), 'Existing and new TUI label disambiguation');
  if (gui) await waitUntil(() => guiRows(target.space).every(row => row.label.endsWith('@ a/api'))
    && guiRows(second.space).every(row => row.label.endsWith('@ b/api')), 'Existing and new GUI label disambiguation');
  save('names.json', { first: agentRows(target.workspace), second: agentRows(second.workspace),
    guiFirst: gui ? guiRows(target.space) : [], guiSecond: gui ? guiRows(second.space) : [] });
  passed('same-project-name-disambiguation', ['a/api', 'b/api']);
  tui(['workspace', 'close', second.workspace]);
  if (gui) await switchFrontends(second);
  dsq(secondProject, ['stop', 'login']);
  await waitUntil(() => agentRows(target.workspace).every(row => row.display_agent.endsWith('@ api')), 'Lifecycle TUI short-name restoration');
  if (gui) await waitUntil(() => guiRows(target.space).every(row => row.label.endsWith('@ api')), 'Lifecycle GUI short-name restoration');
  save('lifecycle-name-restoration.json', { tui: agentRows(target.workspace), gui: gui ? guiRows(target.space) : [] });
  passed('lifecycle-short-name-restoration', 'Closing native views then stopping workers refreshes names without stopping either Advisor');
  if (gui) {
    const output = execute('herdr-app', ['shot', path.join(evidence, 'gui.png')]);
    save('gui-shot.json', { path: output.trim() });
    for (const view of Object.values(runtime(project).views).filter(view => view.frontend.kind === 'gui')) {
      appDo('agent.focus', { terminal: view.view.terminal });
      const status = app(['status']);
      assert.equal(status.focused_pane, view.view.pane);
      const text = execute('hc', ['read', '--lines', '100', view.view.terminal]);
      assert.ok(text.includes('READY ' + view.role + '/' + view.slot));
    }
    passed('GUI-actual-focus-and-output', 4);
  }
  const original = runtime(project);
  const client = new productionHc.HcClient(env);
  const updater = await client.runRole({ name: 'check-update', cwd: project, labels: {}, env,
    argv: [process.execPath, '--import', localRelease, cli, 'update'] });
  await waitUntil(async () => (await client.getTerminal(updater.address)).state === 'finished', 'Live update');
  assert.equal((await client.getTerminal(updater.address)).exit_code, 0, await client.readOutput(updater.address));
  assert.equal(execute(process.execPath, [cli, '--version']).trim(), B);
  const upgraded = runtime(project);
  assert.equal(upgraded.execution.version, A);
  for (const key of ['execution', 'writer', 'providers', 'assignments']) assert.deepEqual(upgraded[key], original[key]);
  assert.equal(agentRows(target.workspace).length, 4);
  if (gui) assert.equal(guiRows(target.space).length, 4);
  passed('upgrade-preserves-views-and-providers', { running: A, installed: B });
  const oldWriter = runtime(project).writer;
  assert.ok(oldWriter && !oldWriter.revoked, 'The initial TUI writer is active');
  const advisor = runtime(project).providers['advisor/1'];
  const advisorBefore = JSON.parse(execute('hc', ['get', '--json', advisor.address]));
  let writePane;
  if (gui) {
    dsq(project, ['attach', 'login', '--write'], { HC_TERMINAL_ID: target.launcher });
  } else {
    writePane = await attachTui(target, true);
  }
  await waitUntil(() => {
    const { writer, views } = runtime(project);
    const binding = writer && views[writer.id];
    // A takeover can claim the previous binding before publishing the new pane.
    return writer && !writer.pending && !writer.revoked && writer.pid !== oldWriter.pid
      && binding?.view && !binding.closed && binding.target.observe === false
      && (gui ? binding.frontend.kind === 'gui' : binding.view.pane === writePane);
  }, 'Explicit write transfer');
  const newState = runtime(project);
  const writerView = newState.views[newState.writer.id];
  assert.equal(writerView.frontend.kind, gui ? 'gui' : 'tui');
  assert.equal(newState.providers['advisor/1'].address, advisor.address);
  assert.equal(JSON.parse(execute('hc', ['get', '--json', advisor.address])).pid, advisorBefore.pid);
  const former = tui(['pane', 'get', target.pane]).result.pane;
  assert.equal(former.pane_id, target.pane, 'The original borrowed pane survives takeover');
  async function probeWriter(terminal = writerView.view.terminal) {
    const probe = randomUUID();
    const input = JSON.stringify({ writer_probe: probe });
    if (gui) execute('hc', ['send', terminal, input]);
    else {
      tui(['pane', 'send-text', writePane, input]);
      tui(['pane', 'send-keys', writePane, 'enter']);
    }
    await waitUntil(() => execute('hc', ['read', '--lines', '100', advisor.address]).includes(`WRITER_MARK ${probe}`), 'Input reaches the original Advisor');
    return probe;
  }
  const otherAdvisor = runtime(secondProject).providers['advisor/1'];
  const otherBefore = JSON.parse(execute('hc', ['get', '--json', otherAdvisor.address]));
  const b2Before = JSON.parse(execute('hc', ['get', '--json', runtime(project).providers['builder/2'].address]));
  if (process.platform !== 'win32') {
    // Observe the real writable frontend without sending any approval input.
    const screen = () => gui ? execute('hc', ['read', writerView.view.terminal])
      : execute('herdr', ['--session', name, 'pane', 'read', writePane, '--source', 'visible', '--raw']);
    await waitUntil(() => screen().includes('Continue to Advisor'), 'Recovery panel before attaching');
    await new Promise(resolve => setTimeout(resolve, gui ? 350 : 12000));
    assert.deepEqual(runtime(project).writer, newState.writer);
    const panel = screen();
    for (const label of ['Persisted (offline)', 'Live (Core)', 'View details']) assert.ok(panel.includes(label), panel);
    assert.doesNotMatch(panel, /Approve and continue/);
    if (gui) execute('hc', ['keys', writerView.view.terminal, 'enter']);
    else tui(['pane', 'send-keys', writePane, 'enter']);
    await waitUntil(() => screen().includes('READY advisor/1'), 'Attached Advisor before approval');
    passed('writer-continuity-panel', { frontend: writerView.frontend.kind });
    for (const role of ['reviewer', 'builder']) {
      dsq(project, ['worker', 'stop', '--session', 'login', '--role', role, '--slot', '1']);
      const state = runtime(project);
      assert.equal(state.providers[role + '/1'], undefined);
      assert.deepEqual(state.writer, newState.writer);
      assert.deepEqual(state.views[state.writer.id].view, writerView.view);
      const live = dsq(project, ['status', 'login']);
      assert.match(live, /Advisor input: writable/);
      if (gui) {
        assert.ok(live.includes('GUI ' + writerView.view.terminal), live);
        assert.equal(guiRows(target.space).filter(t => t.label.startsWith('α Advisor')).length, 1);
      }
      passed('writer-after-stop-' + role, { probe: await probeWriter(), terminal: writerView.view.terminal });
    }
    if (process.platform === 'darwin') {
      const request = verifyView(project);
      assert.equal(runtime(project).writer.pid, newState.writer.pid);
      passed('verification-after-worker-stops', { request });
    }
    if (gui) appDo('agent.focus', { terminal: writerView.view.terminal });
    const { delivery } = JSON.parse(dsq(project, ['status', 'login', '--json']));
    assert.ok(delivery.ready && delivery.deliveryMarker);
    writeFileSync(path.join(sessionDir(project), '03-review.md'),
      'The original writer can still show a decision after worker stops. This replay uses scripted roles.\n' + delivery.deliveryMarker + '\n');
    const request = spawn(process.execPath, [cli, 'request-approval', '--session', 'login', '--dir', project,
      '--gate', '3', '--wait', '--timeout', '5', '--json'], {
      env: { ...env, DELTASQUAD_ROLE: 'advisor' }, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let response = '', error = '';
    request.stdout.on('data', bytes => { response += bytes; });
    request.stderr.on('data', bytes => { error += bytes; });
    const closed = once(request, 'close');
    await waitUntil(() => request.exitCode !== null || screen().includes('Approve and continue'), 'Approval panel');
    const visible = request.exitCode === null;
    if (visible) {
      assert.match(screen(), /original writer/);
      assert.doesNotMatch(screen(), /dsq-delivery/);
    }
    if (gui && visible) execute('herdr-app', ['shot', path.join(evidence, 'after-stops.png')]);
    const [code] = await closed;
    assert.equal(code, 1, error);
    const decision = JSON.parse(response);
    assert.equal(decision.status, 'timeout');
    assert.equal(decision.approved, false);
    assert.ok(visible, 'The writable Advisor view must display the approval panel');
    await waitUntil(() => screen().includes('READY advisor/1'), 'Original Advisor restored after timeout');
    const current = JSON.parse(dsq(project, ['status', 'login', '--json'])).approvals;
    assert.equal(current.pending.id, decision.id);
    assert.equal(current.gate3, false);
    assert.equal(runtime(project).writer.pid, newState.writer.pid);
    passed('writable-approval-timeout', { frontend: writerView.frontend.kind, request: decision.id });
  }
  const probe = await probeWriter();
  save('writer-transfer.json', { oldWriter, writer: newState.writer, viewer: writerView.view,
    provider: newState.providers['advisor/1'], originalPane: former, probe });
  passed('real-write-transfer', { from: 'tui', to: gui ? 'gui' : 'tui', provider: advisor.address, probe });
  if (gui) {
    const originalSpace = target.space;
    const tab = writerView.view;
    execute('hc', ['keys', tab.terminal, 'ctrl+\\']);
    await waitUntil(() => !runtime(project).writer, 'Detached GUI releases input');
    const tabs = () => app(['ls']).spaces.find(space => space.id === originalSpace).tabs;
    await waitUntil(() => tabs().some(t => t.id === tab.tab && t.name === 'Detached · ' + tab.terminal),
      'Only the original viewer retires its tab label');
    assert.match(dsq(project, ['status', 'login']), /Advisor input: disconnected/);
    if (process.platform === 'darwin') {
      const file = path.join(sessionDir(project), 'control/preflight.json');
      const previous = readFileSync(file, 'utf8');
      assert.throws(() => verifyView(project), error =>
        error.status === 1 && JSON.parse(error.stdout.toString()).status === 'undelivered');
      assert.equal(readFileSync(file, 'utf8'), previous, 'No stale request queued for the next writer');
      passed('disconnected-verification-not-queued', tab.terminal);
    }
    dsq(project, ['attach', 'login'], { HC_TERMINAL_ID: target.launcher });
    await waitUntil(() => {
      const { views, writer } = runtime(project);
      const current = writer && views[writer.id]?.view;
      return current?.context.kind === 'gui' && !writer.pending && current.terminal !== tab.terminal;
    }, 'Same GUI space reconnects the original Advisor');
    const again = runtime(project);
    const connected = again.views[again.writer.id].view.terminal;
    assert.equal(again.providers['advisor/1'].instance, advisor.instance);
    // Claiming input precedes the first GUI status report. Observe both
    // independently, then verify that no second Advisor remains.
    await waitUntil(() => guiRows(originalSpace).some(row => row.terminal === connected && row.label.startsWith('α Advisor')),
      'Reconnected Advisor visible in GUI Agents');
    assert.equal(tabs().filter(t => t.name?.startsWith('α Advisor')).length, 1);
    assert.equal(guiRows(originalSpace).filter(t => t.label.startsWith('α Advisor')).length, 1);
    const screen = () => execute('hc', ['read', connected]);
    await waitUntil(() => screen().includes('Continue to Advisor'), 'Reconnected Advisor recovery panel');
    await new Promise(resolve => setTimeout(resolve, 350));
    execute('hc', ['keys', connected, 'enter']);
    await waitUntil(() => screen().includes('READY advisor/1'), 'Reconnected Advisor ready');
    const reply = await probeWriter(connected);
    if (process.platform === 'darwin') verifyView(project);
    assert.equal(runtime(project).writer.pid, again.writer.pid);
    passed('GUI-detach-and-reattach', { from: tab.terminal, to: connected, pid: advisorBefore.pid, reply });
    appDo('space.close', { id: originalSpace, confirmed: true });
    await waitUntil(() => {
      const writer = runtime(project).writer;
      if (!writer) return true;
      try { process.kill(writer.pid, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; }
    }, 'Vanished GUI writer exits');
    const survivors = runtime(project).providers;
    await attachGui(target, Object.keys(survivors).length);
    assert.notEqual(target.space, originalSpace);
    const state = runtime(project);
    assert.equal(state.frontends.find(item => item.kind === 'gui').container, target.space);
    assert.deepEqual(state.providers, survivors);
    assert.deepEqual(state.execution, original.execution);
    assert.equal(state.views[state.writer.id].frontend.container, target.space);
    passed('recover-vanished-GUI-space', { from: originalSpace, to: target.space });
  }
  if (!gui && process.platform !== 'win32') {
    // Reopen the closed binding normally so the parent waits for a managed
    // pane's readiness while the new writer is reading the recovery panel.
    tui(['pane', 'close', writePane]);
    await waitUntil(() => {
      const writer = runtime(project).writer;
      if (!writer) return true;
      try { process.kill(writer.pid, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; }
    }, 'Closed caller releases the writer');
    await attachTui(target, false);
    await waitUntil(() => {
      const { writer, views } = runtime(project);
      const binding = writer && views[writer.id];
      return writer && !writer.pending && !writer.revoked && binding?.view?.managed
        && !binding.closed && binding.role === 'advisor' && !binding.target.observe;
    }, 'Managed TUI writer ready before panel dismissal');
    const reopened = runtime(project);
    const pane = reopened.views[reopened.writer.id].view.pane;
    const screen = () => execute('herdr', ['--session', name, 'pane', 'read', pane, '--source', 'visible', '--raw']);
    await waitUntil(() => screen().includes('Continue to Advisor'), 'Managed recovery panel');
    await new Promise(resolve => setTimeout(resolve, 12000));
    assert.match(screen(), /Continue to Advisor/);
    assert.deepEqual(runtime(project).writer, reopened.writer);
    tui(['pane', 'send-keys', pane, 'enter']);
    await waitUntil(() => screen().includes('READY advisor/1'), 'Managed view attaches after a long read');
    assert.deepEqual(runtime(project).writer, reopened.writer);
    assert.equal(JSON.parse(execute('hc', ['get', '--json', advisor.address])).pid, advisorBefore.pid);
    passed('managed-writer-long-continuity-panel', { pane, pid: advisorBefore.pid });
  }
  if (process.platform === 'win32') dsq(project, ['worker', 'stop', '--session', 'login', '--role', 'builder', '--slot', '1']);
  assert.equal(runtime(project).providers['builder/1'], undefined);
  assert.equal(JSON.parse(execute('hc', ['get', '--json', b2Before.address])).pid, b2Before.pid);
  assert.equal(JSON.parse(execute('hc', ['get', '--json', otherAdvisor.address])).pid, otherBefore.pid);
  assert.equal(JSON.parse(execute('hc', ['get', '--json', advisor.address])).pid, advisorBefore.pid);
  passed('scoped-stop-preserves-other-roles-and-project', { removed: b1.provider.address, preserved: [b2Before.address, advisor.address, otherAdvisor.address] });
} catch (error) {
  for (const target of launched) {
    try {
      save(`failure-${hash(target.directory).slice(0, 6)}-runtime.json`, runtime(target.directory));
      cpSync(path.join(sessionDir(target.directory), 'events.jsonl'), path.join(evidence, `failure-${hash(target.directory).slice(0, 6)}-events.jsonl`));
    } catch { /* A failure before session creation has no session state to capture. */ }
  }
  results.push({ test: 'herdr-e2e', status: 'fail', error: String(error), stderr: error.stderr?.toString() });
  process.exitCode = 1;
} finally {
  const cleanup = [];
  for (const target of launched) {
    try { dsq(target.directory, ['stop', 'login', '--include-advisor']); cleanup.push({ directory: target.directory, stopped: true }); }
    catch (error) { cleanup.push({ directory: target.directory, error: String(error) }); process.exitCode = 1; }
  }
  // A failed interaction can leave a collector polling. Drain it before
  // stopping Core so another status read cannot restart the private server.
  await inputDispatch;
  if (guiProcess) {
    try { appDo('app.quit', {}); } catch { guiProcess.kill('SIGTERM'); }
    try { await waitUntil(() => guiProcess.exitCode !== null || guiProcess.signalCode, 'Private GUI exit'); }
    catch (error) { cleanup.push({ gui: String(error) }); process.exitCode = 1; }
  }
  if (tuiTouched) { try { tui(['server', 'stop']); } catch (error) { cleanup.push({ tui: String(error) }); process.exitCode = 1; } }
  if (coreTouched) { try { execute('hc', ['server', 'stop']); } catch (error) { cleanup.push({ core: String(error) }); process.exitCode = 1; } }
  if (crossCoreTouched) { try { execute('hc', ['server', 'stop'], { HC_SESSION: `${name}-other`, HC_SOCKET: path.join(scratch, 'other.sock') }); } catch (error) { cleanup.push({ crossCore: String(error) }); process.exitCode = 1; } }
  if (cleanup.some(item => item.error || item.gui || item.tui || item.core || item.crossCore)) {
    results.push({ test: 'owned-resource-cleanup', status: 'fail', detail: cleanup });
  }
  save('summary.json', { gui, packageVersion: JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8')).version,
    cliSha256: hash(readFileSync(path.join(repository, 'dist/cli.js'))), results, cleanup,
    pass: results.filter(result => result.status === 'pass').length, fail: results.filter(result => result.status === 'fail').length, skip: 0 });
  console.log(JSON.stringify({ pass: results.filter(result => result.status === 'pass').length,
    fail: results.filter(result => result.status === 'fail').length, skip: 0, evidence }, null, 2));
  if (!process.exitCode && !evidence.startsWith(scratch + path.sep)) rmSync(scratch, { recursive: true, force: true });
  if (parserRoot) rmSync(parserRoot, { recursive: true, force: true });
}
