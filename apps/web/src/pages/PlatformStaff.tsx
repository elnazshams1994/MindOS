import { DataTable } from '../components/DataTable';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { AuthCard } from '../components/AuthCard';
import { Icon } from '../components/Icon';
import { request } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { useSession } from '../lib/session';

type Mfa = 'enroll' | 'verify' | 'ok';

/** The platform panel opens only after the second factor; the server refuses every platform request before that. */
export function MfaGate({ children }: { children: ReactNode }) {
  const { logout } = useSession();
  const [state, setState] = useState<Mfa | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { request<{ mfa: Mfa }>('GET', '/platform/me').then((r) => setState(r.mfa)).catch((e) => setError(e.message)); }, []);

  if (state === 'ok') return <>{children}</>;
  if (!state) return <main className="center-page"><p className={error ? 'error' : 'muted'} role="status">{error || 'در حال بارگذاری…'}</p></main>;

  const run = async (fn: () => Promise<void>) => {
    setError(''); setBusy(true);
    try { await fn(); } catch (e) { setError((e as Error).message); setCode(''); } finally { setBusy(false); }
  };
  const verify = (e: FormEvent) => { e.preventDefault(); run(async () => { await request('POST', '/platform/mfa/verify', { code }); setState('ok'); }); };
  const enrolling = state === 'enroll';
  return (
    <AuthCard title={enrolling ? 'فعال کردن ورود دومرحله‌ای' : 'ورود دومرحله‌ای'}
      lead={enrolling ? 'برای پنل پلتفرم، علاوه بر کد پیامکی یک برنامه‌ی رمزساز لازم است (مثل Google Authenticator یا Aegis).' : 'کد ۶ رقمی را از برنامه‌ی رمزساز خود وارد کنید.'}
      footer={<button className="link" onClick={logout}>خروج از حساب</button>}>
      {enrolling && !setup && (
        <button className="primary" disabled={busy} onClick={() => run(async () => setSetup(await request('POST', '/platform/mfa/enroll')))}>ساخت کلید</button>
      )}
      {enrolling && setup && (
        <>
          <p className="small">این کلید را در برنامه‌ی رمزساز وارد کنید (نوع: بر اساس زمان). کلید فقط همین یک بار نشان داده می‌شود.</p>
          <p className="mfa-key" dir="ltr">{setup.secret.match(/.{1,4}/g)!.join(' ')}</p>
          <p className="small"><a href={setup.otpauthUrl}>باز کردن در برنامه‌ی رمزساز همین گوشی</a></p>
        </>
      )}
      {(!enrolling || setup) && (
        <form onSubmit={verify}>
          <label htmlFor="code">کد ۶ رقمی برنامه‌ی رمزساز</label>
          <input id="code" inputMode="numeric" autoComplete="one-time-code" dir="ltr" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required autoFocus />
          <button className="primary" disabled={busy}>{busy ? 'در حال بررسی…' : 'تأیید'}</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </AuthCard>
  );
}

interface StaffRow { id: string; phone: string; role: string; status: string; mfa: boolean; isSelf: boolean; createdAt: string }
const roleName: Record<string, string> = { platform_owner: 'مالک پلتفرم', platform_support: 'پشتیبانی' };

/** Owner only. Revoking or resetting ends the person's sessions at once; nobody can do it to themselves. */
export function PlatformStaff() {
  const [list, setList] = useState<StaffRow[]>([]);
  const [f, setF] = useState({ phone: '', role: 'platform_support' });
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => setList(await request<StaffRow[]>('GET', '/platform/staff')), []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setError(''); setMsg('');
    try { await fn(); await load(); setMsg(ok); } catch (e) { setError((e as Error).message); }
  };
  return (
    <>
      <section className="card span2">
        <h3>کارکنان پلتفرم</h3>
        <DataTable>
          <thead><tr><th>شماره</th><th>نقش</th><th>وضعیت</th><th>ورود دومرحله‌ای</th><th>از تاریخ</th><th /></tr></thead>
          <tbody>
            {list.map((s) => (
              <tr key={s.id}>
                <td dir="ltr">{s.phone}</td><td>{roleName[s.role]}{s.isSelf && ' (شما)'}</td><td>{s.status === 'active' ? 'فعال' : 'لغوشده'}</td>
                <td>{s.mfa ? 'فعال' : 'هنوز فعال نشده'}</td><td className="small">{fmtDateTime(s.createdAt)}</td>
                <td className="actions">{s.status === 'active' && !s.isSelf && <>
                  {s.mfa && <button className="link" onClick={() => confirm('کلید رمزساز این فرد پاک شود؟ از همه‌ی دستگاه‌ها خارج می‌شود و باید کلید تازه بسازد. پیش از این کار هویت او را تأیید کنید.') &&
                    act(() => request('POST', `/platform/staff/${s.id}/reset-mfa`), 'کلید رمزساز پاک شد.')}>بازنشانی رمزساز</button>}
                  <button className="link" onClick={() => confirm('دسترسی این فرد به پنل پلتفرم لغو شود؟') && act(() => request('POST', `/platform/staff/${s.id}/revoke`), 'دسترسی لغو شد.')}>لغو دسترسی</button>
                </>}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
      <section className="card">
        <h3>افزودن همکار</h3>
        <form onSubmit={(e) => { e.preventDefault(); act(async () => { await request('POST', '/platform/staff', f); setF({ ...f, phone: '' }); }, 'اضافه شد. با همین شماره وارد می‌شود و رمزساز را فعال می‌کند.'); }}>
          <label htmlFor="ps-phone">شماره موبایل</label>
          <input id="ps-phone" dir="ltr" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} required />
          <label htmlFor="ps-role">نقش</label>
          <select id="ps-role" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
            <option value="platform_support">پشتیبانی</option><option value="platform_owner">مالک پلتفرم</option>
          </select>
          <button className="primary">افزودن</button>
        </form>
        <p className="small muted"><Icon name="info" size={15} /> شماره‌ای که در یک کلینیک عضو است پذیرفته نمی‌شود.</p>
      </section>
      {msg && <p className="ok span2">{msg}</p>}
      {error && <p className="error span2" role="alert">{error}</p>}
    </>
  );
}
