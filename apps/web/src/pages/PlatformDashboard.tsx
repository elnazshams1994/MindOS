import { DataTable } from '../components/DataTable';
import { useCallback, useEffect, useState } from 'react';
import { Icon, type IconName } from '../components/Icon';
import { request } from '../lib/api';
import { fmtDateTime, fmtDay, fmtDayNum, fmtMonth, fmtTime } from '../lib/format';
import { scopeLabel } from './Manager';

/** First page of the platform panel, one for the owner and one for support. Counts and clinic names only: no clinical content, no money. */
export interface Health {
  migrations: string[]; notifications: { pending: number; failed24h: number; sent24h: number }; aiJobs: { queued: number; running: number; failed7d: number };
  voice: { live: number }; retention: { lastRun: string | null; purged30d: number }; tenants: Record<string, number> | null;
  jobs: { job: string; lastOkAt: string | null; stale: boolean }[];
  engines: { stt: boolean; llm: boolean }; turnConfigured: boolean; uptimeSeconds: number;
  backup: { lastFull: { at: string; status: string } | null; lastRestoreTest: { at: string; status: string; seconds: number } | null; openAlerts: number; criticalAlerts: number };
}
interface Owner {
  clinics: { total: number; active: number; trial: number; suspended: number; new30d: number; used7d: number };
  people: { therapists: number; patients: number; newPatients30d: number };
  sessions: { last30d: number; prev30d: number; weekly: { from: string; to: string; count: number }[] };
  followUp: { id: string; name: string; reason: string; since: string }[];
  team: { owners: number; support: number; withoutMfa: number };
  supportAccess: { active: number; pending: number; last30d: number };
}
interface Support {
  mine: { active: number; pending: number; last30d: number };
  open: { id: string; tenantId: string; tenantName: string; ticketRef: string; scope: string; active: boolean; expiresAt: string | null; createdAt: string }[];
  clinicCount: number;
  trouble: { id: string; name: string; suspended: boolean; smsFailed24h: number; aiFailed7d: number; openAlerts: number }[];
}
interface Dashboard { role: string; owner?: Owner; support?: Support; health: Health }
export type Go = (tab: string, tenantId?: string) => void;

const num = (n: number) => new Intl.NumberFormat('fa-IR').format(n);
export const jobName: Record<string, string> = { notifications: 'یادآوری و پیامک', ai: 'پردازش متن و هوش مصنوعی', retention: 'حذف خودکار داده' };

export function PlatformDashboard({ go }: { go: Go }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [at, setAt] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setBusy(true); setError('');
    try { setD(await request<Dashboard>('GET', '/platform/dashboard')); setAt(new Date().toISOString()); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <div className="row between span2 dash-bar">
        <span className="small muted" role="status">{error ? <span className="error">{error}</span> : at ? `به‌روزشده ساعت ${fmtTime(at)}` : 'در حال بارگذاری…'}</span>
        <button className="link" disabled={busy} onClick={load}>به‌روزرسانی</button>
      </div>
      {d?.owner && <OwnerView d={d.owner} h={d.health} go={go} />}
      {d?.support && <SupportView d={d.support} h={d.health} go={go} />}
    </>
  );
}

// ---------------------------------------------------------------------------
interface Todo { text: string; tab: string; strong?: boolean }

/** Things that are wrong right now, for both roles; the worst first. */
function systemTodos(h: Health): Todo[] {
  const b = h.backup, out: Todo[] = [];
  if (b.criticalAlerts) out.push({ text: `${num(b.criticalAlerts)} هشدار امنیتی بحرانی باز است.`, tab: 'alerts', strong: true });
  if (b.openAlerts > b.criticalAlerts) out.push({ text: `${num(b.openAlerts - b.criticalAlerts)} هشدار امنیتی دیگر منتظر بررسی است.`, tab: 'alerts' });
  if (b.lastFull && b.lastFull.status !== 'succeeded') out.push({ text: 'آخرین پشتیبان‌گیری کامل ناموفق بود.', tab: 'health', strong: true });
  for (const j of h.jobs) if (j.stale) out.push({ text: `کار پس‌زمینه‌ی «${jobName[j.job] ?? j.job}» از زمان‌بندی خود عقب افتاده است.`, tab: 'health', strong: true });
  if (h.notifications.failed24h) out.push({ text: `${num(h.notifications.failed24h)} پیام در ۲۴ ساعت گذشته ارسال نشد.`, tab: 'health' });
  return out;
}

