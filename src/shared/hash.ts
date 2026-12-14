import { createHash } from 'node:crypto';

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// Stored in terminal identity labels and shown in place of a raw model command.
const fingerprintLength = 12;
export const modelFingerprint = (model: string) => sha256(model).slice(0, fingerprintLength);
export const isModelFingerprint = (value: string) => value.length === fingerprintLength && /^[a-f0-9]+$/.test(value);
