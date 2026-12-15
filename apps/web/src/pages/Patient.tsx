import { useEffect, useState, type FormEvent } from 'react';
import { download, request } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { navigate, usePath } from '../lib/router';
import { useSession } from '../lib/session';
import { consentText, decide, type ConsentState } from './Consent';
import { PatientAppointments, PatientHome, TherapyRequestWizard } from './PatientCare';
import { PatientMemory, PatientMessages } from './PatientClinical';
import { VoiceRoom } from './VoiceRoom';

const tabs = [
  { path: '/', label: 'خانه', icon: '⌂' },
  { path: '/appointments', label: 'نوبت‌ها', icon: '◷' },
  { path: '/memory', label: 'حافظه درمان', icon: '❋' },
  { path: '/messages', label: 'پیام‌ها', icon: '✉' },
  { path: '/profile', label: 'پروفایل', icon: '☺' },
];

export function PatientShell() {
  const path = usePath();
  return (
    <div className="shell">
      <main className="content">
        {path === '/profile' ? <Profile />
          : path === '/' ? <PatientHome />
          : path === '/request' ? <TherapyRequestWizard />
          : path === '/appointments' ? <PatientAppointments />
          : path === '/memory' ? <PatientMemory />
          : path === '/messages' ? <PatientMessages />
          : path.startsWith('/voice/') ? <VoiceRoom key={path} appointmentId={path.slice(7)} onExit={() => navigate('/appointments')} />
          : <Soon title={tabs.find((t) => t.path === path)?.label ?? ''} />}
      </main>
      <nav className="bottom-nav" aria-label="منوی اصلی">
        {tabs.map((t) => (
          <button key={t.path} className={path === t.path ? 'active' : ''} onClick={() => navigate(t.path)} aria-current={path === t.path ? 'page' : undefined}>
            <span aria-hidden>{t.icon}</span>{t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}

function Soon({ title }: { title: string }) {
  return (
    <section>
      <h2>{title}</h2>
      <div className="card soft"><p className="muted">این بخش در فازهای بعدی ساخته می‌شود.</p></div>
    </section>
  );
}

function Profile() {
  const { me, logout } = useSession();
  const [form, setForm] = useState({ firstName: '', lastName: '' });
  const [saved, setSaved] = useState(false);
  const [consents, setConsents] = useState<ConsentState[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    request<{ firstName: string | null; lastName: string | null }>('GET', '/patient/profile')
      .then((p) => setForm({ firstName: p.firstName ?? '', lastName: p.lastName ?? '' })).catch(() => {});
    request<ConsentState[]>('GET', '/consents/me').then(setConsents).catch(() => {});
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault(); setError(''); setSaved(false);
    try {
      await request('PUT', '/patient/profile', {
        firstName: form.firstName.trim() || null, lastName: form.lastName.trim() || null, birthYear: null,
      });
      setSaved(true);
    } catch (err) { setError((err as Error).message); }
  }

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
      <form className="card" onSubmit={save}>
        <label htmlFor="fn">نام</label>
        <input id="fn" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} maxLength={80} />
        <label htmlFor="ln">نام خانوادگی</label>
        <input id="ln" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} maxLength={80} />
        <button className="primary">ذخیره</button>
        {saved && <p className="ok">ذخیره شد.</p>}
      </form>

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
      <MyData />
      <p className="muted small">وارد شده با {me?.user.phone.replace('+98', '0')}</p>
      <button className="secondary" onClick={logout}>خروج از حساب</button>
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
