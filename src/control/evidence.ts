import { linkRepair, repairTask } from '../core/review-context.js';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, atomicWriteText } from '../shared/files.js';
import { canonicalWorkspace } from '../config.js';
import { isSingleLineText as text } from '../shared/validation.js';
import { workerInputPath, dispatchPath, documentPath, draftPath, evidencePath, isReviewReport } from '../shared/assignment-paths.js';
import { pending, verifiedAssignments } from '../scope.js';
import { builderReproduction, type Reproduction } from '../receipts.js';
import type { Assignment, Runtime } from '../session/types.js';
import { approvedDocuments, deliveryMarker, lastAcceptance, observedPlanFiles,
  type Checkpoint, type Context, type Delivery, type Iteration, type Plan } from './approvals.js';
import { baselineAdditions, compareSnapshots, explicitPaths, fileHash, localPath, sha256, snapshot, type Snapshot } from './candidate.js';
import { persistentFindings, repairLimit, repairStop, reviewDecision, type Finding, type Review } from './decisions.js';
import { observeBase, type BaseBranch } from './base-branch.js';

type Approval = { id: string; plan: Plan; repairs?: true; lightweight?: boolean; assignmentId?: string; accepted?: true;
  iteration?: Iteration; baseBranch?: BaseBranch; legacyDigest?: string };
type Delta = Pick<ReturnType<typeof compareSnapshots>, 'changed' | 'changes'>;
interface Candidate {
  id: string;
  generation: number;
  fingerprint: string;
  approvalId: string;
  workspace: string;
  revision: string;
  baseline: string;
  changed: string[];
  cumulative?: Delta;
  acceptedCandidate?: string;
  changes: ReturnType<typeof compareSnapshots>['changes'];
  inspection?: { baselineAt: string; coverage: string; git?: Snapshot['git']; gitDrift: string[]; outside: string[] };
  checks: Plan['checks'];
  files: string[];
  builders: string[];
  builderReproductions?: ({ assignmentId: string } & Reproduction)[];
  repairOf?: string;
  capturedAt: string;
}
interface Check {
  id: string;
  command: string;
  cwd: string;
  source: 'self' | 'independent' | 'ci' | 'human' | 'dsq';
  exitCode: number | null;
  passed?: number;
  failed?: number;
  skipped?: number;
  output: string;
  reason?: string;
}
export interface ManagedCheck extends Check {
  source: 'dsq';
  run: {
    revision: string; runtime: string; outcome: 'exited' | 'timeout' | 'incomplete'; logDigest: string;
    local?: { batch: string; binary: string; sha256: string; argv: string[] };
  };
}
interface ReviewTask {
  provider?: Assignment['provider'];
  id: string;
  slot: number;
  report: string;
  candidateId: string;
  approvalId: string;
  round: number;
  lens: string;
  evidence?: string;
  documents?: Assignment['documents'];
  digest?: string;
}
interface Report extends Review {
  inputError?: string;
  evidence?: string;
  candidateId: string;
  lens: string;
  slot: number;
  round: number;
  report: string;
  original: string;
  digest: string;
  verified: boolean;
}
interface Baseline {
  capturedAt: string;
  data: Snapshot;
  coverage?: { capturedAt: string; files: string[]; seeded?: string[] }[];
}
interface Ledger {
  version: 1;
  sessionId: string;
  workspace: string;
  baselines: Baseline[];
  candidates: Candidate[];
  results: (Check & { candidateId: string; digest: string; recordedAt: string; afterReviews?: number; run?: ManagedCheck['run'] })[];
  reports: Report[];
  restarts: { after: string; candidateId?: string; original: string; digest: string; confirmedAt: string }[];
}

// The caller holds the session lock for mutations. A snapshot can become
// authoritative only when the corresponding index is atomically installed.
const stateFile = (ctx: Context) => localPath(ctx.dir, 'evidence/index.json');
const hash = (value: unknown): string => sha256(JSON.stringify(value));
const present = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
function readText(file: string): string {
  if (!lstatSync(file).isFile()) throw new Error(`Expected a regular file: ${file}`);
  const bytes = readFileSync(file);
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text))) throw new Error(`Expected UTF-8: ${file}`);
  return text;
}
function ledger(ctx: Context): Ledger {
  const file = stateFile(ctx);
  if (!present(file)) return {
    version: 1, sessionId: ctx.sessionId, workspace: ctx.workspace, baselines: [], candidates: [], results: [], reports: [], restarts: [],
  };
  const data: Ledger = JSON.parse(readText(file));
  if (data.version !== 1 || data.sessionId !== ctx.sessionId || data.workspace !== ctx.workspace) {
    throw new Error('Evidence index does not belong to this session');
  }
  return data;
}
export function readAssignments(ctx: Context): Assignment[] {
  return readProgress(ctx).assignments;
}
export function readProgress(ctx: Context): { assignments: Assignment[]; stopping: boolean; runtime?: Runtime } {
  const file = localPath(ctx.dir, 'runtime.json');
  if (!present(file)) return { assignments: [], stopping: false };
  const runtime = JSON.parse(readText(file));
  const assignments = verifiedAssignments(runtime?.assignments);
  if (!assignments) throw new Error('Cannot verify session assignments');
  return { runtime, assignments, stopping: runtime.stopping === true };
}
function saveOriginal(ctx: Context, text: string): string {
  const original = `evidence/${sha256(text)}.md`;
  const file = localPath(ctx.dir, original);
  if (!present(file)) atomicWriteText(file, text);
  else if (readText(file) !== text) throw new Error(`Original changed: ${original}`);
  return original;
}
function matches(ctx: Context, file: string, digest: string): boolean {
  try { return fileHash(localPath(ctx.dir, file)) === digest; }
  catch { return false; }
}

// Before the first candidate, a verified plan or an absolute Builder scope
// may be the only record that an absent ignored path was already covered.
function legacyGitPaths(ctx: Context, state: Ledger, base: Baseline) {
  const { workspace, files } = base.data;
  const candidates = state.candidates.filter(row => row.workspace === workspace);
  const dispatched = readAssignments(ctx).filter(task => task.role === 'builder' && task.workspace === workspace
    && task.state !== 'preparing' && (task.state !== 'failed' || task.provider));
  const approvalIds = new Set(candidates.map(row => row.approvalId));
  for (const task of dispatched) if (task.approvalId) approvalIds.add(task.approvalId);
  const plans = observedPlanFiles(ctx, workspace, base.capturedAt, approvalIds);
  const scopes = dispatched.flatMap(task => task.scope.map(file => {
    if (!path.isAbsolute(file)) throw new Error('Expected an absolute Builder scope');
    return path.relative(workspace, file);
  }));
  return [
    ...Object.keys(files),
    ...explicitPaths(candidates.flatMap(row => row.files)),
    ...explicitPaths(plans),
    ...explicitPaths(scopes),
  ];
}

