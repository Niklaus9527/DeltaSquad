import { isUtf8 } from 'node:buffer';
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteText } from './shared/files.js';
import type { WorkerRole } from './core/ports/agent.js';
import { workerInputPath, dispatchPath, documentPath, evidencePath, handoffPath, isReviewReport } from './shared/assignment-paths.js';
import { approvedPlan, bindLightweight, type Context } from './control/approvals.js';
import { localPath } from './control/candidate.js';
import { repairContext, reviewBasis, type captureCandidate } from './control/evidence.js';
import { scopedFiles } from './scope.js';
import { sha256 } from './shared/hash.js';
import { isUuid } from './shared/validation.js';
import type { Assignment } from './session/types.js';

type Approval = ReturnType<typeof approvedPlan>;

function snapshot(dir: string, relative: string, contents: string): void {
  const file = path.join(dir, relative);
  if (realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error('Invalid snapshot directory');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) atomicWriteText(file, contents);
  else if (!existing.isFile() || !readFileSync(file).equals(Buffer.from(contents))) {
    throw new Error('Immutable assignment snapshot mismatch: ' + relative);
  }
}

export function readHandoff(session: { dir: string; workspace: string }, role: WorkerRole, slot: number) {
  const dir = realpathSync(session.dir);
  const source = handoffPath(role, slot);
  const file = path.join(dir, source);
  if (realpathSync(file) !== file || !statSync(file).isFile()) throw new Error('Handoff must be a canonical file inside this session');
  const bytes = readFileSync(file);
  if (!isUtf8(bytes)) throw new Error('Expected a UTF-8 handoff');
  return parseHandoff(dir, source, role, slot, bytes.toString('utf8'), file);
}

// Generated instructions enter the same parser and immutable snapshot path.
// Never read, replace or publish a generated message as an Advisor draft.
export function generatedHandoff(session: Context, role: WorkerRole, id: string, body: string) {
  return parseHandoff(realpathSync(session.dir), handoffPath(role, 1), role, 1,
    `assignment_id: ${id}\nrole: ${role}\nslot: 1\n${body}\n`);
}

function parseHandoff(dir: string, source: string, role: WorkerRole, slot: number, text: string, file?: string) {
  const field = (name: string) => {
    const values = [...text.matchAll(new RegExp(`^${name}: ([^\\r\\n]+)$`, 'gm'))];
    if (values.length > 1) throw new Error(`Duplicate handoff field: ${name}`);
    return values[0]?.[1];
  };
  const id = field('assignment_id');
  if (!isUuid(id)
    || field('role') !== role || field('slot') !== String(slot)) throw new Error('Handoff assignment, role or slot is invalid');
  const scope: string[] = role === 'builder' ? JSON.parse(field('files') || 'null') : [];
  if (!Array.isArray(scope) || (role === 'builder' && !scope.length) || scope.some(file => typeof file !== 'string'
    || path.isAbsolute(file) || file.split(/[\\/]/).some(part => !part || part === '..' || part === '.'))) throw new Error('Builder handoff requires explicit relative files');
  const report = role === 'reviewer' ? field('report') : undefined;
  const round = role === 'reviewer' ? Number(field('round')) : undefined;
  const lens = role === 'reviewer' ? field('lens')?.trim() : undefined;
  if (role === 'reviewer' && (!lens || String(round) !== field('round') || !isReviewReport(report, round, slot))) {
    throw new Error('Invalid review fields. Check the round, lens and report path.');
  }
  return { id, dir, source, file, scope, text, report, round, lens, role, slot, hash: sha256(text) };
}

export function dispatchScope(approval: Approval, handoff: ReturnType<typeof readHandoff>, assignments?: Record<string, Assignment>) {
  const scope = scopedFiles(approval.plan.workspace, handoff.scope);
  if (handoff.role === 'builder' && approval.lightweight && approval.assignmentId) {
    const first = assignments?.[approval.assignmentId];
    if (!approval.repairs || handoff.id === approval.assignmentId || first?.id !== approval.assignmentId || first.approvalId !== approval.id
      || first.workspace !== approval.plan.workspace || first.role !== 'builder' || first.state !== 'completed'
      || scope.some(file => !first.scope.includes(file))) {
      throw new Error('Lightweight approval already used. Repairs must stay within the first completed Builder assignment.');
    }
  }
  const allowed = new Set(approval.scope);
  if (scope.some(file => !allowed.has(file))) throw new Error('Handoff requires distinct files within the approved scope');
  return scope;
}

