import { apptStatusLabel, dayKey, fmtTime, modeLabel, type Appointment } from '../lib/format';

const HOUR_PX = 68;
const DAY = 86_400_000;
const dayHead = new Intl.DateTimeFormat('fa-IR-u-ca-persian', { timeZone: 'Asia/Tehran', weekday: 'short', day: 'numeric', month: 'short' });
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** Hours since midnight, clinic time. */
const hourOf = (iso: string) => { const [h, m] = hm.format(new Date(iso)).split(':').map(Number); return h! + m! / 60; };

/** Appointments that overlap (several therapists) share the column side by side. */
function lanes(list: Appointment[]) {
  const out: { a: Appointment; lane: number; of: number }[] = [];
  let group: { a: Appointment; lane: number; of: number }[] = [];
  let ends: number[] = [];
  const close = () => { for (const g of group) g.of = ends.length; out.push(...group); group = []; ends = []; };
  for (const a of [...list].sort((x, y) => x.start.localeCompare(y.start))) {
    const s = Date.parse(a.start), e = Date.parse(a.end);
    if (ends.length && ends.every((x) => x <= s)) close();
    let lane = ends.findIndex((x) => x <= s);
    if (lane < 0) lane = ends.push(e) - 1; else ends[lane] = e;
    group.push({ a, lane, of: 1 });
  }
  close();
  return out;
}

/** Seven days side by side. Cancelled appointments stay in the list view only. */
export function WeekGrid({ from, items, desk, selected, onSelect }: {
  from: number; items: Appointment[]; desk: boolean; selected: string | null; onSelect: (id: string) => void;
}) {
  const live = items.filter((a) => a.status !== 'cancelled');
  const starts = live.map((a) => hourOf(a.start));
  const first = Math.floor(Math.min(8, ...starts));
  const last = Math.min(24, Math.ceil(Math.max(18, ...live.map((a) => hourOf(a.start) + (Date.parse(a.end) - Date.parse(a.start)) / 3_600_000))));
  const hours = Array.from({ length: last - first }, (_, i) => first + i);
  const days = Array.from({ length: 7 }, (_, i) => new Date(from + i * DAY + DAY / 2).toISOString()); // noon: safe from any clock shift
  const today = dayKey(new Date().toISOString());
  return (
    <div className="week" role="group" aria-label="تقویم هفته">
      <div className="week-hours" aria-hidden="true">
        {hours.map((h) => <span key={h} style={{ height: HOUR_PX }}>{new Intl.NumberFormat('fa-IR', { minimumIntegerDigits: 2 }).format(h)}:۰۰</span>)}
      </div>
      {days.map((d) => {
        const key = dayKey(d);
        return (
          <section key={key} className={'week-day' + (key === today ? ' today' : '')}>
            <h4>{dayHead.format(new Date(d))}</h4>
            <div className="week-col" style={{ height: hours.length * HOUR_PX, backgroundSize: `100% ${HOUR_PX}px` }}>
              {lanes(live.filter((a) => dayKey(a.start) === key)).map(({ a, lane, of }) => {
                const name = [a.patientFirstName, a.patientLastName].filter(Boolean).join(' ') || 'مراجع';
                const label = `${fmtTime(a.start)}، ${name}${desk && a.therapistName ? `، ${a.therapistName}` : ''}، ${modeLabel[a.mode]}، ${apptStatusLabel[a.status]}`;
                return (
                  <button key={a.id} className={`week-item ${a.status}${selected === a.id ? ' on' : ''}`} aria-pressed={selected === a.id} aria-label={label} title={label}
                    onClick={() => onSelect(a.id)}
                    style={{ top: (hourOf(a.start) - first) * HOUR_PX, height: Math.max(28, ((Date.parse(a.end) - Date.parse(a.start)) / 3_600_000) * HOUR_PX - 2),
                      insetInlineStart: `${(lane / of) * 100}%`, width: `calc(${100 / of}% - 2px)` }}>
                    <b>{fmtTime(a.start)}</b><span>{name}</span>{desk && <span>{a.therapistName}</span>}
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
