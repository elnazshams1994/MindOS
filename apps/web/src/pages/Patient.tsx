import { useEffect, useState, type FormEvent } from 'react';
import { request } from '../lib/api';
import { navigate, usePath } from '../lib/router';
import { useSession } from '../lib/session';
import { consentText, decide, type ConsentState } from './Consent';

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
        {path === '/profile' ? <Profile /> : path === '/' ? <Home /> : <Soon title={tabs.find((t) => t.path === path)?.label ?? ''} />}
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

function Home() {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    request<{ firstName: string | null }>('GET', '/patient/profile').then((p) => setName(p.firstName)).catch(() => {});
  }, []);
  return (
    <section>
      <h2>{name ? `${name} عزیز، خوش آمدید` : 'خوش آمدید'}</h2>
      <div className="card soft">
        <p>شما هنوز نوبتی ندارید.</p>
        <p className="muted small">رزرو نوبت و انتخاب درمانگر در نسخه بعدی فعال می‌شود.</p>
      </div>
      <div className="card soft">
        <p className="small">اگر در شرایط اضطراری هستید، همین حالا با <strong>اورژانس اجتماعی ۱۲۳</strong> یا <strong>اورژانس ۱۱۵</strong> تماس بگیرید.</p>
      </div>
    </section>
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
      <p className="muted small">وارد شده با {me?.user.phone.replace('+98', '0')}</p>
      <button className="secondary" onClick={logout}>خروج از حساب</button>
    </section>
  );
}