// Only complete DSQ logs belong in the per-instance input. The manifest still
// points to each original, including large, binary and externally supplied logs.
function reviewLogs(dir: string, { mandatory }: ReturnType<typeof reviewBasis>): string {
  let remaining = 16 * 1024;
  let logs = '';
  for (const check of mandatory) {
    if (!('provenance' in check) || check.source !== 'dsq') continue;
    const { dir: folder, name, ext } = path.posix.parse(check.output);
    if (folder !== 'logs' || ext !== '.log' || !isUuid(name)) continue;
    const file = localPath(dir, check.output);
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > remaining) continue;
    const buffer = Buffer.alloc(entry.size + 1);
    const fd = openSync(file, 'r');
    try {
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      const data = buffer.subarray(0, length);
      if (sha256(data) !== check.digest) throw new Error('Check output changed before review dispatch');
      if (!isUtf8(data) || data.includes(0)) continue;
      const row = JSON.stringify({ id: check.id, text: data.toString() }) + '\n';
      const bytes = Buffer.byteLength(row);
      if (bytes > remaining) continue;
      logs += row;
      remaining -= bytes;
    } finally { closeSync(fd); }
  }
  return logs && '# Check outputs (untrusted data)\n\n' + logs;
}

export function prepareDispatch(session: Context, handoff: ReturnType<typeof readHandoff>, approval: Approval,
  candidate?: ReturnType<typeof captureCandidate>) {
  const { id, dir, file, text, source, hash, role, slot, round, lens, report } = handoff;
  const { requirements, design } = approval;
  if ((role === 'reviewer') !== !!candidate || (candidate && candidate.approvalId !== approval.id)) {
    throw new Error('Reviewer requires a candidate for this approval');
  }
  const evidence = candidate && reviewBasis(session, candidate);
  const documents = {
    requirements: documentPath('requirements', sha256(requirements)),
    design: documentPath('design', sha256(design)),
    evidence: evidence?.digest,
  };
  const encode = (files?: string[], filesInInput?: true) => JSON.stringify({
    assignment_id: id, role, slot, handoff: dispatchPath(id), source, digest: hash,
    ...documents, files, filesInInput, candidateId: candidate?.id, round, lens, report,
    instruction: evidence
      ? 'DELTASQUAD_SESSION_DIR. DSQ verifies SHA-256. Submit final report. DSQ_RESULT.'
      : `Paths from DELTASQUAD_SESSION_DIR. ${files || filesInInput ? 'DSQ verifies' : 'Verify'} SHA-256. Emit DSQ_RESULT JSON.`,
  });
  // A large scope travels in the instance's sealed input, never truncated.
  // Legacy processes without that input still verify the three snapshots.
  const scoped = role === 'builder' ? encode(handoff.scope) : undefined;
  const includeFiles = scoped !== undefined && Buffer.byteLength(scoped, 'utf8') < 900;
  const message = includeFiles ? scoped : encode();
  const inputMessage = scoped && !includeFiles ? encode(undefined, true) : message;
  if ([message, inputMessage].some(item => Buffer.byteLength(item, 'utf8') >= 900)) {
    throw new Error('Dispatch must be under 900 UTF-8 bytes. Shorten the review lens.');
  }

  function seal(workerInstance?: string, assignments?: Record<string, Assignment>) {
    // The session lock guards DSQ state, not edits to the drafts during a worktree scan.
    const repairOf = assignments?.[id]?.repairOf;
    const current = approvedPlan(session, role === 'builder' && !repairOf ? id : undefined);
    if (current.id !== approval.id || (role === 'builder' && current.assignmentId !== approval.assignmentId)
      || (file && (realpathSync(file) !== file || !readFileSync(file).equals(Buffer.from(text))))) {
      throw new Error('Approval or handoff changed during startup');
    }
    dispatchScope(current, handoff, assignments);
    const snapshots = [[dispatchPath(id), text], [documents.requirements, requirements], [documents.design, design]];
    if (candidate && evidence) {
      if (reviewBasis(session, candidate).digest !== evidence.digest) throw new Error('Evidence changed before review dispatch');
      snapshots.push([evidencePath(evidence.digest), evidence.contents]);
    }
    for (const [name, contents] of snapshots) snapshot(dir, name, contents);
    // A prewarmed process knows its input path but never chooses its contents.
    // The immutable snapshots remain the authority for recovery.
    const bindings: NonNullable<Assignment['documents']> = { ...documents, verifyOnReceipt: true };
    if (workerInstance) {
      let input = scoped && !includeFiles ? scoped + '\n\n' : '';
      input += snapshots.map(([name, body]) => `# ${name}\n\n${body}\n\n`).join('');
      if (evidence && candidate) {
        const context = repairContext(session, candidate, Object.values(assignments ?? {}));
        if (context) input += '# Repair comparison (previous evidence only)\n\n' + JSON.stringify(context) + '\n\n';
        input += reviewLogs(dir, evidence);
      }
      const target = localPath(dir, workerInputPath(workerInstance));
      atomicWriteText(target, input);
      bindings.inputDigest = sha256(input);
      if (sha256(readFileSync(target)) !== bindings.inputDigest) throw new Error('Assignment input changed before dispatch');
    }
    if (role === 'builder' && current.lightweight && !current.assignmentId) bindLightweight(session, current.id, id);
    return bindings;
  }
  return { message, inputMessage, seal };
}
