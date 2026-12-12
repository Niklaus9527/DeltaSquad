import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, atomicWriteText, canonicalWorkspace, type RoleId } from './config.js';

const requirements = '01-requirements.md';
const design = '02-design.md';
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export interface ApprovalInput {
  gate?: 1 | 2;
  lightweight?: boolean;
  approver?: string;
  evidence: string;
}

interface Approval {
  approver: string;
  evidence: string;
  approvedAt: string;
  documents: Record<string, string>;
  gate1?: 'approved';
  gate2?: 'approved';
  lightweight?: true;
  assignmentId?: string;
}

function readApproval(dir: string): Approval {
  const file = path.join(dir, 'approval.json');
  if (!existsSync(file)) throw new Error('Human Gate 1 approval is missing');
  const approval: Approval = JSON.parse(readFileSync(file, 'utf8'));
  if (!approval || typeof approval.approver !== 'string' || !approval.approver.trim()
    || typeof approval.evidence !== 'string' || !approval.evidence.trim()
    || typeof approval.approvedAt !== 'string' || !Number.isFinite(Date.parse(approval.approvedAt))) {
    throw new Error('Human approval evidence is missing or invalid');
  }
  return approval;
}

function checkRequirements(approval: Approval, hash: string): void {
  if (approval.lightweight || approval.gate1 !== 'approved' || approval.documents?.[requirements] !== hash) {
    throw new Error('Human Gate 1 approval is missing or stale');
  }
}

// Only Gate 2 extends an existing approval. A new Gate 1 or lightweight decision starts over.
export function writeApproval(dir: string, input: ApprovalInput): Approval {
  const approver = input.approver ?? 'user';
  if (!input.evidence?.trim() || !approver.trim()) throw new Error('Approval requires an approver and evidence');
  if (input.lightweight ? input.gate !== undefined : input.gate !== 1 && input.gate !== 2) {
    throw new Error('Choose gate 1, gate 2, or lightweight approval');
  }
  const hash = digest(readFileSync(path.join(dir, requirements), 'utf8'));
  const approval: Approval = { approver, evidence: input.evidence, approvedAt: new Date().toISOString(), documents: { [requirements]: hash } };
  if (input.lightweight) approval.lightweight = true;
  else approval.gate1 = 'approved';
  if (input.gate === 2) {
    checkRequirements(readApproval(dir), hash);
    approval.gate2 = 'approved';
  }
  if (input.gate !== 1) approval.documents[design] = digest(readFileSync(path.join(dir, design), 'utf8'));
  atomicWriteJson(path.join(dir, 'approval.json'), approval);
  return approval;
}

function approvedDocuments(dir: string, id: string) {
  const approval = readApproval(dir);
  const req = readFileSync(path.join(dir, requirements), 'utf8');
  const plan = readFileSync(path.join(dir, design), 'utf8');
  const reqHash = digest(req), planHash = digest(plan);
  if (approval.lightweight === true) {
    if (approval.assignmentId !== undefined && approval.assignmentId !== id) throw new Error('Lightweight approval already used for another assignment');
    if (approval.gate1 || approval.gate2 || approval.documents?.[requirements] !== reqHash || approval.documents?.[design] !== planHash) {
      throw new Error('Lightweight approval is stale');
    }
  } else {
    checkRequirements(approval, reqHash);
    if (approval.gate2 !== 'approved' || approval.documents?.[design] !== planHash) throw new Error('Human Gate 2 approval is missing or stale');
  }
  return { approval, req, plan, reqHash, planHash };
}

function snapshot(dir: string, relative: string, contents: string): void {
  const file = path.join(dir, relative);
  if (realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error('Invalid snapshot directory');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) atomicWriteText(file, contents);
  else if (!existing.isFile() || readFileSync(file, 'utf8') !== contents) throw new Error('Immutable assignment snapshot mismatch');
}

