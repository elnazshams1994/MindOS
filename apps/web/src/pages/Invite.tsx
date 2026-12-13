import { useState } from 'react';
import { request } from '../lib/api';
import { navigate } from '../lib/router';
import { useSession } from '../lib/session';

export function InviteAccept({ token, done }: { token: string; done: () => void }) {
  const { reload, logout } = useSession();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function accept() {
    setBusy(true); setError('');
    try {
      await request('POST', '/invitations/accept', { token });
      done();
      navigate('/');
      await reload();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <main className="center-page">
      <div className="card narrow">
        <h2>دعوت به کلینیک</h2>
        <p className="muted">با پذیرش، با نقشی که مدیر کلینیک تعیین کرده عضو می‌شوید.</p>
        <button className="primary" disabled={busy} onClick={accept}>پذیرش دعوت</button>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="link" onClick={() => { done(); navigate('/'); }}>انصراف</button>
        <button className="link" onClick={logout}>ورود با شماره دیگر</button>
      </div>
    </main>
  );
}
