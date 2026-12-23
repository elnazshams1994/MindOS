import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { addDays, fullDate, JALALI_MONTHS, jalaliMonth, jParts, longDate, monthDays, monthStart, today, weekdayIndex } from '../lib/jalali';
import { Icon } from './Icon';

const WEEKDAYS = [['ش', 'شنبه'], ['ی', 'یکشنبه'], ['د', 'دوشنبه'], ['س', 'سه‌شنبه'], ['چ', 'چهارشنبه'], ['پ', 'پنجشنبه'], ['ج', 'جمعه']] as const;
const num = (n: number) => new Intl.NumberFormat('fa-IR', { useGrouping: false }).format(n);

interface Limits {
  min?: string; max?: string;
  /** Extra rule on top of min/max, e.g. only days that have a free slot. */
  enabled?: (ymd: string) => boolean;
}

/** One Jalali month, Saturday first. Days are 'YYYY-MM-DD' (Gregorian), the same as in the API. */
export function MonthCalendar({ value, onChange, min, max, enabled, label, autoFocus }: Limits & {
  value: string; onChange: (ymd: string) => void; label: string; autoFocus?: boolean;
}) {
  const now = today();
  const clamp = (d: string) => (min && d < min ? min : max && d > max ? max : d);
  const [cursor, setCursor] = useState(() => clamp(value || now)); // the day the keyboard is on; its month is shown
  const [months, setMonths] = useState(false);
  const refocus = useRef(!!autoFocus);
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => { if (value) setCursor(value); }, [value]);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    grid.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  }, [cursor, months]);

  const { y, m } = jParts(cursor);
  const days = monthDays(cursor);
  const before = addDays(days[0]!, -1), after = addDays(days[days.length - 1]!, 1);
  const ok = (d: string) => (!min || d >= min) && (!max || d <= max) && (!enabled || enabled(d));
  const yearOk = (year: number) => (!min || jalaliMonth(year + 1, 1) > min) && (!max || jalaliMonth(year, 1) <= max);
  const go = (d: string) => setCursor(clamp(d));

  function onKey(e: KeyboardEvent) {
    const w = weekdayIndex(cursor);
    const to = {
      ArrowLeft: addDays(cursor, 1), ArrowRight: addDays(cursor, -1), ArrowDown: addDays(cursor, 7), ArrowUp: addDays(cursor, -7), // RTL
      Home: addDays(cursor, -w), End: addDays(cursor, 6 - w), PageUp: monthStart(before), PageDown: after,
    }[e.key];
    if (!to) return;
    e.preventDefault();
    if (clamp(to) === cursor) return;
    refocus.current = true;
    go(to);
  }

  return (
    <div className="cal" role="group" aria-label={label}>
      <div className="cal-head">
        <button type="button" className="cal-nav" aria-label={months ? 'سال قبل' : 'ماه قبل'} disabled={months ? !yearOk(y - 1) : !!min && before < min}
          onClick={() => go(months ? jalaliMonth(y - 1, m) : monthStart(before))}><Chevron back /></button>
        <button type="button" className="cal-title" aria-expanded={months} aria-live="polite" title="انتخاب ماه و سال" onClick={() => setMonths(!months)}>
          {months ? num(y) : `${JALALI_MONTHS[m - 1]} ${num(y)}`}
        </button>
        <button type="button" className="cal-nav" aria-label={months ? 'سال بعد' : 'ماه بعد'} disabled={months ? !yearOk(y + 1) : !!max && after > max}
          onClick={() => go(months ? jalaliMonth(y + 1, m) : after)}><Chevron /></button>
      </div>
      {months ? (
        <div className="cal-months">
          {JALALI_MONTHS.map((name, i) => {
            const first = jalaliMonth(y, i + 1);
            const out = (!!max && first > max) || (!!min && monthDays(first).at(-1)! < min);
            return <button type="button" key={name} disabled={out} className={i + 1 === m ? 'on' : ''} aria-pressed={i + 1 === m}
              onClick={() => { refocus.current = true; go(first); setMonths(false); }}>{name}</button>;
          })}
        </div>
      ) : (
        <div className="cal-grid" ref={grid} onKeyDown={onKey}>
          {WEEKDAYS.map(([s, name]) => <abbr key={name} title={name} aria-hidden="true">{s}</abbr>)}
          {days.map((d, i) => (
            <button type="button" key={d} tabIndex={d === cursor ? 0 : -1} aria-disabled={!ok(d)} aria-pressed={d === value} aria-current={d === now ? 'date' : undefined}
              aria-label={longDate(d)} className={'cal-day' + (d === value ? ' on' : '') + (d === now ? ' today' : '')}
              style={i === 0 ? { gridColumnStart: weekdayIndex(d) + 1 } : undefined}
              onClick={() => { if (ok(d)) { setCursor(d); onChange(d); } }}>{num(i + 1)}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function Chevron({ back }: { back?: boolean }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={back ? 'm9 18 6-6-6-6' : 'm15 18-6-6 6-6'} /></svg>;
}

/** A field that opens the month calendar. The panel is a modal <dialog>, so scrolling cards never clip it. */
export function DatePicker({ value, onChange, label, id, clearable, placeholder = 'انتخاب تاریخ', ...limits }: Limits & {
  value: string; onChange: (ymd: string) => void; label: string; id?: string; clearable?: boolean; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDialogElement>(null);
  const now = today();
  const todayOk = (!limits.min || now >= limits.min) && (!limits.max || now <= limits.max) && (!limits.enabled || limits.enabled(now));
  // The page is inert while the modal is up, so it has to be gone before the field can take focus back.
  const close = () => { flushSync(() => setOpen(false)); trigger.current?.focus(); };
  const pick = (d: string) => { onChange(d); close(); };

  useLayoutEffect(() => {
    if (!open) return;
    const p = panel.current!;
    const place = () => {
      const r = trigger.current!.getBoundingClientRect(), gap = 8;
      const { offsetWidth: w, offsetHeight: h } = p;
      const below = r.bottom + gap + h <= innerHeight - gap;
      p.style.top = `${Math.max(gap, Math.min(below ? r.bottom + gap : r.top - gap - h, innerHeight - h - gap))}px`;
      p.style.left = `${Math.max(gap, Math.min(r.right - w, innerWidth - w - gap))}px`; // start edges line up (RTL)
    };
    if (!p.open) p.showModal();
    place();
    p.querySelector<HTMLElement>('.cal-day[tabindex="0"]')?.focus({ preventScroll: true });
    addEventListener('resize', place);
    addEventListener('scroll', place, true);
    return () => { removeEventListener('resize', place); removeEventListener('scroll', place, true); };
  }, [open]);

  return (
    <>
      <button type="button" id={id} ref={trigger} className="date-field" aria-haspopup="dialog" aria-expanded={open}
        aria-label={`${label}: ${value ? longDate(value) : placeholder}`} onClick={() => setOpen(true)}>
        <span className={value ? '' : 'muted'}>{value ? fullDate(value) : placeholder}</span>
        <Icon name="calendar" size={18} />
      </button>
      {open && (
        <dialog ref={panel} className="date-panel" aria-label={label} onClose={close}
          onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
          <div className="date-panel-body">
            <MonthCalendar value={value} onChange={pick} label={label} {...limits} />
            {(todayOk || (clearable && value)) && (
              <div className="date-panel-foot">
                {todayOk && <button type="button" className="link" onClick={() => pick(now)}>امروز</button>}
                {clearable && value && <button type="button" className="link" onClick={() => pick('')}>پاک کردن</button>}
              </div>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}
