import { useState } from 'react';
import { request } from '../lib/api';
import { dayPartLabel, modeLabel, weekdayLabel, weekdayOrder } from '../lib/format';

/** Joining a therapist's waiting list with the times that suit. The desk passes `patientId`; a patient joins for themself. */
export function WaitlistForm({ therapistId, modes, patientId, onJoined }: { therapistId: string; modes: string[]; patientId?: string; onJoined: () => void }) {
  const [weekdays, setWeekdays] = useState<number[]>([]);
  const [dayParts, setDayParts] = useState<string[]>([]);
  const [mode, setMode] = useState('any');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const flip = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);

  async function join() {
    setBusy(true); setError('');
    const body = { therapistMembershipId: therapistId, weekdays, dayParts, mode };
    try {
      await (patientId ? request('POST', '/desk/waitlist', { ...body, patientMembershipId: patientId }) : request('POST', '/waitlist', body));
      onJoined();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div className="waitlist-form">
      <p className="small muted">{patientId ? 'زمان‌های مناسب مراجع را انتخاب کنید.' : 'چه زمان‌هایی برایتان مناسب است؟'} اگر فرقی نمی‌کند، چیزی انتخاب نکنید.</p>
      <div className="chips wrap" role="group" aria-label="روزهای مناسب">
        {weekdayOrder.map((d) => (
          <button type="button" key={d} className={'chip' + (weekdays.includes(d) ? ' on' : '')} aria-pressed={weekdays.includes(d)} onClick={() => setWeekdays(flip(weekdays, d))}>{weekdayLabel[d]}</button>
        ))}
      </div>
      <div className="chips wrap" role="group" aria-label="ساعت‌های مناسب">
        {Object.entries(dayPartLabel).map(([k, v]) => (
          <button type="button" key={k} className={'chip' + (dayParts.includes(k) ? ' on' : '')} aria-pressed={dayParts.includes(k)} onClick={() => setDayParts(flip(dayParts, k))}>{v}</button>
        ))}
      </div>
      {modes.length > 1 && (
        <div className="segmented" role="group" aria-label="نوع جلسه">
          {[...modes, 'any'].map((m) => (
            <button type="button" key={m} className={mode === m ? 'on' : ''} aria-pressed={mode === m} onClick={() => setMode(m)}>{modeLabel[m] ?? 'فرقی نمی‌کند'}</button>
          ))}
        </div>
      )}
      <button type="button" className="secondary" disabled={busy} onClick={join}>{patientId ? 'افزودن به لیست انتظار' : 'عضویت در لیست انتظار'}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
