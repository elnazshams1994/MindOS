import { PatientPayments } from './PatientPayments';
import { useEffect, useState } from 'react';
import { PushSettings } from '../components/PushSettings';
import { Icon, type IconName } from '../components/Icon';
import { download, request } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { navigate, usePath } from '../lib/router';
import { useSession } from '../lib/session';
import { consentText, decide, type ConsentState } from './Consent';
import {
  ClinicContact, PatientAppointments, PatientHome, TherapistDirectory, TherapyRequestWizard, usePatientOverview, type PatientStage,
} from './PatientCare';
import { PatientMemory, PatientMessages } from './PatientClinical';
import { ProfileForm } from './PatientProfile';
import { Gad7FormPage, IntakeFormPage } from './PreSessionForms';
import { LinkedTherapistPage, linkCodeOf } from './TherapistLink';
import { VoiceRoom } from './VoiceRoom';

interface Tab { path: string; label: string; icon: IconName }

// The system picks the dashboard and its navigation from the patient's situation; the patient never chooses (panel brief).
const startTabs: Tab[] = [
  { path: '/', label: 'خانه', icon: 'home' },
  { path: '/therapists', label: 'درمانگرها', icon: 'users' },
  { path: '/appointments', label: 'رزرو', icon: 'calendar' },
  { path: '/contact', label: 'تماس', icon: 'phone' },
  { path: '/profile', label: 'پروفایل', icon: 'user' },
];
const activeTabs: Tab[] = [
  { path: '/', label: 'خانه', icon: 'home' },
  { path: '/appointments', label: 'جلسات', icon: 'calendar' },
  { path: '/memory', label: 'حافظه درمان', icon: 'book' },
  { path: '/messages', label: 'پیام‌ها', icon: 'message' },
  { path: '/profile', label: 'پروفایل', icon: 'user' },
];
/** Pages that use the full width on a desktop screen; the rest keep a comfortable reading column. */
const wide = ['/', '/therapists', '/contact'];
const tabsFor = (stage: PatientStage) => (stage === 'active' ? activeTabs : startTabs);

export function PatientShell() {
  const path = usePath();
  const overview = usePatientOverview(path);
  const tabs = overview ? tabsFor(overview.stage) : [];
  return (
    <div className="shell patient">
      <nav className="bottom-nav" aria-label="منوی اصلی">
        <div className="nav-brand"><span className="p-mark" aria-hidden="true"><Icon name="leaf" size={22} /></span><b>MindOS</b></div>
        {tabs.map((t) => (
          <button key={t.path} className={path === t.path ? 'active' : ''} onClick={() => navigate(t.path)} aria-current={path === t.path ? 'page' : undefined}>
            <span className="pill"><Icon name={t.icon} /></span>{t.label}
          </button>
        ))}
        {/* The bottom bar on a phone has room for five; there, payments open from the home and sessions pages. */}
        <button className={'nav-wide' + (path === '/payments' ? ' active' : '')} onClick={() => navigate('/payments')} aria-current={path === '/payments' ? 'page' : undefined}>
          <span className="pill"><Icon name="card" /></span>پرداخت‌ها
        </button>
        <p className="nav-help">در شرایط اضطراری<br /><a href="tel:123">۱۲۳</a> اورژانس اجتماعی · <a href="tel:115">۱۱۵</a> اورژانس</p>
      </nav>
      <main className={'content' + (wide.includes(path) ? ' wide-page' : '')}>
        {path === '/profile' ? <Profile />
          : path === '/' ? <PatientHome overview={overview} />
          : path === '/request' ? <TherapyRequestWizard />
          : path === '/appointments' ? <PatientAppointments />
          : path === '/payments' ? <PatientPayments />
          : path === '/therapists' ? <TherapistDirectory />
          : path === '/contact' ? <ClinicContact />
          : path === '/forms/intake' ? <IntakeFormPage />
          : path === '/forms/gad7' ? <Gad7FormPage />
          : path === '/memory' ? <PatientMemory />
          : path === '/messages' ? <PatientMessages />
          : linkCodeOf(path) ? <LinkedTherapistPage key={path} code={linkCodeOf(path)!} />
          : path.startsWith('/voice/') ? <VoiceRoom key={path} appointmentId={path.slice(7)} onExit={() => navigate('/appointments')} />
          : <NotFound />}
      </main>
    </div>
  );
}

