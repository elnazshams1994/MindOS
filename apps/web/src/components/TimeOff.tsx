import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { request } from '../lib/api';
import { dayKey, fmtDay } from '../lib/format';

interface Off { id: string; start: string; end: string }
const DAY = 86_400_000;
const midnight = (ymd: string) => `${ymd}T00:00:00+03:30`; // Asia/Tehran, no daylight saving since 2022

/** The therapist's own days off: no slots are offered on them. Existing appointments are not touched. */
export function TimeOff() {
  const [list, setList] = useState<Off[]>([]);
  const days = useMemo(() => Array.from({ length: 180 }, (_, i) => new Date(Date.now() + i * DAY).toISOString()), []);
  const [from, setFrom] = useState(dayKey(days[1]!));
  const [to, setTo] = useState(dayKey(days[1]!));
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
  const options = (min?: string) => days.filter((d) => !min || dayKey(d) >= min).map((d) => <option key={d} value={dayKey(d)}>{fmtDay(d)}</option>);
  return (
    <section className="card span2">
      <h3>مرخصی و روزهای تعطیل</h3>
      <p className="small muted">در این روزها نوبت تازه‌ای به مراجعان پیشنهاد نمی‌شود. نوبت‌هایی که از قبل ثبت شده‌اند لغو نمی‌شوند؛ آن‌ها را از بخش برنامه پیگیری کنید.</p>
      <form className="off-form" onSubmit={add}>
        <div><label htmlFor="off-from">از</label>
        <select id="off-from" value={from} onChange={(e) => { setFrom(e.target.value); if (to < e.target.value) setTo(e.target.value); }}>{options()}</select></div>
        <div><label htmlFor="off-to">تا پایانِ</label>
        <select id="off-to" value={to} onChange={(e) => setTo(e.target.value)}>{options(from)}</select></div>
        <button className="secondary">ثبت مرخصی</button>
      </form>
      {list.map((o) => {
        const last = new Date(Date.parse(o.end) - 1).toISOString();
        return (
          <div key={o.id} className="row between">
            <span>{fmtDay(o.start)}{dayKey(o.start) !== dayKey(last) && ` تا ${fmtDay(last)}`}</span>
            <button className="link" onClick={() => act(() => request('DELETE', `/therapist/time-off/${o.id}`), 'مرخصی حذف شد.')}>حذف</button>
          </div>
        );
      })}
      {msg && <p className="ok">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