// A nonexistent approved file is already covered. Its first appearance must
// remain an addition even if the plan temporarily removes it from scope.
function coverageOf(ctx: Context, state: Ledger, base: Baseline, files: string[]) {
  if (!base.coverage && !base.data.git) throw new Error('Missing non-Git baseline coverage history');
  const covered = new Set(base.coverage?.flatMap(batch => batch.files) ?? legacyGitPaths(ctx, state, base));
  // Only ensureBaseline can extend explicit coverage. Until then Git still
  // supplies visible paths, but an unobserved ignored file has no prior bytes.
  const uncovered = explicitPaths(files).filter(file => !covered.has(file));
  return { covered: [...covered], uncovered };
}

export function ensureBaseline(ctx: Context, approval: Approval): void {
  const { workspace, files } = approval.plan;
  const state = ledger(ctx);
  const base = state.baselines.find(item => item.data.workspace === workspace);
  const capturedAt = new Date().toISOString();
  if (!base) {
    const data = snapshot(workspace, files);
    const coverage = [{ capturedAt, files: explicitPaths(files) }];
    state.baselines.push({ capturedAt, data, coverage });
  } else {
    const { covered, uncovered: added } = coverageOf(ctx, state, base, files);
    if (!added.length) return;
    const additions = baselineAdditions(base.data, added);
    base.data.files = { ...base.data.files, ...additions };
    base.coverage ??= [{ capturedAt: base.capturedAt, files: covered }];
    const seeded = Object.keys(additions);
    base.coverage.push({ capturedAt, files: added, ...(seeded.length && { seeded }) });
  }
  atomicWriteJson(stateFile(ctx), state);
}

function candidateEvidence(state: Ledger, candidateId: string) {
  return { results: state.results.filter(row => row.candidateId === candidateId),
    reports: state.reports.filter(row => row.candidateId === candidateId) };
}

// The ledgers are append-only. Pin each candidate's evidence at acceptance
// so later runs cannot replace the original checks or review reports.
function checkpoint({ results, reports }: ReturnType<typeof candidateEvidence>, candidate: Candidate,
  checks: ReturnType<typeof checkResults>): Checkpoint {
  const { workspace, id: candidateId, revision } = candidate;
  return { workspace, candidateId, revision, resultCount: results.length, reportCount: reports.length,
    proof: hash([candidate, checks, reports]) };
}

function acceptedSnapshot(ctx: Context, state: Ledger, base: Baseline, iteration: Iteration, beforePlan?: string) {
  const { workspace } = base.data;
  const accepted = lastAcceptance(ctx, workspace, beforePlan);
  const ref = iteration.checkpoint;
  const candidate = state.candidates.find(row => row.id === ref.candidateId);
  if (!accepted || accepted.decision !== iteration.decision || ref.workspace !== workspace ||
      (accepted.checkpoint && hash(accepted.checkpoint) !== hash(ref)) ||
      !candidate || candidate.workspace !== workspace || candidate.approvalId !== accepted.approvalId ||
      candidate.revision !== ref.revision) throw new Error('Invalid accepted candidate binding');
  const evidence = candidateEvidence(state, candidate.id);
  const results = evidence.results.slice(0, ref.resultCount);
  const reports = evidence.reports.slice(0, ref.reportCount);
  const checks = checkResults(ctx, { ...state, results }, candidate, candidate.id);
  if (hash(checkpoint({ results, reports }, candidate, checks)) !== hash(ref)) {
    throw new Error('Accepted candidate or evidence changed');
  }
  for (const report of new Map(reports.map(row => [row.lens, row])).values()) {
    if (!matches(ctx, report.original, report.digest) || !matches(ctx, report.report, report.digest) ||
      (report.evidence && !basisMatches(ctx, report.evidence, basis(candidate, checks).digest))) {
      throw new Error('Accepted review evidence changed');
    }
  }
  // Roll back only additions to explicit coverage to check the original hash.
  // Keep those paths in the comparison below so an ignored file cannot disappear.
  const coverage = base.coverage?.slice();
  const files = { ...base.data.files };
  while (coverage?.length && coverage.flatMap(row => row.files).length > candidate.files.length) {
    for (const added of coverage.pop()!.seeded ?? []) delete files[added];
  }
  const original = { ...base.data, files };
  const synthesized = original.git && coverage?.length === 1 && coverage[0].capturedAt === base.capturedAt &&
    hash(coverage[0].files) === hash(candidate.files);
  if (hash([original, coverage]) !== candidate.baseline &&
    !(synthesized && hash([original, undefined]) === candidate.baseline)) throw new Error('Accepted baseline changed');
  const restored = new Map(Object.entries(base.data.files));
  for (const { file, after } of (candidate.cumulative ?? candidate).changes) {
    if (after === null) restored.delete(file);
    else restored.set(file, after);
  }
  return { data: { ...base.data, files: Object.fromEntries(restored) }, following: new Set(accepted.following),
    newerEvidence: evidence.results.length > results.length || evidence.reports.length > reports.length };
}

function inspect(ctx: Context, state: Ledger, { id: approvalId, plan, iteration }: Approval) {
  const base = state.baselines.find(item => item.data.workspace === plan.workspace);
  if (!base) throw new Error('No workspace baseline. Dispatch a task first.');
  const { covered, uncovered } = coverageOf(ctx, state, base, plan.files);
  const view = snapshot(plan.workspace, covered);
  const prior = iteration && acceptedSnapshot(ctx, state, base, iteration, approvalId);
  const delta = compareSnapshots(prior?.data ?? base.data, view, plan.files);
  let cumulative: Delta | undefined;
  if (prior) {
    const { changed, changes } = compareSnapshots(base.data, view, plan.files);
    cumulative = { changed, changes };
  }
  const baseline = hash([base.data, base.coverage]);
  const revision = hash(view);
  const fingerprint = hash({ approvalId, baseline, revision, plan, iteration });
  const latest = latestCandidate(state, plan.workspace);
  const saved = latest?.fingerprint === fingerprint ? latest : undefined;
  if (saved && hash([saved.revision, saved.baseline, saved.changed, saved.changes, saved.cumulative, saved.acceptedCandidate]) !==
    hash([revision, baseline, delta.changed, delta.changes, cumulative, iteration?.checkpoint.candidateId])) {
    throw new Error('Captured candidate changed. Verify the original evidence.');
  }
  const coverage = view.git ? 'Git tracked and non-ignored untracked files plus approved paths. Excludes submodule contents and other ignored or external files.'
    : 'Non-Git workspace. Only explicitly approved files were checked. Other changes require manual review.';
  return { ...delta, baseline, revision, fingerprint, saved, files: covered, coverage, git: view.git, cumulative,
    following: prior?.following,
    baselineAt: base.capturedAt, coverageHistory: base.coverage, uncovered };
}

