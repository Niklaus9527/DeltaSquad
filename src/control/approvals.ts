import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, atomicWriteText } from '../shared/files.js';
import { canonicalWorkspace } from '../config.js';
import { roleIds, workerRoleIds, type RoleConfig, type RoleId, type WorkerRole } from '../core/ports/agent.js';
import { scopedFiles, worktreeRoot } from '../scope.js';
import { modelFingerprint, sha256 as hash } from '../shared/hash.js';
import { escapeTerminalText, isAdapterId, isSingleLineText as text, isUuid } from '../shared/validation.js';
import { repairLimit } from './decisions.js';

export type Context = { dir: string; workspace: string; sessionId: string; roles: Record<RoleId, RoleConfig> };
export type Gate = 1 | 2 | 3 | 'lightweight';
export type Delivery = { ready: boolean; digest: string; summary: string };
const testArgs = ['--test', '--test-reporter=tap'] as const;
export const nodeTest = {
  action: 'node-test', args: testArgs, command: ['node', ...testArgs].join(' '),
  scope: 'Isolated read-only copy · temporary writes only · no network, sockets or installed dependencies',
} as const;
export const localCheckScope = 'Trusted local code • runs as your account without a sandbox. Scripts can access files, credentials and the network.';
export interface CheckSpec {
  id: string; command: string; optional?: boolean; counts?: boolean;
  action?: typeof nodeTest.action | 'local'; argv?: string[];
  source?: 'self' | 'independent' | 'ci' | 'human';
}
export interface Plan {
  execution?: 'serial';
  localApproval?: 'gate' | 'candidate';
  workspace: string;
  files: string[];
  roles: Record<WorkerRole, RoleConfig & { provider?: string }>;
  checks: CheckSpec[];
  review: { required: boolean; differentProvider?: boolean };
}

const req = '01-requirements.md';
const design = '02-design.md';
const review = '03-review.md';
export const sessionDocumentTemplates = Object.freeze({
  [req]: '# Requirements · Gate 1\n\nPending human approval.\n',
  [design]: '# Design & Mandatory Test Matrix · Gate 2\n\nPending human approval.\n',
  '03-review.md': '# Independent Review · Gate 3\n\nPending human approval.\n',
});

export function planTemplate(ctx: Context): Plan {
  const role = ({ cli, model }: RoleConfig) => ({ cli, model });
  return { workspace: ctx.workspace, files: [], roles: { builder: role(ctx.roles.builder), reviewer: role(ctx.roles.reviewer) },
    checks: [], review: { required: true } };
}

function fields(value: unknown, allowed: readonly string[], name: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) {
    throw new Error(`Invalid plan.json ${name}. Expected fields: ${allowed.join(', ')}`);
  }
}

// Commands are descriptive evidence requirements. Nothing in this module executes them.
function validatedPlan(raw: string) {
  const plan: unknown = JSON.parse(raw);
  fields(plan, ['workspace', 'files', 'roles', 'checks', 'review', 'execution', 'localApproval'], 'root');
  if (plan.execution !== undefined && plan.execution !== 'serial') throw new Error('Unknown execution mode');
  const workspace = plan.workspace;
  if (!text(workspace) || !path.isAbsolute(workspace) || canonicalWorkspace(workspace) !== workspace
    || !statSync(workspace).isDirectory()) throw new Error('plan.json workspace must be an absolute canonical directory');
  const tree = worktreeRoot(workspace);
  if (tree && tree !== workspace) {
    throw new Error('plan.json workspace must be the Git worktree root: ' + tree + '. List files relative to it and use dispatch --cwd.');
  }
  if (!Array.isArray(plan.files) || !plan.files.length || !plan.files.every(file => text(file) && !/[?*]/.test(file))) {
    throw new Error('plan.json files must list exact workspace-relative files');
  }
  const scope = scopedFiles(workspace, plan.files);
  fields(plan.roles, workerRoleIds, 'roles');
  for (const name of workerRoleIds) {
    const role = plan.roles[name];
    fields(role, ['cli', 'model', 'provider'], name);
    if (!isAdapterId(role.cli) || !text(role.model, true)
      || (role.provider !== undefined && !text(role.provider))) throw new Error(`Invalid plan.json ${name} role`);
  }
  fields(plan.review, ['required', 'differentProvider'], 'review');
  if (typeof plan.review.required !== 'boolean' || (plan.review.differentProvider !== undefined &&
    typeof plan.review.differentProvider !== 'boolean')) throw new Error('Invalid plan.json review requirements');
  if (plan.review.differentProvider) {
    const { builder, reviewer } = plan.roles as Plan['roles'];
    const providers = [builder, reviewer].map(role => role.provider?.trim().toLowerCase());
    if (!plan.review.required || providers.some(p => !p || p === 'unknown') || providers[0] === providers[1]) {
      throw new Error('Independent review requires distinct declared model providers');
    }
  }

  if (!Array.isArray(plan.checks)) throw new Error('Expected plan.json checks array');
  const ids = new Set<string>();
  let managed: CheckSpec['action'];
  for (const check of plan.checks) {
    fields(check, ['id', 'command', 'optional', 'counts', 'action', 'argv', 'source'], 'check');
    if (check.source !== undefined && (check.action !== undefined ||
      !['self', 'independent', 'ci', 'human'].some(value => value === check.source))) {
      throw new Error('Only reports may declare a source: self, independent, ci or human');
    }
    if (!text(check.id) || ids.has(check.id) || !text(check.command)
      || (check.counts !== undefined && typeof check.counts !== 'boolean')
      || (check.optional !== undefined && typeof check.optional !== 'boolean')) {
      throw new Error('Invalid plan.json check: provide unique IDs, commands and boolean flags');
    }
    if (check.action === 'local') {
      const args = check.argv;
      if (managed === nodeTest.action || check.optional || typeof check.counts !== 'boolean'
        || !Array.isArray(args) || !args.length || !args.every(arg => text(arg))
        || !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/.test(args[0]) || args.join(' ') !== check.command) {
        throw new Error('Local checks need a tool name, literal argv matching command and explicit counts. Use one execution mode per plan.');
      }
      managed = 'local';
    } else if (check.argv !== undefined) {
      throw new Error('Only trusted local checks may specify argv');
    } else if (check.action !== undefined) {
      if (managed || check.action !== nodeTest.action || check.command !== nodeTest.command || check.optional || check.counts === false) {
        throw new Error(`Use at most one required ${nodeTest.action} action with command "${nodeTest.command}" and test counts`);
      }
      managed = nodeTest.action;
    }
    ids.add(check.id);
  }
  if (!plan.checks.some(check => !check.optional)) throw new Error('plan.json needs at least one mandatory check');
  if (plan.localApproval !== undefined && !(plan.localApproval === 'candidate' && managed === 'local')
    && (plan.localApproval !== 'gate' || managed !== 'local' || !plan.review.required)) {
    throw new Error('Gate authorization requires a trusted local batch and independent review');
  }
  if (plan.execution && (!plan.review.required || plan.checks.some(check => !check.action))) {
    throw new Error('Serial execution requires independent review and only managed checks');
  }
  return { plan: plan as unknown as Plan, scope };
}

