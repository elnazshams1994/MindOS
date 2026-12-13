import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Keyed hash for secrets at rest (OTP codes, refresh tokens, invitation tokens). */
export function keyedHash(pepper: string, ...parts: string[]): Buffer {
  const h = createHmac('sha256', pepper);
  for (const p of parts) h.update(p).update('\u0000');
  return h.digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function otpCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}
