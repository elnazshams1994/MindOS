import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { request } from '../lib/api';
import { dayKey, fmtDay } from '../lib/format';
import { addDays, midnight, today } from '../lib/jalali';
import { DatePicker } from './DatePicker';

interface Off { id: string; start: string; end: string }
const DAY = 86_400_000;

/** The therapist's own days off: no slots are offered on them. Existing appointments are not touched. */
export function TimeOff() {
  const [list, setList] = useState<Off[]>([]);
  const last = addDays(today(), 179);
  const [from, setFrom] = useState(() => addDays(today(), 1));
  const [to, setTo] = useState(from);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(() => request<{ timeOff: Off[] }>('GET', '/therapist/availability').then((r) => setList(r.timeOff)), []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(''); setError('');
    try { await fn(); await load(); setMsg(ok); } catch (e) { setError((e as Error).message); }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    const end = new Date(Date.parse(midnight(to)) + DAY).toISOString();
    act(() => request('POST', '/therapist/time-off', { start: new Date(midnight(from)).toISOString(), end }), 'مرخصی ثبت شد.');
  };
  return (
    <section className="card span2">
      <h3>مرخصی و روزهای تعطیل</h3>
      <p className="small muted">در این روزها نوبت تازه‌ای به مراجعان پیشنهاد نمی‌شود. نوبت‌هایی که از قبل ثبت شده‌اند لغو نمی‌شوند؛ آن‌ها را از بخش برنامه پیگیری کنید.</p>
      <form className="off-form" onSubmit={add}>
        <div><label htmlFor="off-from">از</label>
        <DatePicker id="off-from" label="شروع مرخصی" value={from} min={today()} max={last} onChange={(d) => { setFrom(d); if (to < d) setTo(d); }} /></div>
        <div><label htmlFor="off-to">تا پایانِ</label>
        <DatePicker id="off-to" label="پایان مرخصی" value={to} min={from} max={last} onChange={setTo} /></div>
        <button className="secondary">ثبت مرخصی</button>
      </form>
      {list.map((o) => {
        const lastDay = new Date(Date.parse(o.end) - 1).toISOString();
        return (
          <div key={o.id} className="row between">
            <span>{fmtDay(o.start)}{dayKey(o.start) !== dayKey(lastDay) && ` تا ${fmtDay(lastDay)}`}</span>
            <button className="link" onClick={() => act(() => request('DELETE', `/therapist/time-off/${o.id}`), 'مرخصی حذف شد.')}>حذف</button>
          </div>
        );
      })}
      {msg && <p className="ok">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
