import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { download, request, toPersianDigits as fa } from '../lib/api';
import { apptStatusLabel, fmtDateTime, fmtTime } from '../lib/format';

/** Amounts in a report or a total: zero is «۰ تومان», not «رایگان» (that label is for a session fee). */
const fullDate = (ymd: string) => new Intl.DateTimeFormat('fa-IR-u-ca-persian', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(ymd + 'T12:00:00Z'));
const toman = (rials: number) => `${new Intl.NumberFormat('fa-IR').format(Math.round(rials / 10))} تومان`;

/** Clinic manager screens. Everything here is aggregated (L1/L2): no clinical content, no case lists. */

interface Dashboard {
  today: { total: number; upcoming: number; inProgress: number; completed: number; cancelled: number; noShow: number; unconfirmed: number; online: number; nextStart: string | null };
  activity: { sessions30d: number; sessionsPrev30d: number; newPatients30d: number; requests30d: number; activeCare: number };
  therapists: { id: string; name: string; status: string; visible: boolean; upcoming7d: number; completed30d: number; missed30d: number; activeCare: number }[];
  appointmentStatus30d: Record<string, number>;
  alerts: { refundsPending: number; requestsWaiting: number; unpaid: number; invitesExpiring: number; notificationsFailed24h: number; aiFailed7d: number;
    crisisUnacknowledged24h: number; pendingDeletion: number; pendingSupport: number };
  business: { paid30dRials: string | number; paid30dCount: number; failed30d: number; paidPrev30dRials: string | number; paymentMode: string };
  health: { notificationsPending: number; retentionLastRun: string | null; aiQueued: number; liveVoice: number;
    features: { recording: boolean; stt: boolean; ai: boolean }; engines: { stt: boolean; llm: boolean }; turn: boolean };
}

const statusName: Record<string, string> = { ...apptStatusLabel, late_cancelled: 'لغو دیرهنگام' };
const STATUS_ORDER = ['completed', 'confirmed', 'pending_confirmation', 'checked_in', 'in_progress', 'requested', 'cancelled', 'late_cancelled', 'no_show'];
const n = (v: string | number) => Number(v ?? 0);

function Delta({ now, prev }: { now: number; prev: number }) {
  if (!prev) return null;
  const d = Math.round(((now - prev) / prev) * 100);
  return <span className="small muted"> ({d >= 0 ? '+' : '−'}{fa(Math.abs(d))}٪ نسبت به ۳۰ روز قبل)</span>;
}

