import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { request, toPersianDigits as fa } from '../lib/api';
import { fmtDateTime, fmtTime } from '../lib/format';
import { useSession } from '../lib/session';
import { scopeLabel } from './Manager';

/** Platform owner / support. No clinic membership and no clinical access: tenants, technical status, support grants. */
interface Tenant { id: string; slug: string; name: string; status: string; createdAt: string; managers: number; therapists: number; reception: number; patients: number; lastActivity: string | null }
interface Health {
  migrations: string[]; notifications: { pending: number; failed24h: number; sent24h: number }; aiJobs: { queued: number; running: number; failed7d: number };
  voice: { live: number }; retention: { lastRun: string | null; purged30d: number }; tenants: Record<string, number> | null;
  engines: { stt: boolean; llm: boolean }; turnConfigured: boolean; uptimeSeconds: number;
}
interface SupportReq { id: string; tenantId: string; tenantName: string; ticketRef: string; scope: string; durationMinutes: number; status: string; expiresAt: string | null; active: boolean; createdAt: string }

const tenantStatus: Record<string, string> = { trial: 'آزمایشی', active: 'فعال', suspended: 'معلق', archived: 'بایگانی' };

export function PlatformShell() {
  const { me, logout } = useSession();
  const owner = me?.platformRole === 'platform_owner';
  const [tab, setTab] = useState('tenants');
  return (
    <div className="staff">
      <header className="topbar">
        <strong>MindOS</strong>
        <span className="muted">پنل پلتفرم · {owner ? 'مالک پلتفرم' : 'پشتیبانی'}</span>
        <button className="link" onClick={logout}>خروج</button>
      </header>
      <nav className="tabs" aria-label="بخش‌ها">
        {[['tenants', 'کلینیک‌ها'], ['health', 'وضعیت فنی'], ['support', 'دسترسی پشتیبانی']].map(([k, l]) => (
          <button key={k} className={tab === k ? 'on' : ''} aria-current={tab === k ? 'page' : undefined} onClick={() => setTab(k!)}>{l}</button>
        ))}
      </nav>
      <main className="content wide">
        <p className="note small">این پنل به هیچ داده‌ی بالینی (پرونده، پیام، متن جلسه، صدا) دسترسی ندارد.</p>
        <div className="grid">
          {tab === 'tenants' && <Tenants owner={owner} />}
          {tab === 'health' && <PlatformHealth />}
          {tab === 'support' && <Support />}
        </div>
      </main>
    </div>
  );
}

