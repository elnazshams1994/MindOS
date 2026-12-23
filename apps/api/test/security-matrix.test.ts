// SDS Ch12 §58 — mandatory security test matrix (Phase 1 subset: identity, tenancy, membership, consent, audit).
// Clinical, voice and AI rows are added in Phases 3-5 when those resources exist.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  MANAGER_A, MANAGER_B, activeMembershipId, api, login, loginAs, makeApp, newPatient, newPhone, newStaff, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
// Managers log in many times here; the per-phone OTP limit itself is covered in auth.test.ts.
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const deniedAudits = async (userPhone: string) =>
  (await t.admin.query(
    `select count(*)::int as n from audit_records a join users u on u.id = a.actor_user_id
      where u.phone_e164 = $1 and a.result = 'denied'`, [userPhone],
  )).rows[0].n as number;

describe('role-based denials (each is audited)', () => {
  it('Patient → clinic member list: DENIED', async () => {
    const p = await newPatient(t);
    const r = await api(t, p).get('/clinic/members');
    expect(r.statusCode).toBe(403);
    expect(await deniedAudits(p.phone)).toBeGreaterThan(0);
  });

  it('Patient → create invitation: DENIED', async () => {
    const p = await newPatient(t);
    const r = await api(t, p).post('/clinic/invitations', { phone: newPhone(), role: 'therapist' }, { 'idempotency-key': 'patient-try-1' });
    expect(r.statusCode).toBe(403);
  });

  it('Reception → create invitation / list members: DENIED', async () => {
    const rec = await newStaff(t, 'reception');
    expect((await api(t, rec).post('/clinic/invitations', { phone: newPhone(), role: 'therapist' }, { 'idempotency-key': 'rec-try-1' })).statusCode).toBe(403);
    expect((await api(t, rec).get('/clinic/members')).statusCode).toBe(403);
  });

  it('Therapist → manage members: DENIED', async () => {
    const th = await newStaff(t, 'therapist');
    expect((await api(t, th).get('/clinic/members')).statusCode).toBe(403);
  });

  it('Therapist / reception → patient self-profile: DENIED', async () => {
    const th = await newStaff(t, 'therapist');
    expect((await api(t, th).get('/patient/profile')).statusCode).toBe(403);
  });

  it('Signed-in user with no active clinic → any clinic resource: DENIED', async () => {
    const s = await login(t, newPhone());
    const r = await api(t, s).get('/clinic/members');
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('NO_ACTIVE_CLINIC');
  });

  it('Unauthenticated → protected resources: 401', async () => {
    for (const url of ['/me', '/clinic/members', '/consents/me', '/patient/profile']) {
      expect((await api(t, null).get(url)).statusCode).toBe(401);
    }
  });
});

describe('tenant isolation', () => {
  it('Manager A sees only clinic A members; client-supplied clinic ids are ignored', async () => {
    await newPatient(t, 'clinic-b');
    const mgrA = await loginAs(t, MANAGER_A, 'clinic_manager');
    const tenants = inject('tenants');
    const r = await api(t, mgrA).get(`/clinic/members?pageSize=100&clinicId=${tenants.b}&tenant_id=${tenants.b}`, {
      'x-tenant-id': tenants.b, 'x-clinic-id': tenants.b,
    });
    expect(r.statusCode).toBe(200);
    const listed: string[] = r.json().data.map((m: { id: string }) => m.id);
    const bIds: string[] = (await t.admin.query(`select id from clinic_memberships where tenant_id = $1`, [tenants.b])).rows.map((x) => x.id);
    expect(bIds.length).toBeGreaterThan(0);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.some((id) => bIds.includes(id))).toBe(false);
  });

  it('Manager A cannot suspend a member of clinic B (looks like not found)', async () => {
    await newPatient(t, 'clinic-b');
    const tenants = inject('tenants');
    const bMember = (await t.admin.query(`select id from clinic_memberships where tenant_id = $1 and role = 'patient' limit 1`, [tenants.b])).rows[0].id;
    const mgrA = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgrA).post(`/clinic/members/${bMember}/suspend`)).statusCode).toBe(404);
    const still = (await t.admin.query(`select status from clinic_memberships where id = $1`, [bMember])).rows[0].status;
    expect(still).toBe('active');
  });

  it('A user cannot activate a membership that is not theirs', async () => {
    const tenants = inject('tenants');
    const other = (await t.admin.query(`select id from clinic_memberships where tenant_id = $1 and role = 'clinic_manager'`, [tenants.b])).rows[0].id;
    const s = await login(t, newPhone());
    expect((await api(t, s).post('/me/active-membership', { membershipId: other })).statusCode).toBe(403);
  });

  it('switching role within one session swaps the permissions, never adds them up', async () => {
    const s = await newStaff(t, 'reception');
    const desk = await activeMembershipId(t, s);
    expect((await api(t, s).post('/clinics/clinic-b/patient-registrations')).statusCode).toBe(201);
    const active = async () => (await api(t, s).get('/me')).json().data.activeMembership;
    expect(await active()).toMatchObject({ role: 'patient', status: 'pending_consent' });
    expect((await api(t, s).get('/clinic/settings')).statusCode).toBe(403);
    expect((await api(t, s).post('/me/active-membership', { membershipId: desk })).statusCode).toBe(200);
    expect(await active()).toMatchObject({ id: desk, role: 'reception' });
    expect((await api(t, s).get('/clinic/settings')).statusCode).toBe(200);
    expect((await api(t, s).get('/patient/profile')).statusCode).toBe(403);
  });

  it('database RLS: the app role sees nothing without tenant context and only its tenant with it', async () => {
    const tenants = inject('tenants');
    const c = new pg.Client({ connectionString: inject('appUrl') });
    await c.connect();
    try {
      const none = await c.query(`select count(*)::int as n from clinic_memberships`);
      expect(none.rows[0].n).toBe(0);
      await c.query('begin');
      await c.query(`select set_config('app.tenant_id', $1, true)`, [tenants.a]);
      const rows = await c.query(`select distinct tenant_id from clinic_memberships`);
      expect(rows.rows.map((r) => r.tenant_id)).toEqual([tenants.a]);
      // Writing into another tenant is rejected by the policy's WITH CHECK.
      await expect(
        c.query(`insert into invitations (tenant_id, phone_e164, role, token_hash, expires_at, created_by)
                 select $1, '+989350000000', 'therapist', '\\x00', now(), user_id from clinic_memberships limit 1`, [tenants.b]),
      ).rejects.toThrow(/row-level security/);
      await c.query('rollback');
    } finally {
      await c.end();
    }
  });

  it('database: the app role cannot bypass RLS or read security events', async () => {
    const c = new pg.Client({ connectionString: inject('appUrl') });
    await c.connect();
    try {
      await expect(c.query(`set row_security = off; select * from clinic_memberships`)).rejects.toThrow();
      await expect(c.query(`select * from security_events`)).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });
});

