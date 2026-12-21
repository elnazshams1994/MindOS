/** Calendar months for reports. Jalali via ICU's Persian calendar (Node ships full ICU). */
export type Calendar = 'jalali' | 'gregorian';

const persian = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' });

/** 'YYYY-MM' for a calendar day given as 'YYYY-MM-DD' (Gregorian, already in clinic local time). */
export function monthKey(day: string, cal: Calendar): string {
  if (cal === 'gregorian') return day.slice(0, 7);
  const parts = persian.formatToParts(new Date(day + 'T12:00:00Z'));
  const y = parts.find((p) => p.type === 'year')!.value;
  const m = parts.find((p) => p.type === 'month')!.value;
  return `${y}-${m.padStart(2, '0')}`;
}

/** Every month key touched by the inclusive day range, in order. */
export function monthKeys(from: string, to: string, cal: Calendar): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from + 'T12:00:00Z'); t <= Date.parse(to + 'T12:00:00Z'); t += 86_400_000) {
    const k = monthKey(new Date(t).toISOString().slice(0, 10), cal);
    if (out[out.length - 1] !== k) out.push(k);
  }
  return out;
}