export function captureCandidate(ctx: Context, approval: Approval): Candidate {
  const state = ledger(ctx);
  const tasks = readAssignments(ctx).filter(task => task.role === 'builder');
  if (tasks.some(pending)) throw new Error('Builder still active. Recover its result first.');
  const { saved, fingerprint, revision, baseline, changed, changes, files, uncovered, cumulative,
    baselineAt, coverage, git, gitDrift, outside } = inspect(ctx, state, approval);
  if (uncovered.length) throw new Error('Dispatch an approved task to extend the baseline before capturing a candidate');
  if (saved) return saved;
  // Returning from B to the same bytes as A requires another review and test
  // cycle. Repeated captures without an intervening candidate stay idempotent.
  const generation = state.candidates.length + 1;
  const id = hash([fingerprint, generation]);
  const completed = tasks.filter(task => task.state === 'completed' && task.workspace === approval.plan.workspace);
  const builders = completed.map(task => task.id);
  const previousBuilders = new Set(latestCandidate(state, approval.plan.workspace)?.builders);
  const notes = completed.flatMap(task => {
    const note = task.approvalId === approval.id && !previousBuilders.has(task.id) && builderReproduction(task.reproduction);
    return note ? [{ assignmentId: task.id, ...note }] : [];
  });
  const previous = state.candidates.at(-1);
  const repairOf = previous?.approvalId === approval.id && repairTask(tasks, previous) ? previous.id : undefined;
  const candidate = { id, generation, fingerprint, revision, baseline, changed, changes, files, builders,
    ...(notes.length && { builderReproductions: notes }),
    ...(cumulative && { cumulative, acceptedCandidate: approval.iteration!.checkpoint.candidateId }),
    inspection: { baselineAt, coverage, ...(git && { git }), gitDrift, outside },
    ...(repairOf ? { repairOf } : {}), checks: approval.plan.checks, workspace: approval.plan.workspace,
    approvalId: approval.id, capturedAt: new Date().toISOString() };
  state.candidates.push(candidate);
  atomicWriteJson(stateFile(ctx), state);
  return candidate;
}

const external = (check: Check) => check.source === 'ci' || check.source === 'human';
// A build may omit counts. Explicit zero counts mean the test run covered nothing.
const emptySuccess = (check: Check) => check.exitCode === 0 && check.passed === 0 && check.failed === 0 && check.skipped === 0;
function failedCheck(check: Check & { run?: ManagedCheck['run'] }) {
  return (!check.run || check.run.outcome === 'exited') &&
    (!!check.failed || check.exitCode !== null && check.exitCode !== 0);
}
function localDirectory(workspace: string, cwd: string): boolean {
  try {
    const relative = path.relative(workspace, canonicalWorkspace(cwd));
    return path.isAbsolute(cwd) && !path.isAbsolute(relative) && relative !== '..' &&
      !relative.startsWith('..' + path.sep) && statSync(cwd).isDirectory();
  } catch { return false; }
}
function validateCheck(item: Check, definition: Plan['checks'][number], workspace: string, managed: boolean) {
  if (!!definition.action !== managed || (item.source === 'dsq') !== managed) {
    throw new Error('Managed checks can only be recorded by the approved verifier');
  }
  if (definition.source && definition.source !== item.source) throw new Error('Check source differs from the approved plan');
  if (definition.command !== item.command || !text(item.cwd)
    || (!path.isAbsolute(item.cwd) && !path.win32.isAbsolute(item.cwd))
    || !['self', 'independent', 'ci', 'human', 'dsq'].includes(item.source) || !text(item.output)
    || (item.reason !== undefined && !text(item.reason))
    || (item.exitCode !== null && !Number.isSafeInteger(item.exitCode))) throw new Error('Invalid or unapproved check');
  if (!managed && !external(item) && !localDirectory(workspace, item.cwd)) {
    throw new Error('Local check cwd must be a directory in the approved worktree');
  }
  const counts = [item.passed, item.failed, item.skipped];
  if (counts.some(n => n !== undefined) && !counts.every(n => Number.isSafeInteger(n) && n! >= 0)) {
    throw new Error('Use three non-negative check counts or omit all counts');
  }
  if (managed) return; // Keep even failed and incomplete runs. checkResults decides whether they count.
  if (definition.counts && item.exitCode === 0 && item.passed === undefined) throw new Error('This check requires test counts');
  if (emptySuccess(item)) throw new Error(`Check ${item.id} ran no tests. Rerun the tests or omit counts for a non-test check.`);
  if ((item.exitCode === null || item.skipped) && !(definition.optional && item.reason)) {
    throw new Error('Only optional checks with a reason may be skipped');
  }
  if (item.exitCode === null && (item.passed || item.failed)) throw new Error('A skipped check cannot have passes or failures');
}

export function recordChecks(ctx: Context, approval: Approval, input: unknown) {
  return saveChecks(ctx, approval, input as { candidateId: string; checks: Check[] });
}

export function recordManagedCheck(ctx: Context, approval: Approval, candidateId: string, result: ManagedCheck) {
  saveChecks(ctx, approval, { candidateId, checks: [result] }, result.run);
  return checkResults(ctx, ledger(ctx), approval.plan, candidateId).find(item => item.id === result.id)!;
}

function saveChecks(ctx: Context, approval: Approval, entry: { candidateId: string; checks: Check[] }, run?: ManagedCheck['run']) {
  if (!text(entry?.candidateId) || !Array.isArray(entry.checks) || !entry.checks.length) throw new Error('Expected candidateId and checks');
  const state = ledger(ctx);
  const saved = state.candidates.find(candidate => candidate.id === entry.candidateId);
  if (!saved || saved.approvalId !== approval.id || readAssignments(ctx).some(task => task.role === 'builder' && pending(task))) {
    throw new Error('Missing or stale candidate, or active Builder. Capture a candidate before testing.');
  }
  const seen = new Set<string>();
  const results = entry.checks.map(item => {
    const definition = approval.plan.checks.find(check => check.id === item?.id);
    if (!definition || seen.has(item.id)) throw new Error('Unknown or duplicate check ID');
    seen.add(item.id);
    validateCheck(item, definition, approval.plan.workspace, !!run);
    const { id, command, cwd, source, exitCode, passed, failed, skipped, output, reason } = item;
    const digest = fileHash(localPath(ctx.dir, output));
    if (run && (run.revision !== saved.revision || run.logDigest !== digest ||
      (definition.action === 'local') !== !!run.local || JSON.stringify(run.local?.argv) !== JSON.stringify(definition.argv))) {
      throw new Error('Verification input or output changed');
    }
    return { candidateId: saved.id, id, command, cwd, source, exitCode, passed, failed, skipped, output, reason, digest, run,
      recordedAt: new Date().toISOString(), afterReviews: state.reports.length || undefined };
  });
  if (inspect(ctx, state, approval).saved?.id !== saved.id) throw new Error('Candidate changed during verification. Capture and rerun checks.');
  state.results.push(...results);
  atomicWriteJson(stateFile(ctx), state);
  return results;
}

