import { toman } from './CashDesk';
import { loadBills, payOnline, totalDue } from './PatientPayments';
import { useCallback, useEffect, useState } from 'react';
import { Icon, type IconName } from '../components/Icon';
import { NotificationsBell } from '../components/Notifications';
import { PathLine, type PathStep } from '../components/PathLine';
import { SlotPicker } from '../components/SlotPicker';
import { isVoice } from '../components/VoiceNote';
import { Symbol } from '../components/Symbol';
import { ApiError, request } from '../lib/api';
import {
  apptStatusLabel, daysUntil, fmtDateTime, fmtDay, fmtDayNum, fmtMonth, fmtRelativeDay, fmtTime, fmtToman, fmtWeekday, modeLabel, paymentLabel, supportAreaLabel, type Appointment, type Slot, type Therapist,
} from '../lib/format';
import { navigate } from '../lib/router';
import { useSession } from '../lib/session';
import { EMERGENCY_RESOURCES, horizonLabel, type Homework } from './PatientClinical';
import { cancellationText, ClinicDetails, PreSessionChecklist, useClinicInfo, usePreSessionForms } from './PreSessionForms';

interface Care { id: string; status: string; therapistMembershipId: string; therapistName: string | null }
interface CareCase { id: string; careStatus: string; therapistName: string | null; unread: number; openHomework: number }
interface CaseDetail {
  id: string; careStatus: string; memory: { id: string; content: string; sessionStart: string }[];
  goals: { id: string; horizon: string; status: string; title: string }[]; homework: Homework[];
}

const ACTIVE = ['pending_confirmation', 'confirmed', 'checked_in', 'in_progress'];
const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);

export function useAppointments() {
  const [items, setItems] = useState<Appointment[] | null>(null);
  const reload = useCallback(() => request<Appointment[]>('GET', '/appointments/mine').then(setItems).catch(() => setItems([])), []);
  useEffect(() => { reload(); }, [reload]);
  return { items, reload };
}

// ============================================================================================
// Patient stage: picked by the system, never by the patient (panel brief, "three dashboards").
//   new      — no session booked yet
//   pending  — first session booked, none held yet
//   active   — at least one session held
// ============================================================================================
export type PatientStage = 'new' | 'pending' | 'active';
export interface PatientOverview {
  stage: PatientStage; appointments: Appointment[]; care: Care[]; cases: CareCase[]; next: Appointment | null; firstName: string | null;
}

export function stageOf(appointments: Appointment[]): PatientStage {
  if (appointments.some((a) => a.status === 'completed')) return 'active';
  if (appointments.some((a) => ACTIVE.includes(a.status) && new Date(a.end) > new Date())) return 'pending';
  return 'new';
}

