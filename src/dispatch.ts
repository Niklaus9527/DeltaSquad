import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteText, type RoleId } from './config.js';
import { approvedPlan, bindLightweight, type Context } from './control/approvals.js';
import { assertScopedFile, overlaps } from './scope.js';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function snapshot(dir: string, relative: string, contents: string): void {
  const file = path.join(dir, relative);
  if (realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error('Invalid snapshot directory');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) atomicWriteText(file, contents);
  else if (!existing.isFile() || readFileSync(file, 'utf8') !== contents) throw new Error('Immutable assignment snapshot mismatch');
}

export function readHandoff(session: { dir: string; workspace: string }, role: RoleId, slot: number) {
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
  const report = role === 'auditor' ? field('report') : undefined;
  const round = role === 'auditor' ? Number(field('round')) : undefined;
  const lens = role === 'auditor' ? field('lens')?.trim() : undefined;
  if (role === 'auditor' && (!round || !Number.isSafeInteger(round) || round < 1 || String(round) !== field('round')
    || !lens || report !== `reports/r${round}-a${slot}.md`)) throw new Error('Auditor review fields are invalid');
  return { id, dir, source, file, scope, text, report, round, lens, role, slot, hash: digest(text) };
}

export function prepareDispatch(session: Context, handoff: ReturnType<typeof readHandoff>, candidateId?: string) {
  const { id, dir, file, text, source, hash, role, slot, round, lens, report } = handoff;
  const builderId = role === 'builder' ? id : undefined;
  const approval = approvedPlan(session, builderId);
  const { plan, requirements, design } = approval;
  const allowed = new Set(plan.files.map(f => assertScopedFile(plan.workspace, f)));
  const scope = handoff.scope.map(f => assertScopedFile(plan.workspace, f));
  if (scope.some((f, i) => !allowed.has(f) || scope.slice(0, i).some(other => overlaps(f, other)))) {
    throw new Error('Handoff requires distinct files within the approved scope');
  }
  const documents = {
    requirements: 'handoffs/requirements-' + digest(requirements) + '.md',
    design: 'handoffs/design-' + digest(design) + '.md',
  };
  const message = JSON.stringify({
    assignment_id: id, role, slot, handoff: 'handoffs/dispatch-' + id + '.md', source, digest: hash,
    ...documents, candidateId, round, lens, report,
    instruction: 'Paths from DELTASQUAD_SESSION_DIR. Verify SHA-256. Emit DSQ_RESULT JSON.',
  });
  if (Buffer.byteLength(message, 'utf8') >= 900) throw new Error('Dispatch must be under 900 UTF-8 bytes. Shorten the review lens.');

  function seal() {
    const current = approvedPlan(session, builderId);
    if (current.id !== approval.id || realpathSync(file) !== file || readFileSync(file, 'utf8') !== text) {
      throw new Error('Approval or handoff changed during startup');
    }
    for (const f of handoff.scope) assertScopedFile(plan.workspace, f);
    snapshot(dir, 'handoffs/dispatch-' + id + '.md', text);
    snapshot(dir, documents.requirements, requirements);
    snapshot(dir, documents.design, design);
    if (builderId && current.lightweight) bindLightweight(session, current.id, builderId);
  }
  return { id, approval, scope, report, message, seal, documents };
}