// New files have no realpath. Check every existing component without following
// links, including dangling links and junctions, before reserving or sending.
function checkBuilderPath(workspace: string, file: string): void {
  if (!statSync(workspace).isDirectory() || canonicalWorkspace(workspace) !== workspace) {
    throw new Error('Builder workspace must remain a canonical directory');
  }
  const relative = path.relative(workspace, file);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Scope leaves the workspace');
  }
  let current = workspace;
  const parts = relative.split(path.sep);
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) break;
    if (entry.isSymbolicLink()) throw new Error('Builder scope must not contain symlink aliases');
    if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) {
      throw new Error('Builder scope requires concrete files');
    }
  }
}

function readHandoff(session: { dir: string; workspace: string }, role: RoleId, slot: number) {
  const dir = realpathSync(session.dir);
  const source = `handoffs/${role === 'builder' ? 'b' : 'a'}${slot}.md`;
  const file = path.join(dir, source);
  if (realpathSync(file) !== file || !statSync(file).isFile()) throw new Error('Handoff must be a canonical file inside this session');
  const text = readFileSync(file, 'utf8');
  const field = (name: string) => {
    const values = [...text.matchAll(new RegExp(`^${name}: ([^\\r\\n]+)$`, 'gm'))];
    if (values.length > 1) throw new Error(`Duplicate handoff field: ${name}`);
    return values[0]?.[1];
  };
  const id = field('assignment_id');
  if (!id || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
    || field('role') !== role || field('slot') !== String(slot)) throw new Error('Handoff assignment, role or slot is invalid');
  const scope: string[] = role === 'builder' ? JSON.parse(field('files') || 'null') : [];
  if (!Array.isArray(scope) || (role === 'builder' && !scope.length) || scope.some(file => typeof file !== 'string'
    || path.isAbsolute(file) || file.split(/[\\/]/).some(part => !part || part === '..' || part === '.'))) throw new Error('Builder handoff requires explicit relative files');
  const canonicalScope = scope.map(file => {
    const candidate = path.resolve(session.workspace, file);
    checkBuilderPath(session.workspace, candidate);
    return process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  });
  const report = role === 'auditor' ? field('report') : undefined;
  const round = role === 'auditor' ? field('round') : undefined;
  const lens = role === 'auditor' ? field('lens')?.trim() : undefined;
  if (role === 'auditor' && (!/^[1-9]\d*$/.test(round || '') || !Number.isSafeInteger(Number(round)) || !lens
    || report !== `reports/r${round}-a${slot}.md`)) throw new Error('Auditor review fields are invalid');

  return { id, dir, file, text, source, scope: canonicalScope, report, round, lens };
}

export function prepareDispatch(session: { dir: string; workspace: string }, role: RoleId, slot: number) {
  const { id, dir, file, text, source, scope, report, round, lens } = readHandoff(session, role, slot);
  const documents = approvedDocuments(dir, id);
  const hash = digest(text);
  const handoff = `handoffs/dispatch-${id}.md`;
  const requirementsFile = `handoffs/requirements-${documents.reqHash}.md`;
  const designFile = `handoffs/design-${documents.planHash}.md`;
  const message = JSON.stringify({
    assignment_id: id, role, slot, handoff, source, digest: hash,
    requirements: requirementsFile, design: designFile, round: round ? Number(round) : undefined, lens, report,
    instruction: 'Resolve paths from DELTASQUAD_SESSION_DIR. Verify SHA-256 snapshots. Emit DSQ_RESULT JSON.',
  });
  if (Buffer.byteLength(message, 'utf8') >= 900) throw new Error('Dispatch must be under 900 UTF-8 bytes. Shorten the review lens.');

  // Run under the session lock after provider startup, immediately before persisting send intent.
  const seal = () => {
    const current = approvedDocuments(dir, id);
    if (JSON.stringify(documents.approval) !== JSON.stringify(current.approval)
      || realpathSync(file) !== file || readFileSync(file, 'utf8') !== text) throw new Error('Approval or handoff changed during startup');
    for (const target of scope) checkBuilderPath(session.workspace, target);
    snapshot(dir, handoff, text);
    snapshot(dir, requirementsFile, documents.req);
    snapshot(dir, designFile, documents.plan);
    if (current.approval.lightweight) atomicWriteJson(path.join(dir, 'approval.json'), { ...current.approval, assignmentId: id });
  };
  return { id, scope, report, digest: hash, message, seal,
    documents: { requirements: requirementsFile, design: designFile } };
}