function Tenants({ owner }: { owner: boolean }) {
  const [list, setList] = useState<Tenant[]>([]);
  const [f, setF] = useState({ name: '', slug: '', managerPhone: '', status: 'trial' });
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => setList(await request<Tenant[]>('GET', '/platform/tenants')), []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setError(''); setMsg('');
    try { await fn(); await load(); setMsg(ok); } catch (e) { setError((e as Error).message); }
  };
  const create = (e: FormEvent) => {
    e.preventDefault();
    act(async () => { await request('POST', '/platform/tenants', f); setF({ name: '', slug: '', managerPhone: '', status: 'trial' }); },
      'کلینیک ساخته شد. مدیر کلینیک با همان شماره وارد می‌شود.');
  };
  return (
    <>
      <section className="card span2">
        <h3>کلینیک‌ها</h3>
        <table>
          <thead><tr><th>نام</th><th>شناسه</th><th>وضعیت</th><th>مدیر</th><th>درمانگر</th><th>پذیرش</th><th>مراجع</th><th>آخرین فعالیت</th>{owner && <th />}</tr></thead>
          <tbody>
            {list.map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td><td dir="ltr">{t.slug}</td><td>{tenantStatus[t.status] ?? t.status}</td>
                <td>{fa(t.managers)}</td><td>{fa(t.therapists)}</td><td>{fa(t.reception)}</td><td>{fa(t.patients)}</td>
                <td className="small">{t.lastActivity ? fmtDateTime(t.lastActivity) : '—'}</td>
                {owner && <td className="actions">
                  {t.status !== 'suspended'
                    ? <button className="link" onClick={() => confirm(`دسترسی همه‌ی کاربران «${t.name}» معلق شود؟`) && act(() => request('POST', `/platform/tenants/${t.id}/status`, { status: 'suspended' }), 'کلینیک معلق شد.')}>تعلیق</button>
                    : <button className="link" onClick={() => act(() => request('POST', `/platform/tenants/${t.id}/status`, { status: 'active' }), 'کلینیک فعال شد.')}>فعال‌سازی</button>}
                  {t.status === 'trial' && <button className="link" onClick={() => act(() => request('POST', `/platform/tenants/${t.id}/status`, { status: 'active' }), 'کلینیک فعال شد.')}>فعال (پایان دوره‌ی آزمایشی)</button>}
                </td>}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {owner && (
        <section className="card">
          <h3>کلینیک جدید</h3>
          <form onSubmit={create}>
            <label htmlFor="tn">نام کلینیک</label>
            <input id="tn" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required minLength={2} maxLength={200} />
            <label htmlFor="ts">شناسه‌ی نشانی (حروف کوچک لاتین، عدد و خط تیره)</label>
            <input id="ts" dir="ltr" value={f.slug} pattern="[a-z0-9-]{3,40}" onChange={(e) => setF({ ...f, slug: e.target.value.toLowerCase() })} required />
            <label htmlFor="tp">موبایل مدیر کلینیک</label>
            <input id="tp" dir="ltr" inputMode="tel" value={f.managerPhone} onChange={(e) => setF({ ...f, managerPhone: e.target.value })} required />
            <label htmlFor="tst">وضعیت</label>
            <select id="tst" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
              <option value="trial">آزمایشی</option><option value="active">فعال</option>
            </select>
            <button className="primary">ساخت کلینیک و مدیر</button>
          </form>
        </section>
      )}
      {msg && <p className="ok span2">{msg}</p>}
      {error && <p className="error span2" role="alert">{error}</p>}
    </>
  );
}

function PlatformHealth() {
  const [h, setH] = useState<Health | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { request<Health>('GET', '/platform/health').then(setH).catch((e) => setError(e.message)); }, []);
  if (!h) return error ? <p className="error">{error}</p> : <p className="muted">در حال بارگذاری…</p>;
  return (
    <>
      <section className="card widget">
        <h3>پیامک</h3>
        <p className="small">در صف: {fa(h.notifications.pending)} · ارسال‌شده (۲۴ ساعت): {fa(h.notifications.sent24h)} · ناموفق (۲۴ ساعت): {fa(h.notifications.failed24h)}</p>
      </section>
      <section className="card widget">
        <h3>پردازش متن و هوش مصنوعی</h3>
        <p className="small">در صف: {fa(h.aiJobs.queued)} · در حال اجرا: {fa(h.aiJobs.running)} · ناموفق (۷ روز): {fa(h.aiJobs.failed7d)}</p>
        <p className="small">سرور گفتار به متن: {h.engines.stt ? 'متصل' : 'پیکربندی نشده'} · مدل زبانی: {h.engines.llm ? 'متصل' : 'پیکربندی نشده'}</p>
      </section>
      <section className="card widget">
        <h3>جلسه‌ی آنلاین</h3>
        <p className="small">در جریان: {fa(h.voice.live)} · TURN: {h.turnConfigured ? 'پیکربندی شده' : 'پیکربندی نشده'}</p>
      </section>
      <section className="card widget">
        <h3>نگهداری داده و نسخه</h3>
        <p className="small">آخرین حذف خودکار: {h.retention.lastRun ? fmtDateTime(h.retention.lastRun) : '—'} · حذف‌شده (۳۰ روز): {fa(h.retention.purged30d)}</p>
        <p className="small">مهاجرت‌های پایگاه‌داده: {fa(h.migrations.length)} (آخرین: <span dir="ltr">{h.migrations.at(-1)}</span>)</p>
        <p className="small">زمان کار سرور: {fa(Math.floor(h.uptimeSeconds / 3600))} ساعت</p>
      </section>
    </>
  );
}

