interface Revision {
  id: string;
  generation: number;
  approvalId: string;
  workspace: string;
  baseline: string;
  repairOf?: string;
  builders: string[];
  changes: { file: string; before: string | null; after: string | null }[];
}

interface AssignmentRef {
  id: string;
  role: string;
  workspace?: string;
  approvalId?: string;
  repairOf?: string;
  provider?: unknown;
  state: string;
}

// Sending intent can consume a repair even when the worker subsequently fails.
export function repairTask<T extends AssignmentRef>(tasks: T[], candidate: Revision) {
  return tasks.find(task => task.role === 'builder' && task.repairOf === candidate.id
    && task.workspace === candidate.workspace && task.approvalId === candidate.approvalId
    && (task.provider || task.state === 'completed'));
}

// Both deltas are relative to the same baseline. A missing row means the
// file has its baseline bytes, including a file reverted during the repair.
export function linkRepair(current: Revision, previous: Revision | undefined, tasks: AssignmentRef[]) {
  if (!previous || current.repairOf !== previous.id || current.generation !== previous.generation + 1
    || previous.workspace !== current.workspace || previous.approvalId !== current.approvalId
    || previous.baseline !== current.baseline) return;
  const task = repairTask(tasks, previous);
  if (!task || task.state !== 'completed' || !current.builders.includes(task.id) || previous.builders.includes(task.id)) return;
  const before = new Map(previous.changes.map(row => [row.file, row]));
  const after = new Map(current.changes.map(row => [row.file, row]));
  const files = [];
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(file), b = after.get(file);
    if (a && b && a.before !== b.before) return;
    files.push({ file, previous: a ? a.after : b?.before, current: b ? b.after : a?.before });
  }
  return { previous: previous.id, current: current.id, assignment: task.id, files };
}
