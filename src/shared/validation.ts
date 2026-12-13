export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
}

export function isAdapterId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]*$/.test(value);
}

export function isWorkspaceHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{6}$/.test(value);
}

export function isSlotNumber(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 99;
}

// Persisted labels and --with use canonical decimal text. --slot also accepts numeric spellings.
export function isSlotText(value: string): boolean {
  const slot = Number(value);
  return isSlotNumber(slot) && String(slot) === value;
}

export function isSingleLineText(value: unknown, allowEmpty = false): value is string {
  return typeof value === 'string' && (allowEmpty || value.trim().length > 0) && !/[\x00-\x1f\x7f]/.test(value);
}

export function escapeTerminalText(value: string): string {
  return value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function isInstallableNpmName(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('-')
    && /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(value);
}

// Callers supply validated, stable major.minor.patch versions.
export function compareVersions(left: string, right: string): number {
  const lhs = left.split('.').map(Number);
  const rhs = right.split('.').map(Number);
  return lhs[0] - rhs[0] || lhs[1] - rhs[1] || lhs[2] - rhs[2];
}