function parseFindings(task: ReviewTask, report: string): Finding[] | undefined {
  const records = report.split(/\r?\n/).filter(line => line.startsWith('DSQ_REVIEW '));
  if (!records.length) {
    // Retain older prose reports, but never convert a UUID mention to a passing review.
    if (!report.split(/[^a-zA-Z0-9_-]+/).includes(task.id)) throw new Error('Missing Reviewer assignment identity');
    return;
  }
  if (records.length !== 1) throw new Error('Expected one DSQ_REVIEW record');
  const result = JSON.parse(records[0].slice('DSQ_REVIEW '.length));
  if (result?.assignment_id !== task.id || result.candidateId !== task.candidateId || result.slot !== task.slot ||
    result.round !== task.round || result.lens !== task.lens || !Array.isArray(result.findings)) {
    throw new Error('Reviewer report identity, candidate or findings mismatch');
  }
  const seen = new Set<string>();
  return result.findings.map((item: Finding) => {
    if (!text(item?.id) || seen.has(item.id) || !text(item.category) || !text(item.summary)
      || !['Blocker', 'Major', 'Minor'].includes(item.severity) || !['open', 'resolved', 'recurred'].includes(item.status)) {
      throw new Error('Invalid or duplicate Reviewer finding');
    }
    seen.add(item.id);
    const { id, category, severity, status, summary } = item;
    return { id, category, severity, status, summary };
  });
}

// Reproduce the original session-wide digest of a pre-checkpoint acceptance.
// A later worktree's repairs, reviews and restarts did not exist at that point.
function throughCandidate(state: Ledger, current: Candidate): Ledger {
  const candidates = state.candidates.slice(0, state.candidates.indexOf(current) + 1);
  const ids = new Set(candidates.map(item => item.id));
  const reports = state.reports.filter(row => ids.has(row.candidateId));
  return { ...state, candidates, reports, results: state.results.filter(row => ids.has(row.candidateId)),
    restarts: state.restarts.filter(row => row.candidateId ? ids.has(row.candidateId) :
      ids.has(row.after) || reports.some(report => report.assignmentId === row.after)) };
}

function reviewHistory(ctx: Context, state: Ledger, workspace = state.candidates.at(-1)?.workspace, legacyDelivery = false) {
  // A superseded resolution must never become valid merely because another
  // candidate was captured. Re-evaluate it against its own inputs, once per
  // candidate, without scanning unrelated historical logs.
  const current = latestCandidate(state, workspace);
  if (legacyDelivery && current) state = throughCandidate(state, current);
  const candidates = new Map(state.candidates.map(row => [row.id, row]));
  const restart = state.restarts.at(-1);
  const ack = restart && matches(ctx, restart.original, restart.digest) ? restart : undefined;
  const resumed = ack && !candidates.has(ack.after) ? ack.after : undefined;
  // A repair consumes one round only after a new candidate is captured.
  // Link by immutable IDs so repeated polls, checks and reports cost nothing.
  const rounds = new Map<string, number>();
  let used = 0;
  for (const item of state.candidates) {
    if (item.repairOf) used++;
    if (used) rounds.set(item.id, used);
    if (item.id === ack?.candidateId) {
      rounds.clear();
      used = 0;
    }
  }
  const cache = new Map<string, ReturnType<typeof basis>>();
  function evidenceFor(candidate: Candidate) {
    let result = cache.get(candidate.id);
    if (!result) {
      result = basis(candidate, checkResults(ctx, state, candidate, candidate.id));
      cache.set(candidate.id, result);
    }
    return result;
  }
  const all = state.reports.map((row, index) => {
    const candidate = candidates.get(row.candidateId);
    const relevant = candidate === current || row.findings.some(item => item.status === 'resolved');
    const proof = candidate && relevant && evidenceFor(candidate);
    const changed = !candidate || (proof && (row.evidence
      ? !basisMatches(ctx, row.evidence, proof.digest) : index < proof.replaced));
    const integrity = !row.verified ? 'unverified' : !row.timely ? row.inputError ?? 'stale on receipt'
      : !matches(ctx, row.original, row.digest) ? 'original changed' : !matches(ctx, row.report, row.digest) ? 'report changed'
      : changed ? 'evidence changed' : 'verified';
    return { ...row, repairRound: rounds.get(row.candidateId), workspace: candidate?.workspace, integrity, canResolve: integrity === 'verified' };
  });
  // Finding IDs belong to a worktree. Session-wide repair limits and audits
  // still apply when switching plans. A restart may belong to another tree.
  // Old Gate 3 digests included stale reports from every worktree. Replay
  // that exact layout only to verify an existing decision.
  const scope = legacyDelivery ? undefined : workspace;
  const history = all.filter(row => !scope || !row.workspace || row.workspace === scope);
  const verified = all.filter(row => row.verified);
  const rules = reviewDecision(verified, resumed, scope);
  if (!rules.blocked && verified.some(row => !row.canResolve)) {
    rules.blocked = reviewDecision(verified.map(row => ({ ...row, canResolve: true })), resumed, scope).blocked;
  }
  rules.rounds = Math.max(rules.rounds, used);
  // A later retry or a changed log cannot erase a mandatory failure at the limit.
  const failure = state.results.find(check => (rounds.get(check.candidateId) ?? 0) >= repairLimit
    && candidates.get(check.candidateId)?.checks.some(c => c.id === check.id && !c.optional)
    && failedCheck(check));
  if (failure) rules.blocked ??= repairStop + ' (mandatory check ' + failure.id + ')';
  const localRestart = resumed && all.slice(0, all.findIndex(row => row.assignmentId === resumed) + 1)
    .filter(row => !scope || row.workspace === scope).at(-1)?.assignmentId;
  return { history, rules, resumed: localRestart, failure, checks: current && evidenceFor(current).results };
}

function stillCurrent(state: Ledger, candidate: Candidate): boolean {
  if (candidate.id !== latestCandidate(state, candidate.workspace)?.id) return false;
  try { return candidate.revision === hash(snapshot(candidate.workspace, candidate.files)); }
  catch { return false; } // Preserve the receipt and findings, never assume a missing worktree is current.
}

export function assignmentInputError(ctx: Context, task: Pick<Assignment, 'id' | 'approvalId' | 'documents' | 'provider'> & { digest?: string }) {
  const { documents, digest } = task;
  // Older dispatches also pinned both documents. Only the verification
  // marker and (before mandatory evidence) the check digest were optional.
  if (('documents' in task || digest !== undefined) && (!documents?.requirements || !documents.design ||
    (documents.verifyOnReceipt !== undefined && documents.verifyOnReceipt !== true))) return 'invalid document binding';
  if (task.provider?.sessionFiles) {
    if (!documents?.verifyOnReceipt || documents.inputDigest === undefined) return 'invalid document binding';
    // Older oversized Builder dispatches used only the three original snapshots.
    if (documents.inputDigest !== null && !matches(ctx, workerInputPath(task.provider.instance), documents.inputDigest)) {
      return 'assignment input changed';
    }
  } else if (documents?.inputDigest !== undefined) return 'invalid document binding';
  if (!documents?.verifyOnReceipt) return;
  if (!digest || !matches(ctx, dispatchPath(task.id), digest)) return 'dispatch changed';
  if (!task.approvalId) return 'approval snapshot unavailable';
  let originals;
  try { originals = approvedDocuments(ctx, task.approvalId); }
  catch { return 'approval snapshot unavailable'; }
  for (const kind of ['requirements', 'design'] as const) {
    const expected = sha256(originals[kind]);
    if (documents[kind] !== documentPath(kind, expected) || !matches(ctx, documents[kind], expected)) {
      return kind + ' changed';
    }
  }
}

