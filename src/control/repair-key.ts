import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import type { Session } from '../session/types.js';

// The waiting Advisor gets a single-use capability only when diagnosis is
// needed. Keep private material out of session files and worker environments.
// The original view holds the public key from the human-approved request.
export function repairKey(s: Session) {
  if (process.env.DELTASQUAD_ROLE !== 'advisor' || process.env.DELTASQUAD_SESSION_DIR !== s.dir) {
    throw new Error('Serial execution requires the Advisor of this session');
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    token: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url') };
}

export function signRepair(token: string, message: Buffer, expected: string) {
  if (!/^[a-zA-Z0-9_-]{64}$/.test(token)) throw new Error('Invalid repair token');
  const key = createPrivateKey({ type: 'pkcs8', format: 'der', key: Buffer.from(token, 'base64url') });
  if (createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url') !== expected) {
    throw new Error('No current serial repair for this token');
  }
  return sign(null, message, key).toString('base64url');
}

export function signedRepair(publicKey: string, message: Buffer, signature: string) {
  if (typeof signature !== 'string' || signature.length !== 86) return false;
  const key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(publicKey, 'base64url') });
  return key.asymmetricKeyType === 'ed25519' && verify(null, message, key, Buffer.from(signature, 'base64url'));
}
