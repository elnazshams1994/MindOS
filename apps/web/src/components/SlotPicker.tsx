import { useEffect, useMemo, useState } from 'react';
import { request } from '../lib/api';
import { dayKey, fmtDay, fmtTime, modeLabel, type Slot } from '../lib/format';
import { MonthCalendar } from './DatePicker';

/** Month calendar (only days with a free slot are active) + time buttons. Only server-computed slots can be picked. */
export function SlotPicker({ therapistId, modes, onPick, busy, waitlist }: {
  therapistId: string; modes: string[]; onPick: (s: Slot) => void; busy?: boolean;
  /** Patient side: offer the waiting list when nothing is free. */
  waitlist?: boolean;
}) {
  const [mode, setMode] = useState(modes[0] ?? 'in_person');
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [joined, setJoined] = useState(false);
  const join = () => request('POST', '/waitlist', { therapistMembershipId: therapistId }).then(() => setJoined(true)).catch((e) => setError(e.message));

  useEffect(() => {
    setSlots(null); setError('');
    request<Slot[]>('GET', `/therapists/${therapistId}/slots?days=14&mode=${mode}`)
      .then((s) => { setSlots(s); setDay(s[0] ? dayKey(s[0].start) : null); })
      .catch((e) => setError(e.message));
  }, [therapistId, mode]);

  const days = useMemo(() => {
    const m = new Map<string, Slot[]>();
    for (const s of slots ?? []) { const k = dayKey(s.start); m.set(k, [...(m.get(k) ?? []), s]); }
    return [...m.entries()];
  }, [slots]);

  return (
    <div className="slot-picker">
      {modes.length > 1 && (
        <div className="segmented" role="tablist">
          {modes.map((m) => (
            <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{modeLabel[m]}</button>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {slots === null && !error && <p className="muted">در حال یافتن زمان‌های خالی…</p>}
      {slots?.length === 0 && <p className="muted">در دو هفته آینده زمان خالی وجود ندارد.</p>}
      {waitlist && slots?.length === 0 && (joined
        ? <p className="ok" role="status">در لیست انتظار هستید. اگر نوبتی خالی شود خبر می‌دهیم.</p>
        : <button type="button" className="secondary" onClick={join}>اگر نوبتی خالی شد خبرم کنید</button>)}
      {day && days.length > 0 && (
        <>
          <MonthCalendar label="روز جلسه" value={day} onChange={setDay} min={days[0]![0]} max={days[days.length - 1]![0]} enabled={(d) => days.some(([k]) => k === d)} />
          <p className="small muted" aria-live="polite">ساعت‌های خالی {fmtDay(days.find(([k]) => k === day)![1][0]!.start)}</p>
        </>
      )}
      <div className="times">
        {days.find(([k]) => k === day)?.[1].map((s) => (
          <button key={s.start} className="time" disabled={busy} onClick={() => onPick(s)}>{fmtTime(s.start)}</button>
        ))}
      </div>
    </div>
  );
}