function Todos({ items, go }: { items: Todo[]; go: Go }) {
  return (
    <section className="card span2">
      <h3>نیاز به رسیدگی</h3>
      {items.length === 0 ? <p className="with-icon todo-none"><Icon name="check" size={18} />الان موردی منتظر شما نیست.</p> : (
        <ul className="alerts">
          {items.map((x) => (
            <li key={x.text} className={'todo' + (x.strong ? ' strong' : '')}>
              <Icon name={x.strong ? 'alert' : 'info'} size={18} /><span>{x.text}</span>
              <button className="link" onClick={() => go(x.tab)}>بررسی</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Services({ h, go }: { h: Health; go: Go }) {
  const full = h.backup.lastFull, stale = h.jobs.filter((j) => j.stale).length;
  type State = 'good' | 'bad' | 'off';
  const icon: Record<State, IconName> = { good: 'check', bad: 'alert', off: 'info' };
  const rows: [string, State, string][] = [
    ['ارسال پیام', h.notifications.failed24h ? 'bad' : 'good', h.notifications.failed24h ? `${num(h.notifications.failed24h)} ناموفق در ۲۴ ساعت` : `${num(h.notifications.sent24h)} ارسال در ۲۴ ساعت`],
    ['کارهای پس‌زمینه', !h.jobs.length ? 'off' : stale ? 'bad' : 'good', !h.jobs.length ? 'هنوز اجرا نشده' : stale ? `${num(stale)} مورد عقب افتاده` : 'منظم اجرا می‌شود'],
    ['پشتیبان‌گیری', !full ? 'off' : full.status === 'succeeded' ? 'good' : 'bad', !full ? 'هنوز ثبت نشده' : `${full.status === 'succeeded' ? 'موفق' : 'ناموفق'}، ${fmtDay(full.at)}`],
    ['جلسه‌ی آنلاین', h.turnConfigured ? 'good' : 'off', h.turnConfigured ? `${num(h.voice.live)} جلسه در جریان` : 'سرور TURN پیکربندی نشده'],
    ['متن و هوش مصنوعی', h.aiJobs.failed7d ? 'bad' : h.engines.stt && h.engines.llm ? 'good' : 'off',
      h.aiJobs.failed7d ? `${num(h.aiJobs.failed7d)} ناموفق در ۷ روز` : h.engines.stt && h.engines.llm ? `${num(h.aiJobs.queued)} در صف` : 'پیکربندی نشده'],
  ];
  return (
    <section className="card">
      <div className="row between"><h3>وضعیت سرویس‌ها</h3><button className="link" onClick={() => go('health')}>جزئیات</button></div>
      <ul className="services">
        {rows.map(([name, state, text]) => (
          <li key={name} className={state}><Icon name={icon[state]} size={18} /><b>{name}</b><span>{text}</span></li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
const reasonText = (c: Owner['followUp'][number]) => ({
  suspended: 'معلق است', no_manager: 'مدیر فعال ندارد', no_therapist: 'هنوز درمانگری ندارد',
  trial_over_30d: `دوره‌ی آزمایشی از ${fmtDay(c.since)} باز مانده است`, inactive_14d: `از ${fmtDay(c.since)} فعالیتی نداشته است`,
}[c.reason] ?? c.reason);

function OwnerView({ d, h, go }: { d: Owner; h: Health; go: Go }) {
  const { last30d, prev30d, weekly } = d.sessions;
  const change = prev30d ? Math.round(((last30d - prev30d) / prev30d) * 100) : null;
  const todos = systemTodos(h);
  if (d.team.withoutMfa) todos.push({ text: `${num(d.team.withoutMfa)} همکار هنوز ورود دومرحله‌ای را فعال نکرده است.`, tab: 'staff' });
  return (
    <>
      <Todos items={todos} go={go} />
      <div className="span2 kpis">
      <section className="card widget">
        <h3>کلینیک‌ها</h3>
        <p className="stat">{num(d.clinics.total)}</p>
        <p className="small">فعال: {num(d.clinics.active)} · آزمایشی: {num(d.clinics.trial)} · معلق: {num(d.clinics.suspended)}</p>
        <p className="small">کار کرده در ۷ روز گذشته: {num(d.clinics.used7d)} · تازه در ۳۰ روز: {num(d.clinics.new30d)}</p>
      </section>
      <section className="card widget">
        <h3>جلسه‌های برگزارشده در ۳۰ روز</h3>
        <p className="stat">{num(last30d)}</p>
        <p className="small">۳۰ روز پیش از آن: {num(prev30d)}{change !== null && change !== 0 && ` (${num(Math.abs(change))}٪ ${change > 0 ? 'بیشتر' : 'کمتر'} شده)`}</p>
      </section>
      <section className="card widget">
        <h3>مراجعان</h3>
        <p className="stat">{num(d.people.patients)}</p>
        <p className="small">تازه در ۳۰ روز: {num(d.people.newPatients30d)} · درمانگر فعال: {num(d.people.therapists)}</p>
      </section>
      </div>
      <WeeklyChart weeks={weekly} />
      <section className="card">
        <div className="row between"><h3>کلینیک‌های نیازمند پیگیری</h3><button className="link" onClick={() => go('tenants')}>همه‌ی کلینیک‌ها</button></div>
        {d.followUp.length === 0 && <p className="muted small">همه‌ی کلینیک‌ها در روال عادی‌اند.</p>}
        <ul className="plain">
          {d.followUp.slice(0, 6).map((c) => <li key={c.id}><strong>{c.name}</strong><br /><span className="small muted">{reasonText(c)}</span></li>)}
        </ul>
        {d.followUp.length > 6 && <p className="small muted">و {num(d.followUp.length - 6)} کلینیک دیگر</p>}
      </section>
      <Services h={h} go={go} />
      <section className="card">
        <div className="row between"><h3>همکاران و دسترسی پشتیبانی</h3><button className="link" onClick={() => go('staff')}>مدیریت همکاران</button></div>
        <ul className="checks">
          <li>مالک: {num(d.team.owners)} · پشتیبان: {num(d.team.support)}</li>
          <li>دسترسی پشتیبانی فعال در کلینیک‌ها: {num(d.supportAccess.active)}</li>
          <li>منتظر تأیید مدیر کلینیک: {num(d.supportAccess.pending)}</li>
          <li>درخواست‌های ۳۰ روز گذشته: {num(d.supportAccess.last30d)}</li>
        </ul>
      </section>
    </>
  );
}

function WeeklyChart({ weeks }: { weeks: Owner['sessions']['weekly'] }) {
  const max = Math.max(1, ...weeks.map((w) => w.count));
  const day = (iso: string) => `${fmtDayNum(iso)} ${fmtMonth(iso)}`;
  return (
    <section className="card span2">
      <h3>جلسه‌های برگزارشده، هفته‌به‌هفته</h3>
      {weeks.every((w) => w.count === 0) ? <p className="muted small">در هشت هفته‌ی گذشته جلسه‌ای برگزار نشده است.</p> : (
        <ol className="weeks">
          {weeks.map((w) => (
            <li key={w.from} title={`${day(w.from)} تا ${day(w.to)}: ${num(w.count)} جلسه`}>
              <b>{num(w.count)}</b>
              <span className="weeks-plot"><i style={{ height: `${(w.count / max) * 100}%` }} /></span>
              <span className="weeks-label"><span>{fmtDayNum(w.from)}</span> <span>{fmtMonth(w.from)}</span></span>
            </li>
          ))}
        </ol>
      )}
      <p className="small muted">هر ستون ۷ روز است و تاریخ زیر آن روز شروع را نشان می‌دهد.</p>
    </section>
  );
}

// ---------------------------------------------------------------------------
function SupportView({ d, h, go }: { d: Support; h: Health; go: Go }) {
  return (
    <>
      <Todos items={systemTodos(h)} go={go} />
      <section className="card">
        <div className="row between"><h3>دسترسی‌های من</h3><button className="link" onClick={() => go('support')}>درخواست تازه</button></div>
        <p className="small muted">فعال: {num(d.mine.active)} · منتظر تأیید: {num(d.mine.pending)} · درخواست‌های ۳۰ روز گذشته: {num(d.mine.last30d)}</p>
        {d.open.length === 0 && <p className="small">دسترسی باز یا درخواست منتظری ندارید.</p>}
        <ul className="plain">
          {d.open.map((s) => (
            <li key={s.id}>
              <strong>{s.tenantName}</strong> · {scopeLabel[s.scope]} · <span dir="ltr" className="ticket">{s.ticketRef}</span><br />
              <span className="small muted">{s.active ? `فعال تا ساعت ${fmtTime(s.expiresAt!)}` : `منتظر تأیید مدیر کلینیک از ${fmtDateTime(s.createdAt)}`}</span>
              {s.active && <button className="link" onClick={() => go('support')}>رفتن به مشاهده</button>}
            </li>
          ))}
        </ul>
      </section>
      <Services h={h} go={go} />
      <section className="card span2">
        <div className="row between"><h3>کلینیک‌های دارای مشکل فنی</h3><button className="link" onClick={() => go('tenants')}>همه‌ی کلینیک‌ها</button></div>
        {d.trouble.length === 0 ? <p className="muted small">در هیچ‌کدام از {num(d.clinicCount)} کلینیک مشکل فنی ثبت نشده است.</p> : (
          <DataTable>
            <thead><tr><th>کلینیک</th><th>پیام ناموفق (۲۴ ساعت)</th><th>پردازش ناموفق (۷ روز)</th><th>هشدار باز</th><th /></tr></thead>
            <tbody>
              {d.trouble.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}{c.suspended && <span className="badge"> معلق</span>}</td>
                  <td>{num(c.smsFailed24h)}</td><td>{num(c.aiFailed7d)}</td><td>{num(c.openAlerts)}</td>
                  <td className="actions"><button className="link" onClick={() => go('support', c.id)}>درخواست دسترسی</button></td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </section>
    </>
  );
}
