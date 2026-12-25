import { useEffect, useState, type FormEvent } from 'react';
import { AuthCard } from '../components/AuthCard';
import { request, toPersianDigits } from '../lib/api';
import { jParts, today } from '../lib/jalali';
import { useSession } from '../lib/session';

export interface PatientProfile {
  firstName: string | null; lastName: string | null; birthYear: number | null; occupation: string | null;
  education: string | null; maritalStatus: string | null; gender: string | null;
  city?: string | null; address?: string | null; referrer?: string | null;
}

export const educationLabel: Record<string, string> = {
  below_diploma: 'زیر دیپلم', diploma: 'دیپلم', associate: 'کاردانی', bachelor: 'کارشناسی', master: 'کارشناسی ارشد',
  doctorate: 'دکتری', seminary: 'حوزوی', other: 'سایر',
};
export const maritalLabel: Record<string, string> = { single: 'مجرد', married: 'متأهل', divorced: 'جداشده', widowed: 'همسر فوت‌شده' };
export const genderLabel: Record<string, string> = { female: 'زن', male: 'مرد', other: 'سایر' };

// The API stores the Gregorian year in which the Jalali birth year starts; the age is derived, so it never goes stale.
const OFFSET = 621;
const thisYear = () => jParts(today()).y;
// Patient age limits; the API enforces the same ones (identity/routes.ts).
const MIN_AGE = 5, MAX_AGE = 100;
export const ageOf = (birthYear: number) => thisYear() - (birthYear - OFFSET);
const latin = (s: string) => s.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));

const empty = { firstName: '', lastName: '', year: '', occupation: '', education: '', maritalStatus: '', gender: '', city: '', address: '', referrer: '' };
type Fields = typeof empty;

/** The same form at sign-up and on the profile page; the API enforces the same required fields. */
export function ProfileForm({ submitLabel, onSaved }: { submitLabel: string; onSaved?: () => Promise<void> }) {
  const [f, setF] = useState<Fields | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    request<PatientProfile>('GET', '/patient/profile').then((p) => setF({
      firstName: p.firstName ?? '', lastName: p.lastName ?? '', year: p.birthYear ? String(p.birthYear - OFFSET) : '',
      occupation: p.occupation ?? '', education: p.education ?? '', maritalStatus: p.maritalStatus ?? '', gender: p.gender ?? '',
      city: p.city ?? '', address: p.address ?? '', referrer: p.referrer ?? '',
    })).catch((e) => setError((e as Error).message));
  }, []);

  if (!f) return error ? <p className="error" role="alert">{error}</p> : <p className="muted" role="status">در حال بارگذاری…</p>;

  const year = /^\d{4}$/.test(f.year) ? Number(f.year) : null;
  const minYear = thisYear() - MAX_AGE, maxYear = thisYear() - MIN_AGE;
  const yearOk = year !== null && year >= minYear && year <= maxYear;
  const yearRange = `سال تولد باید بین ${toPersianDigits(minYear)} تا ${toPersianDigits(maxYear)} باشد.`;
  const set = (k: keyof Fields) => (e: { target: { value: string } }) => { setSaved(false); setF({ ...f, [k]: e.target.value }); };

  async function save(e: FormEvent) {
    e.preventDefault(); setError(''); setSaved(false);
    const { year: _, ...rest } = f!;
    const body = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v.trim() || null]));
    if (!body.firstName || !body.lastName || !body.occupation || !body.education || !body.maritalStatus) {
      setError('لطفاً همه‌ی موارد الزامی را کامل کنید.'); return;
    }
    if (!yearOk) { setError(yearRange); document.getElementById('pf-year')?.focus(); return; }
    setBusy(true);
    try {
      await request('PUT', '/patient/profile', { ...body, birthYear: year! + OFFSET });
      setSaved(true);
      await onSaved?.();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }

  const text = (k: keyof Fields, label: string, max: number, required = false, autoComplete?: string) => (
    <div>
      <label htmlFor={`pf-${k}`}>{label}</label>
      <input id={`pf-${k}`} value={f[k]} onChange={set(k)} maxLength={max} required={required} autoComplete={autoComplete} />
    </div>
  );
  const choice = (k: keyof Fields, label: string, options: Record<string, string>, required = false) => (
    <div>
      <label htmlFor={`pf-${k}`}>{label}</label>
      <select id={`pf-${k}`} value={f[k]} onChange={set(k)} required={required}>
        <option value="">انتخاب کنید</option>
        {Object.entries(options).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </div>
  );

  return (
    <form className="profile-form" onSubmit={save}>
      <fieldset>
        <legend>اطلاعات الزامی</legend>
        {text('firstName', 'نام', 80, true, 'given-name')}
        {text('lastName', 'نام خانوادگی', 80, true, 'family-name')}
        <div>
          <label htmlFor="pf-year">سال تولد (شمسی)</label>
          <input id="pf-year" inputMode="numeric" value={toPersianDigits(f.year)} placeholder="مثلاً ۱۳۷۰" required aria-describedby="pf-age"
            aria-invalid={(year !== null && !yearOk) || undefined}
            onChange={(e) => set('year')({ target: { value: latin(e.target.value).replace(/\D/g, '').slice(0, 4) } })} />
          <span id="pf-age" className={year !== null && !yearOk ? 'small error' : 'small muted'} aria-live="polite">
            {yearOk ? `سن: ${toPersianDigits(thisYear() - year!)} سال` : year !== null ? yearRange : ''}
          </span>
        </div>
        {text('occupation', 'شغل', 80, true, 'organization-title')}
        {choice('education', 'تحصیلات', educationLabel, true)}
        {choice('maritalStatus', 'وضعیت تأهل', maritalLabel, true)}
      </fieldset>
      <fieldset>
        <legend>اطلاعات اختیاری</legend>
        {text('referrer', 'معرف', 120)}
        {choice('gender', 'جنسیت', genderLabel)}
        {text('city', 'شهر', 80, false, 'address-level2')}
        <div className="wide">
          <label htmlFor="pf-address">آدرس</label>
          <textarea id="pf-address" rows={2} value={f.address} onChange={set('address')} maxLength={300} autoComplete="street-address" />
        </div>
      </fieldset>
      <button className="primary" disabled={busy}>{busy ? 'در حال ذخیره…' : submitLabel}</button>
      {saved && !onSaved && <p className="ok" role="status">ذخیره شد.</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/** Last sign-up step, after the consents: the panel opens once the required fields are saved. */
export function ProfileGate() {
  const { reload, logout, setChoosing } = useSession();
  return (
    <AuthCard title="تکمیل ثبت‌نام" lead="برای شروع، این اطلاعات را کامل کنید. بعداً از بخش پروفایل می‌توانید آن‌ها را تغییر دهید.">
      <ProfileForm submitLabel="تکمیل ثبت‌نام" onSaved={reload} />
      <div className="row between">
        <button className="link" onClick={() => setChoosing(true)}>تعویض نقش یا کلینیک</button>
        <button className="link" onClick={logout}>خروج</button>
      </div>
    </AuthCard>
  );
}