export function ManagerDashboard({ go }: { go: (tab: string) => void }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { request<Dashboard>('GET', '/clinic/dashboard').then(setD).catch((e) => setError(e.message)); }, []);
  if (!d) return error ? <p className="error">{error}</p> : <p className="muted">در حال بارگذاری…</p>;

  const statusRows = STATUS_ORDER.filter((k) => d.appointmentStatus30d[k]).map((k) => [k, d.appointmentStatus30d[k]!] as const);
  const max = Math.max(1, ...statusRows.map(([, v]) => v));
  const a = d.alerts;
  const alerts = [
    a.crisisUnacknowledged24h > 0 && { text: `${fa(a.crisisUnacknowledged24h)} هشدار بحران بیش از ۲۴ ساعت است که توسط درمانگر بررسی نشده.`, strong: true },
    a.requestsWaiting > 0 && { text: `${fa(a.requestsWaiting)} درخواست درمان بیش از ۴۸ ساعت در انتظار مانده است.` },
    a.unpaid > 0 && { text: `${fa(a.unpaid)} نوبت در انتظار پرداخت است.` },
    a.refundsPending > 0 && { text: `${fa(a.refundsPending)} پرداخت منتظر تصمیم درباره‌ی بازپرداخت است.`, tab: 'refunds' },
    a.pendingSupport > 0 && { text: `${fa(a.pendingSupport)} درخواست دسترسی پشتیبانی منتظر تصمیم شماست.`, tab: 'privacy' },
    a.pendingDeletion > 0 && { text: `${fa(a.pendingDeletion)} درخواست حذف حساب مراجع منتظر تصمیم شماست.`, tab: 'privacy' },
    a.invitesExpiring > 0 && { text: `${fa(a.invitesExpiring)} دعوت‌نامه تا ۲۴ ساعت آینده منقضی می‌شود.`, tab: 'staff' },
    a.notificationsFailed24h > 0 && { text: `${fa(a.notificationsFailed24h)} پیامک در ۲۴ ساعت گذشته ارسال نشد.` },
    a.aiFailed7d > 0 && { text: `${fa(a.aiFailed7d)} پردازش متن/هوش مصنوعی در ۷ روز گذشته ناموفق بود.` },
  ].filter(Boolean) as { text: string; strong?: boolean; tab?: string }[];

  return (
    <>
      <section className="card widget">
        <h3>امروز</h3>
        <p className="stat">{fa(d.today.total)} <span className="small muted">نوبت</span></p>
        <p className="small">در پیش: {fa(d.today.upcoming)} · در حال برگزاری: {fa(d.today.inProgress)} · برگزارشده: {fa(d.today.completed)}</p>
        <p className="small">لغو: {fa(d.today.cancelled)} · عدم حضور: {fa(d.today.noShow)} · منتظر تأیید: {fa(d.today.unconfirmed)} · آنلاین: {fa(d.today.online)}</p>
        {d.today.nextStart && <p className="small muted">نوبت بعدی ساعت {fmtTime(d.today.nextStart)}</p>}
      </section>

      <section className="card widget">
        <h3>فعالیت کلینیک (۳۰ روز)</h3>
        <p className="stat">{fa(d.activity.sessions30d)} <span className="small muted">جلسه‌ی برگزارشده</span><Delta now={d.activity.sessions30d} prev={d.activity.sessionsPrev30d} /></p>
        <p className="small">مراجع جدید: {fa(d.activity.newPatients30d)} · درخواست درمان: {fa(d.activity.requests30d)}</p>
        <p className="small">رابطه‌ی درمانی فعال: {fa(d.activity.activeCare)}</p>
      </section>

      <section className="card widget">
        <h3>وضعیت نوبت‌ها (۳۰ روز)</h3>
        {statusRows.length === 0 && <p className="muted small">نوبتی در این بازه ثبت نشده است.</p>}
        <ul className="bars" aria-label="تعداد نوبت‌ها بر اساس وضعیت">
          {statusRows.map(([k, v]) => (
            <li key={k} title={`${statusName[k] ?? k}: ${fa(v)}`}>
              <span className="bar-label">{statusName[k] ?? k}</span>
              <span className="bar-track"><span className="bar-fill" style={{ width: `${(v / max) * 100}%` }} /></span>
              <span className="bar-value">{fa(v)}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="card widget">
        <h3>هشدارهای عملیاتی</h3>
        {alerts.length === 0 && <p className="ok small">موردی برای پیگیری نیست.</p>}
        <ul className="alerts">
          {alerts.map((x, i) => (
            <li key={i} className={x.strong ? 'strong' : ''}>
              {x.text} {x.tab && <button className="link" onClick={() => go(x.tab!)}>بررسی</button>}
            </li>
          ))}
        </ul>
        {a.crisisUnacknowledged24h > 0 && <p className="small muted">جزئیات هشدار بحران فقط برای درمانگر همان پرونده قابل مشاهده است.</p>}
      </section>

      <section className="card span2">
        <div className="row between"><h3>درمانگران</h3><button className="link" onClick={() => go('therapists')}>مدیریت درمانگران</button></div>
        {d.therapists.length === 0 ? <p className="muted small">هنوز درمانگری اضافه نشده است.</p> : (
          <table>
            <thead><tr><th>نام</th><th>وضعیت</th><th>نوبت ۷ روز آینده</th><th>برگزارشده (۳۰ روز)</th><th>لغو/غیبت (۳۰ روز)</th><th>رابطه‌ی فعال</th></tr></thead>
            <tbody>
              {d.therapists.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td>{t.status === 'suspended' ? 'معلق' : t.visible ? 'فعال' : 'پنهان از فهرست'}</td>
                  <td>{fa(t.upcoming7d)}</td><td>{fa(t.completed30d)}</td><td>{fa(t.missed30d)}</td><td>{fa(t.activeCare)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card widget">
        <h3>وضعیت مالی (۳۰ روز)</h3>
        {d.business.paymentMode === 'disabled' && <p className="small muted">پرداخت آنلاین برای کلینیک فعال نیست.</p>}
        <p className="stat">{toman(n(d.business.paid30dRials))}<Delta now={n(d.business.paid30dRials)} prev={n(d.business.paidPrev30dRials)} /></p>
        <p className="small">پرداخت موفق: {fa(d.business.paid30dCount)} · ناموفق: {fa(d.business.failed30d)}</p>
        <button className="link" onClick={() => go('reports')}>گزارش پرداخت‌ها</button>
      </section>

      <section className="card widget">
        <h3>سلامت سامانه</h3>
        <ul className="checks">
          <li>پیامک‌های در صف: {fa(d.health.notificationsPending)}</li>
          <li>جلسه‌ی آنلاین در جریان: {fa(d.health.liveVoice)}</li>
          <li>پردازش متن/هوش مصنوعی در صف: {fa(d.health.aiQueued)}</li>
          <li>سرور TURN: {d.health.turn ? 'پیکربندی شده' : 'پیکربندی نشده (فقط محیط توسعه)'}</li>
          <li>ضبط: {d.health.features.recording ? 'فعال' : 'غیرفعال'} · متن: {d.health.features.stt ? 'فعال' : 'غیرفعال'} · هوش مصنوعی: {d.health.features.ai ? 'فعال' : 'غیرفعال'}</li>
          <li>آخرین اجرای سیاست نگهداری: {d.health.retentionLastRun ? fmtDateTime(d.health.retentionLastRun) : 'هنوز موردی حذف نشده'}</li>
        </ul>
      </section>

      <section className="card widget">
        <h3>دسترسی سریع</h3>
        <div className="quick">
          <button className="secondary" onClick={() => go('book')}>ثبت نوبت</button>
          <button className="secondary" onClick={() => go('staff')}>دعوت همکار</button>
          <button className="secondary" onClick={() => go('reports')}>گزارش‌ها</button>
          <button className="secondary" onClick={() => go('settings')}>تنظیمات کلینیک</button>
          <button className="secondary" onClick={() => go('privacy')}>حریم خصوصی</button>
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------
interface Report { kind: string; title: string; from: string; to: string; calendar?: 'jalali' | 'gregorian'; columns: { key: string; label: string }[]; rows: Record<string, string | number>[] }
const today = () => new Date().toISOString().slice(0, 10);
const monthsAgo = (m: number) => { const d = new Date(); d.setMonth(d.getMonth() - m); return d.toISOString().slice(0, 10); };
const JALALI_MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور', 'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
const persianParts = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' });
const jParts = (iso: string) => {
  const p = persianParts.formatToParts(new Date(iso + 'T12:00:00Z'));
  return { y: Number(p.find((x) => x.type === 'year')!.value), m: Number(p.find((x) => x.type === 'month')!.value), d: Number(p.find((x) => x.type === 'day')!.value) };
};
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
/** First and last Gregorian day of the Jalali month that is `back` months before the current one. */
function jalaliMonthRange(back: number): [string, string] {
  let day = today();
  for (let i = 0; i < back; i++) day = addDays(day, -jParts(day).d); // last day of the previous month
  const start = addDays(day, 1 - jParts(day).d);
  let end = start;
  while (jParts(addDays(end, 1)).m === jParts(start).m) end = addDays(end, 1);
  return [start, end];
}

function monthLabel(key: string, cal: 'jalali' | 'gregorian') {
  const [y, m] = key.split('-').map(Number);
  if (cal === 'jalali') return `${JALALI_MONTHS[m! - 1]} ${new Intl.NumberFormat('fa-IR', { useGrouping: false }).format(y!)}`;
  return new Intl.DateTimeFormat('fa-IR-u-ca-gregory', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(key + '-15T12:00:00Z'));
}

export function Reports() {
  const [kind, setKind] = useState('appointments');
  const [from, setFrom] = useState(monthsAgo(3));
  const [to, setTo] = useState(today());
  const [calendar, setCalendar] = useState<'jalali' | 'gregorian'>('jalali');
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const q = `from=${from}&to=${to}&calendar=${calendar}`;
  const pick = (back: number) => { const [a, b] = jalaliMonthRange(back); setFrom(a); setTo(b > today() ? today() : b); };
  const load = useCallback(async () => {
    setError('');
    try { setR(await request<Report>('GET', `/clinic/reports/${kind}?${q}`)); } catch (e) { setR(null); setError((e as Error).message); }
  }, [kind, q]);
  useEffect(() => { load(); }, [load]);

  const cell = (k: string, v: string | number) =>
    k.endsWith('Rials') ? toman(Number(v)) : typeof v === 'number' ? fa(v) : k === 'month' ? monthLabel(String(v), r?.calendar ?? 'gregorian') : String(v);

  return (
    <section className="card span2 report">
      <form className="row no-print" onSubmit={(e: FormEvent) => { e.preventDefault(); load(); }}>
        <label htmlFor="rk">گزارش</label>
        <select id="rk" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="appointments">جلسات به تفکیک درمانگر</option>
          <option value="payments">پرداخت‌ها به تفکیک ماه</option>
          <option value="intake">پذیرش مراجعان به تفکیک ماه</option>
        </select>
        <label htmlFor="rf">از</label>
        <input id="rf" type="date" dir="ltr" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
        <label htmlFor="rt">تا</label>
        <input id="rt" type="date" dir="ltr" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        <label htmlFor="rc">تقویم</label>
        <select id="rc" value={calendar} onChange={(e) => setCalendar(e.target.value as 'jalali' | 'gregorian')}>
          <option value="jalali">شمسی</option>
          <option value="gregorian">میلادی</option>
        </select>
        <button type="button" className="link" onClick={() => pick(0)}>این ماه</button>
        <button type="button" className="link" onClick={() => pick(1)}>ماه گذشته</button>
        <button type="button" className="secondary" disabled={!r} onClick={() => download(`/clinic/reports/${kind}?${q}&format=xlsx`, `mindos-${kind}.xlsx`).catch((e) => setError(e.message))}>دریافت Excel</button>
        <button type="button" className="secondary" disabled={!r} onClick={() => window.print()}>PDF / چاپ</button>
      </form>
      <p className="small muted no-print">فقط آمار تجمیعی؛ هیچ اطلاعات بالینی یا هویتی مراجعان در گزارش‌ها نیست. هر دریافت گزارش در گزارش ممیزی ثبت می‌شود.</p>
      {error && <p className="error" role="alert">{error === 'اطلاعات واردشده معتبر نیست.' ? 'بازه‌ی گزارش حداکثر یک سال است.' : error}</p>}
      {r && (
        <>
          <h3>{r.title}</h3>
          <p className="small muted">{fullDate(r.from)} تا {fullDate(r.to)}</p>
          {r.rows.length === 0 ? <p className="muted">در این بازه داده‌ای نیست.</p> : (
            <table>
              <thead><tr>{r.columns.map((c) => <th key={c.key}>{c.label}</th>)}</tr></thead>
              <tbody>{r.rows.map((row, i) => <tr key={i}>{r.columns.map((c) => <td key={c.key}>{cell(c.key, row[c.key]!)}</td>)}</tr>)}</tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
interface SupportReq { id: string; ticketRef: string; reason: string; scope: string; durationMinutes: number; status: string; createdAt: string; expiresAt: string | null; active: boolean }
interface DataReq { id: string; kind: string; status: string; outcome: string | null; createdAt: string; firstName: string | null; lastName: string | null }
interface Retention { policies: { dataType: string; retainDays: number | null }[]; runs: { dataType: string; purged: number; lastRun: string }[] }

export const scopeLabel: Record<string, string> = { settings: 'تنظیمات کلینیک', members: 'فهرست کارکنان (شماره‌ها پوشیده)', schedule: 'برنامه‌ی نوبت‌ها (بدون نام مراجع)' };
const supportStatus: Record<string, string> = { pending: 'در انتظار تصمیم', approved: 'تأییدشده', rejected: 'ردشده', revoked: 'لغوشده' };
const dataLabel: Record<string, string> = { audio: 'صدای ضبط‌شده', transcript: 'متن جلسه', ai_draft: 'پیش‌نویس هوش مصنوعی', message: 'پیام‌ها', audit: 'گزارش ممیزی', backup: 'نسخه‌ی پشتیبان' };
const outcomeLabel: Record<string, string> = { account_closed: 'حساب بسته شد', legal_hold: 'رد: نگهداری قانونی', identity_unverified: 'رد: هویت تأیید نشد',
  duplicate: 'رد: تکراری', withdrawn_by_patient: 'رد: انصراف مراجع', delivered: 'تحویل شد' };

export function PrivacyAdmin() {
  const [support, setSupport] = useState<{ requests: SupportReq[]; accessLog: { action: string; result: string; at: string }[] } | null>(null);
  const [dsr, setDsr] = useState<DataReq[]>([]);
  const [ret, setRet] = useState<Retention | null>(null);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    const [s, d, r] = await Promise.all([
      request<typeof support>('GET', '/clinic/support-access'), request<DataReq[]>('GET', '/clinic/data-requests'), request<Retention>('GET', '/clinic/retention')]);
    setSupport(s); setDsr(d); setRet(r);
    setEdit(Object.fromEntries(r.policies.map((p) => [p.dataType, p.retainDays === null ? '' : String(p.retainDays)])));
  }, []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(''); setMsg('');
    try { await fn(); await load(); if (ok) setMsg(ok); } catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <FeatureSwitches />
      <section className="card span2">
        <h3>درخواست‌های دسترسی پشتیبانی</h3>
        <p className="small muted">تیم پشتیبانی MindOS فقط با تأیید شما، برای مدت محدود و فقط در همان بخش، اطلاعات عملیاتی را می‌بیند. هیچ‌گاه به پرونده‌ی بالینی دسترسی ندارد.</p>
        {support?.requests.length === 0 && <p className="muted small">درخواستی ثبت نشده است.</p>}
        {!!support?.requests.length && (
          <table>
            <thead><tr><th>تیکت</th><th>دلیل</th><th>بخش</th><th>مدت</th><th>وضعیت</th><th /></tr></thead>
            <tbody>
              {support.requests.map((s) => (
                <tr key={s.id}>
                  <td dir="ltr">{s.ticketRef}</td>
                  <td>{s.reason}</td>
                  <td>{scopeLabel[s.scope]}</td>
                  <td>{fa(s.durationMinutes)} دقیقه</td>
                  <td>{s.active ? `فعال تا ${fmtTime(s.expiresAt!)}` : s.status === 'approved' ? 'منقضی' : supportStatus[s.status]}</td>
                  <td className="actions">
                    {s.status === 'pending' && <>
                      <button className="link" onClick={() => act(() => request('POST', `/clinic/support-access/${s.id}/approve`), 'دسترسی زمان‌دار تأیید شد.')}>تأیید</button>
                      <button className="link" onClick={() => act(() => request('POST', `/clinic/support-access/${s.id}/reject`))}>رد</button>
                    </>}
                    {s.active && <button className="link" onClick={() => act(() => request('POST', `/clinic/support-access/${s.id}/revoke`), 'دسترسی لغو شد.')}>لغو فوری</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!!support?.accessLog.length && (
          <details>
            <summary className="small">سابقه‌ی دسترسی پشتیبانی ({fa(support.accessLog.length)} مورد)</summary>
            <ul className="small">
              {support.accessLog.map((l, i) => <li key={i}>{fmtDateTime(l.at)} — {l.action.replace('support.', '')} — {l.result === 'success' ? 'انجام شد' : 'رد شد'}</li>)}
            </ul>
          </details>
        )}
      </section>

      <section className="card span2">
        <h3>درخواست‌های مراجعان درباره‌ی داده‌هایشان</h3>
        <p className="small muted">دریافت داده‌ها بلافاصله به خود مراجع تحویل می‌شود. با تأیید حذف، حساب مراجع در این کلینیک بسته، نام او حذف و نوبت‌های آینده لغو می‌شود. سوابق بالینی طبق الزامات قانونی نگهداری می‌شوند.</p>
        {dsr.length === 0 && <p className="muted small">درخواستی ثبت نشده است.</p>}
        {dsr.length > 0 && (
          <table>
            <thead><tr><th>مراجع</th><th>نوع</th><th>تاریخ</th><th>وضعیت</th><th /></tr></thead>
            <tbody>
              {dsr.map((d) => (
                <tr key={d.id}>
                  <td>{[d.firstName, d.lastName].filter(Boolean).join(' ') || '—'}</td>
                  <td>{d.kind === 'export' ? 'دریافت داده‌ها' : 'حذف حساب'}</td>
                  <td>{fmtDateTime(d.createdAt)}</td>
                  <td>{d.status === 'pending' ? 'در انتظار تصمیم' : outcomeLabel[d.outcome ?? ''] ?? d.status}</td>
                  <td className="actions">
                    {d.status === 'pending' && <>
                      <button className="link" onClick={() => confirm('حساب این مراجع در کلینیک بسته شود؟ این کار قابل بازگشت نیست.') &&
                        act(() => request('POST', `/clinic/data-requests/${d.id}/approve`), 'حساب مراجع بسته شد.')}>تأیید حذف</button>
                      <button className="link" onClick={() => act(() => request('POST', `/clinic/data-requests/${d.id}/reject`, { reason: 'legal_hold' }))}>رد (نگهداری قانونی)</button>
                    </>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card span2">
        <h3>سیاست نگهداری داده</h3>
        <p className="small muted">پس از این مدت، داده به‌طور خودکار حذف می‌شود. خالی یعنی «نگهداری». مقادیر پیش‌فرض پیشنهادی‌اند و باید با مشاور حقوقی تأیید شوند.</p>
        <table>
          <thead><tr><th>نوع داده</th><th>مدت نگهداری (روز)</th><th>حذف‌شده تاکنون</th><th /></tr></thead>
          <tbody>
            {ret?.policies.map((p) => {
              const run = ret.runs.find((r) => r.dataType === p.dataType);
              const locked = p.dataType === 'backup';
              return (
                <tr key={p.dataType}>
                  <td>{dataLabel[p.dataType]}</td>
                  <td>
                    <label className="visually-hidden" htmlFor={'ret-' + p.dataType}>مدت نگهداری {dataLabel[p.dataType]}</label>
                    <input id={'ret-' + p.dataType} type="number" dir="ltr" min={p.dataType === 'audit' ? 1825 : 1} max={p.dataType === 'audit' ? 3650 : 36500}
                      disabled={locked} value={edit[p.dataType] ?? ''} placeholder="نگهداری" onChange={(e) => setEdit({ ...edit, [p.dataType]: e.target.value })} />
                    {p.dataType === 'audit' && <span className="small muted"> ۵ تا ۱۰ سال</span>}
                    {locked && <span className="small muted"> توسط زیرساخت پشتیبان‌گیری</span>}
                  </td>
                  <td>{run ? `${fa(run.purged)} مورد` : '—'}</td>
                  <td>{!locked && String(p.retainDays ?? '') !== (edit[p.dataType] ?? '') && (
                    <button className="link" onClick={() => act(() => request('PUT', '/clinic/retention', {
                      dataType: p.dataType, retainDays: edit[p.dataType] ? Number(edit[p.dataType]) : null }), 'سیاست نگهداری ذخیره شد.')}>ذخیره</button>
                  )}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      {msg && <p className="ok span2">{msg}</p>}
      {error && <p className="error span2" role="alert">{error}</p>}
    </>
  );
}

// ---------------------------------------------------------------------------
const featureLabel: Record<string, string> = { recording: 'ضبط جلسه', stt: 'تبدیل گفتار به متن', ai: 'پیش‌نویس هوش مصنوعی' };

/** Recording / STT / AI: on only with recorded legal + clinical approval (platform owner); the manager can switch off at once. */
function FeatureSwitches() {
  const [d, setD] = useState<{ flags: Record<string, boolean>; approvals: { feature: string; legalRef: string; clinicalRef: string; at: string }[] } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => setD(await request('GET', '/clinic/features')), []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const off = async (k: string) => {
    if (!confirm(`${featureLabel[k]} خاموش شود؟ روشن کردن دوباره به تأییدیه‌ی تازه‌ی حقوقی و بالینی نیاز دارد.`)) return;
    setError('');
    try { await request('POST', `/clinic/features/${k}/disable`); await load(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <section className="card span2">
      <h3>ضبط، متن و هوش مصنوعی</h3>
      <p className="small muted">این قابلیت‌ها فقط پس از تأیید حقوقی و بالینی و توسط تیم پلتفرم روشن می‌شوند. شما هر زمان می‌توانید هر کدام را فوراً خاموش کنید.</p>
      {d && (
        <ul className="plain">
          {(['recording', 'stt', 'ai'] as const).map((k) => {
            const a = d.approvals.find((x) => x.feature === k);
            return (
              <li key={k} className="row between">
                <span><strong>{featureLabel[k]}</strong>: {d.flags[k] ? 'روشن' : 'خاموش'}
                  {a && <span className="small muted"> · تأییدیه‌ی حقوقی <span dir="ltr">{a.legalRef}</span> و بالینی <span dir="ltr">{a.clinicalRef}</span></span>}</span>
                {d.flags[k] && <button className="link danger" onClick={() => off(k)}>خاموش کردن</button>}
              </li>
            );
          })}
        </ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
