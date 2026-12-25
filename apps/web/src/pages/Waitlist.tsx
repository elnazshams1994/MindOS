import { useCallback, useEffect, useState } from 'react';
import { DataTable } from '../components/DataTable';
import { SlotPicker } from '../components/SlotPicker';
import { request, toPersianDigits } from '../lib/api';
import { daysUntil, fmtDay, preferenceText, type Preferences, type Slot, type Therapist } from '../lib/format';
import { LinkActions } from './TherapistLink';

interface Entry extends Preferences {
  id: string; status: 'waiting' | 'notified' | 'booked' | 'cancelled'; source: string; createdAt: string; updatedAt: string; phone: string; inCare: boolean;
  patientMembershipId: string; firstName: string | null; lastName: string | null; therapistMembershipId: string; therapistName: string | null;
}
const nameOf = (e: Entry) => [e.firstName, e.lastName].filter(Boolean).join(' ') || 'بدون نام';
const waited = (iso: string) => { const d = -daysUntil(iso); return d <= 0 ? 'امروز' : `${toPersianDigits(d)} روز`; };
const statusText: Record<Entry['status'], string> = { waiting: 'منتظر', notified: 'خبر خالی شدن نوبت فرستاده شد', booked: 'نوبت گرفت', cancelled: 'خارج شد' };

/** Reception and clinic manager: who is waiting for whom, in queue order, and booking for them (L2 data only). */
export function WaitlistDesk() {
  const [state, setState] = useState<'open' | 'closed'>('open');
  const [data, setData] = useState<{ entries: Entry[]; averageWaitDays: number | null } | null>(null);
  const [therapists, setTherapists] = useState<Therapist[]>([]);
  const [therapist, setTherapist] = useState('');
  const [booking, setBooking] = useState<Entry | null>(null);
  const [phones, setPhones] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => setData(await request('GET', `/desk/waitlist?state=${state}`)), [state]);
  useEffect(() => { setData(null); setBooking(null); setMsg(''); load().catch((e) => setError(e.message)); }, [load]);
  useEffect(() => { request<Therapist[]>('GET', '/therapists').then(setTherapists).catch((e) => setError(e.message)); }, []);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError(''); setMsg('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const call = (e: Entry) => act(async () => {
    const r = await request<{ phone: string }>('POST', `/desk/waitlist/${e.id}/contact`);
    setPhones((p) => ({ ...p, [e.id]: r.phone.replace('+98', '0') }));
  });
  const remove = (e: Entry) => {
    if (confirm(`${nameOf(e)} از لیست انتظار ${e.therapistName ?? 'درمانگر'} خارج شود؟`)) act(async () => { await request('POST', `/desk/waitlist/${e.id}/remove`); await load(); });
  };
  const book = (s: Slot) => act(async () => {
    const e = booking!;
    await request('POST', '/desk/appointments', { patientMembershipId: e.patientMembershipId, therapistMembershipId: e.therapistMembershipId, start: s.start, mode: s.mode, firstSession: !e.inCare }, { idempotent: true });
    setBooking(null); await load();
    setMsg(`نوبت ${nameOf(e)} ثبت شد${e.inCare ? '' : ' و پس از پذیرش درمانگر قطعی می‌شود'}.`);
  });

  const rows = (data?.entries ?? []).filter((e) => !therapist || e.therapistMembershipId === therapist);
  const chosen = therapists.find((t) => t.membershipId === therapist);
  const modesFor = (e: Entry) => {
    const all = therapists.find((t) => t.membershipId === e.therapistMembershipId)?.sessionModes ?? ['in_person'];
    return all.includes(e.mode) ? [e.mode, ...all.filter((m) => m !== e.mode)] : all;
  };
  const avg = data?.averageWaitDays;

  return (
    <section className="card span2">
      <div className="row waitlist-bar">
        <select aria-label="درمانگر" value={therapist} onChange={(e) => { setTherapist(e.target.value); setBooking(null); }}>
          <option value="">همه‌ی درمانگران</option>
          {therapists.map((t) => <option key={t.membershipId} value={t.membershipId}>{t.displayName ?? 'درمانگر'}</option>)}
        </select>
        <div className="segmented" role="group" aria-label="وضعیت">
          <button aria-pressed={state === 'open'} className={state === 'open' ? 'on' : ''} onClick={() => setState('open')}>منتظر</button>
          <button aria-pressed={state === 'closed'} className={state === 'closed' ? 'on' : ''} onClick={() => setState('closed')}>۹۰ روز گذشته</button>
        </div>
      </div>
      {data && (
        <p className="muted small">
          {state === 'open' ? `تعداد منتظران: ${toPersianDigits(rows.length)}، به ترتیب زمان عضویت.` : 'کسانی که نوبت گرفتند یا از لیست خارج شدند.'}
          {avg != null && ` میانگین انتظار تا گرفتن نوبت در کل کلینیک: ${avg < 1 ? 'کمتر از یک روز' : `${toPersianDigits(Math.round(avg))} روز`}.`}
        </p>
      )}
      {msg && <p className="ok" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {booking && (
        <div className="waitlist-book">
          <h4>ثبت نوبت برای {nameOf(booking)} با {booking.therapistName}</h4>
          <p className="small muted">زمان‌های مناسب مراجع: {preferenceText(booking)}</p>
          <SlotPicker key={booking.id} therapistId={booking.therapistMembershipId} modes={modesFor(booking)} onPick={book} busy={busy} />
          <button className="link" onClick={() => setBooking(null)}>انصراف</button>
        </div>
      )}
      {data && rows.length === 0 && <p className="muted">{state === 'open' ? 'کسی در لیست انتظار نیست. از «پذیرش و ثبت نوبت» هم می‌توانید مراجع را به لیست اضافه کنید.' : 'موردی نیست.'}</p>}
      {rows.length > 0 && (
        <DataTable>
          <thead><tr><th>مراجع</th><th>درمانگر</th><th>زمان‌های مناسب</th><th>{state === 'open' ? 'انتظار' : 'تاریخ'}</th><th>وضعیت</th>{state === 'open' && <th />}</tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td>{nameOf(e)}<br />{state === 'open' && phones[e.id] ? <a dir="ltr" className="small" href={`tel:${phones[e.id]}`}>{phones[e.id]}</a> : <span dir="ltr" className="small muted">{e.phone}</span>}</td>
                <td>{e.therapistName ?? '—'}</td>
                <td>{preferenceText(e)}</td>
                <td>{state === 'open' ? waited(e.createdAt) : fmtDay(e.updatedAt)}</td>
                <td>{statusText[e.status]}</td>
                {state === 'open' && (
                  <td>
                    <button className="link" disabled={busy} onClick={() => { setMsg(''); setBooking(e); window.scrollTo(0, 0); }}>ثبت نوبت</button>
                    {!phones[e.id] && <button className="link" disabled={busy} onClick={() => call(e)}>نمایش شماره</button>}
                    <button className="link" disabled={busy} onClick={() => remove(e)}>خارج کردن</button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
      {chosen?.linkCode && (
        <div className="waitlist-link">
          <h4>لینک اختصاصی {chosen.displayName}</h4>
          {chosen.isVisible ? <LinkActions key={chosen.linkCode} code={chosen.linkCode} name={chosen.displayName} />
            : <p className="note">نمایش این درمانگر به مراجعان خاموش است، پس لینک او باز نمی‌شود.</p>}
        </div>
      )}
    </section>
  );
}
