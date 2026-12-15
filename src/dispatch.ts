import { isUtf8 } from 'node:buffer';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteText, type WorkerRole } from './config.js';
import { builderInputPath, dispatchPath, documentPath, evidencePath, handoffPath, isReviewReport } from './shared/assignment-paths.js';
import { approvedPlan, bindLightweight, type Context } from './control/approvals.js';
import { reviewBasis, type captureCandidate } from './control/evidence.js';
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
  const text = bytes.toString('utf8');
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

export function dispatchScope(approval: Approval, handoff: ReturnType<typeof readHandoff>) {
  const scope = scopedFiles(approval.plan.workspace, handoff.scope);
  const allowed = new Set(approval.scope);
  if (scope.some(file => !allowed.has(file))) throw new Error('Handoff requires distinct files within the approved scope');
  return scope;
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
  const encode = (files?: string[]) => JSON.stringify({
    assignment_id: id, role, slot, handoff: dispatchPath(id), source, digest: hash,
    ...documents, files, candidateId: candidate?.id, round, lens, report,
    instruction: evidence || files
      ? 'Paths from DELTASQUAD_SESSION_DIR. DSQ verifies SHA-256. Emit DSQ_RESULT JSON.'
      : 'Paths from DELTASQUAD_SESSION_DIR. Verify SHA-256. Emit DSQ_RESULT JSON.',
  });
  // Bind the complete write scope before edits. A large assignment keeps the
  // original pre-edit hash check rather than sending a partial file list.
  const scoped = role === 'builder' ? encode(handoff.scope) : undefined;
  const includeFiles = scoped !== undefined && Buffer.byteLength(scoped, 'utf8') < 900;
  const message = includeFiles ? scoped : encode();
  if (Buffer.byteLength(message, 'utf8') >= 900) throw new Error('Dispatch must be under 900 UTF-8 bytes. Shorten the review lens.');

  function seal(builderInstance?: string) {
    // The session lock guards DSQ state, not edits to the drafts during a worktree scan.
    const current = approvedPlan(session, role === 'builder' ? id : undefined);
    if (current.id !== approval.id || realpathSync(file) !== file || !readFileSync(file).equals(Buffer.from(text))) {
      throw new Error('Approval or handoff changed during startup');
    }
    dispatchScope(current, handoff);
    if (candidate && evidence) {
      if (reviewBasis(session, candidate).digest !== evidence.digest) throw new Error('Evidence changed before review dispatch');
      snapshot(dir, evidencePath(evidence.digest), evidence.contents);
    }
    snapshot(dir, dispatchPath(id), text);
    snapshot(dir, documents.requirements, requirements);
    snapshot(dir, documents.design, design);
    // A prewarmed process knows its input path but never chooses its contents.
    // The immutable snapshots remain the authority for recovery.
    const bindings: NonNullable<Assignment['documents']> = { ...documents, verifyOnReceipt: true };
    if (role === 'builder' && builderInstance) {
      const input = includeFiles ? [`# ${dispatchPath(id)}`, text, `# ${documents.requirements}`, requirements,
        `# ${documents.design}`, design, ''].join('\n\n') : '';
      atomicWriteText(path.join(dir, builderInputPath(builderInstance)), input);
      bindings.inputDigest = includeFiles ? sha256(input) : null;
    }
    if (role === 'builder' && current.lightweight) bindLightweight(session, current.id, id);
    return bindings;
  }
  return { message, seal };
}