function reviewInputError(ctx: Context, task: ReviewTask, state: Ledger, candidate: Candidate, evidence?: string) {
  if (task.documents?.inputDigest === null) return 'invalid document binding';
  const error = assignmentInputError(ctx, task);
  if (error) return error;
  const { documents } = task;
  if (documents?.verifyOnReceipt && (!evidence || documents.evidence !== evidence)) return 'missing evidence binding';
  if (evidence && !basisMatches(ctx, evidence, basis(candidate, checkResults(ctx, state, candidate, candidate.id)).digest)) {
    return documents?.verifyOnReceipt ? 'evidence changed on receipt' : 'stale on receipt';
  }
}

export function sealReport(ctx: Context, task: ReviewTask): void {
  const state = ledger(ctx);
  const candidate = state.candidates.find(row => row.id === task.candidateId && row.approvalId === task.approvalId);
  if (!candidate || !isReviewReport(task.report, task.round, task.slot)) throw new Error('Invalid review candidate or report path');
  if (state.reports.some(row => row.assignmentId === task.id)) return;
  const target = localPath(ctx.dir, task.report);
  const staged = task.provider?.reportDraft ? task.provider : undefined;
  const source = staged ? localPath(ctx.dir, draftPath(staged.instance)) : target;
  if (staged && lstatSync(source).nlink !== 1) throw new Error('Invalid Reviewer draft');
  const body = readText(source);
  const findings = parseFindings(task, body);
  if (staged && !findings) throw new Error('A staged report requires a DSQ_REVIEW record');
  // Receipt and acceptance are distinct. Consume the UUID even if the inputs
  // went stale, without letting a later file restoration revive the review.
  const evidence = task.documents?.evidence ?? task.evidence;
  const inputError = reviewInputError(ctx, task, state, candidate, evidence);
  const current = stillCurrent(state, candidate);
  state.reports.push({ assignmentId: task.id, candidateId: candidate.id, revision: candidate.revision, builders: candidate.builders,
    lens: task.lens, slot: task.slot, round: task.round, evidence,
    inputError: current ? inputError : undefined, timely: current && !inputError,
    report: task.report, original: saveOriginal(ctx, body), digest: sha256(body), verified: !!findings, findings: findings ?? [] });
  reviewHistory(ctx, state); // Reject altered finding identities before publishing the record.
  if (staged) {
    // Recover an interrupted publication, never replace a different report.
    if (!present(target)) atomicWriteText(target, body, 'create');
    else if (readText(target) !== body) throw new Error('Reviewer report already exists');
  }
  atomicWriteJson(stateFile(ctx), state);
}

function checkResults(ctx: Context, state: Ledger, plan: Pick<Plan, 'checks' | 'workspace'>, candidateId?: string) {
  const revision = state.candidates.find(item => item.id === candidateId)?.revision;
  const latest = new Map<string, Ledger['results'][number]>();
  for (const check of state.results) if (check.candidateId === candidateId) latest.set(check.id, check);
  const batch = latest.get(plan.checks.find(c => c.action === 'local')?.id ?? '')?.run?.local?.batch;
  return plan.checks.map(definition => {
    const result = latest.get(definition.id);
    if (!result) return { id: definition.id, command: definition.command,
      status: state.results.some(check => check.id === definition.id &&
        state.candidates.some(row => row.id === check.candidateId && row.workspace === plan.workspace)) ? 'stale' : 'missing' };
    const managed = result.source === 'dsq';
    const status = managed !== !!definition.action || (definition.source && definition.source !== result.source) ? 'invalid source'
      : managed && (result.run?.revision !== revision || result.run?.logDigest !== result.digest) ? 'invalid execution'
      : definition.action === 'local' && (!batch || result.run?.local?.batch !== batch) ? 'stale'
      : !managed && !external(result) && !localDirectory(plan.workspace, result.cwd) ? 'cwd changed'
      : !matches(ctx, result.output, result.digest) ? 'output changed'
      : result.run && result.run.outcome !== 'exited' ? result.run.outcome
      : failedCheck(result) ? 'failed'
      : !definition.optional && (result.skipped || result.exitCode === null) ? 'required tests skipped'
      : (definition.action === 'node-test' || definition.counts) && result.exitCode === 0 && result.passed === undefined ? 'missing counts'
      : emptySuccess(result) ? 'no tests ran'
      : result.exitCode === null ? 'skipped' : 'passed';
    const provenance = managed && result.run?.local ? 'Executed by dsq as the local user in a trusted candidate copy (no sandbox).'
      : managed ? 'Executed by dsq in an isolated candidate copy. Temporary directory removed.'
      : external(result) ? 'External evidence. Verify the tested revision and output at human Gate 3.'
      : 'Reported execution in the approved worktree. Not executed by dsq.';
    return { ...result, status, provenance };
  });
}

// Freeze mandatory evidence only. Neither display text nor the report reviewing
// this evidence is part of the Reviewer's input.
function basis(candidate: Candidate, results: ReturnType<typeof checkResults>) {
  const mandatory = results.filter((_, index) => !candidate.checks[index].optional);
  const checks = mandatory.map(check => {
    if (!('provenance' in check)) return check;
    const { provenance, ...facts } = check;
    return facts;
  });
  // Keep old manifests byte-for-byte stable. A later scan cannot describe an earlier candidate.
  const { id: candidateId, workspace, baseline, revision, inspection, changes, builderReproductions } = candidate;
  const worktree = inspection && { baseline, revision, ...inspection, changes,
    acceptedCandidate: candidate.acceptedCandidate, cumulative: candidate.cumulative };
  const contents = JSON.stringify({ candidateId, workspace, checks, worktree, builderReproductions }, null, 2) + '\n';
  // A newly recorded mandatory check also supersedes legacy reports without
  // a digest. Preserve older approvals without inferring timestamps.
  const replaced = mandatory.reduce((max, check) => 'afterReviews' in check ? Math.max(max, check.afterReviews ?? 0) : max, 0);
  return { contents, digest: sha256(contents), missing: checks.find(check => check.status !== 'passed'), mandatory, results, replaced };
}

function basisMatches(ctx: Context, evidence: string, digest: string) {
  return evidence === digest && matches(ctx, evidencePath(digest), digest);
}

export function reviewBasis(ctx: Context, candidate: Candidate) {
  const result = basis(candidate, checkResults(ctx, ledger(ctx), candidate, candidate.id));
  if (result.missing) throw new Error(`Complete mandatory check ${result.missing.id} before review: ${result.missing.status}`);
  return result;
}

