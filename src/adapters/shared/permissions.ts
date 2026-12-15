import path from 'node:path';

// A path is data inside a tool rule. Never let it introduce a glob or a second rule.
export function literalToolPath(value: string): boolean {
  return !/[(),*?[\]{}\x00-\x1f\x7f]/.test(value)
    && (!value.includes('\\') || /^[a-z]:\\/i.test(value));
}

export function canTargetFile(dir: string): boolean {
  return path.isAbsolute(dir) && path.resolve(dir) === dir && literalToolPath(dir)
    && (dir.startsWith('/') || /^[a-z]:\\/i.test(dir));
}