/** Reloads whenever the patient comes back to the home screen, so a fresh booking moves them to the next stage. */
export function usePatientOverview(path: string) {
  const [overview, setOverview] = useState<PatientOverview | null>(null);
  const home = path === '/';
  useEffect(() => {
    if (!home && overview) return;
    let live = true;
    Promise.all([
      request<Appointment[]>('GET', '/appointments/mine').catch(() => [] as Appointment[]),
      request<Care[]>('GET', '/care-relationships/mine').catch(() => [] as Care[]),
      request<CareCase[]>('GET', '/my-care').catch(() => [] as CareCase[]),
      request<{ firstName: string | null }>('GET', '/patient/profile').catch(() => ({ firstName: null })),
    ]).then(([appointments, care, cases, profile]) => {
      if (!live) return;
      const next = appointments
        .filter((a) => ACTIVE.includes(a.status) && new Date(a.end) > new Date())
        .sort((a, b) => a.start.localeCompare(b.start))[0] ?? null;
      setOverview({ stage: stageOf(appointments), appointments, care, cases, next, firstName: profile.firstName });
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home]);
  return overview;
}

export function PatientHome({ overview }: { overview: PatientOverview | null }) {
  if (!overview) return <p className="muted" role="status">در حال بارگذاری…</p>;
  const greeting = overview.firstName ? `${overview.firstName} جان، سلام` : 'سلام';
  const sub = overview.stage === 'new' ? 'خوش آمدید' : overview.stage === 'pending' ? 'به‌زودی همدیگر را می‌بینیم' : 'خوشحالیم که برگشتید';
  return (
    <section>
      <header className="p-top">
        <p className="p-hello">{sub}<b>{greeting}</b></p>
        <NotificationsBell />
        <span className="p-mark" aria-hidden="true"><Icon name="leaf" size={26} /></span>
      </header>
      {overview.stage === 'new' && <NewHome overview={overview} />}
      {overview.stage === 'pending' && overview.next && <PendingHome next={overview.next} />}
      {overview.stage === 'active' && <ActiveHome overview={overview} />}
      <EmergencyLine />
    </section>
  );
}

function EmergencyLine() {
  return (
    <p className="p-privacy p-emergency">
      <Icon name="phone" size={15} />در شرایط اضطراری: اورژانس اجتماعی <a href="tel:123">۱۲۳</a> · اورژانس <a href="tel:115">۱۱۵</a>
    </p>
  );
}

/** The day of a session as a calendar block: the number is the first thing the eye lands on. */
function DateBlock({ iso, quiet }: { iso: string; quiet?: boolean }) {
  return (
    <span className={'date-block' + (quiet ? ' quiet' : '')} aria-hidden="true">
      <b>{fmtDayNum(iso)}</b><span>{fmtMonth(iso)}</span>
    </span>
  );
}

/** Hero headline for a booked session: day and month large, everything else on one calm line. */
function SessionHeadline({ a }: { a: Appointment }) {
  return (
    <>
      <h2 className="hero-date">{fmtWeekday(a.start)} {fmtDayNum(a.start)} {fmtMonth(a.start)}</h2>
      <p className="hero-meta">
        <span><Icon name="clock" size={17} />ساعت {fmtTime(a.start)}</span>
        <span><Icon name={a.mode === 'online' ? 'video' : 'pin'} size={17} />{modeLabel[a.mode] ?? a.mode}</span>
        {a.therapistName && <span><Icon name="user" size={17} />{a.therapistName}</span>}
      </p>
    </>
  );
}

function RowLink({ icon, tone = 'blue', title, hint, count, onClick }: { icon: IconName; tone?: 'blue' | 'green' | 'purple' | 'yellow' | 'pink'; title: string; hint?: string; count?: number; onClick: () => void }) {
  return (
    <button className="row-link" onClick={onClick}>
      <span className={`row-ic ${tone}`}><Icon name={icon} size={20} /></span>
      <span className="row-text"><b>{title}</b>{hint && <span>{hint}</span>}</span>
      {count ? <span className="p-count" aria-hidden="true">{fa(count)}</span> : <Icon name="chevron" size={18} />}
    </button>
  );
}

// ---- stage 1: new patient ------------------------------------------------------------------
function NewHome({ overview }: { overview: PatientOverview }) {
  const therapists = useTherapists();
  const hasCare = overview.care.some((c) => c.status === 'active');
  return (
    <div className="home">
      <div className="p-hero home-hero">
        <Symbol name="talk" />
        <h2 className="hero-date">آماده‌اید مسیر درمان را شروع کنید؟</h2>
        <p className="hero-meta">اولین جلسه را رزرو کنید. تا پیش از مهلت کلینیک می‌توانید زمانش را تغییر دهید.</p>
        <PathLine label="قدم‌های شروع درمان" steps={[
          { key: 'pick', label: 'انتخاب درمانگر', state: hasCare ? 'done' : 'now' },
          { key: 'book', label: 'رزرو زمان', state: hasCare ? 'now' : 'next' },
          { key: 'first', label: 'جلسه‌ی اول', state: 'next' },
        ]} />
        <div className="p-actions">
          <button className="primary" onClick={() => navigate(hasCare ? '/appointments' : '/request')}>رزرو اولین جلسه</button>
        </div>
      </div>

      <div className="home-main">
        {therapists && therapists.length > 0 && (
          <>
            <div className="p-section-title"><h3>درمانگران کلینیک</h3><button className="p-more" onClick={() => navigate('/therapists')}>همه<Icon name="chevron" size={18} /></button></div>
            <div className="p-hscroll">
              {therapists.slice(0, 6).map((t, i) => (
                <article key={t.membershipId} className="p-therapist">
                  <Avatar name={t.displayName} index={i} />
                  <h4>{t.displayName ?? 'درمانگر'}</h4>
                  {t.title && <p className="small muted">{t.title}</p>}
                  <p className="small p-therapist-areas">{t.supportAreas.slice(0, 2).map((a) => supportAreaLabel[a]).join('، ')}</p>
                  <p className="small muted">{t.sessionModes.map((m) => modeLabel[m]).join(' / ')}</p>
                </article>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="home-aside">
        {!hasCare && (
          <div className="card gentle with-symbol">
            <div>
              <h3>نمی‌دانید کدام درمانگر مناسب شماست؟</h3>
              <p className="small sand-text">به چند سؤال کوتاه پاسخ دهید تا درمانگرهای مناسب را پیشنهاد کنیم.</p>
              <button className="p-more" onClick={() => navigate('/request')}>شروع راهنما<Icon name="chevron" size={18} /></button>
            </div>
            <Symbol name="mind" />
          </div>
        )}
        <div className="card rows">
          <RowLink icon="building" tone="blue" title="معرفی و ارتباط با کلینیک" hint="خدمات، سؤالات متداول، تلفن و نشانی" onClick={() => navigate('/contact')} />
        </div>
      </div>
    </div>
  );
}

// ---- stage 2: first session booked ---------------------------------------------------------
function PendingHome({ next }: { next: Appointment }) {
  const therapists = useTherapists();
  const clinic = useClinicInfo();
  const { forms } = usePreSessionForms();
  const t = therapists?.find((x) => x.membershipId === next.therapistMembershipId);
  const has = (k: string) => !!forms?.some((f) => f.kind === k);
  const order: [string, string, boolean][] = [
    ['consent', 'رضایت‌نامه', true], ['intake', 'فرم اولیه', has('intake')], ['gad7', 'پرسش‌نامه', has('gad7')], ['first', 'جلسه‌ی اول', false],
  ];
  const current = order.findIndex(([, , done]) => !done);
  const steps: PathStep[] = order.map(([key, label, done], i) => ({ key, label, state: done ? 'done' : i === current ? 'now' : 'next' }));
  return (
    <div className="home">
      <div className="p-hero home-hero">
        <Symbol name="talk" />
        <p className="hero-kicker">جلسه‌ی اول شما <Countdown to={next.start} /></p>
        <SessionHeadline a={next} />
        {next.status === 'pending_confirmation' && <p className="hero-note"><Icon name="info" size={16} />نوبت پس از تأیید درمانگر قطعی می‌شود.</p>}
        {forms && <PathLine label="قدم‌ها تا جلسه‌ی اول" steps={steps} />}
        <SessionActions a={next} />
      </div>

      <div className="home-main">
        <PaymentCard a={next} />
        <PreSessionChecklist forms={forms} />
      </div>

      <div className="home-aside">
        {t && (
          <div className="card">
            <div className="p-therapist-full">
              <Avatar name={t.displayName} index={0} small />
              <div>
                <h3 style={{ margin: 0 }}>{t.displayName}</h3>
                {t.title && <p className="small muted" style={{ margin: 0 }}>{t.title}</p>}
              </div>
            </div>
            {t.bio && <p className="small" style={{ margin: '12px 0 0' }}>{t.bio}</p>}
          </div>
        )}
        <div className="card sand">
          <h3>لغو و تغییر زمان</h3>
          <p className="small sand-text">{cancellationText(clinic)}</p>
          <button className="p-more" onClick={() => navigate('/appointments')}>تغییر زمان یا لغو<Icon name="chevron" size={18} /></button>
        </div>
      </div>
    </div>
  );
}

function Countdown({ to }: { to: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const left = Math.max(0, new Date(to).getTime() - now);
  const d = Math.floor(left / 86_400_000), h = Math.floor(left / 3_600_000) % 24, m = Math.floor(left / 60_000) % 60;
  const text = d > 0 ? `${fa(d)} روز${h > 0 ? ` و ${fa(h)} ساعت` : ''}` : h > 0 ? `${fa(h)} ساعت${m > 0 ? ` و ${fa(m)} دقیقه` : ''}` : `${fa(m)} دقیقه`;
  return <span className="hero-count" role="timer">{text} مانده</span>;
}

// ---- stage 3: active patient ---------------------------------------------------------------
function ActiveHome({ overview }: { overview: PatientOverview }) {
  const { next, cases, appointments } = overview;
  const caseId = cases.find((c) => c.careStatus === 'active')?.id ?? cases[0]?.id;
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  useEffect(() => { if (caseId) request<CaseDetail>('GET', `/my-care/${caseId}`).then(setDetail).catch(() => {}); }, [caseId]);

  const [due, setDue] = useState<number | null>(null);
  useEffect(() => { loadBills().then((b) => setDue(totalDue(b))).catch(() => {}); }, []);

  const unread = cases.reduce((n, c) => n + c.unread, 0);
  const homework = detail?.homework.find((h) => h.status === 'assigned' || h.status === 'in_progress');
  const lastMemory = detail?.memory[0];
  const goal = detail?.goals.find((g) => g.status === 'active');
  const unpaid = appointments.find((a) => a.paymentStatus === 'pending' && a.status !== 'cancelled');

  // The path shows what really happened: the last sessions held, then the one that is booked.
  const held = appointments.filter((a) => a.status === 'completed').sort((a, b) => a.start.localeCompare(b.start));
  const short = (iso: string) => `${fmtDayNum(iso)} ${fmtMonth(iso)}`;
  const steps: PathStep[] = [
    ...held.slice(-3).map((a): PathStep => ({ key: a.id, label: short(a.start), state: 'done' })),
    next ? { key: next.id, label: short(next.start), state: 'now' } : { key: 'next', label: 'جلسه‌ی بعد', state: 'next' },
  ];

  return (
    <div className="home">
      <div className="p-hero home-hero">
        <Symbol name="mind" />
        {next ? (
          <>
            <p className="hero-kicker">جلسه‌ی بعدی <span className="hero-count">{fmtRelativeDay(next.start)}</span></p>
            <SessionHeadline a={next} />
            {next.status === 'pending_confirmation' && <p className="hero-note"><Icon name="info" size={16} />در انتظار تأیید درمانگر</p>}
            <PathLine label="جلسه‌های شما" steps={steps} />
            <SessionActions a={next} />
          </>
        ) : (
          <>
            <h2 className="hero-date">جلسه‌ی بعدی هنوز رزرو نشده است</h2>
            <PathLine label="جلسه‌های شما" steps={steps} />
            <div className="p-actions"><button className="primary" onClick={() => navigate('/appointments')}>رزرو جلسه</button></div>
          </>
        )}
      </div>

      <div className="home-main">
        {lastMemory && (
          <figure className="p-quote with-symbol">
            <blockquote className="pre">{lastMemory.content}</blockquote>
            <Symbol name="untangle" />
            <figcaption>
              <span>یادداشت درمانگر از جلسه‌ی {fmtDay(lastMemory.sessionStart)}</span>
              <button className="p-more" onClick={() => navigate('/memory')}>حافظه درمان<Icon name="chevron" size={18} /></button>
            </figcaption>
          </figure>
        )}
        {homework && <HomeworkPreview h={homework} />}
        {!lastMemory && (
          <div className="card soft with-symbol">
            <div>
              <h3>حافظه درمان</h3>
              <p className="small muted" style={{ margin: 0 }}>نکته‌هایی که درمانگرتان بعد از جلسه‌ها به اشتراک بگذارد اینجا جمع می‌شود.</p>
            </div>
            <Symbol name="brain" />
          </div>
        )}
        <p className="p-privacy"><Icon name="lock" size={15} />یادداشت‌ها و تمرین‌ها را فقط شما و درمانگرتان می‌بینید</p>
      </div>

      <div className="home-aside">
        {unpaid && <PaymentCard a={unpaid} />}
        {goal && (
          <button className="card goal-card with-symbol" onClick={() => navigate('/memory?tab=goals')}>
            <span><span className="small muted">هدف {horizonLabel[goal.horizon]}</span><b>{goal.title}</b></span>
            <Symbol name="growth" />
          </button>
        )}
        <div className="card rows" role="group" aria-label="دسترسی سریع">
          <RowLink icon="message" tone="purple" title="پیام‌ها" hint={unread > 0 ? `${fa(unread)} پیام تازه` : 'پیام تازه‌ای ندارید'} count={unread} onClick={() => navigate('/messages')} />
          <RowLink icon="plus" tone="blue" title="رزرو جلسه‌ی دیگر" onClick={() => navigate('/appointments')} />
          <RowLink icon="activity" tone="green" title="ثبت حال امروز" onClick={() => navigate('/memory?tab=mood')} />
          <RowLink icon="card" tone="yellow" title="پرداخت‌ها" hint={due === null ? undefined : due > 0 ? `${toman(due)} پرداخت‌نشده` : 'جلسه‌ی پرداخت‌نشده‌ای ندارید'} onClick={() => navigate('/payments')} />
        </div>
      </div>
    </div>
  );
}

function HomeworkPreview({ h }: { h: Homework }) {
  const done = h.kind === 'checklist' ? h.progress.filter(Boolean).length : 0;
  const total = h.checklist.length;
  const daysLeft = h.dueAt ? daysUntil(h.dueAt) : null;
  return (
    <div className="card homework">
      <div className="p-card-head">
        <Symbol name="workbook" size={44} />
        <h3>{h.title}</h3>
        {daysLeft !== null && daysLeft >= 0 && <span className="p-chip wait">{daysLeft === 0 ? 'مهلت: امروز' : `${fa(daysLeft)} روز مانده`}</span>}
      </div>
      {h.instructions && <p className="small muted p-clamp">{h.instructions}</p>}
      {h.attachments?.some((a) => isVoice(a) && !a.purged) && <p className="small muted"><span className="with-icon"><Icon name="mic" size={16} />توضیح صوتی هم دارد</span></p>}
      {h.kind === 'checklist' && total > 0 && (
        <ul className="ticks" aria-label={`${fa(done)} از ${fa(total)} مورد انجام شده`}>
          {h.checklist.map((item, i) => (
            <li key={i} className={h.progress[i] ? 'done' : ''}><span className="p-tick" aria-hidden="true"><Icon name="check" size={14} /></span>{item}</li>
          ))}
        </ul>
      )}
      <button className="secondary" onClick={() => navigate('/memory?tab=homework')}>{h.status === 'assigned' ? 'شروع تمرین' : 'ادامه تمرین'}</button>
    </div>
  );
}

// ---- shared pieces -------------------------------------------------------------------------
function SessionActions({ a }: { a: Appointment }) {
  return (
    <div className="p-actions">
      {canEnterVoice(a)
        ? <button className="primary" onClick={() => navigate(`/voice/${a.id}`)}><Icon name="video" size={18} />ورود به جلسه آنلاین</button>
        : <button className="primary" onClick={() => navigate('/appointments')}>جزئیات جلسه</button>}
      {['pending_confirmation', 'confirmed'].includes(a.status) && <button className="ghost" onClick={() => navigate('/appointments')}>تغییر زمان</button>}
    </div>
  );
}

function PaymentCard({ a }: { a: Appointment }) {
  if (a.paymentStatus !== 'pending') return null;
  return (
    <div className="card sand">
      <div className="p-card-head">
        <h3>پرداخت جلسه<br /><span className="small sand-text" style={{ fontWeight: 400 }}>{fmtDay(a.start)}</span></h3>
        <b className="sand-text">{fmtToman(a.feeRials)}</b>
      </div>
      <p className="small sand-text" style={{ margin: 0 }}>نوبت با پرداخت قطعی می‌شود.</p>
      <button className="p-more" onClick={() => navigate('/payments')}>پرداخت<Icon name="chevron" size={18} /></button>
    </div>
  );
}

/** First letter of the name, skipping honorifics. One letter: two Persian initials side by side read as a broken word. */
function initials(name: string | null) {
  return (name ?? '').replace(/^(دکتر|دکتـر|Dr\.?)\s+/, '').trim()[0] ?? '؟';
}
function Avatar({ name, index, small }: { name: string | null; index: number; small?: boolean }) {
  return <span className={`p-avatar t${index % 3}${small ? ' sm' : ''}`} aria-hidden="true">{initials(name)}</span>;
}

function useTherapists() {
  const [list, setList] = useState<Therapist[] | null>(null);
  useEffect(() => { request<Therapist[]>('GET', '/therapists').then(setList).catch(() => setList([])); }, []);
  return list;
}

/** Therapist directory: part of the booking path (book → choose therapist → profiles → guide → book). */
export function TherapistDirectory() {
  const therapists = useTherapists();
  return (
    <section>
      <h2>درمانگران</h2>
      <div className="card gentle guide">
        <div>
          <h3>راهنمای انتخاب درمانگر</h3>
          <p className="small sand-text" style={{ margin: 0 }}>با چند سؤال کوتاه، درمانگرهایی را که برای شما مناسب‌ترند پیشنهاد می‌کنیم.</p>
        </div>
        <button className="p-more" onClick={() => navigate('/request')}>شروع راهنما<Icon name="chevron" size={18} /></button>
        <Symbol name="talk" />
      </div>
      {therapists === null && <p className="muted" role="status">در حال بارگذاری…</p>}
      {therapists?.length === 0 && <p className="muted">فعلاً درمانگری برای نمایش نیست.</p>}
      <div className="directory">
      {therapists?.map((t, i) => (
        <article key={t.membershipId} className="card">
          <div className="p-therapist-full">
            <Avatar name={t.displayName} index={i} />
            <div>
              <h3 style={{ margin: 0 }}>{t.displayName ?? 'درمانگر'}</h3>
              {t.title && <p className="small muted" style={{ margin: 0 }}>{t.title}</p>}
              <div className="p-tags">{t.supportAreas.map((a) => <span key={a} className="p-tag">{supportAreaLabel[a]}</span>)}</div>
            </div>
          </div>
          {t.bio && <p className="small" style={{ marginTop: 10 }}>{t.bio}</p>}
          <p className="small muted with-icon" style={{ margin: '6px 0 0' }}>
            <Icon name="clock" size={16} />{fa(t.sessionMinutes)} دقیقه · {t.sessionModes.map((m) => modeLabel[m]).join(' / ')} · {fmtToman(t.sessionFeeRials)}
          </p>
          {t.acceptingNewPatients !== false && <button className="secondary block" style={{ marginTop: 12 }} onClick={() => navigate('/request')}>رزرو جلسه</button>}
        </article>
      ))}
      </div>
    </section>
  );
}

/** Contact: the clinic profile the manager wrote (about, services, FAQ, contact, cancellation rule) and the national crisis lines. */
export function ClinicContact() {
  const info = useClinicInfo();
  return (
    <section>
      <h2>کلینیک</h2>
      {info ? <ClinicDetails info={info} /> : <p className="muted" role="status">در حال بارگذاری…</p>}
      <div className="card">
        <h3>شماره‌های اضطراری</h3>
        <p className="small muted" style={{ margin: 0 }}>اگر در خطر هستید یا به آسیب زدن به خود فکر می‌کنید، منتظر نمانید:</p>
        {EMERGENCY_RESOURCES.map((r) => (
          <div key={r.phone} className="p-row"><div><b>{r.label}</b></div><a href={`tel:${r.phone}`}>{r.phone.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]!)}</a></div>
        ))}
      </div>
    </section>
  );
}

/** Gentle 3-step request: what kind of support → how → who & when. With `preset` the therapist is already chosen (their own link). */
export function TherapyRequestWizard({ preset, onBack }: { preset?: Therapist; onBack?: () => void }) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [areas, setAreas] = useState<string[]>([]);
  const [mode, setMode] = useState<'in_person' | 'online' | 'any'>('any');
  const [requestId, setRequestId] = useState('');
  const [matches, setMatches] = useState<Therapist[]>([]);
  const [chosen, setChosen] = useState<Therapist | null>(preset ?? null);
  const [result, setResult] = useState<{ paymentStatus: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const steps = preset ? [1, 3] : [1, 2, 3];
  const toggle = (a: string) => setAreas((cur) => cur.includes(a) ? cur.filter((x) => x !== a) : cur.length < 3 ? [...cur, a] : cur);

  async function submit() {
    setBusy(true); setError('');
    try {
      const r = await request<{ id: string; matches: Therapist[] }>('POST', '/therapy-requests', { supportAreas: areas, preferredMode: mode });
      setRequestId(r.id); setMatches(r.matches); setStep(3);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function pick(s: Slot) {
    if (!chosen) return;
    setBusy(true); setError('');
    try {
      const r = await request<{ paymentStatus: string }>('POST', `/therapy-requests/${requestId}/select`,
        { therapistMembershipId: chosen.membershipId, start: s.start, mode: s.mode }, { idempotent: true });
      setResult(r); setStep(4);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <section>
      {step < 4 && (
        <div className="wizard-steps" role="progressbar" aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={steps.indexOf(step) + 1} aria-label={`قدم ${fa(steps.indexOf(step) + 1)} از ${fa(steps.length)}`}>
          {steps.map((n) => <i key={n} className={n <= step ? 'on' : ''} />)}
        </div>
      )}
      {step === 1 && (
        <>
          <h2>در چه زمینه‌ای دنبال حمایت هستید؟</h2>
          <p className="muted small">حداکثر سه مورد. لازم نیست دقیق باشد؛ درمانگر در جلسه اول با شما صحبت می‌کند.</p>
          <div className="chips wrap">
            {Object.entries(supportAreaLabel).map(([k, v]) => (
              <button key={k} className={'chip' + (areas.includes(k) ? ' on' : '')} aria-pressed={areas.includes(k)} onClick={() => toggle(k)}>{v}</button>
            ))}
          </div>
          <button className="primary" disabled={areas.length === 0 || busy} onClick={() => (preset ? submit() : setStep(2))}>ادامه</button>
          {onBack && <button className="link" onClick={onBack}>بازگشت</button>}
        </>
      )}
      {step === 2 && (
        <>
          <h2>جلسه‌ها را چطور ترجیح می‌دهید؟</h2>
          <div className="list">
            {([['in_person', 'حضوری در کلینیک'], ['online', 'آنلاین (صوتی)'], ['any', 'فرقی نمی‌کند']] as const).map(([k, v]) => (
              <button key={k} className={'list-button' + (mode === k ? ' on' : '')} aria-pressed={mode === k} onClick={() => setMode(k)}>{v}</button>
            ))}
          </div>
          <button className="primary" disabled={busy} onClick={submit}>دیدن درمانگرهای پیشنهادی</button>
          <button className="link" onClick={() => setStep(1)}>بازگشت</button>
        </>
      )}
      {step === 3 && !chosen && (
        <>
          <h2>درمانگرهای پیشنهادی</h2>
          {matches.length === 0 && <p className="muted">فعلاً درمانگر آزادی مطابق انتخاب شما نیست. می‌توانید با کلینیک تماس بگیرید.</p>}
          {matches.map((t) => (
            <div key={t.membershipId} className="card">
              <h3>{t.displayName ?? 'درمانگر'}</h3>
              {t.title && <p className="muted small">{t.title}</p>}
              {t.bio && <p className="small">{t.bio}</p>}
              <p className="small">{t.supportAreas.map((a) => supportAreaLabel[a]).join('، ')}</p>
              <p className="small muted">{t.sessionModes.map((m) => modeLabel[m]).join(' / ')} · {fmtToman(t.sessionFeeRials)}</p>
              <button className="secondary" onClick={() => setChosen(t)}>انتخاب زمان</button>
            </div>
          ))}
        </>
      )}
      {step === 3 && chosen && (
        <>
          <h2>زمان جلسه اول با {chosen.displayName}</h2>
          <SlotPicker waitlist therapistId={chosen.membershipId}
            modes={mode === 'any' ? chosen.sessionModes : [mode]} onPick={pick} busy={busy} />
          {preset ? <button className="link" onClick={onBack}>بازگشت</button> : <button className="link" onClick={() => setChosen(null)}>انتخاب درمانگر دیگر</button>}
        </>
      )}
      {step === 4 && result && (
        <div className="card soft">
          <h2>درخواست شما ثبت شد</h2>
          <p>نوبت پس از تأیید درمانگر قطعی می‌شود{result.paymentStatus === 'pending' ? ' و لازم است هزینه جلسه را پرداخت کنید' : ''}.</p>
          <button className="primary" onClick={() => navigate('/appointments')}>مشاهده نوبت‌ها</button>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** The online room opens 10 minutes before the start (the server enforces the same window). */
export function canEnterVoice(a: { mode: string; status: string; start: string; end: string }) {
  const now = Date.now();
  return a.mode === 'online' && ['confirmed', 'checked_in', 'in_progress'].includes(a.status)
    && now >= new Date(a.start).getTime() - 10 * 60_000 && now <= new Date(a.end).getTime() + 15 * 60_000;
}

export function PatientAppointments() {
  const { items, reload } = useAppointments();
  const [care, setCare] = useState<Care[]>([]);
  const [booking, setBooking] = useState<Care | null>(null);
  const [moving, setMoving] = useState<Appointment | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const payment = new URLSearchParams(location.search).get('payment');
  const [waiting, setWaiting] = useState<{ id: string; status: string; therapistName: string | null }[]>([]);
  const loadWaiting = () => request<typeof waiting>('GET', '/waitlist/mine').then(setWaiting).catch(() => {});
  useEffect(() => { loadWaiting(); }, [booking]);

  useEffect(() => { request<Care[]>('GET', '/care-relationships/mine').then(setCare).catch(() => {}); }, []);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await fn(); await reload(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const pay = (a: Appointment) => act(() => payOnline(a.id));
  const cancel = (a: Appointment) => {
    if (confirm('این نوبت لغو شود؟')) act(() => request('POST', `/appointments/${a.id}/cancel`, {}));
  };
  // Reschedule keeps the history (the old appointment is cancelled as 'rescheduled') and moves a settled payment along.
  const reschedule = async (s: Slot) => {
    if (!moving) return;
    setBusy(true); setError('');
    try {
      await request('POST', `/appointments/${moving.id}/reschedule`, { start: s.start, mode: s.mode }, { idempotent: true });
      setMoving(null); await reload();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409
        ? 'تغییر زمان انجام نشد: یا زمان انتخابی دیگر آزاد نیست، یا تا نوبت کمتر از مهلت مجاز کلینیک مانده است. در این صورت با پذیرش تماس بگیرید.'
        : (e as Error).message);
    } finally { setBusy(false); }
  };
  const book = (s: Slot) => booking && act(async () => {
    await request('POST', '/appointments', { therapistMembershipId: booking.therapistMembershipId, start: s.start, mode: s.mode }, { idempotent: true });
    setBooking(null);
  });

  const upcoming = (items ?? []).filter((a) => ACTIVE.includes(a.status) && new Date(a.end) > new Date());
  const past = (items ?? []).filter((a) => !upcoming.includes(a));
  const activeCare = care.filter((c) => c.status === 'active');

  return (
    <section>
      <div className="row between"><h2>نوبت‌ها</h2><button className="link" onClick={() => navigate('/payments')}>پرداخت‌ها و رسیدها</button></div>
      {payment === 'ok' && <p className="ok">پرداخت با موفقیت انجام شد.</p>}
      {payment === 'pending' && <p className="note" role="status">درگاه هنوز نتیجه‌ی پرداخت را اعلام نکرده است. دوباره پرداخت نکنید؛ تا چند دقیقه‌ی دیگر خودکار بررسی می‌شود.</p>}
      {payment === 'failed' && <p className="error">پرداخت انجام نشد. در صورت کسر وجه، مبلغ توسط درگاه بازگردانده می‌شود.</p>}
      {error && <p className="error" role="alert">{error}</p>}

      {moving ? (
        <div className="card">
          <h3>تغییر زمان نوبت {fmtDateTime(moving.start)}</h3>
          <p className="small muted">زمان تازه را انتخاب کنید. نوبت فعلی فقط وقتی لغو می‌شود که زمان تازه ثبت شود؛ پرداخت انجام‌شده به نوبت تازه منتقل می‌شود.</p>
          <SlotPicker therapistId={moving.therapistMembershipId} modes={['in_person', 'online']} onPick={reschedule} busy={busy} />
          <button className="link" onClick={() => setMoving(null)}>انصراف</button>
        </div>
      ) : booking ? (
        <div className="card">
          <h3>نوبت جدید با {booking.therapistName}</h3>
          <SlotPicker waitlist therapistId={booking.therapistMembershipId} modes={['in_person', 'online']} onPick={book} busy={busy} />
          <button className="link" onClick={() => setBooking(null)}>انصراف</button>
        </div>
      ) : activeCare.map((c) => (
        <button key={c.id} className="secondary block" onClick={() => setBooking(c)}>رزرو نوبت با {c.therapistName}</button>
      ))}
      {care.length === 0 && <button className="secondary block" onClick={() => navigate('/request')}>شروع درمان و انتخاب درمانگر</button>}

      {waiting.map((w) => (
        <div key={w.id} className="card row between">
          <span>{w.status === 'notified' ? <>برای {w.therapistName} نوبتی خالی شد؛ می‌توانید رزرو کنید.</> : <>در لیست انتظار {w.therapistName} هستید.</>}</span>
          <button className="link" disabled={busy} onClick={() => act(async () => { await request('POST', `/waitlist/${w.id}/cancel`); await loadWaiting(); })}>خروج از لیست</button>
        </div>
      ))}

      <h3 className="mt">پیش رو</h3>
      {upcoming.length === 0 && <p className="muted">نوبتی ندارید.</p>}
      {upcoming.map((a) => (
        <div key={a.id} className="card appt">
          <DateBlock iso={a.start} />
          <div className="appt-body">
            <h4>{fmtWeekday(a.start)}، ساعت {fmtTime(a.start)}<span className="visually-hidden"> {fmtDay(a.start)}</span></h4>
            <p className="small muted">{a.therapistName} · {modeLabel[a.mode]}{a.paymentStatus !== 'not_required' && ` · ${paymentLabel[a.paymentStatus]}`}</p>
          </div>
          <span className={'p-chip ' + (a.status === 'pending_confirmation' ? 'wait' : 'ok')}>{apptStatusLabel[a.status]}</span>
          <div className="row">
            {canEnterVoice(a) && <button className="primary" onClick={() => navigate(`/voice/${a.id}`)}>ورود به جلسه‌ی آنلاین</button>}
            {a.paymentStatus === 'pending' && <button className="primary" disabled={busy} onClick={() => pay(a)}>پرداخت {fmtToman(a.feeRials)}</button>}
            {['pending_confirmation', 'confirmed'].includes(a.status) && <>
              <button className="link" disabled={busy} onClick={() => { setBooking(null); setMoving(a); window.scrollTo(0, 0); }}>تغییر زمان</button>
              <button className="link" disabled={busy} onClick={() => cancel(a)}>لغو نوبت</button>
            </>}
          </div>
        </div>
      ))}

      {past.length > 0 && (
        <>
          <h3 className="mt">گذشته</h3>
          <div className="card rows">
            {past.map((a) => (
              <div key={a.id} className="appt past">
                <DateBlock iso={a.start} quiet />
                <div className="appt-body"><h4>{fmtWeekday(a.start)}، ساعت {fmtTime(a.start)}<span className="visually-hidden"> {fmtDay(a.start)}</span></h4><p className="small muted">{a.therapistName}</p></div>
                <span className="small muted">{a.cancelReason === 'rescheduled' ? 'جابه‌جا شد' : apptStatusLabel[a.status]}{a.lateCancellation ? ' (لغو دیرهنگام)' : ''}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