export function parsePlan(raw: string): Plan {
  return validatedPlan(raw).plan;
}

export function planBatch(plan: Plan) {
  return plan.review.required && plan.localApproval !== 'candidate' && plan.checks.some(c => c.action === 'local');
}

// Flag common runners at command boundaries only. Quoted search patterns and
// prose are evidence descriptions, never arguments or execution permissions.
const buildRunner = /^(?:mvnw?|gradlew?|npm|npx|pnpm|yarn|cargo|dotnet|make|cmake|pytest|jest|vitest|tsc|javac)(?:\.(?:cmd|exe|bat))?$/i;
const testRunner = /^(?:node(?:\.exe)?\s+--test|go\s+(?:build|test|install)|python[0-9.]*\s+-m\s+unittest)\b/i;
function runsBuild(command: string) {
  let start = true;
  for (const match of command.matchAll(/[;&|]|(?:[^\s;"'&|]|"[^"]*"|'[^']*')+/g)) {
    const word = match[0];
    if (/^[;&|]$/.test(word)) { start = true; continue; }
    if (!start || /^(?:\w+=|(?:env|command|exec)$)/.test(word)) continue;
    const name = word.replace(/["']/g, '').split(/[/\\]/).at(-1)!;
    if (buildRunner.test(name) || testRunner.test(name + command.slice(match.index + word.length))) return true;
    start = false;
  }
  return false;
}

// Apply only when proposing a new plan. Reopening an older decision must not
// reinterpret its reports, invalidate its evidence or authorize any execution.
export function checkReportAccess(plan: Plan) {
  const unresolved = plan.checks.filter(check => {
    if (check.action || check.optional) return false;
    if (!check.source) return true;
    return check.source === 'self' && (check.counts || runsBuild(check.command));
  });
  if (unresolved.length) throw new Error('Resolve verification access before Gate 2 for ' +
    unresolved.map(c => c.id).join(', ') + '. Use action "local" with literal argv and counts for builds, tests or writes, ' +
    'then preflight. For reports declare source "self" only for available read-only checks, or an already authorized ' +
    '"independent", "ci" or "human" source. Never ask for per-command approval.');
}

type Reference = { id: string; gate: Gate; digest: string };
type Pending = Reference & { until?: number; start?: string };
type Decision = Reference & { approvedAt: string };
interface Ledger {
  version: 1;
  workspace: string;
  sessionId: string;
  pending?: Pending;
  returned?: Reference & { unavailable?: true };
  history: Decision[];
  gate1?: string;
  gate2?: string;
  gate3?: string;
  assignmentId?: string;
}
interface Snapshot {
  id: string;
  gate: Gate;
  workspace: string;
  sessionId: string;
  requestedAt: string;
  parent?: string;
  repairLimit?: number;
  automaticLocal?: true;
  start?: string;
  inputs: Record<string, string>;
  changes: string[];
}
interface View extends Reference {
  automaticLocal?: true;
  serialStart?: true;
  approved: boolean;
  summary: string;
  approvedAt?: string;
}
const manifest = 'plan.json';
const defaults = 'Session role defaults';
function roleDefaults(ctx: Context) {
  return JSON.stringify(roleIds.map(name => {
    const { cli, model } = ctx.roles[name];
    return { name, cli, model };
  }));
}
const control = (ctx: Context, file: string) => path.join(realpathSync(ctx.dir), 'control', file);
const indexPath = (ctx: Context) => control(ctx, 'approvals.json');
export const hasApprovalRecord = (ctx: Context) => !!lstatSync(indexPath(ctx), { throwIfNoEntry: false });

function read(file: string, singleLink = false): string {
  const entry = lstatSync(file);
  if (!entry.isFile() || realpathSync(file) !== file || (singleLink && entry.nlink !== 1)) {
    throw new Error('Invalid approval file: ' + file);
  }
  // Recheck the opened object. A draft can be replaced during a status read.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || (singleLink && opened.nlink !== 1)) {
      throw new Error('Approval file changed: ' + file);
    }
    bytes = readFileSync(fd);
    if (fstatSync(fd).ctimeMs !== opened.ctimeMs) throw new Error('Approval file changed: ' + file);
  } finally { closeSync(fd); }
  const value = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(value)) || !value.trim()) throw new Error(`Missing UTF-8 content: ${file}`);
  return value;
}
export function draftPlan(ctx: Context, ref?: Reference) {
  if (ref) return parsePlan(snapshot(ctx, ref).inputs[manifest]);
  return parsePlan(read(path.join(realpathSync(ctx.dir), manifest)));
}

function ledger(ctx: Context): Ledger {
  const file = indexPath(ctx);
  const parent = lstatSync(path.dirname(file), { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw new Error('Invalid approval directory');
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    return { version: 1, workspace: ctx.workspace, sessionId: ctx.sessionId, history: [] };
  }
  const state: Ledger = JSON.parse(read(file));
  if (state.version !== 1 || state.workspace !== ctx.workspace || state.sessionId !== ctx.sessionId || !Array.isArray(state.history)) {
    throw new Error('Invalid approval ledger or session mismatch');
  }
  return state;
}
function snapshot(ctx: Context, ref: Reference, load = read): Snapshot {
  if (!isUuid(ref.id)) throw new Error('Invalid approval request ID');
  const value = load(control(ctx, `request-${ref.id}.json`));
  const saved: Snapshot = JSON.parse(value);
  if (ref.digest !== hash(value) || saved.id !== ref.id || saved.gate !== ref.gate
    || saved.workspace !== ctx.workspace || saved.sessionId !== ctx.sessionId) {
    throw new Error('Approval snapshot changed or belongs to another session');
  }
  if (saved.repairLimit !== undefined && (saved.repairLimit !== repairLimit || (saved.gate !== 2 && saved.gate !== 'lightweight'))) {
    throw new Error('Unsupported repair authorization. Use a compatible version or a new session.');
  }
  return saved;
}

function historicalPlanFiles(ctx: Context, workspace: string, ref: Decision): string[] {
  if (!ref.approvedAt || (ref.gate !== 2 && ref.gate !== 'lightweight')) return [];
  const saved = snapshot(ctx, ref);
  const plan: Plan = JSON.parse(saved.inputs[manifest]);
  return plan.workspace === workspace ? plan.files : [];
}

// The baseline observed the plan then in force, even if preparation failed.
// Other approvals need independent evidence of a dispatch or candidate.
export function observedPlanFiles(ctx: Context, workspace: string, capturedAt: string, ids: Iterable<string>): string[] {
  const { history } = ledger(ctx);
  const at = Date.parse(capturedAt);
  // Gate 1 withdraws the prior plan. Gate 3 leaves it in force.
  const initial = [...history].reverse().find(row => row.gate !== 3 && Date.parse(row.approvedAt) <= at);
  const selected = new Set(ids);
  if (initial) selected.add(initial.id);
  const files = new Set<string>();
  for (const ref of history) {
    if (!selected.has(ref.id)) continue;
    for (const file of historicalPlanFiles(ctx, workspace, ref)) files.add(file);
  }
  return [...files];
}

function active(ctx: Context, state: Ledger, gate: 1 | 2 | 3, load = read): Snapshot {
  const id = state[`gate${gate}`];
  const ref = state.history.find(item => item.id === id);
  if (!id || !ref || !ref.approvedAt || (ref.gate !== gate && !(gate === 2 && ref.gate === 'lightweight'))) {
    const old = !state.history.length && lstatSync(path.join(ctx.dir, 'approval.json'), { throwIfNoEntry: false });
    throw new Error(`Human Gate ${gate} approval is missing${old ? '. Legacy approval is unverified. Request fresh approval' : ''}`);
  }
  const saved = snapshot(ctx, ref, load);
  if (gate === 2 && saved.gate !== 'lightweight' && (!state.gate1 || saved.parent !== state.gate1)) {
    throw new Error('Gate 2 approval refers to stale requirements');
  }
  if (gate === 3 && (!state.gate2 || saved.parent !== state.gate2)) throw new Error('Gate 3 approval refers to a stale plan');
  return saved;
}

function drafts(ctx: Context, gate: Gate, load = read): Record<string, string> {
  const dir = realpathSync(ctx.dir);
  const documents: Record<string, string> = { [req]: load(path.join(dir, req)) };
  if (gate !== 1) {
    documents[design] = load(path.join(dir, design));
    documents[manifest] = load(path.join(dir, manifest));
    documents[defaults] = roleDefaults(ctx);
  }
  return documents;
}

function verify(saved: Snapshot, inputs: Record<string, string>): void {
  const changes = Object.keys(inputs).filter(name => inputs[name] !== saved.inputs[name]);
  if (changes.length) throw new Error(`Human ${saved.gate === 'lightweight' ? saved.gate : 'Gate ' + saved.gate} approval is stale. Changed: ${changes.join(', ')}`);
}

function currentPlan(ctx: Context, state: Ledger, assignmentId?: string, requirements?: Snapshot, load = read) {
  if (!state.gate2 && !state.gate1) active(ctx, state, 1, load);
  const saved = active(ctx, state, 2, load);
  const lightweight = saved.gate === 'lightweight';
  const inputs = drafts(ctx, 2, load);
  if (!lightweight) verify(requirements ?? active(ctx, state, 1, load), { [req]: inputs[req] });
  verify(saved, inputs);
  if (lightweight && assignmentId && state.assignmentId && state.assignmentId !== assignmentId) {
    throw new Error('Lightweight approval already used for another assignment');
  }
  return { id: saved.id, ...validatedPlan(saved.inputs[manifest]), lightweight, assignmentId: state.assignmentId,
    automaticLocal: saved.automaticLocal,
    repairs: saved.repairLimit === repairLimit ? true as const : undefined, accepted: state.gate3 ? true as const : undefined,
    requirements: saved.inputs[req], design: saved.inputs[design] };
}

export function approvedPlan(ctx: Context, assignmentId?: string) {
  return currentPlan(ctx, ledger(ctx), assignmentId);
}

// A worker can finish after the plan has changed. Read its original decision,
// never the current drafts or a later approval for the same workspace.
export function approvedDocuments(ctx: Context, approvalId: string) {
  const ref = ledger(ctx).history.find(row => row.id === approvalId);
  if (!ref?.approvedAt || (ref.gate !== 2 && ref.gate !== 'lightweight')) throw new Error('Missing plan approval');
  const { inputs } = snapshot(ctx, ref);
  return { requirements: inputs[req], design: inputs[design] };
}

// Call inside the dispatch lock, after checking the files and immediately before sealing the intent.
export function bindLightweight(ctx: Context, id: string, assignmentId: string): void {
  const state = ledger(ctx);
  const plan = currentPlan(ctx, state, assignmentId);
  if (!plan.lightweight || plan.id !== id || !isUuid(assignmentId)) throw new Error('Invalid lightweight approval or assignment');
  if (!state.assignmentId) atomicWriteJson(indexPath(ctx), { ...state, assignmentId });
}

// Normalize only for placeholder detection. Snapshots and verify() use the original text.
function normalizeDraft(value: string) {
  return value.replaceAll('\r\n', '\n').trim();
}
function isDefaultPlaceholder(name: keyof typeof sessionDocumentTemplates, value: string) {
  return normalizeDraft(value) === normalizeDraft(sessionDocumentTemplates[name]);
}

export const deliveryMarker = (digest: string) => '<!-- dsq-delivery: ' + digest + ' -->';

function deliveryDraft(ctx: Context, digest: string) {
  const fix = 'Edit 03-review.md and put the current deliveryMarker from status --json alone on the last nonblank line.';
  let value: string;
  try {
    value = read(path.join(realpathSync(ctx.dir), review), true);
  } catch {
    throw new Error('Expected a readable, nonempty regular UTF-8 file. ' + fix);
  }
  const lines = value.split(/\r?\n/);
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  const last = lines.pop();
  const body = lines.join('\n');
  if (last !== deliveryMarker(digest) || /<!--\s*dsq-delivery\s*:/i.test(body)) {
    throw new Error('Missing, duplicate or stale delivery marker. ' + fix);
  }
  // The original v0.6.0 placeholder and the current template are identical.
  if (!body.trim() || isDefaultPlaceholder(review, body)) {
    throw new Error('Replace the empty or default draft with the outcome and exceptions. ' + fix);
  }
  return value;
}

export function deliveryDraftReady(ctx: Context, digest: string) {
  try { deliveryDraft(ctx, digest); return true; }
  catch { return false; }
}

function capture(ctx: Context, state: Ledger, gate: Gate, delivery?: Delivery, saved?: Snapshot) {
  if (gate === 3) {
    const { id } = currentPlan(ctx, state);
    if (!delivery?.ready || !text(delivery.digest) || !delivery.summary?.trim()) {
      throw new Error(`Gate 3 delivery is not ready. ${delivery?.summary ?? 'Verify the current candidate first.'}`);
    }
    const inputs: Record<string, string> = { 'Candidate and evidence': delivery.digest, Delivery: delivery.summary };
    // Only pre-0.15 requests omit this input. Both original fields still participate in verify().
    if (!saved || Object.hasOwn(saved.inputs, review)) inputs[review] = deliveryDraft(ctx, delivery.digest);
    return { parent: id, inputs };
  }
  const prior = gate === 2 ? active(ctx, state, 1) : undefined;
  const inputs = drafts(ctx, gate);
  if (prior) verify(prior, { [req]: inputs[req] });
  const unedited: string[] = [];
  if (isDefaultPlaceholder(req, inputs[req])) {
    if (prior) throw new Error(`Gate 1 approved the default draft. Edit ${req} and request fresh Gate 1 approval before Gate 2.`);
    unedited.push(req);
  }
  if (gate !== 1 && isDefaultPlaceholder(design, inputs[design])) unedited.push(design);
  if (unedited.length) {
    const target = gate === 'lightweight' ? gate : 'Gate ' + gate;
    throw new Error(`Default draft detected. Edit ${unedited.join(' and ')} and request ${target} approval again.`);
  }
  if (gate !== 1) {
    const plan = parsePlan(inputs[manifest]);
    if (gate === 'lightweight' && !plan.review.required) throw new Error('Lightweight approval still requires independent review');
    return { parent: gate === 2 ? state.gate1 : undefined, inputs, execution: plan.execution };
  }
  return { parent: undefined, inputs };
}

function priorDecision(state: Ledger, gate: Gate) {
  return [...state.history].reverse().find(record => record.approvedAt && (record.gate === gate
    || (gate === 'lightweight' && record.gate === 2)
    || (record.gate === 'lightweight' && (gate === 1 || gate === 2))));
}

function safeRole({ cli, model, provider }: RoleConfig & { provider?: string }) {
  return { cli, modelFingerprint: modelFingerprint(model), provider };
}
type Change = { field: string; change: 'added' | 'removed' | 'changed'; name?: string; before?: unknown; after?: unknown };
export function describeDelta({ field, change, name, before, after }: Change) {
  return [field, change, name, before !== undefined && JSON.stringify(before),
    before !== undefined && after !== undefined && '→', after !== undefined && JSON.stringify(after)].filter(Boolean).join(' ');
}
function structuredChanges(name: string, previous: string, value: string): Change[] {
  const result: Change[] = [];
  const compare = (field: string, before: unknown, after: unknown, name?: string) => {
    if (!isDeepStrictEqual(before, after)) {
      result.push({ field, name, change: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed', before, after });
    }
  };
  if (name === manifest) {
    const before: Plan = JSON.parse(previous), after: Plan = JSON.parse(value);
    compare('execution', before.execution, after.execution);
    compare('localApproval', before.localApproval, after.localApproval);
    compare('workspace', before.workspace, after.workspace);
    for (const file of before.files) if (!after.files.includes(file)) result.push({ field: 'files', change: 'removed', name: file });
    for (const file of after.files) if (!before.files.includes(file)) result.push({ field: 'files', change: 'added', name: file });
    const checks = (plan: Plan) => new Map(plan.checks.map(check => [check.id, check]));
    const left = checks(before), right = checks(after);
    for (const id of new Set([...left.keys(), ...right.keys()])) compare('checks', left.get(id), right.get(id), id);
    if (left.size === right.size && [...left.keys()].every(id => right.has(id))) {
      compare('checks order', [...left.keys()], [...right.keys()]);
    }
    for (const role of workerRoleIds) compare('roles.' + role, safeRole(before.roles[role]), safeRole(after.roles[role]));
    compare('review', before.review, after.review);
  } else if (name === defaults) {
    const roles = (raw: string) => new Map((JSON.parse(raw) as (RoleConfig & { name: RoleId })[]).map(role => [role.name, safeRole(role)]));
    const before = roles(previous), after = roles(value);
    for (const role of roleIds) compare(defaults + '.' + role, before.get(role), after.get(role));
  }
  return result;
}

function describeChanges(inputs: Record<string, string>, old?: Snapshot): string[] {
  if (!old) return ['First request for this gate'];
  const changes: string[] = [];
  if (inputs[manifest] && old.inputs[manifest] && !old.repairLimit) changes.push('New authorization for in-scope repairs.');
  for (const [name, value] of Object.entries(inputs)) {
    const previous = old.inputs[name];
    if (previous === value) continue;
    if (!previous) { changes.push(`Added ${name}`); continue; }
    changes.push(...structuredChanges(name, previous, value).map(describeDelta));
    const before = previous.split('\n'), after = value.split('\n');
    const first = before.findIndex((line, index) => line !== after[index]);
    changes.push(`${name} changed from ${hash(previous)} at line ${(first >= 0 ? first : before.length) + 1}`);
  }
  return changes.length ? changes : ['Same content as the previous decision. This request has a new identity.'];
}

function recorded(view: View, approvedAt: string): View {
  return { ...view, approved: true, approvedAt,
    summary: view.summary + `\nAlready approved at ${approvedAt}. Check status for current validity.` };
}
function displayModel(key: string, item: unknown) {
  return key === 'model' && typeof item === 'string' ? 'sha256-' + modelFingerprint(item) : item;
}
function executionTerms(saved: Snapshot, plan: Plan) {
  const lines: string[] = [];
  if (saved.gate === 'lightweight') lines.push(saved.repairLimit
    ? 'One small Builder assignment. Repairs run one at a time within its files.'
    : 'One small, reversible Builder assignment only.');
  if (plan.execution) lines.push('Serial · Builder 1 (all approved files) → checks → Reviewer 1. Advisor directs in-scope repairs. Human Gate 3.');
  else lines.push('Explicit dispatch · Advisor coordinates each assignment. Human Gate 3.');
  if (saved.repairLimit) lines.push(`Up to ${saved.repairLimit} in-scope repair rounds for failed checks or review findings before a human decision.`);
  const action = plan.checks.find(check => check.action)?.action;
  if (action === 'local') lines.push(saved.automaticLocal
    ? 'Approve automatic local execution for future in-scope code in this view. One run per revision, initial plus up to ' + repairLimit + ' repairs.'
    : 'Local batch · confirm each candidate separately.', localCheckScope);
  if (action === nodeTest.action) lines.push(`Automatic · macOS · ${nodeTest.command}`, nodeTest.scope);
  const reports = plan.checks.filter(check => !check.action && !check.optional);
  if (reports.length) lines.push('Required reports · ' + reports.map(check =>
    check.id + (check.source ? ' (' + check.source + ')' : '')).join(', '));
  return lines;
}
function preview(ref: Reference, saved: Snapshot): View {
  const plan: Plan | undefined = saved.inputs[manifest] && JSON.parse(saved.inputs[manifest]);
  const lines = [
    `Session ${saved.sessionId} in ${saved.workspace}`,
    saved.gate === 'lightweight' ? 'Lightweight approval' : `Gate ${saved.gate}`,
    ...(plan ? executionTerms(saved, plan) : []),
    `Request ${saved.id} · ${saved.requestedAt}`, ...(saved.parent ? [`Depends on ${saved.parent}`] : []),
    ...saved.changes,
  ];
  for (const [name, value] of Object.entries(saved.inputs)) {
    lines.push(`--- ${name} · SHA-256 ${hash(value)} ---`);
    if (name === manifest && plan) {
      lines.push(`Independent review: ${plan.review.required ? 'required' : 'NOT required'}`,
        'Model providers are user declarations. Verify their source independently.', JSON.stringify(plan, displayModel, 2));
    } else if (name === defaults) {
      lines.push(JSON.stringify(JSON.parse(value), displayModel));
    } else lines.push(value);
  }
  // Never render active terminal control sequences from a draft in an approval prompt.
  const summary = escapeTerminalText(lines.join('\n'));
  return { ...ref, approved: false, summary, ...(saved.start && { serialStart: true as const }), ...(saved.automaticLocal && { automaticLocal: true as const }) };
}

// Mutations run under the caller's session lock. No user interaction is performed while locked.
// Only the atomic index makes a separately persisted request eligible for confirmation.
export function requestApproval(ctx: Context, gate: Gate, delivery?: Delivery, until?: number, start?: string): View {
  if (![1, 2, 3, 'lightweight'].includes(gate)) throw new Error('Choose Gate 1, 2, 3 or lightweight');
  const state = ledger(ctx);
  const { parent, inputs, execution } = capture(ctx, state, gate, delivery);
  if (!!execution !== !!start || (start && !until)) {
    throw new Error('--start requires a new serial Gate 2 or lightweight request with --wait');
  }
  const prior = priorDecision(state, gate);
  let previous = prior && snapshot(ctx, prior);
  if (gate === 'lightweight') {
    const first = priorDecision(state, 1);
    if (first && first.id !== prior?.id) {
      const requirements = snapshot(ctx, first);
      previous = { ...requirements, inputs: { ...previous?.inputs, ...requirements.inputs } };
    }
  }
  const id = randomUUID();
  // Record the exact terms shown by this version. Never reinterpret an
  // older approval or a plan approved outside the interactive view.
  const plan: Plan | undefined = (gate === 2 || gate === 'lightweight') ? JSON.parse(inputs[manifest]) : undefined;
  if (plan) checkReportAccess(plan);
  const saved: Snapshot = { id, gate, requestedAt: new Date().toISOString(), workspace: ctx.workspace,
    start,
    automaticLocal: plan && planBatch(plan) && (until || plan.localApproval === 'gate') ? true : undefined,
    repairLimit: gate === 2 || gate === 'lightweight' ? repairLimit : undefined,
    sessionId: ctx.sessionId, parent, inputs, changes: describeChanges(inputs, previous) };
  const file = control(ctx, `request-${id}.json`);
  const bytes = JSON.stringify(saved, null, 2) + '\n';
  atomicWriteText(file, bytes);
  state.pending = { id, gate, digest: hash(bytes), ...(start && { start }), ...(until && { until }) };
  atomicWriteJson(indexPath(ctx), state);
  return preview(state.pending, saved);
}

function currentRequest(ctx: Context, state: Ledger, id: string, delivery?: Delivery): View {
  const decided = state.history.find(item => item.id === id);
  if (decided) return recorded(preview(decided, snapshot(ctx, decided)), decided.approvedAt);
  const ref = state.pending;
  if (!ref || ref.id !== id) throw new Error('Unknown or superseded approval request');
  const saved = snapshot(ctx, ref);
  if (ref.start && ref.start !== saved.start) throw new Error('Unapproved start request');
  const { parent, inputs } = capture(ctx, state, ref.gate, delivery, saved);
  if (parent !== saved.parent) throw new Error('Approval request has a stale parent');
  verify(saved, inputs);
  return preview(ref, saved);
}
export function previewApproval(ctx: Context, id: string, delivery?: Delivery): View {
  return currentRequest(ctx, ledger(ctx), id, delivery);
}
// The original snapshot retains the start intent even after Esc clears the live key.
export function expiredStart(ctx: Context, ref: Pending) {
  return (ref.gate === 2 || ref.gate === 'lightweight') && (!ref.until || ref.until <= Date.now())
    && !!snapshot(ctx, ref).start;
}
export function pendingApproval(ctx: Context) {
  return ledger(ctx).pending;
}

function excerpt(value: string, limit = 180) {
  const prose = value.split('\n').filter(line => !/^\s*#/.test(line)).join(' ').trim();
  const text = escapeTerminalText((prose || value).replace(/\s+/g, ' '));
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

const inline = (value: string) => escapeTerminalText(value.trim().replace(/\s+/g, ' '));
const charWidth = (char: string) => char.charCodeAt(0) < 128 ? 1 : 2;
function displayWidth(value: string) {
  let cells = 0;
  for (const char of value) cells += charWidth(char);
  return cells;
}

// Match the decision menu's conservative display width, including the ellipsis.
export function compactLine(value: string, cells = 79) {
  const text = inline(value);
  let width = 0, end = 0;
  for (const char of text) {
    width += charWidth(char);
    if (width > cells) return text.slice(0, end) + '…';
    if (width <= cells - 2) end += char.length;
  }
  return text;
}

// Keep consecutive headings with the next body paragraph. A leading #187
// is ordinary text, and even a document title can contain an exception.
function deliverySections(body: string) {
  const heading = /^[ \t]*#{1,6}[ \t]+/;
  const sections: string[] = [];
  let lines: string[] = [], hasBody = false;
  for (const line of body.split(/\r?\n/)) {
    const title = heading.test(line);
    if (hasBody && (title || !line.trim())) {
      sections.push(inline(lines.join(' ')));
      lines = [];
      hasBody = false;
    }
    const text = line.replace(heading, '').trim();
    if (!text) continue;
    lines.push(text);
    if (!title) hasBody = true;
  }
  if (lines.length) sections.push(inline(lines.join(' ')));
  return sections;
}

export function deliveryExcerpt(ctx: Context, ref: Reference, requirements: string) {
  const draft = snapshot(ctx, ref).inputs[review];
  const prefix = draft === undefined ? 'Original requirements · ' : 'Advisor · ';
  const sections = deliverySections(draft === undefined ? requirements : draft.slice(0, draft.lastIndexOf('<!-- dsq-delivery:')));
  const budget = 156 - displayWidth(prefix);
  const full = sections.join(' ');
  if (displayWidth(full) <= budget) return prefix + full;
  if (sections.length < 2) return prefix + compactLine(full, budget);

  // Reserve up to half for the next section. Give unused space to either
  // side and clip the whole remainder so omitted sections are always marked.
  const tail = sections.slice(1).join(' ');
  const available = budget - displayWidth(' · ');
  const first = compactLine(sections[0], available - Math.min(Math.floor(available / 2), displayWidth(tail)));
  return prefix + first + ' · ' + compactLine(tail, available - displayWidth(first));
}

// Build the short view from exactly what was shown for approval. Keep display
// text out of the frozen inputs so changing this layout cannot stale a plan.
export function planSummary(ctx: Context, ref: Reference): string {
  const saved = snapshot(ctx, ref);
  const { inputs, changes } = saved;
  const lines = [`Gate ${ref.gate} · ${ctx.sessionId} · ${ctx.workspace}`];
  if (ref.gate !== 2) lines.push(excerpt(inputs[req]));
  if (inputs[manifest]) {
    const plan: Plan = JSON.parse(inputs[manifest]);
    lines.push(excerpt(inputs[design]), `${plan.files.length} files in ${plan.workspace} · ${excerpt(plan.files.join(', '))}`,
      workerRoleIds.map(role => `${role} · ${plan.roles[role].cli} · ${modelFingerprint(plan.roles[role].model)}`).join(' / '),
      `Checks · ${excerpt(plan.checks.map(c => c.id + (c.optional ? ' (optional)' : '')).join(', '))}`,
      ...executionTerms(saved, plan),
      ...plan.checks.filter(check => check.action === 'local').map(check => JSON.stringify(check.argv)),
      'Independent review · ' + (plan.review.required ? 'required' : 'NOT required'));
  }
  if (changes[0] !== 'First request for this gate') lines.push(excerpt(changes.join(' ')));
  return escapeTerminalText(lines.join('\n'));
}

// Only a live wait opts into the writable view. A separate terminal can still
// review a timed-out request, or the caller can resume it by its original ID.
export function setApprovalWait(ctx: Context, id: string, until?: number) {
  const state = ledger(ctx);
  if (state.pending?.id === id) {
    // Joining an active wait must not invalidate its menu or detach a start.
    if (until && state.pending.until && state.pending.until > Date.now()) return state.pending;
    // Reopening a decision is never a request to start work.
    delete state.pending.start;
    if (until) state.pending.until = until;
    else delete state.pending.until;
    atomicWriteJson(indexPath(ctx), state);
    return state.pending;
  }
  return state.returned?.id === id ? state.returned : state.history.find(item => item.id === id);
}

export function returnForDiscussion(ctx: Context, id: string, digest: string, delivery?: Delivery, reason?: 'unavailable') {
  const state = ledger(ctx);
  const request = currentRequest(ctx, state, id, delivery);
  if (request.approved || request.digest !== digest) throw new Error('Approval request changed after preview');
  state.returned = { id, gate: request.gate, digest, unavailable: reason === 'unavailable' ? true : undefined };
  delete state.pending;
  atomicWriteJson(indexPath(ctx), state);
}

// A recorded decision can cease to authorize work after a later draft,
// parent, candidate or evidence change. Never resume from history alone.
export function approvalOutcome(ctx: Context, ref: Reference, evaluate: () => Delivery) {
  const state = ledger(ctx);
  const matches = (item?: Reference) => item?.id === ref.id && item.digest === ref.digest && item.gate === ref.gate;
  if (matches(state.pending)) {
    try { currentRequest(ctx, state, ref.id, ref.gate === 3 ? evaluate() : undefined); }
    catch { return 'stale'; }
    return state.pending?.until ? 'timeout' : 'fallback';
  }
  if (matches(state.returned)) return state.returned?.unavailable ? 'unavailable' : 'revise';
  const key = ref.gate === 1 ? 'gate1' : ref.gate === 3 ? 'gate3' : 'gate2';
  if (state[key] !== ref.id || !state.history.some(matches)) return 'stale';
  const status = inspectApprovals(ctx, () => ref.gate === 3 ? evaluate() : undefined).approvals;
  return status[key] && status.decisions?.[key] === ref.id ? 'approved' : 'stale';
}
export function confirmApproval(ctx: Context, id: string, delivery?: Delivery, shownDigest?: string): View {
  const state = ledger(ctx);
  const request = currentRequest(ctx, state, id, delivery);
  if (shownDigest !== undefined && shownDigest !== request.digest) throw new Error('Approval request changed after preview');
  if (request.approved) return request;
  const approvedAt = new Date().toISOString();
  const { gate, digest } = request;
  state.history.push({ id, gate, digest, approvedAt });
  delete state.pending;
  if (gate === 3) state.gate3 = id;
  else {
    delete state.assignmentId;
    delete state.gate3;
    if (gate === 1) {
      state.gate1 = id;
      delete state.gate2;
    } else {
      state.gate2 = id;
      if (gate === 'lightweight') delete state.gate1;
    }
  }
  atomicWriteJson(indexPath(ctx), state);
  return recorded(request, approvedAt);
}

export interface ApprovalStatus {
  decisions?: { gate1?: string; gate2?: string; gate3?: string };
  gate1: boolean;
  gate2: boolean;
  gate3: boolean;
  lightweight?: boolean;
  assignmentId?: string;
  pending?: Pending;
  reason?: string;
}
// History is a reference only. In particular, the latest approved plan can
// outlive its parent approval and can refer to a worktree that no longer exists.
function approvalHistory(ctx: Context, state: Ledger | undefined, status: ApprovalStatus, load: typeof read, current?: Plan) {
  type Key = 'gate1' | 'gate2' | 'gate3';
  const decisions: Partial<Record<Key, Omit<Decision, 'digest'> & { active: boolean }>> = {};
  const requiredGates = status.gate3 ? [] : status.gate2 ? [3] : status.gate1 ? [2] : [1, 2];
  const prior: Record<string, string> = {};
  const staleInputs: string[] = [], planChanges: Change[] = [], editedDrafts: string[] = [];
  const draftChanges: string[] = [];
  let lastPlan: Plan | undefined, draftFiles: string[] | undefined, draftWorkspace: string | undefined;
  let problem: string | undefined;
  if (state) {
    for (const gate of [1, 2, 3] as const) {
      try {
        const ref = gate === 1 ? [...state.history].reverse().find(row => row.gate === 1 && row.approvedAt) : priorDecision(state, gate);
        if (!ref) continue;
        const saved = snapshot(ctx, ref, load);
        const key = `gate${gate}` as const;
        if (gate === 2) {
          lastPlan = current && status.decisions?.gate2 === ref.id ? current : JSON.parse(saved.inputs[manifest]);
          if (saved.gate === 'lightweight' && priorDecision(state, 1)?.id === ref.id) prior[req] = saved.inputs[req];
          for (const name of [req, design, manifest, defaults]) prior[name] ??= saved.inputs[name];
        } else if (gate === 1) prior[req] = saved.inputs[req];
        decisions[key] = { id: ref.id, gate: ref.gate, approvedAt: ref.approvedAt,
          active: status[key] && status.decisions?.[key] === ref.id };
      } catch (error) { problem ??= String(error); }
    }
  }
  for (const name of [req, design, manifest, defaults] as const) {
    let value: string | undefined;
    try { value = name === defaults ? roleDefaults(ctx) : load(path.join(realpathSync(ctx.dir), name)); }
    catch { /* A missing draft is still a change. Keep comparing the other inputs. */ }
    if (name === manifest && value) {
      try {
        const draft = current ?? parsePlan(value);
        draftFiles = draft.files;
        draftWorkspace = draft.workspace;
      } catch { /* Invalid or empty templates cannot define a new scope. */ }
    }
    if (prior[name] !== undefined && value !== prior[name]) {
      staleInputs.push(name);
      if (!value) draftChanges.push(name + ' missing or unreadable');
      else if (name === req || name === design) {
        const old = prior[name].split('\n'), next = value.split('\n');
        let first = 0, suffix = 0;
        while (first < old.length && old[first] === next[first]) first++;
        while (suffix < Math.min(old.length, next.length) - first && old.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
        draftChanges.push([name + ' changed at line ' + (first + 1),
          ...old.slice(first, old.length - suffix).map(line => '- ' + line),
          ...next.slice(first, next.length - suffix).map(line => '+ ' + line)].join('\n'));
      } else if (name === manifest && !draftFiles) draftChanges.push(name + ' is not a valid plan');
      else planChanges.push(...structuredChanges(name, prior[name], value));
    } else if (!prior[name] && name !== defaults) {
      const template = name === manifest ? JSON.stringify(planTemplate(ctx), null, 2) : sessionDocumentTemplates[name];
      if (!value || normalizeDraft(value) !== normalizeDraft(template)) editedDrafts.push(name);
    }
  }
  return { decisions, lastPlan, requirementsExcerpt: prior[req] && excerpt(prior[req]), staleInputs, planChanges, draftChanges,
    draftFiles, draftWorkspace, editedDrafts, requiredGates, problem };
}

// Evaluate evidence against the plan we just verified, without another ledger read.
export function inspectApprovals<T extends Delivery>(ctx: Context,
  evaluate: (approval: ReturnType<typeof approvedPlan>) => T | undefined) {
  let plan: Plan | undefined, delivery: T | undefined, problem: string | undefined;
  const result: ApprovalStatus = { gate1: false, gate2: false, gate3: false };
  // A single inspection compares the same bytes for validity and history.
  // Confirmation and dispatch still open the inputs afresh on every call.
  const files = new Map<string, string>();
  const load = (file: string) => {
    const value = files.get(file) ?? read(file);
    files.set(file, value);
    return value;
  };
  let state: Ledger | undefined;
  try {
    state = ledger(ctx);
    result.pending = state.pending;
    result.decisions = { gate1: state.gate1, gate2: state.gate2, gate3: state.gate3 };
    const requirements = state.gate1 ? active(ctx, state, 1, load) : undefined;
    if (requirements) {
      verify(requirements, drafts(ctx, 1, load));
      result.gate1 = true;
    }
    const current = currentPlan(ctx, state, undefined, requirements, load);
    plan = current.plan;
    result.gate2 = true;
    result.lightweight = current.lightweight;
    result.assignmentId = current.assignmentId;
    try { delivery = evaluate(current); } catch (error) { problem = String(error); }
    if (state.gate3) {
      const saved = active(ctx, state, 3, load);
      if (!delivery?.ready || delivery.digest !== saved.inputs['Candidate and evidence']) {
        throw new Error('Gate 3 approval is stale or unverified. Check candidate and evidence.');
      }
      result.gate3 = true;
    }
  } catch (error) { result.reason = (error as Error).message; }
  const history = approvalHistory(ctx, state, result, load, plan);
  return { approvals: result, delivery, problem: problem ?? history.problem, plan, history };
}

export function approvalStatus(ctx: Context, delivery?: Delivery): ApprovalStatus {
  return inspectApprovals(ctx, () => delivery).approvals;
}
