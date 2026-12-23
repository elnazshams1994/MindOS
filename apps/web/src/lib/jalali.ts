/** Jalali calendar maths on 'YYYY-MM-DD' Gregorian day keys, through ICU's Persian calendar. */
import { dayKey } from './format';

export const JALALI_MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور', 'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
const noon = (ymd: string) => new Date(ymd + 'T12:00:00Z');
const parts = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' });
const full = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const weekday = new Intl.DateTimeFormat('fa-IR', { weekday: 'long', timeZone: 'UTC' });

export const today = () => dayKey(new Date().toISOString());
export const addDays = (ymd: string, n: number) => new Date(noon(ymd).getTime() + n * 86_400_000).toISOString().slice(0, 10);
export const fullDate = (ymd: string) => full.format(noon(ymd));
/** With the weekday, for screen readers. */
export const longDate = (ymd: string) => `${weekday.format(noon(ymd))} ${fullDate(ymd)}`;
/** Midnight in the clinic. Asia/Tehran has had no daylight saving since 2022. */
export const midnight = (ymd: string) => `${ymd}T00:00:00+03:30`;
/** 0 = Saturday … 6 = Friday. */
export const weekdayIndex = (ymd: string) => (noon(ymd).getUTCDay() + 1) % 7;

export function jParts(ymd: string) {
  const p = parts.formatToParts(noon(ymd));
  const get = (type: string) => Number(p.find((x) => x.type === type)!.value);
  return { y: get('year'), m: get('month'), d: get('day') };
}
export const monthStart = (ymd: string) => addDays(ymd, 1 - jParts(ymd).d);
/** Every day of the Jalali month that contains `ymd`. */
export function monthDays(ymd: string): string[] {
  const out = [monthStart(ymd)];
  const { m } = jParts(ymd);
  for (let d = addDays(out[0]!, 1); jParts(d).m === m; d = addDays(d, 1)) out.push(d);
  return out;
}
/** First day of month `m` (1-12) in Jalali year `y`. */
export function jalaliMonth(y: number, m: number): string {
  let d = `${y + 621}-03-19`;
  while (jParts(d).y < y) d = addDays(d, 1);
  return addDays(d, Math.min(m - 1, 6) * 31 + Math.max(m - 7, 0) * 30);
}
