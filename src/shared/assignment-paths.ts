import path from 'node:path';
import type { WorkerRole } from '../core/ports/agent.js';
import { isSlotNumber, isUuid } from './validation.js';

// Keep dispatch references portable. Convert to a native path only at the filesystem boundary.
export function handoffPath(role: WorkerRole, slot: number): string {
  if (!isSlotNumber(slot)) throw new Error('Worker slot must be 1–99');
  return `handoffs/${role === 'builder' ? 'b' : 'r'}${slot}.md`;
}

export const dispatchPath = (id: string) => `handoffs/dispatch-${id}.md`;
export const documentPath = (kind: 'requirements' | 'design', digest: string) => `handoffs/${kind}-${digest}.md`;
export const evidencePath = (digest: string) => `handoffs/evidence-${digest}.json`;

// Keep the usual slot and one alternative available without a directory grant.
export const advisorDrafts = ['01-requirements.md', '02-design.md', '03-review.md', 'plan.json',
  ...[1, 2].flatMap(slot => [handoffPath('builder', slot), handoffPath('reviewer', slot)])] as const;

export function launchSettings(instance: string) {
  if (!isUuid(instance)) throw new Error('Invalid provider instance');
  return `control/permissions-${instance}.json`;
}

export function advisorFiles(instance: string) {
  if (!isUuid(instance)) throw new Error('Invalid Advisor instance');
  return { request: `requests/${instance}/request.json`, response: `control/advisor-${instance}.json` };
}

export function builderScratch(instance: string) {
  if (!isUuid(instance)) throw new Error('Invalid Builder instance');
  return 'scratch/' + instance;
}

export function workerInputPath(instance: string): string {
  if (!isUuid(instance)) throw new Error('Invalid worker instance');
  return `handoffs/input-${instance}.md`;
}

export function draftPath(instance: string): string {
  if (!isUuid(instance)) throw new Error('Invalid Reviewer instance');
  return `reports/.incoming/${instance}.md`;
}

export function assertDraftTarget(dir: string, file: string) {
  const expected = path.join(path.dirname(dir), draftPath(path.basename(file, '.md')));
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir || path.basename(dir) !== 'reports' || file !== expected) {
    throw new Error('Invalid Reviewer draft path');
  }
}

export function isReviewReport(report: unknown, round: number | undefined, slot: number): report is string {
  return round !== undefined && Number.isSafeInteger(round) && round > 0 && isSlotNumber(slot)
    && report === `reports/round-${round}-r${slot}.md`;
}
