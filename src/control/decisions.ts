export const repairLimit = 3;
export const repairStop = 'Design & Root-Cause Retrospective required after three fix rounds';

export interface Finding {
  id: string;
  category: string;
  severity: 'Blocker' | 'Major' | 'Minor';
  status: 'open' | 'resolved' | 'recurred';
  summary: string;
}

export interface Review {
  workspace?: string;
  assignmentId: string;
  revision: string;
  builders: string[];
  findings: Finding[];
  timely?: boolean;
  canResolve?: boolean;
  repairRound?: number;
}

function* uniqueReviews<T extends Review>(reviews: readonly T[]) {
  const seen = new Set<string>();
  for (const review of reviews) {
    if (seen.has(review.assignmentId)) continue;
    seen.add(review.assignmentId);
    yield review;
  }
}

type Observation = Review & { inputError?: string };

/** A hint about observed revisions, independent of who changed the code. */
export function persistentFindings(history: readonly Observation[], unresolved: readonly Finding[],
  workspace: string, resumedAfter?: string): string[] {
  const ids = new Set(unresolved.filter(item => item.status === 'open' && item.severity !== 'Minor').map(item => item.id));
  if (!ids.size) return [];
  const groups: { revision: string; open: Map<string, boolean> }[] = [];
  let observing = !resumedAfter;
  for (const review of uniqueReviews(history)) {
    if (!observing) {
      observing = review.assignmentId === resumedAfter;
      continue;
    }
    // Late reports are not new observations. Invalid inputs on a current
    // candidate still mark that revision, but the report cannot vote.
    if (!review.timely && !review.inputError) continue;
    if (!review.workspace || !review.revision) {
      groups.length = 0;
      continue;
    }
    if (review.workspace !== workspace) continue;
    let group = groups.at(-1);
    if (review.revision !== group?.revision) {
      group = { revision: review.revision, open: new Map() };
      groups.push(group);
      if (groups.length > 3) groups.shift();
    }
    // Damaged evidence leaves a gap. Within one revision a valid conflicting
    // observation vetoes the ID regardless of the order of the review lenses.
    if (!review.canResolve || !review.timely) continue;
    for (const item of review.findings) {
      if (!ids.has(item.id) || group.open.get(item.id) === false) continue;
      group.open.set(item.id, item.status === 'open' && item.severity !== 'Minor');
    }
  }
  if (new Set(groups.map(group => group.revision)).size !== 3) return [];
  return [...ids].filter(id => groups.every(group => group.open.get(id))).sort();
}

/** Count only an implementation followed by a review, never a poll or a second
 * opinion on the same revision. A human restart opens another repair budget
 * but does not dispose of outstanding findings. */
export function reviewDecision(reviews: Review[], resumedAfter?: string, workspace?: string) {
  // Finding IDs and fixes are local to a worktree. Both stop conditions
  // belong to the session, including when the Advisor switches worktrees.
  const groups = new Map<string | undefined, {
    findings: Map<string, Finding>; confirmedFixes: Set<string>; unclassified: Set<string>; previous?: Review;
  }>();
  const recurrences = new Map<string, number>();
  let rounds = 0;
  let retrospective = false;
  const severe = (findings: Map<string, Finding>) =>
    [...findings.values()].filter(item => item.severity !== 'Minor' && item.status !== 'resolved');
  for (const review of uniqueReviews(reviews)) {
    const key = workspace && (review.workspace ?? workspace);
    if (!groups.has(key)) groups.set(key, { findings: new Map(), confirmedFixes: new Set(), unclassified: new Set() });
    const group = groups.get(key)!;
    const { findings, confirmedFixes, unclassified, previous } = group;
    if (review.timely !== false) {
      if (previous && severe(findings).length && review.revision !== previous.revision &&
        review.builders.some(id => !previous.builders.includes(id))) rounds++;
      // A failed mandatory check can send a repair back before any review.
      rounds = Math.max(rounds, review.repairRound ?? 0);
      group.previous = review;
    }
    for (const item of review.findings) {
      const prior = findings.get(item.id);
      if (prior && (prior.category !== item.category || prior.severity !== item.severity)) {
        throw new Error(`Finding ${item.id} changed class or severity. Keep the original identity.`);
      }
      if (item.status === 'resolved') {
        // Stale or damaged evidence may still warn us. It cannot dispose of a finding.
        if (review.canResolve === false || review.timely === false) continue;
        if (prior && prior.status !== 'resolved') confirmedFixes.add(item.category);
        unclassified.delete(item.id);
      } else if (item.status === 'recurred') {
        if (confirmedFixes.delete(item.category)) {
          recurrences.set(item.category, (recurrences.get(item.category) ?? 0) + 1);
          unclassified.delete(item.id);
        } else if (prior?.status !== 'recurred') unclassified.add(item.id);
      } else if (prior?.status === 'resolved') {
        // The Reviewer must explicitly classify a recurrence. Never guess from titles.
        unclassified.add(item.id);
      }
      findings.set(item.id, item);
    }
    if (rounds >= repairLimit && [...groups.values()].some(row => severe(row.findings).length)) retrospective = true;
    if (review.assignmentId === resumedAfter) {
      rounds = 0;
      retrospective = false;
      recurrences.clear();
    }
  }
  const selected = groups.get(workspace);
  const unresolved = selected ? severe(selected.findings) : [];
  const recurring = [...recurrences].filter(([, count]) => count >= 2).map(([name]) => name);
  const reasons = [];
  if (recurring.length) reasons.push(`Invariant audit required for ${recurring.join(', ')} (second recurrence)`);
  if (retrospective) reasons.push(repairStop);
  return { rounds, unresolved, unclassified: [...(selected?.unclassified ?? [])], blocked: reasons.length ? reasons.join('. ') : undefined };
}
