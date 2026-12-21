import { useState } from 'react';
import { ClinicSelect } from './pages/ClinicSelect';
import { ConsentGate } from './pages/Consent';
import { InviteAccept } from './pages/Invite';
import { Login } from './pages/Login';
import { PatientShell } from './pages/Patient';
import { StaffShell } from './pages/Staff';
import { PlatformShell } from './pages/Platform';
import { useSession } from './lib/session';

// The invitation token arrives in the URL fragment (never sent to the server in requests or logs).
// Keep it in memory only and remove it from the address bar immediately.
function takeInviteToken(): string | null {
  const m = location.hash.match(/^#t=([A-Za-z0-9_-]{20,100})$/);
  if (location.pathname === '/invite') history.replaceState(null, '', '/invite');
  return m ? m[1]! : null;
}
const initialInvite = takeInviteToken();

export function App() {
  const { me, loading } = useSession();
  const [invite, setInvite] = useState(initialInvite);

  if (loading) return <main className="center-page" aria-busy="true"><p className="muted">در حال بارگذاری…</p></main>;
  if (!me) return <Login note={invite ? 'برای پذیرش دعوت‌نامه، با همان شماره‌ای که دعوت شده‌اید وارد شوید.' : undefined} />;
  if (invite) return <InviteAccept token={invite} done={() => setInvite(null)} />;
  // Platform staff hold no clinic membership: they get the platform panel, never a clinic view.
  if (!me.activeMembership && me.platformRole && me.memberships.length === 0) return <PlatformShell />;
  if (!me.activeMembership) return <ClinicSelect />;
  if (me.activeMembership.status === 'pending_consent') return <ConsentGate />;
  return me.activeMembership.role === 'patient' ? <PatientShell /> : <StaffShell />;
}
