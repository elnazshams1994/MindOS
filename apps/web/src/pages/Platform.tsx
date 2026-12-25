import { DataTable } from '../components/DataTable';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { request, toPersianDigits as fa } from '../lib/api';
import { fmtDateTime, fmtTime } from '../lib/format';
import { useSession } from '../lib/session';
import { Icon } from '../components/Icon';
import { StaffFrame, type NavItem } from '../components/StaffFrame';
import { scopeLabel } from './Manager';
import { jobName, PlatformDashboard, type Health } from './PlatformDashboard';
import { MfaGate, PlatformStaff } from './PlatformStaff';

/** Platform owner / support. No clinic membership and no clinical access: tenants, technical status, support grants. */
interface Tenant { id: string; slug: string; name: string; status: string; createdAt: string; managers: number; therapists: number; reception: number; patients: number; lastActivity: string | null }
interface SupportReq { id: string; tenantId: string; tenantName: string; ticketRef: string; scope: string; durationMinutes: number; status: string; expiresAt: string | null; active: boolean; createdAt: string }

const tenantStatus: Record<string, string> = { trial: 'آزمایشی', active: 'فعال', suspended: 'معلق', archived: 'بایگانی' };

const PLATFORM_TABS: NavItem[] = [
  { key: 'dashboard', label: 'داشبورد', icon: 'dashboard' },
  { key: 'tenants', label: 'کلینیک‌ها', icon: 'building' }, { key: 'alerts', label: 'هشدارهای امنیتی', icon: 'bell' },
  { key: 'health', label: 'وضعیت فنی', icon: 'activity' }, { key: 'support', label: 'دسترسی پشتیبانی', icon: 'key' },
];

export const PlatformShell = () => <MfaGate><PlatformPanel /></MfaGate>;

function PlatformPanel() {
  const { me, logout } = useSession();
  const owner = me?.platformRole === 'platform_owner';
  const [tab, setTab] = useState('dashboard');
  const [supportTenant, setSupportTenant] = useState('');
  const go = (key: string, tenantId = '') => { setSupportTenant(tenantId); setTab(key); window.scrollTo(0, 0); };
  return (
    <StaffFrame context={`پنل پلتفرم · ${owner ? 'مالک پلتفرم' : 'پشتیبانی'}`} items={owner ? [...PLATFORM_TABS, { key: 'staff', label: 'کارکنان پلتفرم', icon: 'users' }] : PLATFORM_TABS} current={tab} onSelect={go} onLogout={logout}
      notice={<p className="note small with-icon"><Icon name="lock" size={16} />این پنل به هیچ داده‌ی بالینی (پرونده، پیام، متن جلسه، صدا) دسترسی ندارد.</p>}>
        <div className="grid">
          {tab === 'dashboard' && <PlatformDashboard go={go} />}
          {tab === 'tenants' && <Tenants owner={owner} />}
          {tab === 'health' && <PlatformHealth />}
          {tab === 'support' && <Support initialTenant={supportTenant} />}
          {tab === 'staff' && <PlatformStaff />}
          {tab === 'alerts' && <Alerts owner={owner} />}
        </div>
    </StaffFrame>
  );
}

