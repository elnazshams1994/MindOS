import { useCallback, useEffect, useState } from 'react';
import { SlotPicker } from '../components/SlotPicker';
import { ApiError, request } from '../lib/api';
import {
  apptStatusLabel, fmtDateTime, fmtToman, modeLabel, paymentLabel, supportAreaLabel, type Appointment, type Slot, type Therapist,
} from '../lib/format';
import { navigate } from '../lib/router';

interface Care { id: string; status: string; therapistMembershipId: string; therapistName: string | null }

const ACTIVE = ['pending_confirmation', 'confirmed', 'checked_in', 'in_progress'];

export function useAppointments() {
  const [items, setItems] = useState<Appointment[] | null>(null);
  const reload = useCallback(() => request<Appointment[]>('GET', '/appointments/mine').then(setItems).catch(() => setItems([])), []);
  useEffect(() => { reload(); }, [reload]);
  return { items, reload };
}

export function PatientHome() {
  const { items } = useAppointments();
  const [care, setCare] = useState<Care[] | null>(null);
  useEffect(() => { request<Care[]>('GET', '/care-relationships/mine').then(setCare).catch(() => setCare([])); }, []);
  const next = items?.find((a) => ACTIVE.includes(a.status) && new Date(a.end) > new Date());

  return (
    <section>
      <h2>خوش آمدید</h2>
      {next ? (
        <div className="card soft">
          <p className="muted small">نوبت بعدی شما</p>
          <p><strong>{fmtDateTime(next.start)}</strong></p>
          <p>{next.therapistName} · {modeLabel[next.mode]} · <span className="badge">{apptStatusLabel[next.status]}</span></p>
          {next.paymentStatus === 'pending' && <button className="primary" onClick={() => navigate('/appointments')}>پرداخت و قطعی‌کردن نوبت</button>}
        </div>
      ) : care && care.length === 0 ? (
        <div className="card soft">
          <p>آماده‌اید مسیر درمان را شروع کنید؟</p>
          <p className="muted small">با چند سؤال کوتاه، درمانگرهای مناسب را به شما پیشنهاد می‌کنیم.</p>
          <button className="primary" onClick={() => navigate('/request')}>شروع</button>
        </div>
      ) : (
        <div className="card soft">
          <p>نوبت فعالی ندارید.</p>
          <button className="secondary" onClick={() => navigate('/appointments')}>رزرو نوبت</button>
        </div>
      )}
      <div className="card soft">
        <p className="small">اگر در شرایط اضطراری هستید، همین حالا با <strong>اورژانس اجتماعی ۱۲۳</strong> یا <strong>اورژانس ۱۱۵</strong> تماس بگیرید.</p>
      </div>
    </section>
  );
}

/** Gentle 3-step request: what kind of support → how → who & when. */
export function TherapyRequestWizard() {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [areas, setAreas] = useState<string[]>([]);
  const [mode, setMode] = useState<'in_person' | 'online' | 'any'>('any');
  const [requestId, setRequestId] = useState('');
  const [matches, setMatches] = useState<Therapist[]>([]);
  const [chosen, setChosen] = useState<Therapist | null>(null);
  const [result, setResult] = useState<{ paymentStatus: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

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
      {step === 1 && (
        <>
          <h2>در چه زمینه‌ای دنبال حمایت هستید؟</h2>
          <p className="muted small">حداکثر سه مورد. لازم نیست دقیق باشد؛ درمانگر در جلسه اول با شما صحبت می‌کند.</p>
          <div className="chips wrap">
            {Object.entries(supportAreaLabel).map(([k, v]) => (
              <button key={k} className={'chip' + (areas.includes(k) ? ' on' : '')} aria-pressed={areas.includes(k)} onClick={() => toggle(k)}>{v}</button>
            ))}
          </div>
          <button className="primary" disabled={areas.length === 0} onClick={() => setStep(2)}>ادامه</button>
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
          <SlotPicker therapistId={chosen.membershipId}
            modes={mode === 'any' ? chosen.sessionModes : [mode]} onPick={pick} busy={busy} />
          <button className="link" onClick={() => setChosen(null)}>انتخاب درمانگر دیگر</button>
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

  useEffect(() => { request<Care[]>('GET', '/care-relationships/mine').then(setCare).catch(() => {}); }, []);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await fn(); await reload(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const pay = (a: Appointment) => act(async () => {
    const r = await request<{ redirectUrl: string }>('POST', `/appointments/${a.id}/payments`, undefined, { idempotent: true });
    location.assign(r.redirectUrl);
  });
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
      <h2>نوبت‌ها</h2>
      {payment === 'ok' && <p className="ok">پرداخت با موفقیت انجام شد.</p>}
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
          <SlotPicker therapistId={booking.therapistMembershipId} modes={['in_person', 'online']} onPick={book} busy={busy} />
          <button className="link" onClick={() => setBooking(null)}>انصراف</button>
        </div>
      ) : activeCare.map((c) => (
        <button key={c.id} className="secondary block" onClick={() => setBooking(c)}>رزرو نوبت با {c.therapistName}</button>
      ))}
      {care.length === 0 && <button className="secondary block" onClick={() => navigate('/request')}>شروع درمان و انتخاب درمانگر</button>}

      <h3 className="mt">پیش رو</h3>
      {upcoming.length === 0 && <p className="muted">نوبتی ندارید.</p>}
      {upcoming.map((a) => (
        <div key={a.id} className="card">
          <p><strong>{fmtDateTime(a.start)}</strong></p>
          <p className="small">{a.therapistName} · {modeLabel[a.mode]} · <span className="badge">{apptStatusLabel[a.status]}</span>
            {a.paymentStatus !== 'not_required' && <> · {paymentLabel[a.paymentStatus]}</>}</p>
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

      {past.length > 0 && <h3 className="mt">گذشته</h3>}
      {past.map((a) => (
        <div key={a.id} className="card muted-card">
          <p className="small">{fmtDateTime(a.start)} · {a.therapistName} · {apptStatusLabel[a.status]}{a.lateCancellation ? ' (لغو دیرهنگام)' : ''}</p>
        </div>
      ))}
    </section>
  );
}