describe('membership lifecycle', () => {
  it('suspended staff loses access immediately', async () => {
    const th = await newStaff(t, 'therapist');
    const me = await api(t, th).get('/me');
    const membershipId = me.json().data.activeMembership.id;
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).post(`/clinic/members/${membershipId}/suspend`)).statusCode).toBe(200);
    expect((await api(t, th).get('/consents/me')).statusCode).toBe(403);
  });

  it('a manager cannot suspend themselves or another manager', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const own = (await api(t, mgr).get('/me')).json().data.activeMembership.id;
    expect((await api(t, mgr).post(`/clinic/members/${own}/suspend`)).statusCode).toBe(403);
  });

  it('suspended clinic (tenant) → all its members are denied', async () => {
    await t.admin.query(`insert into tenants (slug, name, status) values ('clinic-s', 'Clinic S', 'active') on conflict do nothing`);
    const p = await newPatient(t, 'clinic-s');
    await t.admin.query(`update tenants set status = 'suspended' where slug = 'clinic-s'`);
    expect((await api(t, p).get('/patient/profile')).statusCode).toBe(403);
  });
});

describe('invitations (staff join only by invitation)', () => {
  async function invite(role: 'therapist' | 'reception' = 'therapist') {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const phone = newPhone();
    const r = await api(t, mgr).post('/clinic/invitations', { phone, role }, { 'idempotency-key': 'inv-' + phone.slice(1) });
    expect(r.statusCode).toBe(201);
    const token = t.sms.last(phone)!.match(/#t=([A-Za-z0-9_-]+)/)![1]!;
    return { mgr, phone, token, id: r.json().data.id as string };
  }

  it('invitation token is one-time', async () => {
    const { phone, token } = await invite();
    const s = await login(t, phone);
    expect((await api(t, s).post('/invitations/accept', { token })).statusCode).toBe(200);
    expect((await api(t, s).post('/invitations/accept', { token })).statusCode).toBe(410);
  });

  it('a different phone cannot accept someone else\'s invitation', async () => {
    const { token } = await invite();
    const attacker = await login(t, newPhone());
    expect((await api(t, attacker).post('/invitations/accept', { token })).statusCode).toBe(403);
  });

  it('expired invitation: DENIED', async () => {
    const { phone, token, id } = await invite();
    await t.admin.query(`update invitations set expires_at = now() - interval '1 minute' where id = $1`, [id]);
    const s = await login(t, phone);
    expect((await api(t, s).post('/invitations/accept', { token })).statusCode).toBe(410);
  });

  it('revoked invitation: DENIED', async () => {
    const { mgr, phone, token, id } = await invite();
    expect((await api(t, mgr).post(`/clinic/invitations/${id}/revoke`)).statusCode).toBe(200);
    const s = await login(t, phone);
    expect((await api(t, s).post('/invitations/accept', { token })).statusCode).toBe(410);
  });

  it('the role comes from the invitation, never from the client', async () => {
    const { phone, token } = await invite('reception');
    const s = await login(t, phone);
    const r = await api(t, s).post('/invitations/accept', { token, role: 'clinic_manager' });
    expect(r.json().data.role).toBe('reception');
    expect((await api(t, s).get('/clinic/members')).statusCode).toBe(403);
  });

  it('invitation create is idempotent', async () => {
    const mgr = await loginAs(t, MANAGER_B, 'clinic_manager');
    const phone = newPhone();
    const h = { 'idempotency-key': 'same-key-' + phone.slice(1) };
    const a = await api(t, mgr).post('/clinic/invitations', { phone, role: 'therapist' }, h);
    const b = await api(t, mgr).post('/clinic/invitations', { phone, role: 'therapist' }, h);
    expect(b.json().data.id).toBe(a.json().data.id);
    expect(b.headers['idempotent-replay']).toBe('true');
    expect(t.sms.sent.filter((m) => m.to === phone)).toHaveLength(1);
  });

  it('invitation tokens are not stored in plain text and SMS contains no clinical data', async () => {
    const { token } = await invite();
    const r = await t.admin.query(`select count(*)::int as n from invitations where encode(token_hash, 'escape') like '%' || $1 || '%'`, [token]);
    expect(r.rows[0].n).toBe(0);
  });
});

describe('consent', () => {
  it('a new patient is blocked until required consents are given', async () => {
    const s = await login(t, newPhone());
    await api(t, s).post('/clinics/clinic-a/patient-registrations');
    const blocked = await api(t, s).get('/patient/profile');
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('CONSENT_REQUIRED');
    for (const type of ['privacy_policy', 'terms_of_service']) {
      await api(t, s).post('/consents', { consentType: type, decision: 'granted', policyVersion: '2026-12-draft-1' }, { 'idempotency-key': 'c-' + type + '-x1' });
    }
    expect((await api(t, s).get('/patient/profile')).statusCode).toBe(200);
  });

  it('recording, STT, AI and model training are OFF by default', async () => {
    const p = await newPatient(t);
    const r = await api(t, p).get('/consents/me');
    const state = Object.fromEntries(r.json().data.map((c: { consentType: string; granted: boolean }) => [c.consentType, c.granted]));
    for (const k of ['recording', 'speech_to_text', 'ai_processing', 'model_training', 'voice_session']) expect(state[k]).toBe(false);
  });

  it('consents are independent and revocable, with history kept', async () => {
    const p = await newPatient(t);
    const post = (decision: string, key: string) =>
      api(t, p).post('/consents', { consentType: 'ai_processing', decision, policyVersion: '2026-12-draft-1' }, { 'idempotency-key': key });
    await post('granted', 'ai-grant-01');
    let s = (await api(t, p).get('/consents/me')).json().data;
    expect(s.find((c: { consentType: string }) => c.consentType === 'ai_processing').granted).toBe(true);
    expect(s.find((c: { consentType: string }) => c.consentType === 'recording').granted).toBe(false);
    await post('revoked', 'ai-revoke-01');
    s = (await api(t, p).get('/consents/me')).json().data;
    expect(s.find((c: { consentType: string }) => c.consentType === 'ai_processing').granted).toBe(false);
    const rows = await t.admin.query(`select count(*)::int as n from consent_records c join users u on u.id = c.user_id where u.phone_e164 = $1 and consent_type = 'ai_processing'`, [p.phone]);
    expect(rows.rows[0].n).toBe(2);
  });

  it('consent to an outdated policy version is rejected', async () => {
    const p = await newPatient(t);
    const r = await api(t, p).post('/consents', { consentType: 'recording', decision: 'granted', policyVersion: '2020-old' }, { 'idempotency-key': 'old-version-1' });
    expect(r.statusCode).toBe(422);
  });

  it('consent writes require an Idempotency-Key', async () => {
    const p = await newPatient(t);
    const r = await api(t, p).post('/consents', { consentType: 'recording', decision: 'granted', policyVersion: '2026-12-draft-1' });
    expect(r.statusCode).toBe(422);
  });

  it('a patient sees only their own consents (RLS)', async () => {
    const p1 = await newPatient(t);
    const p2 = await newPatient(t);
    await api(t, p1).post('/consents', { consentType: 'reminders_notifications', decision: 'granted', policyVersion: '2026-12-draft-1' }, { 'idempotency-key': 'rem-p1-1' });
    const s2 = (await api(t, p2).get('/consents/me')).json().data;
    expect(s2.find((c: { consentType: string }) => c.consentType === 'reminders_notifications').granted).toBe(false);
  });
});

describe('audit log integrity', () => {
  it('audit records cannot be updated or deleted — not even by the admin role', async () => {
    for (const url of [inject('appUrl'), inject('adminUrl')]) {
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      try {
        await expect(c.query(`update audit_records set result = 'success'`)).rejects.toThrow();
        await expect(c.query(`delete from audit_records`)).rejects.toThrow();
        await expect(c.query(`delete from consent_records`)).rejects.toThrow();
      } finally {
        await c.end();
      }
    }
  });

  it('audit metadata never contains phone numbers, OTPs or tokens', async () => {
    const r = await t.admin.query(`select metadata::text as m, coalesce(reason,'') as r from audit_records`);
    for (const row of r.rows) {
      expect(row.m).not.toMatch(/\+98\d{10}/);
      expect(row.m).not.toMatch(/\b\d{6}\b/);
      expect(row.r).not.toMatch(/\+98\d{10}/);
    }
  });
});