// Supplement only the newly sealed input. Historical review and delivery
// digests depend exclusively on their original mandatory evidence.
export function repairContext(ctx: Context, current: Candidate, tasks: Assignment[]) {
  if (!current.repairOf) return;
  const state = ledger(ctx);
  const previous = state.candidates.at(-2);
  const link = linkRepair(current, previous, tasks);
  if (!link || !previous || state.candidates.at(-1)?.id !== current.id) return { unavailable: 'Unverified repair lineage' };
  const proof = basis(previous, checkResults(ctx, state, previous, previous.id));
  const checks = proof.mandatory.map(check => {
    const { id, status } = check;
    if (!('provenance' in check) || (status !== 'failed' && status !== 'passed')) return { id, status };
    const { source, passed, failed, skipped, digest, output } = check;
    return { id, status, source, passed, failed, skipped, digest, output };
  });
  const reports = state.reports.filter(row => row.candidateId === previous.id).map(row => {
    const { original, digest, assignmentId, findings } = row;
    if (!row.verified || !row.timely || !row.evidence || !basisMatches(ctx, row.evidence, proof.digest)
      || original !== 'evidence/' + digest + '.md' || !matches(ctx, original, digest) || !matches(ctx, row.report, digest)) {
      return { assignmentId, unavailable: 'Unverified previous report' };
    }
    return { assignmentId, original, digest, findings: findings.map(({ id, status }) => ({ id, status })) };
  });
  return { ...link, checks, reports };
}

function providerConflict(plan: Plan, tasks: Assignment[]): boolean {
  if (!plan.review.differentProvider) return false;
  const provider = plan.roles.reviewer.provider?.trim().toLowerCase();
  if (!provider || provider === 'unknown') return true;
  return tasks.some(task => {
    if (task.role !== 'builder' || task.workspace !== plan.workspace || !task.approvalId) return false;
    // Send intent and the provider are persisted together. A failure before
    // that transition could not have contributed changes to this worktree.
    if (task.state === 'failed' && !task.provider) return false;
    const builder = task.builderProvider?.trim().toLowerCase();
    return !builder || builder === 'unknown' || builder === provider;
  });
}

// Scope and review stop conditions apply to every write. Missing or stale
// verification evidence may still require a Builder to repair the candidate.
function writeState(ctx: Context, approval: Approval, tasks: Assignment[], legacy = false) {
  const state = ledger(ctx);
  const plan = approval.plan;
  const current = state.baselines.some(base => base.data.workspace === plan.workspace) ? inspect(ctx, state, approval) : undefined;
  const { history, rules, resumed, checks } = reviewHistory(ctx, state, plan.workspace, legacy);
  // This detects net changes beyond the assignments. It cannot identify who wrote a file.
  const sent = tasks.filter(task => task.workspace === plan.workspace && task.approvalId && task.provider);
  const dispatched = new Set(sent.filter(task => task.role === 'builder' &&
    (!current?.following || current.following.has(task.approvalId!))).flatMap(task => task.scope));
  const unattributed = sent.length && current ? current.changed.filter(name =>
    !current.outside.includes(name) && !dispatched.has(path.join(plan.workspace, name))) : [];
  const violations = [...(current?.issues ?? [])];
  if (unattributed.length) violations.push(`Changes outside dispatched scope (unattributed): ${JSON.stringify(unattributed)}`);
  if (rules.blocked) violations.push(rules.blocked);
  const blocked = violations.join('. ') || undefined;
  const candidate = current?.saved;
  const results = candidate && checks ? checks : checkResults(ctx, state, plan);
  const failures = results.filter((row, i) => !plan.checks[i].optional && row.status === 'failed').map(row => row.id);
  const checksPassed = results.every((row, i) => plan.checks[i].optional || row.status === 'passed');
  const open = checksPassed ? rules.unresolved.filter(f => history.some(report => report.candidateId === candidate?.id
    && report.canResolve && report.findings.some(item => item.id === f.id && item.status !== 'resolved'))).map(f => f.id) : [];
  const repair = approval.repairs && !approval.accepted && candidate && !blocked && (failures.length || open.length)
    ? { candidateId: candidate.id, failures, open, prior: repairTask(tasks, candidate)?.id } : undefined;
  return { state, current, history, rules, resumed, unattributed, blocked, checks: results, repair };
}

export function assertCanBuild(ctx: Context, approval: Approval, id?: string): string | undefined {
  const tasks = readAssignments(ctx);
  // A review reads the whole candidate, even though its project write scope is empty.
  // Until collection, we cannot know whether this write is a counted repair.
  const review = tasks.find(task => task.role === 'reviewer' && pending(task)
    && (!task.workspace || task.workspace === approval.plan.workspace));
  if (review) throw new Error('Collect the outstanding review before changing this worktree: ' + review.id);
  const { current, blocked, repair, rules } = writeState(ctx, approval, tasks);
  if (blocked) throw new Error(blocked);
  if (!current || current.uncovered.length) throw new Error('Missing workspace baseline for approved files');
  if (!approval.repairs) return;
  if (approval.accepted) throw new Error('Gate 3 already accepted. Approve a new plan before further work.');
  if (approval.baseBranch?.observed && !tasks.some(t => t.approvalId === approval.id && t.role === 'builder' && t.provider)) {
    const base = observeBase(approval.plan, approval.baseBranch);
    if (base?.status === 'changed' && (!base.overlap || base.overlap.length)) {
      throw new Error('Base branch changed before implementation. Reassess the design and regression coverage before dispatch.');
    }
  }
  // Once a repair starts editing, the old candidate stops matching. The
  // outstanding intent still excludes another Builder until receipt.
  if (tasks.some(task => task.id !== id && pending(task) && (repair || task.repairOf))) {
    throw new Error('Recover ongoing work before a serial repair');
  }
  const lightRepair = approval.lightweight && approval.assignmentId && approval.assignmentId !== id;
  if (!repair) {
    if (lightRepair) throw new Error('Lightweight approval already used. A repair requires current failure evidence.');
    return;
  }
  if (repair.prior && repair.prior !== id) {
    throw new Error('Repair already dispatched for this candidate. Inspect the original result ' + repair.prior);
  }
  if (rules.rounds >= repairLimit) throw new Error(repairStop);
  return repair.candidateId;
}

export function verificationTarget(ctx: Context, approval: Approval, candidateId: string) {
  const tasks = readAssignments(ctx);
  const { current, blocked, checks, state } = writeState(ctx, approval, tasks);
  const candidate = current?.saved;
  if (blocked || !candidate || candidate.id !== candidateId || tasks.some(pending)) {
    throw new Error(blocked || 'Missing or stale candidate, or outstanding assignment');
  }
  const actions = approval.plan.checks.filter(item => item.action);
  if (!actions.length) throw new Error('No automatic check in the approved plan. Use record-checks for reported evidence.');
  const results = checks.filter((_, index) => approval.plan.checks[index].action);
  const result = results.find(row => row.status !== 'passed') ?? results.at(-1)!;
  const checked = new Set(state.results.filter(row => row.run?.local).map(row => row.candidateId));
  const used = state.candidates.filter(row => row.approvalId === approval.id && checked.has(row.id));
  return { candidate, actions, result, results, localRevisions: [...new Set(used.map(row => row.revision))] };
}

