export interface Finding {
  id: string;
  category: string;
  severity: 'Blocker' | 'Major' | 'Minor';
  status: 'open' | 'resolved' | 'recurred';
  summary: string;
}

export interface Review {
  assignmentId: string;
  revision: string;
  builders: string[];
  findings: Finding[];
  timely?: boolean;
  canResolve?: boolean;
}

/** Count only an implementation followed by a review, never a poll or a second
 * opinion on the same revision. A human restart opens another repair budget
 * but does not dispose of outstanding findings. */
export function reviewDecision(reviews: Review[], resumedAfter?: string) {
  const findings = new Map<string, Finding>();
  const recurrences = new Map<string, number>();
  const confirmedFixes = new Set<string>();
  const seen = new Set<string>();
  const unclassified = new Set<string>();
  let previous: Review | undefined;
  let rounds = 0;
  let retrospective = false;
  const severe = () => [...findings.values()].filter(item => item.severity !== 'Minor' && item.status !== 'resolved');
  for (const review of reviews) {
    if (seen.has(review.assignmentId)) continue;
    seen.add(review.assignmentId);
    if (review.timely !== false) {
      if (previous && severe().length && review.revision !== previous.revision &&
        review.builders.some(id => !previous!.builders.includes(id))) rounds++;
      previous = review;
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
    if (rounds >= 3 && severe().length) retrospective = true;
    if (review.assignmentId === resumedAfter) {
      rounds = 0;
      retrospective = false;
      recurrences.clear();
    }
  }
  const unresolved = severe();
  const recurring = [...recurrences].filter(([, count]) => count >= 2).map(([name]) => name);
  const reasons = [];
  if (recurring.length) reasons.push(`Invariant audit required for ${recurring.join(', ')} (second recurrence)`);
  if (retrospective) reasons.push('Design & Root-Cause Retrospective required after three fix rounds');
  return { rounds, unresolved, unclassified: [...unclassified], blocked: reasons.length ? reasons.join('. ') : undefined };
}
