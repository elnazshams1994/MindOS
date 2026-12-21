import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../components/Icon';
import { request } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { navigate } from '../lib/router';
import { EmergencyNotice } from './PatientClinical';

// =============================================================================================
// Clinic profile (L1): contact, about, services, FAQ, cancellation rule.
// =============================================================================================
export interface ClinicInfo {
  name: string; phone: string | null; address: string | null; mapUrl: string | null; hours: string | null; about: string | null;
  services: string[]; faq: { q: string; a: string }[]; cancellationNote: string | null; cancellationWindowHours: number;
}

export function useClinicInfo() {
  const [info, setInfo] = useState<ClinicInfo | null>(null);
  useEffect(() => { request<ClinicInfo>('GET', '/clinic/info').then(setInfo).catch(() => {}); }, []);
  return info;
}

const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);
const faDigits = (s: string) => s.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]!);

/** "Free up to 24 hours before" from the window the API actually enforces, plus the clinic's own note. */
export function cancellationText(info: ClinicInfo | null) {
  if (!info) return 'تا پیش از مهلتی که کلینیک تعیین کرده، می‌توانید زمان جلسه را تغییر دهید یا آن را لغو کنید.';
  const h = info.cancellationWindowHours;
  const rule = h === 0 ? 'تا پیش از شروع جلسه می‌توانید آن را لغو کنید یا زمانش را تغییر دهید.'
    : `تا ${fa(h)} ساعت پیش از جلسه می‌توانید آن را لغو کنید یا زمانش را تغییر دهید. پس از آن، لغو «دیرهنگام» ثبت می‌شود.`;
  return info.cancellationNote ? `${rule} ${info.cancellationNote}` : rule;
}

export function ClinicDetails({ info }: { info: ClinicInfo }) {
  const hasContact = info.phone || info.address || info.hours;
  return (
    <>
      <div className="card">
        <div className="p-card-head"><span className="p-ic"><Icon name="building" /></span><h3>{info.name}</h3></div>
        {info.about ? <p className="small pre" style={{ margin: 0 }}>{info.about}</p>
          : <p className="small muted" style={{ margin: 0 }}>کلینیک هنوز معرفی‌نامه‌ای ننوشته است.</p>}
        {info.services.length > 0 && <div className="p-tags" style={{ marginTop: 10 }}>{info.services.map((s) => <span key={s} className="p-tag">{s}</span>)}</div>}
      </div>
      {hasContact && (
        <div className="card">
          <div className="p-card-head"><span className="p-ic"><Icon name="phone" /></span><h3>راه‌های ارتباط</h3></div>
          {info.phone && <div className="p-row"><Icon name="phone" size={18} /><div><b>تلفن کلینیک</b></div><a dir="ltr" href={`tel:${info.phone.replace(/[\s-]/g, '')}`}>{faDigits(info.phone)}</a></div>}
          {info.hours && <div className="p-row"><Icon name="clock" size={18} /><div><b>ساعات پاسخ‌گویی</b><span className="small muted">{info.hours}</span></div></div>}
          {info.address && (
            <div className="p-row"><Icon name="pin" size={18} /><div><b>نشانی</b><span className="small muted">{info.address}</span></div>
              {info.mapUrl && <a href={info.mapUrl} target="_blank" rel="noopener noreferrer">نقشه</a>}
            </div>
          )}
        </div>
      )}
      <div className="card sand">
        <div className="p-card-head"><span className="p-ic"><Icon name="info" /></span><h3>لغو و تغییر زمان</h3></div>
        <p className="small sand-text" style={{ margin: 0 }}>{cancellationText(info)}</p>
      </div>
      {info.faq.length > 0 && (
        <div className="card">
          <div className="p-card-head"><span className="p-ic"><Icon name="help" /></span><h3>سؤالات متداول</h3></div>
          {info.faq.map((f, i) => (
            <details key={i} className="p-faq"><summary>{f.q}</summary><p className="small pre">{f.a}</p></details>
          ))}
        </div>
      )}
    </>
  );
}