function Tenants({ owner }: { owner: boolean }) {
  const [list, setList] = useState<Tenant[]>([]);
  const [f, setF] = useState({ name: '', slug: '', managerPhone: '', status: 'trial' });
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [features, setFeatures] = useState<Tenant | null>(null);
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
        <DataTable>
          <thead><tr><th>نام</th><th>شناسه</th><th>وضعیت</th><th>مدیر</th><th>درمانگر</th><th>پذیرش</th><th>مراجع</th><th>آخرین فعالیت</th>{owner && <th />}</tr></thead>
          <tbody>
            {list.map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td><td dir="ltr">{t.slug}</td><td>{tenantStatus[t.status] ?? t.status}</td>
                <td>{fa(t.managers)}</td><td>{fa(t.therapists)}</td><td>{fa(t.reception)}</td><td>{fa(t.patients)}</td>
                <td className="small">{t.lastActivity ? fmtDateTime(t.lastActivity) : '—'}</td>
                {owner && <td className="actions">
                  <button className="link" onClick={() => setFeatures(t)}>ضبط و هوش مصنوعی</button>
                  {t.status !== 'suspended'
                    ? <button className="link" onClick={() => confirm(`دسترسی همه‌ی کاربران «${t.name}» معلق شود؟`) && act(() => request('POST', `/platform/tenants/${t.id}/status`, { status: 'suspended' }), 'کلینیک معلق شد.')}>تعلیق</button>
                    : <button className="link" onClick={() => act(() => request('POST', `/platform/tenants/${t.id}/status`, { status: 'active' }), 'کلینیک فعال شد.')}>فعال‌سازی</button>}
                  {t.status === 'trial' && <button className="link" onClick={() => act(() => request('POST', `/platform/tenants/${t.id}/status`, { status: 'active' }), 'کلینیک فعال شد.')}>پایان دوره‌ی آزمایشی</button>}
                </td>}
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
      {features && <Features tenant={features} close={() => setFeatures(null)} />}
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
        <h3>کارهای پس‌زمینه</h3>
        {h.jobs.length === 0 && <p className="small">هنوز اجرا نشده</p>}
        {h.jobs.map((j) => (
          <p key={j.job} className={j.stale ? 'small error' : 'small'}>{jobName[j.job] ?? j.job}: {j.stale ? 'عقب افتاده' : 'منظم'} · آخرین اجرای موفق: {j.lastOkAt ? fmtDateTime(j.lastOkAt) : '—'}</p>
        ))}
      </section>
      <section className="card widget">
        <h3>پشتیبان‌گیری</h3>
        <p className="small">آخرین پشتیبان کامل: {h.backup.lastFull ? `${fmtDateTime(h.backup.lastFull.at)} — ${h.backup.lastFull.status === 'succeeded' ? 'موفق' : 'ناموفق'}` : 'هنوز ثبت نشده'}</p>
        <p className="small">آخرین تست بازیابی: {h.backup.lastRestoreTest ? `${fmtDateTime(h.backup.lastRestoreTest.at)} — ${h.backup.lastRestoreTest.status === 'succeeded' ? 'موفق' : 'ناموفق'} (${fa(h.backup.lastRestoreTest.seconds)} ثانیه)` : 'هنوز انجام نشده'}</p>
        <p className={h.backup.criticalAlerts ? 'small error' : 'small'}>هشدار باز: {fa(h.backup.openAlerts)} (بحرانی: {fa(h.backup.criticalAlerts)})</p>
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

function Support({ initialTenant }: { initialTenant: string }) {
  const [list, setList] = useState<SupportReq[]>([]);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [f, setF] = useState({ tenantId: initialTenant, ticketRef: '', reason: '', scope: 'settings', durationMinutes: 30 });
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

// ---------------------------------------------------------------------------
const featureName: Record<string, string> = { recording: 'ضبط جلسه', stt: 'تبدیل گفتار به متن', ai: 'پیش‌نویس هوش مصنوعی' };
interface FeatureState { flags: Record<string, boolean>; approvals: { feature: string; legalRef: string; legalApprover: string; clinicalRef: string; clinicalApprover: string; at: string }[] }

/** Switching on needs the legal and clinical approval references; the database refuses otherwise. */
function Features({ tenant, close }: { tenant: Tenant; close: () => void }) {
  const [d, setD] = useState<FeatureState | null>(null);
  const [form, setForm] = useState<{ feature: string; legalRef: string; legalApprover: string; clinicalRef: string; clinicalApprover: string } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => setD(await request<FeatureState>('GET', `/platform/tenants/${tenant.id}/features`)), [tenant.id]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const act = async (body: unknown) => {
    setError('');
    try { await request('POST', `/platform/tenants/${tenant.id}/features`, body); setForm(null); await load(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <section className="card span2">
      <div className="row between"><h3>ضبط، متن و هوش مصنوعی — {tenant.name}</h3><button className="link" onClick={close}>بستن</button></div>
      <p className="small muted">روشن کردن هر قابلیت فقط با شماره‌ی تأییدیه‌ی حقوقی و بالینی ممکن است و در گزارش ممیزی کلینیک ثبت می‌شود. مدیر کلینیک هر زمان می‌تواند آن را خاموش کند؛ پس از خاموش شدن، تأییدیه‌ی تازه لازم است.</p>
      {d && (
        <DataTable>
          <thead><tr><th>قابلیت</th><th>وضعیت</th><th>تأییدیه‌ها</th><th /></tr></thead>
          <tbody>
            {(['recording', 'stt', 'ai'] as const).map((k) => {
              const a = d.approvals.find((x) => x.feature === k);
              return (
                <tr key={k}>
                  <td>{featureName[k]}</td>
                  <td>{d.flags[k] ? 'روشن' : 'خاموش'}</td>
                  <td className="small">{a ? <>حقوقی: <span dir="ltr">{a.legalRef}</span> ({a.legalApprover}) · بالینی: <span dir="ltr">{a.clinicalRef}</span> ({a.clinicalApprover})</> : '—'}</td>
                  <td className="actions">
                    {d.flags[k]
                      ? <button className="link" onClick={() => confirm(`${featureName[k]} برای «${tenant.name}» خاموش شود؟`) && act({ feature: k, enabled: false })}>خاموش</button>
                      : <button className="link" onClick={() => setForm({ feature: k, legalRef: '', legalApprover: '', clinicalRef: '', clinicalApprover: '' })}>روشن با ثبت تأییدیه</button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      )}
      {form && (
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); act({ ...form, enabled: true }); }}>
          <h4>ثبت تأییدیه برای {featureName[form.feature]}</h4>
          <label htmlFor="flr">شماره‌ی نظر حقوقی</label>
          <input id="flr" dir="ltr" value={form.legalRef} minLength={3} maxLength={120} onChange={(e) => setForm({ ...form, legalRef: e.target.value })} required />
          <label htmlFor="fla">تأییدکننده‌ی حقوقی</label>
          <input id="fla" value={form.legalApprover} minLength={3} maxLength={120} onChange={(e) => setForm({ ...form, legalApprover: e.target.value })} required />
          <label htmlFor="fcr">شماره‌ی تأییدیه‌ی بالینی</label>
          <input id="fcr" dir="ltr" value={form.clinicalRef} minLength={3} maxLength={120} onChange={(e) => setForm({ ...form, clinicalRef: e.target.value })} required />
          <label htmlFor="fca">تأییدکننده‌ی بالینی</label>
          <input id="fca" value={form.clinicalApprover} minLength={3} maxLength={120} onChange={(e) => setForm({ ...form, clinicalApprover: e.target.value })} required />
          <div className="row"><button className="primary">ثبت و روشن کردن</button><button type="button" className="secondary" onClick={() => setForm(null)}>انصراف</button></div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

// ---------------------------------------------------------------------------
interface Alert { id: string; rule: string; severity: string; subject: string; tenantName: string | null; hits: number; firstSeen: string; lastSeen: string; status: string }
const ruleName: Record<string, string> = {
  auth_abuse: 'تلاش مکرر ورود از یک نشانی', token_reuse: 'استفاده‌ی دوباره از توکن (احتمال سرقت نشست)', authorization_failures: 'رد دسترسی مکرر یک حساب',
  cross_tenant_attempt: 'تلاش دسترسی به داده‌ی کلینیک دیگر', clinical_access_spike: 'باز کردن غیرعادی پرونده‌های زیاد', ai_failures: 'شکست پردازش متن/هوش مصنوعی',
  sms_failures: 'شکست ارسال پیامک', backup_failed: 'شکست پشتیبان‌گیری', backup_missing: 'پشتیبان کامل در ۲۶ ساعت گذشته نبوده',
};
const sevName: Record<string, string> = { critical: 'بحرانی', high: 'بالا', medium: 'متوسط' };

function Alerts({ owner }: { owner: boolean }) {
  const [list, setList] = useState<Alert[]>([]);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [target, setTarget] = useState({ tenantId: '', phone: '' });
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    const [a, t] = await Promise.all([request<Alert[]>('GET', '/platform/alerts'), request<Tenant[]>('GET', '/platform/tenants')]);
    setList(a); setTenants(t);
  }, []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(''); setMsg('');
    try { await fn(); await load(); if (ok) setMsg(ok); } catch (e) { setError((e as Error).message); }
  };
  const revoke = (body: object, label: string) => confirm(`همه‌ی نشست‌های ${label} بسته شود؟ کاربران باید دوباره وارد شوند.`) &&
    act(async () => { const r = await request<{ revoked: number }>('POST', '/platform/sessions/revoke', body); setMsg(`${fa(r.revoked)} نشست بسته شد.`); });
  return (
    <>
      <section className="card span2">
        <h3>هشدارهای امنیتی</h3>
        <p className="small muted">قواعد هر دقیقه اجرا می‌شوند. هشدارها فقط شناسه و تعداد دارند، نه محتوا. راهنمای پاسخ: docs/runbooks/incident-response.md</p>
        {list.length === 0 && <p className="ok small">هشداری ثبت نشده است.</p>}
        {list.length > 0 && (
          <DataTable>
            <thead><tr><th>قاعده</th><th>شدت</th><th>موضوع</th><th>کلینیک</th><th>تعداد</th><th>آخرین بار</th><th /></tr></thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} className={a.status === 'open' && a.severity === 'critical' ? 'alert-critical' : ''}>
                  <td>{ruleName[a.rule] ?? a.rule}</td>
                  <td>{sevName[a.severity] ?? a.severity}</td>
                  <td dir="ltr" className="small">{a.subject}</td>
                  <td>{a.tenantName ?? '—'}</td>
                  <td>{fa(a.hits)}</td>
                  <td className="small">{fmtDateTime(a.lastSeen)}</td>
                  <td className="actions">{a.status === 'open' ? <button className="link" onClick={() => act(() => request('POST', `/platform/alerts/${a.id}/ack`))}>بررسی شد</button> : <span className="small muted">بررسی‌شده</span>}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </section>
      {owner && (
        <section className="card">
          <h3>اقدام اضطراری</h3>
          <p className="small muted">برای مهار یک حادثه: بستن همه‌ی نشست‌ها. در گزارش ممیزی و رویدادهای امنیتی ثبت می‌شود.</p>
          <label htmlFor="rt">همه‌ی کاربران یک کلینیک</label>
          <div className="row">
            <select id="rt" value={target.tenantId} onChange={(e) => setTarget({ ...target, tenantId: e.target.value })}>
              <option value="">انتخاب کنید</option>
              {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <button className="secondary" disabled={!target.tenantId} onClick={() => revoke({ tenantId: target.tenantId }, 'این کلینیک')}>بستن نشست‌ها</button>
          </div>
          <label htmlFor="rp">یک حساب (شماره موبایل)</label>
          <div className="row">
            <input id="rp" dir="ltr" inputMode="tel" value={target.phone} onChange={(e) => setTarget({ ...target, phone: e.target.value })} />
            <button className="secondary" disabled={target.phone.length < 10} onClick={() => revoke({ phone: target.phone }, 'این حساب')}>بستن نشست‌ها</button>
          </div>
          <p className="small muted">برای تعلیق کامل یک کلینیک از بخش «کلینیک‌ها» استفاده کنید.</p>
        </section>
      )}
      {msg && <p className="ok span2">{msg}</p>}
      {error && <p className="error span2" role="alert">{error}</p>}
    </>
  );
}
