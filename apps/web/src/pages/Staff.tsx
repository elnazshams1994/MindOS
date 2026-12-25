import { DataTable } from '../components/DataTable';
import { ClinicInfoEditor } from './PreSessionForms';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { PushSettings } from '../components/PushSettings';
import { NotificationsBell } from '../components/Notifications';
import { TimeOff } from '../components/TimeOff';
import { Refunds } from './Refunds';
import { CashDesk } from './CashDesk';
import { StaffFrame, type NavItem } from '../components/StaffFrame';
import { request, roleLabel, toPersianDigits, type Role } from '../lib/api';
import { useSession } from '../lib/session';
import {
  AvailabilityEditor, CareRequests, ClinicSettingsForm, DeskBooking, ScheduleView, TherapistProfileForm, TherapistsAdmin,
} from './StaffScheduling';
import { CaseList, CaseView, TherapistDashboard } from './TherapistClinical';
import { VoiceRoom } from './VoiceRoom';
import { MyLink } from './TherapistLink';
import { WaitlistDesk } from './Waitlist';
import { ManagerDashboard, PrivacyAdmin, Reports } from './Manager';

interface Member { id: string; role: Role; status: string; displayName: string | null; phoneMasked: string }
interface Invitation { id: string; role: Role; status: string; phoneMasked: string; expiresAt: string }

const statusLabel: Record<string, string> = {
  active: 'فعال', suspended: 'معلق', pending_consent: 'در انتظار رضایت', revoked: 'لغوشده',
  pending: 'در انتظار', accepted: 'پذیرفته‌شده', expired: 'منقضی',
};

const TABS: Record<Role, NavItem[]> = {
  therapist: [
    { key: 'dashboard', label: 'داشبورد', icon: 'dashboard' }, { key: 'cases', label: 'مراجعان', icon: 'folder' },
    { key: 'schedule', label: 'برنامه', icon: 'calendar' }, { key: 'requests', label: 'درخواست‌ها', icon: 'inbox' },
    { key: 'hours', label: 'ساعات کاری', icon: 'clock' }, { key: 'profile', label: 'پروفایل', icon: 'user' },
  ],
  reception: [{ key: 'schedule', label: 'برنامه کلینیک', icon: 'calendar' }, { key: 'book', label: 'پذیرش و ثبت نوبت', icon: 'calendarPlus' },
    { key: 'waitlist', label: 'لیست انتظار', icon: 'clock' }, { key: 'cash', label: 'صندوق', icon: 'card' }],
  clinic_manager: [
    { key: 'overview', label: 'داشبورد', icon: 'dashboard' }, { key: 'reports', label: 'گزارش‌ها', icon: 'chart' },
    { key: 'schedule', label: 'برنامه کلینیک', icon: 'calendar' }, { key: 'book', label: 'پذیرش و ثبت نوبت', icon: 'calendarPlus' },
    { key: 'waitlist', label: 'لیست انتظار', icon: 'clock' }, { key: 'cash', label: 'صندوق', icon: 'card' },
    { key: 'therapists', label: 'درمانگران', icon: 'users' }, { key: 'staff', label: 'کارکنان', icon: 'briefcase' },
    { key: 'refunds', label: 'بازپرداخت‌ها', icon: 'switch' }, { key: 'privacy', label: 'حریم خصوصی', icon: 'shield' }, { key: 'settings', label: 'تنظیمات', icon: 'sliders' },
  ],
  patient: [],
};