/** Manager: edit the clinic profile patients see. */
export function ClinicInfoEditor() {
  const [f, setF] = useState<ClinicInfo | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { request<ClinicInfo>('GET', '/clinic/info').then(setF).catch((e) => setError(e.message)); }, []);
  if (!f) return error ? <p className="error" role="alert">{error}</p> : null;
  const text = (k: 'phone' | 'address' | 'mapUrl' | 'hours' | 'about' | 'cancellationNote') =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  async function save(e: FormEvent) {
    e.preventDefault(); setMsg(''); setError('');
    const n = (v: string | null) => (v && v.trim() ? v.trim() : null);
    try {
      await request('PUT', '/clinic/info', {
        phone: n(f!.phone), address: n(f!.address), mapUrl: n(f!.mapUrl), hours: n(f!.hours), about: n(f!.about),
        services: f!.services.map((s) => s.trim()).filter(Boolean), faq: f!.faq.filter((x) => x.q.trim() && x.a.trim()),
        cancellationNote: n(f!.cancellationNote),
      });
      setMsg('معرفی کلینیک ذخیره شد.');
    } catch (err) { setError((err as Error).message); }
  }
  return (
    <form className="card span2 clinic-info-form" onSubmit={save}>
      <h3>معرفی کلینیک برای مراجعان</h3>
      <p className="small muted">این اطلاعات در بخش «تماس» و داشبورد مراجعان نمایش داده می‌شود.</p>
      <div className="grid">
        <div><label htmlFor="ci-phone">تلفن</label><input id="ci-phone" inputMode="tel" dir="ltr" value={f.phone ?? ''} onChange={text('phone')} maxLength={20} /></div>
        <div><label htmlFor="ci-hours">ساعات پاسخ‌گویی</label><input id="ci-hours" value={f.hours ?? ''} onChange={text('hours')} maxLength={200} /></div>
        <div className="span2"><label htmlFor="ci-address">نشانی</label><input id="ci-address" value={f.address ?? ''} onChange={text('address')} maxLength={300} /></div>
        <div className="span2"><label htmlFor="ci-map">پیوند نقشه (https)</label><input id="ci-map" dir="ltr" value={f.mapUrl ?? ''} onChange={text('mapUrl')} maxLength={500} /></div>
      </div>
      <label htmlFor="ci-about">معرفی کلینیک</label>
      <textarea id="ci-about" rows={4} value={f.about ?? ''} onChange={text('about')} maxLength={2000} />
      <label htmlFor="ci-services">خدمات (هر خدمت در یک خط)</label>
      <textarea id="ci-services" rows={3} value={f.services.join('\n')} onChange={(e) => setF({ ...f, services: e.target.value.split('\n') })} />
      <label htmlFor="ci-cancel">توضیح قوانین لغو (اختیاری)</label>
      <textarea id="ci-cancel" rows={2} value={f.cancellationNote ?? ''} onChange={text('cancellationNote')} maxLength={600} />
      <p className="small muted">مهلت لغو رایگان ({fa(f.cancellationWindowHours)} ساعت) از «تنظیمات نوبت‌دهی» خوانده می‌شود.</p>
      <h4>سؤالات متداول</h4>
      {f.faq.map((x, i) => (
        <div key={i} className="card soft">
          <label htmlFor={`faq-q-${i}`}>سؤال</label>
          <input id={`faq-q-${i}`} value={x.q} maxLength={200} onChange={(e) => setF({ ...f, faq: f.faq.map((y, j) => (j === i ? { ...y, q: e.target.value } : y)) })} />
          <label htmlFor={`faq-a-${i}`}>پاسخ</label>
          <textarea id={`faq-a-${i}`} rows={2} value={x.a} maxLength={1000} onChange={(e) => setF({ ...f, faq: f.faq.map((y, j) => (j === i ? { ...y, a: e.target.value } : y)) })} />
          <button type="button" className="link danger" onClick={() => setF({ ...f, faq: f.faq.filter((_, j) => j !== i) })}>حذف این سؤال</button>
        </div>
      ))}
      {f.faq.length < 20 && <button type="button" className="secondary" onClick={() => setF({ ...f, faq: [...f.faq, { q: '', a: '' }] })}>افزودن سؤال</button>}
      <button className="primary">ذخیره معرفی کلینیک</button>
      {msg && <p className="ok">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

// =============================================================================================
// Pre-session forms (L3): intake form and GAD-7. The patient owns them; only the chosen therapist reads them.
// =============================================================================================
interface IntakeAnswers {
  reason: string; hopes: string; previousTherapy: 'none' | 'past' | 'current'; medications: string; medicalConditions: string;
  emergencyContactName: string; emergencyContactPhone: string;
}
export interface PreSessionForm { kind: 'intake' | 'gad7'; submittedAt: string; answers: Record<string, unknown>; band?: string }

export function usePreSessionForms() {
  const [forms, setForms] = useState<PreSessionForm[] | null>(null);
  const reload = useCallback(() => request<PreSessionForm[]>('GET', '/me/forms').then(setForms).catch(() => setForms([])), []);
  useEffect(() => { reload(); }, [reload]);
  return { forms, reload };
}

const previousTherapyLabel = { none: 'نه، اولین بار است', past: 'بله، در گذشته', current: 'بله، الان هم با درمانگر دیگری کار می‌کنم' } as const;

export const GAD7_ITEMS = [
  'احساس عصبی بودن، اضطراب یا بی‌قراری',
  'نتوانستن در متوقف کردن یا مهار نگرانی',
  'نگرانی بیش از حد درباره‌ی چیزهای گوناگون',
  'سختی در آرام گرفتن',
  'آن‌قدر بی‌قرار بودن که یک جا نشستن سخت باشد',
  'زود کلافه یا تحریک‌پذیر شدن',
  'ترس از این‌که اتفاق بدی بیفتد',
];
export const GAD7_OPTIONS = ['اصلاً', 'چند روز', 'بیش از نیمی از روزها', 'تقریباً هر روز'];
const gad7BandLabel: Record<string, string> = { minimal: 'کم', mild: 'خفیف', moderate: 'متوسط', severe: 'شدید' };

/** Pending dashboard: what to do before the first session. Consent is already given to reach the panel. */
export function PreSessionChecklist() {
  const { forms } = usePreSessionForms();
  if (!forms) return null;
  const has = (k: string) => forms.some((f) => f.kind === k);
  const items = [
    { key: 'consent', title: 'رضایت‌نامه', hint: 'تکمیل شد', done: true, to: '/profile' },
    { key: 'intake', title: 'فرم اولیه', hint: has('intake') ? 'تکمیل شد · قابل ویرایش' : 'حدود ۵ دقیقه', done: has('intake'), to: '/forms/intake' },
    { key: 'gad7', title: 'پرسش‌نامه‌ی کوتاه حال این روزها', hint: has('gad7') ? 'تکمیل شد · قابل ویرایش' : '۷ سؤال · حدود ۲ دقیقه', done: has('gad7'), to: '/forms/gad7' },
  ];
  const done = items.filter((i) => i.done).length;
  return (
    <div className="card">
      <div className="p-card-head">
        <span className="p-ic"><Icon name="clipboard" /></span><h3>قبل از جلسه</h3>
        <span className={'p-chip ' + (done === items.length ? 'ok' : 'wait')}>{fa(done)} از {fa(items.length)}</span>
      </div>
      <div className="p-progress" role="progressbar" aria-valuemin={0} aria-valuemax={items.length} aria-valuenow={done} aria-label="پیشرفت آماده‌سازی">
        <i style={{ width: `${(done / items.length) * 100}%` }} />
      </div>
      {items.map((i) => (
        <button key={i.key} className="p-check" onClick={() => navigate(i.to)} disabled={i.key === 'consent'}>
          <span className={'p-tick' + (i.done ? ' done' : '')} aria-hidden="true"><Icon name="check" size={16} /></span>
          <span className="p-check-txt"><b>{i.title}</b><span>{i.hint}</span></span>
          {i.key !== 'consent' && <Icon name="chevron" size={18} />}
        </button>
      ))}
      <p className="p-privacy"><Icon name="lock" size={15} />فقط شما و درمانگری که انتخاب کرده‌اید پاسخ‌ها را می‌بینید</p>
    </div>
  );
}

function FormShell({ title, intro, children }: { title: string; intro: string; children: React.ReactNode }) {
  return (
    <section>
      <button className="p-more" onClick={() => navigate('/')} style={{ marginBottom: 4 }}>
        <span style={{ transform: 'scaleX(-1)', display: 'inline-flex' }}><Icon name="chevron" size={18} /></span>بازگشت
      </button>
      <h2 style={{ marginBottom: 4 }}>{title}</h2>
      <p className="small muted">{intro}</p>
      <p className="p-privacy" style={{ margin: '0 0 14px' }}><Icon name="lock" size={15} />پاسخ‌ها رمزنگاری می‌شوند و فقط شما و درمانگری که انتخاب کرده‌اید آن‌ها را می‌بینید</p>
      {children}
    </section>
  );
}

function Done({ crisis }: { crisis: { label: string; phone: string }[] | null }) {
  return (
    <div className="card soft">
      {crisis && <EmergencyNotice resources={crisis} strong />}
      <h3>ممنون؛ پاسخ‌های شما ذخیره شد</h3>
      <p className="small muted">درمانگرتان پیش از جلسه آن‌ها را می‌خواند. هر زمان خواستید می‌توانید پاسخ‌ها را ویرایش کنید.</p>
      <button className="primary" onClick={() => navigate('/')}>بازگشت به خانه</button>
    </div>
  );
}

export function IntakeFormPage() {
  const { forms } = usePreSessionForms();
  const [a, setA] = useState<IntakeAnswers | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ crisis: { label: string; phone: string }[] | null } | null>(null);
  useEffect(() => {
    if (!forms || a) return;
    const prev = forms.find((f) => f.kind === 'intake')?.answers as Partial<IntakeAnswers> | undefined;
    setA({ reason: '', hopes: '', previousTherapy: 'none', medications: '', medicalConditions: '', emergencyContactName: '', emergencyContactPhone: '', ...prev });
  }, [forms, a]);
  if (!a) return null;
  const set = (k: keyof IntakeAnswers) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setA({ ...a, [k]: e.target.value });
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      const r = await request<{ crisis: { resources: { label: string; phone: string }[] } | null }>('PUT', '/me/forms/intake', { answers: a });
      setDone({ crisis: r.crisis?.resources ?? null });
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <FormShell title="فرم اولیه" intro="چند سؤال کوتاه تا درمانگرتان پیش از جلسه‌ی اول شما را بهتر بشناسد. فقط سؤال اول ضروری است.">
      {done ? <Done crisis={done.crisis} /> : (
        <form className="card" onSubmit={submit}>
          <label htmlFor="in-reason">چه چیزی باعث شد برای مشاوره اقدام کنید؟ <span className="muted small">(ضروری)</span></label>
          <textarea id="in-reason" rows={4} required maxLength={2000} value={a.reason} onChange={set('reason')} />
          <label htmlFor="in-hopes">امیدوارید درمان به چه چیزی کمک کند؟</label>
          <textarea id="in-hopes" rows={3} maxLength={1000} value={a.hopes} onChange={set('hopes')} />
          <fieldset className="p-fieldset">
            <legend>قبلاً با روان‌شناس یا مشاور کار کرده‌اید؟</legend>
            {(Object.keys(previousTherapyLabel) as IntakeAnswers['previousTherapy'][]).map((k) => (
              <label key={k} className="p-radio">
                <input type="radio" name="previousTherapy" checked={a.previousTherapy === k} onChange={() => setA({ ...a, previousTherapy: k })} />
                {previousTherapyLabel[k]}
              </label>
            ))}
          </fieldset>
          <label htmlFor="in-meds">داروهایی که این روزها مصرف می‌کنید</label>
          <textarea id="in-meds" rows={2} maxLength={500} value={a.medications} onChange={set('medications')} />
          <label htmlFor="in-med">بیماری یا شرایط جسمی که خوب است درمانگر بداند</label>
          <textarea id="in-med" rows={2} maxLength={500} value={a.medicalConditions} onChange={set('medicalConditions')} />
          <h4>تماس اضطراری (اختیاری)</h4>
          <p className="small muted" style={{ margin: 0 }}>فقط در شرایط اضطراری و با رعایت محرمانگی استفاده می‌شود.</p>
          <label htmlFor="in-ecn">نام</label>
          <input id="in-ecn" maxLength={80} value={a.emergencyContactName} onChange={set('emergencyContactName')} autoComplete="off" />
          <label htmlFor="in-ecp">شماره تماس</label>
          <input id="in-ecp" inputMode="tel" dir="ltr" maxLength={20} value={a.emergencyContactPhone} onChange={set('emergencyContactPhone')} autoComplete="off" />
          <button className="primary" disabled={busy}>{busy ? 'در حال ذخیره…' : 'ذخیره و ارسال برای درمانگر'}</button>
          {error && <p className="error" role="alert">{error}</p>}
        </form>
      )}
    </FormShell>
  );
}

