import { useState } from 'react';
import { ClinicSelect } from './pages/ClinicSelect';
import { ConsentGate } from './pages/Consent';
import { InviteAccept } from './pages/Invite';
import { InstallGuide } from './pages/InstallGuide';
import { Login } from './pages/Login';
import { PatientShell } from './pages/Patient';
import { ProfileGate } from './pages/PatientProfile';
import { StaffShell } from './pages/Staff';
import { PlatformShell } from './pages/Platform';
import { TherapistLinkEntry, linkCodeOf } from './pages/TherapistLink';
import { Welcome } from './pages/Welcome';
import { isStandalone } from './lib/install';
import { HOME, usePath } from './lib/router';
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
  const { loading } = useSession();
  const [invite, setInvite] = useState(initialInvite);
  const path = usePath();
  const linkCode = linkCodeOf(path);

  if (path === '/install') return <InstallGuide />;
  if (loading) return <main className="center-page" aria-busy="true"><p className="muted">در حال بارگذاری…</p></main>;
  const panels = <Panels path={path} invite={invite} inviteDone={() => setInvite(null)} />;
  return linkCode ? <TherapistLinkEntry key={linkCode} code={linkCode}>{panels}</TherapistLinkEntry> : panels;
}

function Panels({ path, invite, inviteDone }: { path: string; invite: string | null; inviteDone: () => void }) {
  const { me, choosing } = useSession();
  // The installed app and deep links go straight to the sign-in form.
  if (!me && !invite && path === '/' && !isStandalone()) return <Welcome />;
  if (!me) return <Login note={invite ? 'برای پذیرش دعوت‌نامه، با همان شماره‌ای که دعوت شده‌اید وارد شوید.' : undefined} />;
  if (location.pathname === '/login') history.replaceState(null, '', HOME);
  if (invite) return <InviteAccept token={invite} done={inviteDone} />;
  // Platform staff hold no clinic membership: they get the platform panel, never a clinic view.
  if (!me.activeMembership && me.platformRole && me.memberships.length === 0) return <PlatformShell />;
  if (!me.activeMembership || choosing) return <ClinicSelect />;
  if (me.activeMembership.status === 'pending_consent') return <ConsentGate />;
  if (me.activeMembership.profilePending) return <ProfileGate />;
  return me.activeMembership.role === 'patient' ? <PatientShell /> : <StaffShell />;
}