function mergeRevisionFindings(history: ReturnType<typeof reviewHistory>['history'],
  rules: ReturnType<typeof reviewHistory>['rules'], revision?: string) {
  if (!revision) return;
  // A fix accepted for B is not evidence that A was ever fixed. When the
  // worktree returns to A, require an explicit disposition for its known issues.
  const sameRevision = history.filter(row => row.verified && row.revision === revision);
  for (const finding of reviewDecision(sameRevision).unresolved) {
    if (!rules.unresolved.some(item => item.id === finding.id)) rules.unresolved.push(finding);
  }
}

// A local read only. The history of an assignment never changes when its evidence ages.
export function deliveryStatus(ctx: Context, approval: Approval, tasks = readAssignments(ctx)) {
  if (approval.legacyDigest) {
    const old = evaluateDelivery(ctx, approval, tasks, true);
    if (old.digest === approval.legacyDigest) return old;
  }
  return evaluateDelivery(ctx, approval, tasks);
}

function evaluateDelivery(ctx: Context, approval: Approval, tasks: Assignment[], legacy = false) {
  const { state, current, history, rules, resumed, unattributed, blocked, checks, repair } = writeState(ctx, approval, tasks, legacy);
  const plan = approval.plan;
  const candidate = current?.saved;
  mergeRevisionFindings(history, rules, current?.revision);
  const reports = history.map(({ assignmentId, candidateId, lens, slot, round, digest, original, report, integrity, findings, evidence }) => {
    const status = candidateId !== candidate?.id ? 'stale' : integrity;
    return { assignmentId, candidateId, lens, slot, round, original, report, digest, status, integrity, findings, evidence };
  });
  const issues: string[] = blocked ? [blocked] : [];
  const outstanding = tasks.filter(pending).map(task => task.id);
  if (outstanding.length) issues.push(`Recover outstanding assignments: ${outstanding.join(', ')}`);
  if (!current) issues.push('No baseline. Dispatch an approved task first.');
  else if (current.uncovered.length) issues.push(`Dispatch an approved task to extend the baseline: ${JSON.stringify(current.uncovered)}`);
  else if (!candidate) issues.push('Candidate missing or stale. Capture the current candidate and repeat verification.');
  if (providerConflict(plan, tasks)) issues.push('Independent model provider not verified for all Builders');
  for (const check of checks) {
    if (!['passed', 'skipped'].includes(check.status)) issues.push(`Check ${check.id}: ${check.status}`);
  }
  const latest = new Map(reports.filter(report => report.status !== 'stale').map(report => [report.lens, report]));
  if ((plan.review.required && !latest.size) || [...latest.values()].some(report => report.status !== 'verified')) {
    issues.push('Current independent review required');
  }
  if (rules.unresolved.length) issues.push(`Unresolved Blocker/Major: ${rules.unresolved.map(item => item.id).join(', ')}`);
  if (rules.unclassified.length) issues.push(`Reviewer recurrence classification required: ${rules.unclassified.join(', ')}`);
  const details = {
    workspace: plan.workspace, approvalId: approval.id, candidateId: candidate?.id, baselineAt: current?.baselineAt,
    generation: candidate?.generation, coverageHistory: current?.coverageHistory, uncovered: current?.uncovered ?? [],
    capturedAt: candidate?.capturedAt, coverage: current?.coverage, git: current?.git,
    changed: current?.changed ?? [], changes: current?.changes ?? [], outside: current?.outside ?? [], unattributed,
    ...(current?.cumulative && { cumulative: current.cumulative, acceptedCandidate: approval.iteration!.checkpoint.candidateId }),
    checks, reports, ...rules, blocked, issues,
  };
  const delivery: Delivery = {
    ready: !issues.length, digest: hash(details),
    summary: [
      `Worktree ${JSON.stringify(plan.workspace)} · Candidate ${candidate?.id ?? 'not captured'}`,
      current?.coverage,
      ...(current?.coverageHistory ?? []).map(batch => `Scope first checked at ${batch.capturedAt}: ${JSON.stringify(batch.files)}`),
      `Changes from baseline (${current?.baselineAt ?? 'not recorded'}): ${JSON.stringify(details.changes)}`,
      ...(details.cumulative ? [`Since accepted candidate ${details.acceptedCandidate}: ${details.changed.length} files · Cumulative: ${JSON.stringify(details.cumulative.changed)}`] : []),
      ...checks.map(check => `Check (reported evidence): ${JSON.stringify(check)}`),
      ...reports.filter(row => row.status !== 'stale').map(row => `Review: ${JSON.stringify(row)}`),
      `Fix rounds: ${rules.rounds} · Outstanding findings: ${JSON.stringify(rules.unresolved)}`,
      ...issues, ...(!issues.length ? ['Ready for human Gate 3 review'] : []),
    ].filter(Boolean).join('\n'),
  };
  // Extra historical context is deliberately outside the signed delivery digest.
  const persistent = persistentFindings(history, rules.unresolved, plan.workspace, resumed);
  return { ...delivery, ...details, lastCandidate: candidateReference(state, plan.workspace), repair,
    ...(approval.baseBranch && { baseBranch: observeBase(plan, approval.baseBranch) }),
    ...(delivery.ready && candidate && { checkpoint: checkpoint(candidateEvidence(state, candidate.id), candidate, checks) }),
    ...(delivery.ready && { deliveryMarker: deliveryMarker(delivery.digest) }),
    ...(persistent.length ? { persistentFindings: persistent } : {}),
    gitDrift: current?.gitDrift ?? [],
    staleChecks: staleCheckIds(state, checks, plan.workspace) };
}

function latestCandidate(state: Ledger, workspace?: string) {
  for (let i = state.candidates.length - 1; i >= 0; i--) {
    if (!workspace || state.candidates[i].workspace === workspace) return state.candidates[i];
  }
}

function candidateReference(state: Ledger, tree?: string) {
  const last = latestCandidate(state, tree);
  if (!last) return;
  const { id, generation, capturedAt, approvalId, workspace } = last;
  return { id, generation, capturedAt, approvalId, workspace };
}

function staleCheckIds(state: Ledger, checks: ReturnType<typeof checkResults>, workspace?: string) {
  const ids = new Set(state.candidates.filter(row => !workspace || row.workspace === workspace).map(row => row.id));
  const current = new Set(checks.filter(check => 'recordedAt' in check && check.status !== 'stale').map(check => check.id));
  return [...new Set(state.results.filter(row => ids.has(row.candidateId) && !current.has(row.id)).map(row => row.id))];
}

// Only a byte-for-byte match of the original delivery can upgrade a pre-0.15.1
// acceptance. Do this before expanding coverage, never by parsing its prose.
export function legacyAcceptance(ctx: Context, plan: Plan, id: string, digest: string) {
  const old = evaluateDelivery(ctx, { id, plan }, readAssignments(ctx), true);
  return old.ready && old.digest === digest ? old.checkpoint : undefined;
}