export function Gad7FormPage() {
  const { forms } = usePreSessionForms();
  const [items, setItems] = useState<(number | null)[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!forms || items) return;
    const prev = forms.find((f) => f.kind === 'gad7')?.answers.items as number[] | undefined;
    setItems(prev ?? GAD7_ITEMS.map(() => null));
  }, [forms, items]);
  if (!items) return null;
  const answered = items.filter((v) => v !== null).length;
  async function submit(e: FormEvent) {
    e.preventDefault(); setError('');
    if (answered < GAD7_ITEMS.length) { setError('لطفاً به همه‌ی سؤال‌ها پاسخ دهید.'); return; }
    setBusy(true);
    try { await request('PUT', '/me/forms/gad7', { answers: { items } }); setDone(true); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <FormShell title="حال این روزهای شما" intro="در دو هفته‌ی گذشته، هر کدام از این موارد چقدر شما را آزار داده است؟ پاسخ درست یا غلط ندارد.">
      {done ? <Done crisis={null} /> : (
        <form onSubmit={submit}>
          {GAD7_ITEMS.map((q, i) => (
            <fieldset key={i} className="card p-fieldset">
              <legend><span className="p-qn">پرسش {fa(i + 1)} از {fa(GAD7_ITEMS.length)}</span>{q}</legend>
              <div className="p-scale">
                {GAD7_OPTIONS.map((o, v) => (
                  <label key={v} className={'p-scale-opt' + (items[i] === v ? ' on' : '')}>
                    <input type="radio" name={`g${i}`} checked={items[i] === v} onChange={() => setItems(items.map((x, j) => (j === i ? v : x)))} />
                    {o}
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
          <button className="primary block" disabled={busy}>{busy ? 'در حال ذخیره…' : `ذخیره (${fa(answered)} از ${fa(GAD7_ITEMS.length)})`}</button>
          {error && <p className="error" role="alert">{error}</p>}
        </form>
      )}
    </FormShell>
  );
}

/** Therapist: the forms of a patient who chose them (every open is audited by the API). */
export function PatientFormsViewer({ careId }: { careId: string }) {
  const [forms, setForms] = useState<PreSessionForm[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { request<PreSessionForm[]>('GET', `/care-relationships/${careId}/forms`).then(setForms).catch((e) => setError(e.message)); }, [careId]);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!forms) return <p className="muted small" role="status">در حال بارگذاری…</p>;
  if (forms.length === 0) return <p className="muted small">مراجع هنوز فرمی پر نکرده است.</p>;
  const intake = forms.find((f) => f.kind === 'intake');
  const gad = forms.find((f) => f.kind === 'gad7');
  const i = intake?.answers as Partial<IntakeAnswers> | undefined;
  return (
    <div className="forms-view">
      {i && (
        <div>
          <h4>فرم اولیه <span className="small muted">· {fmtDateTime(intake!.submittedAt)}</span></h4>
          <dl>
            <dt>دلیل مراجعه</dt><dd className="pre">{i.reason}</dd>
            {i.hopes && <><dt>انتظار از درمان</dt><dd className="pre">{i.hopes}</dd></>}
            {i.previousTherapy && <><dt>سابقه‌ی درمان</dt><dd>{previousTherapyLabel[i.previousTherapy]}</dd></>}
            {i.medications && <><dt>داروها</dt><dd className="pre">{i.medications}</dd></>}
            {i.medicalConditions && <><dt>شرایط جسمی</dt><dd className="pre">{i.medicalConditions}</dd></>}
            {(i.emergencyContactName || i.emergencyContactPhone) && <><dt>تماس اضطراری</dt><dd>{i.emergencyContactName} <span dir="ltr">{i.emergencyContactPhone}</span></dd></>}
          </dl>
        </div>
      )}
      {gad && (
        <div>
          <h4>GAD-7 <span className="small muted">· {fmtDateTime(gad.submittedAt)}</span></h4>
          <p><strong>نمره {fa(Number(gad.answers.score))} از ۲۱</strong> · شدت {gad7BandLabel[gad.band ?? ''] ?? '—'}</p>
          <ol className="small">
            {GAD7_ITEMS.map((q, k) => <li key={k}>{q}: <strong>{GAD7_OPTIONS[(gad.answers.items as number[])[k]!]}</strong></li>)}
          </ol>
          <p className="small muted">ابزار غربالگری است، نه تشخیص.</p>
        </div>
      )}
    </div>
  );
}
