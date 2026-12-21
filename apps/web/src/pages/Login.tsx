import { useState, type FormEvent } from 'react';
import { AuthCard } from '../components/AuthCard';
import { Icon } from '../components/Icon';
import { ApiError, request, toPersianDigits } from '../lib/api';
import { useSession } from '../lib/session';

export function Login({ note }: { note?: string }) {
  const { signedIn } = useSession();
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const r = await request<{ challengeId: string }>('POST', '/auth/otp/request', { phone });
      setChallengeId(r.challengeId);
      setStep('code');
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'UNPROCESSABLE' ? 'شماره موبایل معتبر نیست.' : (err as Error).message);
    } finally { setBusy(false); }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const r = await request<{ accessToken: string }>('POST', '/auth/otp/verify', { challengeId, code });
      await signedIn(r.accessToken);
    } catch (err) {
      setError((err as Error).message);
    } finally { setBusy(false); }
  }

  return (
    <AuthCard title={step === 'phone' ? 'ورود' : 'کد ورود را وارد کنید'}
      lead={step === 'phone' ? 'برای ورود، شماره موبایل خود را وارد کنید. کد یک‌بارمصرف برایتان پیامک می‌شود.' : <>کد برای شماره <bdi dir="ltr">{phone}</bdi> فرستاده شد.</>}
      footer={<p className="p-privacy"><Icon name="lock" size={15} />اطلاعات درمانی شما رمزنگاری‌شده نگهداری می‌شود.</p>}>
        {note && <p className="note">{note}</p>}
        {step === 'phone' ? (
          <form onSubmit={sendCode}>
            <label htmlFor="phone">شماره موبایل</label>
            <input id="phone" inputMode="tel" autoComplete="tel" dir="ltr" placeholder="09xx xxx xxxx"
              value={phone} onChange={(e) => setPhone(e.target.value)} required />
            <button className="primary" disabled={busy}>{busy ? 'در حال ارسال…' : 'دریافت کد ورود'}</button>
          </form>
        ) : (
          <form onSubmit={verify}>
            <label htmlFor="code">کد ۶ رقمی پیامک‌شده</label>
            <input id="code" inputMode="numeric" autoComplete="one-time-code" dir="ltr" maxLength={6}
              value={code} onChange={(e) => setCode(e.target.value)} required autoFocus />
            <p className="muted small">کد تا {toPersianDigits(2)} دقیقه معتبر است.</p>
            <button className="primary" disabled={busy}>{busy ? 'در حال بررسی…' : 'ورود'}</button>
            <button type="button" className="link" onClick={() => { setStep('phone'); setCode(''); }}>تغییر شماره</button>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
    </AuthCard>
  );
}