export function workspaceSummaries(ctx: Context, active: string | undefined, current: ReturnType<typeof deliveryStatus> | undefined,
  accepted: boolean, inspectOthers: boolean) {
  let state: Ledger;
  try { state = ledger(ctx); } catch { return []; }
  return state.baselines.map(base => {
    const { workspace } = base.data;
    try {
      const last = lastAcceptance(ctx, workspace);
      const ref = last && (last.checkpoint ?? (inspectOthers ? legacyAcceptance(ctx, last.plan, last.approvalId, last.digest) : undefined));
      if (current?.workspace === workspace) return {
        workspace, acceptance: accepted ? 'accepted' : 'in_progress', verified: true, baseBranch: current.baseBranch,
        acceptedCandidate: ref?.candidateId, incremental: current.changed.length,
        cumulative: (current.cumulative ?? current).changed.length,
      };
      if (!last) return { workspace, acceptance: 'in_progress' };
      const candidate = ref && state.candidates.find(item => item.id === ref.candidateId);
      if (!ref || !candidate || active === workspace) return { workspace, acceptance: 'unverified' };
      const previous = acceptedSnapshot(ctx, state, base, { decision: last.decision, checkpoint: ref });
      const view = inspectOthers && snapshot(workspace, coverageOf(ctx, state, base, []).covered);
      const changed = view && compareSnapshots(previous.data, view, []);
      const drift = changed && (changed.changed.length || changed.gitDrift.length);
      const newerWork = last.superseded || previous.newerEvidence || latestCandidate(state, workspace) !== candidate;
      return { workspace, acceptance: drift || newerWork ? 'in_progress' : 'accepted',
        baseBranch: inspectOthers && last.baseBranch ? observeBase(last.plan, last.baseBranch) : last.baseBranch,
        verified: inspectOthers, acceptedCandidate: ref.candidateId, incremental: changed ? changed.changed.length : undefined,
        cumulative: (view ? compareSnapshots(base.data, view, []) : candidate.cumulative ?? candidate).changed.length };
    } catch (error) {
      return { workspace, acceptance: 'unverified', problem: String(error) };
    }
  });
}

interface WorkspaceContinuity {
  workspace?: string;
  baselineAt?: string;
  git?: Snapshot['git'];
  changed: string[];
  changes: ReturnType<typeof compareSnapshots>['changes'];
  outsideApproved: string[];
  outsideDraft?: string[];
  gitDrift: string[];
  lastCandidate?: ReturnType<typeof candidateReference>;
  staleChecks: string[];
  staleReviews: string[];
  unresolved: Finding[];
  persistentFindings?: string[];
  blocked?: string;
}

// A historical scan never produces an approval, candidate or delivery digest.
export function workspaceContinuity(ctx: Context, referencePlan?: Plan, draftFiles?: string[],
  delivery?: ReturnType<typeof deliveryStatus>): WorkspaceContinuity {
  const view: WorkspaceContinuity = { workspace: referencePlan?.workspace, changed: [], changes: [], outsideApproved: [],
    gitDrift: [], staleChecks: [], staleReviews: [], unresolved: [] };
  try {
    if (delivery) {
      const { workspace, baselineAt, git, changed, changes, outside, gitDrift, lastCandidate, staleChecks, reports, unresolved, blocked } = delivery;
      Object.assign(view, { workspace, baselineAt, git, changed, changes, outsideApproved: outside, gitDrift, lastCandidate,
        staleChecks, staleReviews: reports.filter(row => row.status === 'stale').map(row => row.assignmentId), unresolved, blocked });
      if (delivery.persistentFindings) view.persistentFindings = delivery.persistentFindings;
    } else {
      const state = ledger(ctx);
      view.lastCandidate = candidateReference(state, referencePlan?.workspace);
      const { history, rules, resumed } = reviewHistory(ctx, state, referencePlan?.workspace);
      view.unresolved = rules.unresolved;
      view.blocked = rules.blocked;
      view.staleChecks = staleCheckIds(state, [], referencePlan?.workspace);
      view.staleReviews = history.map(row => row.assignmentId);
      const workspace = referencePlan?.workspace ?? view.lastCandidate?.workspace ?? state.baselines.at(-1)?.data.workspace;
      const base = state.baselines.find(item => item.data.workspace === workspace);
      if (!base) return view;
      view.workspace = base.data.workspace;
      view.baselineAt = base.capturedAt;
      const allowed = referencePlan?.files ?? [];
      const { covered } = coverageOf(ctx, state, base, allowed);
      const current = snapshot(base.data.workspace, covered);
      mergeRevisionFindings(history, rules, hash(current));
      const persistent = persistentFindings(history, rules.unresolved, base.data.workspace, resumed);
      if (persistent.length) view.persistentFindings = persistent;
      const last = lastAcceptance(ctx, base.data.workspace);
      const prior = last?.checkpoint && acceptedSnapshot(ctx, state, base, { decision: last.decision, checkpoint: last.checkpoint });
      const { changed, changes, outside, gitDrift, issues } = compareSnapshots(prior?.data ?? base.data, current, allowed);
      view.git = current.git;
      view.changed = changed;
      view.changes = changes;
      view.outsideApproved = outside;
      view.gitDrift = gitDrift;
      view.blocked = [...issues, rules.blocked].filter(Boolean).join('. ') || undefined;
    }
    if (draftFiles) {
      const permitted = new Set(explicitPaths(draftFiles));
      view.outsideDraft = view.changed.filter(name => !permitted.has(name));
    }
  } catch (error) {
    view.blocked = [view.blocked, 'Cannot inspect workspace history: ' + String(error)].filter(Boolean).join('. ');
  }
  return view;
}

export function retrospectiveRequest(ctx: Context, approval: Approval) {
  const state = ledger(ctx);
  const { rules, failure } = reviewHistory(ctx, state, approval.plan.workspace);
  if (!rules.blocked) throw new Error('No pending invariant audit or retrospective');
  const after = state.reports.filter(row => row.verified).at(-1)?.assignmentId ?? failure?.candidateId;
  if (!after) throw new Error('Missing retrospective evidence');
  const body = readText(localPath(ctx.dir, 'retrospective.md'));
  if (!body.trim()) throw new Error('Add the invariant audit or retrospective to retrospective.md');
  const summary = [
    `Resume repairs for ${ctx.sessionId} · Gate 2 ${approval.id} after ${after}?`, rules.blocked,
    ...(failure ? [`Candidate ${failure.candidateId} · ${failure.id} · ${failure.output} · SHA-256 ${failure.digest}`] : []),
    JSON.stringify(rules.unresolved), 'retrospective.md', body,
  ].join('\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?');
  const candidateId = state.candidates.at(-1)?.id;
  return { digest: hash([approval.id, after, rules, body, ...(failure ? [failure, candidateId] : [])]), summary, after, candidateId, body };
}

export function acknowledgeRetrospective(ctx: Context, approval: Approval, expectedDigest: string) {
  const request = retrospectiveRequest(ctx, approval);
  if (request.digest !== expectedDigest) throw new Error('Retrospective changed. Read it again before confirming.');
  const state = ledger(ctx);
  const original = saveOriginal(ctx, request.body);
  state.restarts.push({ after: request.after, candidateId: request.candidateId, original, digest: sha256(request.body), confirmedAt: new Date().toISOString() });
  atomicWriteJson(stateFile(ctx), state);
}