function NotFound() {
  return (
    <section>
      <h2>این صفحه پیدا نشد</h2>
      <button className="primary" onClick={() => navigate('/')}>بازگشت به خانه</button>
    </section>
  );
}

function Profile() {
  const { me, logout, setChoosing } = useSession();
  const [consents, setConsents] = useState<ConsentState[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    request<ConsentState[]>('GET', '/consents/me').then(setConsents).catch(() => {});
  }, []);

  async function toggle(c: ConsentState) {
    setError('');
    try {
      await decide(c, !c.granted);
      setConsents(await request<ConsentState[]>('GET', '/consents/me'));
    } catch (err) { setError((err as Error).message); }
  }

  return (
    <section>
      <h2>پروفایل</h2>
      <div className="card"><ProfileForm submitLabel="ذخیره" /></div>

      <h3>رضایت‌ها</h3>
      <p className="muted small">هر مورد جداگانه است و هر زمان می‌توانید آن را تغییر دهید.</p>
      <div className="card">
        {consents.filter((c) => !c.required).map((c) => (
          <label key={c.consentType} className="consent">
            <input type="checkbox" checked={c.granted} onChange={() => toggle(c)} />
            <span><strong>{consentText[c.consentType]?.title}</strong><br /><span className="small muted">{consentText[c.consentType]?.body}</span></span>
          </label>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <PushSettings />
      <MyData />
      <p className="muted small">وارد شده با {me?.user.phone.replace('+98', '0')}</p>
      <div className="row">
        <button className="secondary" onClick={() => setChoosing(true)}>تعویض نقش یا کلینیک</button>
        <button className="secondary" onClick={logout}>خروج از حساب</button>
      </div>
    </section>
  );
}

interface DataRequest { id: string; kind: string; status: string; outcome: string | null; createdAt: string }

/** Data-subject rights: a copy of everything the patient can see, and a request to close the account. */
function MyData() {
  const [list, setList] = useState<DataRequest[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => request<DataRequest[]>('GET', '/me/data-requests').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);
  const pending = list.find((d) => d.kind === 'deletion' && d.status === 'pending');
  const lastDeletion = list.find((d) => d.kind === 'deletion' && d.status !== 'pending');
  async function exportData() {
    setError(''); setBusy(true);
    try { await download('/me/data-export', 'mindos-my-data.json'); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function requestDeletion() {
    if (!confirm('درخواست بستن حساب و حذف اطلاعات شما برای مدیر کلینیک ارسال شود؟ پس از تأیید، دیگر به این کلینیک دسترسی نخواهید داشت.')) return;
    setError('');
    try { await request('POST', '/me/deletion-request'); await load(); } catch (e) { setError((e as Error).message); }
  }
  return (
    <>
      <h3>داده‌های من</h3>
      <div className="card">
        <p className="small">یک نسخه از همه‌ی اطلاعاتی که در MindOS می‌بینید (نوبت‌ها، پیام‌ها، تمرین‌ها، ثبت حال، رضایت‌ها) را دریافت کنید. فایل فقط روی دستگاه شما ذخیره می‌شود.</p>
        <button className="secondary" disabled={busy} onClick={exportData}>{busy ? 'در حال آماده‌سازی…' : 'دریافت داده‌های من'}</button>
        <hr />
        <p className="small">می‌توانید درخواست بستن حساب و حذف اطلاعات خود را بدهید. مدیر کلینیک درخواست را بررسی می‌کند. سوابق بالینی ممکن است طبق الزامات قانونی برای مدت مشخصی نزد کلینیک بماند.</p>
        {pending
          ? <p className="note small">درخواست حذف شما در {fmtDateTime(pending.createdAt)} ثبت شد و در انتظار بررسی است.</p>
          : <button className="link danger" onClick={requestDeletion}>درخواست حذف حساب</button>}
        {lastDeletion?.status === 'rejected' && <p className="small muted">درخواست قبلی شما پذیرفته نشد. برای توضیح با کلینیک تماس بگیرید.</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </>
  );
}
