import { useState, type FormEvent } from 'react';
import { AuthCard } from '../components/AuthCard';
import { Icon } from '../components/Icon';
import { request, roleLabel } from '../lib/api';
import { useSession } from '../lib/session';

export function ClinicSelect() {
  const { me, reload, logout } = useSession();
  const [slug, setSlug] = useState('nik-andishan');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!me) return null;

  async function choose(membershipId: string) {
    setError(''); setBusy(true);
    try { await request('POST', '/me/active-membership', { membershipId }); await reload(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function register(e: FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try { await request('POST', `/clinics/${encodeURIComponent(slug.trim())}/patient-registrations`); await reload(); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }

  return (
    <AuthCard title="انتخاب کلینیک" lead={me.memberships.length > 0 ? 'با کدام کلینیک ادامه می‌دهید؟' : undefined}>
        {me.memberships.length > 0 ? (
          <ul className="list">
            {me.memberships.map((m) => (
              <li key={m.id}>
                <button className="list-button" disabled={busy} onClick={() => choose(m.id)}>
                  <span className="with-icon"><Icon name="building" size={20} /><strong>{m.clinicName}</strong></span>
                  <span className="badge">{roleLabel[m.role]}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">هنوز عضو هیچ کلینیکی نیستید.</p>
        )}
        <hr />
        <form onSubmit={register}>
          <label htmlFor="slug">ثبت‌نام به‌عنوان مراجع در کلینیک</label>
          <input id="slug" dir="ltr" value={slug} onChange={(e) => setSlug(e.target.value)} required />
          <p className="muted small">کارکنان کلینیک فقط از طریق لینک دعوت عضو می‌شوند.</p>
          <button className="secondary" disabled={busy}>ثبت‌نام</button>
        </form>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="link" onClick={logout}>خروج</button>
    </AuthCard>
  );
}
