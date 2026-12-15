// Time-zone helpers using the built-in ICU data (no external tz library).
// Appointments are stored as UTC ranges; availability rules are in the clinic's local time.

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

function parts(date: Date, tz: string) {
  const p = fmt(tz).formatToParts(date);
  const g = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return { y: g('year'), m: g('month'), d: g('day'), h: g('hour'), mi: g('minute'), s: g('second') };
}

function offsetMs(date: Date, tz: string): number {
  const x = parts(date, tz);
  return Date.UTC(x.y, x.m - 1, x.d, x.h, x.mi, x.s) - date.getTime();
}

/** Local wall-clock date (YYYY-MM-DD) + time (HH:MM[:SS]) in tz → UTC instant. */
export function zonedToUtc(ymd: string, hhmm: string, tz: string): Date {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offsetMs(new Date(guess), tz);
  t = guess - offsetMs(new Date(t), tz); // second pass for DST transitions
  return new Date(t);
}

export function localYmd(date: Date, tz: string): string {
  const x = parts(date, tz);
  return `${x.y}-${String(x.m).padStart(2, '0')}-${String(x.d).padStart(2, '0')}`;
}

export function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday (same as Postgres extract(dow)). */
export function weekdayOfYmd(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Persian (Jalali) date/time for SMS texts. */
export function faDateTime(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  }).format(date);
}
