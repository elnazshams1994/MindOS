import { createHmac, randomBytes } from 'node:crypto';
import { safeEqual } from './crypto.ts';

/** TOTP (RFC 6238): SHA-1, 6 digits, 30 seconds — the settings every authenticator app supports. */
const STEP_SEC = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const newTotpSecret = () => randomBytes(20);

export function base32(data: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of data) {
    value = ((value << 8) | byte) & 0xffff; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return bits ? out + ALPHABET[(value << (5 - bits)) & 31] : out;
}

export function totpAt(secret: Buffer, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(msg).digest();
  return String((h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SEC);

/** The matching time step (±1 for clock drift) newer than lastStep, or null. A code is therefore accepted once. */
export function matchTotp(secret: Buffer, code: string, lastStep: number, now = Date.now()): number | null {
  for (const step of [0, -1, 1].map((d) => currentStep(now) + d)) {
    if (step > lastStep && safeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

export const otpauthUrl = (secret: Buffer, account: string) =>
  `otpauth://totp/MindOS:${encodeURIComponent(account)}?secret=${base32(secret)}&issuer=MindOS&algorithm=SHA1&digits=6&period=30`;