function Support() {
  const [list, setList] = useState<SupportReq[]>([]);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [f, setF] = useState({ tenantId: '', ticketRef: '', reason: '', scope: 'settings', durationMinutes: 30 });
  const [view, setView] = useState<{ title: string; data: unknown } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    const [l, t] = await Promise.all([request<SupportReq[]>('GET', '/platform/support'), request<Tenant[]>('GET', '/platform/tenants')]);
    setList(l); setTenants(t);
  }, []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setError('');
    try { await request('POST', '/platform/support', { ...f, durationMinutes: Number(f.durationMinutes) }); setF({ ...f, ticketRef: '', reason: '' }); await load(); }
    catch (err) { setError((err as Error).message); }
  };
  const open = async (s: SupportReq) => {
    setError('');
    try { setView({ title: `${s.tenantName} — ${scopeLabel[s.scope]}`, data: (await request<{ data: unknown }>('GET', `/platform/support/${s.tenantId}/${s.scope}`)).data }); }
    catch (err) { setView(null); setError((err as Error).message); await load(); }
  };
  return (
    <>
      <section className="card">
        <h3>درخواست دسترسی</h3>
        <p className="small muted">دسترسی فقط پس از تأیید مدیر همان کلینیک، فقط‌خواندنی و برای مدت مشخص فعال می‌شود. هر بار مشاهده در گزارش ممیزی کلینیک ثبت می‌شود.</p>
        <form onSubmit={submit}>
          <label htmlFor="st">کلینیک</label>
          <select id="st" value={f.tenantId} onChange={(e) => setF({ ...f, tenantId: e.target.value })} required>
            <option value="">انتخاب کنید</option>
            {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <label htmlFor="sk">شماره‌ی تیکت</label>
          <input id="sk" dir="ltr" value={f.ticketRef} pattern="[A-Z0-9-]{3,40}" placeholder="TCK-1042" onChange={(e) => setF({ ...f, ticketRef: e.target.value.toUpperCase() })} required />
          <label htmlFor="sr">دلیل</label>
          <textarea id="sr" rows={2} value={f.reason} minLength={5} maxLength={500} onChange={(e) => setF({ ...f, reason: e.target.value })} required />
          <label htmlFor="ss">بخش</label>
          <select id="ss" value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value })}>
            {Object.entries(scopeLabel).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <label htmlFor="sd">مدت (دقیقه)</label>
          <select id="sd" value={f.durationMinutes} onChange={(e) => setF({ ...f, durationMinutes: Number(e.target.value) })}>
            {[15, 30, 60, 120, 240].map((m) => <option key={m} value={m}>{fa(m)}</option>)}
          </select>
          <button className="primary">ارسال برای تأیید مدیر کلینیک</button>
        </form>
      </section>
      <section className="card">
        <h3>درخواست‌های من</h3>
        {list.length === 0 && <p className="muted small">درخواستی ندارید.</p>}
        <ul className="plain">
          {list.map((s) => (
            <li key={s.id}>
              <strong>{s.tenantName}</strong> · <span dir="ltr">{s.ticketRef}</span> · {scopeLabel[s.scope]}<br />
              <span className="small muted">
                {s.active ? `فعال تا ساعت ${fmtTime(s.expiresAt!)}` : s.status === 'pending' ? 'در انتظار تأیید مدیر کلینیک' : s.status === 'approved' ? 'منقضی شده' : s.status === 'rejected' ? 'رد شد' : 'لغو شد'}
              </span>
              {s.active && <button className="link" onClick={() => open(s)}>مشاهده</button>}
            </li>
          ))}
        </ul>
      </section>
      {view && (
        <section className="card span2">
          <div className="row between"><h3>{view.title}</h3><button className="link" onClick={() => setView(null)}>بستن</button></div>
          <pre className="json" dir="ltr">{JSON.stringify(view.data, null, 2)}</pre>
        </section>
      )}
      {error && <p className="error span2" role="alert">{error}</p>}
    </>
  );
}
