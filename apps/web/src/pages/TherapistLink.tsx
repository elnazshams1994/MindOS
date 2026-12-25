import { useEffect, useState, type ReactNode } from 'react';
import { AuthCard } from '../components/AuthCard';
import { Icon } from '../components/Icon';
import { WaitlistForm } from '../components/WaitlistForm';
import { ApiError, request, toPersianDigits } from '../lib/api';
import { fmtToman, modeLabel, preferenceText, supportAreaLabel, type Preferences, type Therapist } from '../lib/format';
import { navigate } from '../lib/router';
import { useSession } from '../lib/session';
import { Login } from './Login';
import { TherapyRequestWizard } from './PatientCare';

export interface LinkedTherapist extends Therapist { clinicSlug: string; clinicName: string; allowPatientSelfRegistration: boolean }

/** The code in /t/<code>, the address a therapist shares. */
export const linkCodeOf = (path: string) => path.match(/^\/t\/([a-z0-9]{10})\/?$/)?.[1] ?? null;
export const linkUrl = (code: string) => `${location.origin}/t/${code}`;

function useLinkedTherapist(code: string) {
  const [info, setInfo] = useState<LinkedTherapist | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    setInfo(undefined); setError('');
    request<LinkedTherapist>('GET', `/therapist-links/${code}`).then(setInfo)
      .catch((e) => (e instanceof ApiError && e.status === 404 ? setInfo(null) : setError((e as Error).message)));
  }, [code]);
  return { info, error };
}

function About({ t }: { t: LinkedTherapist }) {
  return (
    <>
      {t.bio && <p className="link-bio">{t.bio}</p>}
      {t.supportAreas.length > 0 && <p className="small">{t.supportAreas.map((a) => supportAreaLabel[a]).join('، ')}</p>}
      <p className="small muted">جلسه‌ی {t.sessionModes.map((m) => modeLabel[m]).join(' یا ')} · {toPersianDigits(t.sessionMinutes)} دقیقه · {fmtToman(t.sessionFeeRials)}</p>
    </>
  );
}

/**
 * Entry through a therapist's link. A visitor first sees the therapist, then signs in and joins that clinic; the address
 * stays the same through the consents and the profile, so they arrive at this therapist's page and not at the home page.
 */
