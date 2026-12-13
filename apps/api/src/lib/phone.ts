import { z } from 'zod';

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/** Normalizes Iranian mobile numbers (Persian/Arabic digits, 09.., 989.., +989..) to E.164. */
export function normalizeIranMobile(input: string): string | null {
  let s = input.trim();
  s = s.replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)));
  s = s.replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
  s = s.replace(/[\s\-()]/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  if (s.startsWith('0098')) s = s.slice(2);
  if (s.startsWith('98')) s = '0' + s.slice(2);
  if (/^9\d{9}$/.test(s)) s = '0' + s;
  if (!/^09\d{9}$/.test(s)) return null;
  return '+98' + s.slice(1);
}

export const PhoneSchema = z.string().max(32).transform((v, ctx) => {
  const n = normalizeIranMobile(v);
  if (!n) {
    ctx.addIssue({ code: 'custom', message: 'Invalid Iranian mobile number' });
    return z.NEVER;
  }
  return n;
});

export function maskPhone(e164: string): string {
  return e164.slice(0, 6) + '****' + e164.slice(-3);
}