export function StaffShell() {
  const { me, logout, setChoosing } = useSession();
  const role = me?.activeMembership?.role;
  const clinic = me?.memberships.find((m) => m.id === me.activeMembership?.id)?.clinicName;
  const tabs = role ? TABS[role] : [];
  const [tab, setTab] = useState(tabs[0]?.key ?? 'schedule');
  const [caseId, setCaseId] = useState<string | null>(null);
  const [voiceId, setVoiceId] = useState<string | null>(null);
  const openCase = (id: string) => { setVoiceId(null); setCaseId(id); setTab('cases'); };
  if (voiceId) {
    return (
      <div className="staff voice-only"><main className="staff-main">
        <VoiceRoom appointmentId={voiceId} onExit={() => setVoiceId(null)} onOpenCase={openCase} />
      </main></div>
    );
  }
  return (
    <StaffFrame context={`${clinic ?? ''} · ${role ? roleLabel[role] : ''}`} items={tabs} current={tab} onLogout={logout} onSwitch={() => setChoosing(true)} tools={<NotificationsBell />}
      onSelect={(k) => { setTab(k); setCaseId(null); }}>
        <div className="grid">
          {tab === 'dashboard' && <TherapistDashboard openCase={openCase} joinVoice={setVoiceId} />}
          {tab === 'cases' && (caseId ? <CaseView caseId={caseId} back={() => setCaseId(null)} /> : <CaseList openCase={openCase} />)}
          {tab === 'schedule' && <ScheduleView desk={role !== 'therapist'} joinVoice={role === 'therapist' ? setVoiceId : undefined} />}
          {tab === 'requests' && <CareRequests />}
          {tab === 'hours' && <><AvailabilityEditor path="/therapist/availability" /><TimeOff /></>}
          {tab === 'profile' && <><MyLink /><TherapistProfileForm /><PushSettings /></>}
          {tab === 'book' && <DeskBooking />}
          {tab === 'waitlist' && <WaitlistDesk />}
          {tab === 'cash' && <CashDesk manager={role === 'clinic_manager'} />}
          {tab === 'therapists' && <TherapistsAdmin />}
          {tab === 'settings' && <><ClinicSettingsForm /><ClinicInfoEditor /><PushSettings /></>}
          {tab === 'refunds' && <Refunds />}
          {tab === 'overview' && <ManagerDashboard go={setTab} />}
          {tab === 'reports' && <Reports />}
          {tab === 'privacy' && <PrivacyAdmin />}
        </div>
        {tab === 'staff' && <ManagerHome />}
    </StaffFrame>
  );
}

function ManagerHome() {
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<'therapist' | 'reception'>('therapist');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setMembers(await request<Member[]>('GET', '/clinic/members?pageSize=100'));
    setInvites(await request<Invitation[]>('GET', '/clinic/invitations?pageSize=50'));
  }, []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);

  async function invite(e: FormEvent) {
    e.preventDefault(); setError(''); setMsg('');
    try {
      await request('POST', '/clinic/invitations', { phone, role }, { idempotent: true });
      setMsg('دعوت‌نامه پیامک شد.'); setPhone('');
      await load();
    } catch (err) { setError((err as Error).message); }
  }

  async function act(path: string) {
    setError('');
    try { await request('POST', path); await load(); } catch (err) { setError((err as Error).message); }
  }

  const staff = members.filter((m) => m.role !== 'patient');
  const patients = members.filter((m) => m.role === 'patient').length;

  return (
    <div className="grid">
      <section className="card">
        <h3>خلاصه</h3>
        <p>کارکنان: {toPersianDigits(staff.length)} · مراجعان: {toPersianDigits(patients)}</p>
        <p className="muted small">مدیر کلینیک به محتوای بالینی جلسات دسترسی ندارد.</p>
      </section>

      <section className="card">
        <h3>دعوت همکار</h3>
        <form onSubmit={invite}>
          <label htmlFor="iphone">شماره موبایل</label>
          <input id="iphone" dir="ltr" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />
          <label htmlFor="irole">نقش</label>
          <select id="irole" value={role} onChange={(e) => setRole(e.target.value as 'therapist' | 'reception')}>
            <option value="therapist">درمانگر</option>
            <option value="reception">پذیرش</option>
          </select>
          <button className="primary">ارسال دعوت‌نامه</button>
        </form>
        {msg && <p className="ok">{msg}</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>

      <section className="card span2">
        <h3>کارکنان</h3>
        <DataTable>
          <thead><tr><th>نام</th><th>شماره</th><th>نقش</th><th>وضعیت</th><th /></tr></thead>
          <tbody>
            {staff.map((m) => (
              <tr key={m.id}>
                <td>{m.displayName ?? '—'}</td>
                <td dir="ltr">{m.phoneMasked}</td>
                <td>{roleLabel[m.role]}</td>
                <td>{statusLabel[m.status] ?? m.status}</td>
                <td>
                  {m.role !== 'clinic_manager' && m.status === 'active' && <button className="link" onClick={() => act(`/clinic/members/${m.id}/suspend`)}>تعلیق</button>}
                  {m.status === 'suspended' && <button className="link" onClick={() => act(`/clinic/members/${m.id}/reactivate`)}>فعال‌سازی</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>

      <section className="card span2">
        <h3>دعوت‌نامه‌ها</h3>
        <DataTable>
          <thead><tr><th>شماره</th><th>نقش</th><th>وضعیت</th><th /></tr></thead>
          <tbody>
            {invites.map((i) => (
              <tr key={i.id}>
                <td dir="ltr">{i.phoneMasked}</td>
                <td>{roleLabel[i.role]}</td>
                <td>{statusLabel[i.status] ?? i.status}</td>
                <td>{i.status === 'pending' && <button className="link" onClick={() => act(`/clinic/invitations/${i.id}/revoke`)}>لغو</button>}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
    </div>
  );
}