export function TherapistLinkEntry({ code, children }: { code: string; children: ReactNode }) {
  const { me, reload, choosing } = useSession();
  const { info, error: loadError } = useLinkedTherapist(code);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState('');
  const active = me?.memberships.find((m) => m.id === me.activeMembership?.id);
  const inside = !!info && active?.role === 'patient' && active.clinicSlug === info.clinicSlug;
  const staff = !!me && ((!!active && active.role !== 'patient') || !!me.platformRole);
  const slug = info?.clinicSlug;
  const joining = started && !!me && !inside && !staff;

  useEffect(() => {
    if (!joining || !slug) return;
    request('POST', `/clinics/${encodeURIComponent(slug)}/patient-registrations`).then(reload)
      .catch((e) => { setError((e as Error).message); setStarted(false); });
  }, [joining, slug, reload]);

  if (choosing || inside) return <>{children}</>;
  if (loadError) return <AuthCard title="صفحه باز نشد"><p className="error" role="alert">{loadError}</p></AuthCard>;
  if (info === undefined) return <main className="center-page" aria-busy="true"><p className="muted">در حال بارگذاری…</p></main>;
  if (info === null) {
    return (
      <AuthCard title="این لینک فعال نیست" lead="شاید نشانی کامل نیست یا کلینیک این صفحه را بسته است. از درمانگر یا کلینیک لینک تازه بگیرید.">
        <button className="secondary" onClick={() => navigate('/')}>رفتن به MindOS</button>
      </AuthCard>
    );
  }
  if (started && !me) return <Login note={`برای درخواست نوبت از ${info.displayName ?? 'درمانگر'}، با شماره موبایل خود وارد شوید.`} />;
  return (
    <AuthCard title={info.displayName ?? 'درمانگر'} lead={[info.title, info.clinicName].filter(Boolean).join(' · ')}
      footer={!staff && <p className="p-privacy"><Icon name="lock" size={15} />درخواست شما فقط به همین کلینیک می‌رسد.</p>}>
      <About t={info} />
      {staff ? (
        <>
          <p className="note">مراجعان این صفحه را می‌بینند. شما با حساب کارکنان وارد شده‌اید، پس دکمه‌ی درخواست نوبت نشان داده نمی‌شود.</p>
          <button className="secondary" onClick={() => navigate('/')}>بازگشت به پنل</button>
        </>
      ) : !info.allowPatientSelfRegistration ? (
        <p className="note">ثبت‌نام آنلاین این کلینیک بسته است. برای نوبت با پذیرش کلینیک تماس بگیرید.</p>
      ) : (
        <>
          {!info.acceptingNewPatients && <p className="note">ظرفیت این درمانگر فعلاً پر است. می‌توانید در لیست انتظار بمانید.</p>}
          <button className="primary" disabled={joining} onClick={() => { setError(''); setStarted(true); }}>
            {joining ? 'در حال ورود به کلینیک…' : info.acceptingNewPatients ? 'درخواست نوبت' : 'عضویت در لیست انتظار'}
          </button>
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </AuthCard>
  );
}

interface Waiting extends Preferences { id: string; status: string; therapistMembershipId: string }

/** The same address inside the patient panel: book a free time with this therapist, or wait for one. */
export function LinkedTherapistPage({ code }: { code: string }) {
  const { info, error: loadError } = useLinkedTherapist(code);
  const [care, setCare] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [ready, setReady] = useState(false);
  const [booking, setBooking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const id = info?.membershipId;

  async function load() {
    const [cares, list] = await Promise.all([
      request<{ therapistMembershipId: string; status: string }[]>('GET', '/care-relationships/mine'),
      request<Waiting[]>('GET', '/waitlist/mine'),
    ]);
    setCare(cares.find((c) => c.therapistMembershipId === id && ['requested', 'pending', 'active', 'paused'].includes(c.status))?.status ?? null);
    setWaiting(list.find((w) => w.therapistMembershipId === id) ?? null);
    setReady(true);
  }
  useEffect(() => { if (id) load().catch((e) => setError(e.message)); }, [id]);

  async function leave() {
    setError('');
    try { await request('POST', `/waitlist/${waiting!.id}/cancel`); await load(); } catch (e) { setError((e as Error).message); }
  }

  if (loadError || info === null) return <section><h2>این لینک فعال نیست</h2><button className="secondary" onClick={() => navigate('/therapists')}>دیدن درمانگرهای کلینیک</button></section>;
  if (!info || (!ready && !error)) return <p className="muted" role="status">در حال بارگذاری…</p>;
  if (booking) return <TherapyRequestWizard preset={info} onBack={() => setBooking(false)} />;
  return (
    <section>
      <h2>{info.displayName}</h2>
      {info.title && <p className="muted">{info.title}</p>}
      <div className="card"><About t={info} /></div>
      {care ? (
        <div className="card">
          <p>{care === 'active' ? 'شما با این درمانگر همراه هستید و می‌توانید نوبت بعدی را رزرو کنید.' : care === 'paused' ? 'همراهی شما با این درمانگر فعلاً متوقف است.' : 'درخواست شما ثبت شده و منتظر پذیرش درمانگر است.'}</p>
          <button className="primary" onClick={() => navigate('/appointments')}>نوبت‌ها</button>
        </div>
      ) : info.acceptingNewPatients && <button className="primary block" onClick={() => setBooking(true)}>انتخاب زمان جلسه‌ی اول</button>}
      {care !== 'paused' && (care === null || care === 'active') && (
        <div className="card">
          <h3>لیست انتظار</h3>
          {waiting && !editing ? (
            <>
              <p role="status">در لیست انتظار هستید. اگر نوبتی خالی شود خبر می‌دهیم.</p>
              <p className="small muted">زمان‌های مناسب شما: {preferenceText(waiting)}</p>
              <div className="row">
                <button className="link" onClick={() => setEditing(true)}>تغییر زمان‌ها</button>
                <button className="link" onClick={leave}>خروج از لیست</button>
              </div>
            </>
          ) : (
            <>
              {!waiting && <p>{info.acceptingNewPatients ? 'اگر زمان خالیِ مناسبی نیست، در لیست انتظار بمانید.' : 'ظرفیت این درمانگر فعلاً پر است.'} با خالی شدن نوبت خبرتان می‌کنیم.</p>}
              <WaitlistForm therapistId={info.membershipId} modes={info.sessionModes} onJoined={() => { setEditing(false); load().catch((e) => setError(e.message)); }} />
            </>
          )}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** Copy (or, on a phone, share) a therapist's link. */
export function LinkActions({ code, name }: { code: string; name?: string | null }) {
  const [msg, setMsg] = useState('');
  const url = linkUrl(code);
  async function copy() {
    try { await navigator.clipboard.writeText(url); setMsg('لینک کپی شد.'); }
    catch { setMsg('کپی نشد؛ لینک را از کادر بالا انتخاب و کپی کنید.'); }
  }
  return (
    <div className="link-box">
      <input readOnly dir="ltr" value={url} aria-label="لینک اختصاصی درمانگر" onFocus={(e) => e.target.select()} />
      <div className="row">
        <button type="button" className="secondary" onClick={copy}>کپی لینک</button>
        {'share' in navigator && <button type="button" className="link" onClick={() => navigator.share({ title: name ?? 'MindOS', url }).catch(() => {})}>فرستادن</button>}
        <a href={`/t/${code}`} target="_blank" rel="noreferrer">دیدن صفحه</a>
      </div>
      {msg && <p className="ok" role="status">{msg}</p>}
    </div>
  );
}

/** Therapist's profile page: their own link. */
export function MyLink() {
  const [me, setMe] = useState<Therapist | null>(null);
  useEffect(() => { request<Therapist>('GET', '/therapist/profile').then(setMe).catch(() => {}); }, []);
  if (!me?.linkCode) return null;
  return (
    <section className="card span2">
      <h3>لینک اختصاصی شما</h3>
      <p className="muted small">این لینک را در اینستاگرام یا پیام‌رسان بگذارید. مراجع از همان صفحه نوبت می‌گیرد یا وارد لیست انتظار شما می‌شود.</p>
      {me.isVisible ? <LinkActions code={me.linkCode} name={me.displayName} />
        : <p className="note">لینک هنوز فعال نیست. وقتی مدیر کلینیک نمایش شما به مراجعان را روشن کند، همین‌جا آماده می‌شود.</p>}
    </section>
  );
}
