// Phase 6: manager dashboard & reports (L1/L2 only), platform owner, support access grants, retention, data-subject rights.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runRetentionTick } from '../src/modules/retention/engine.ts';
import type { MemoryObjectStore } from '../src/modules/voice/store.ts';
import {
  activeCare, api, idem, login, loginAs, makeApp, MANAGER_A, MANAGER_B, newPatient, newPlatformUser, newPhone, newStaff, setupTherapist,
  type Session, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const tenantOf = async (slug: string) => (await t.admin.query(`select id from tenants where slug = $1`, [slug])).rows[0].id as string;
const CLINICAL_KEYS = /"(body|text|content|transcript|note|notes|themes|plan|categories|title)"/;

const platformUser = (role: 'platform_owner' | 'platform_support'): Promise<Session> => newPlatformUser(t, role);

describe('clinic manager dashboard and reports', () => {
  it('eight aggregated widgets, for the clinic manager only, without clinical content', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const care = await activeCare(t, p, th, 0);
    const caseId = (await api(t, th.s).get('/cases')).json().data[0].id;
    await api(t, th.s).post(`/cases/${caseId}/messages`, { body: 'متن محرمانه‌ی آزمایشی' });

    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const r = await api(t, mgr).get('/clinic/dashboard');
    expect(r.statusCode).toBe(200);
    const d = r.json().data;
    expect(Object.keys(d).sort()).toEqual(['activity', 'alerts', 'appointmentStatus30d', 'business', 'health', 'therapists', 'today'].sort());
    expect(d.therapists.some((x: { id: string }) => x.id === th.id)).toBe(true);
    expect(d.activity.activeCare).toBeGreaterThan(0);
    expect(r.body).not.toContain('محرمانه');
    expect(r.body).not.toMatch(CLINICAL_KEYS);
    expect(care.appointmentId).toBeTruthy();

    for (const s of [th.s, p, await newStaff(t, 'reception')]) {
      expect((await api(t, s).get('/clinic/dashboard')).statusCode).toBe(403);
      expect((await api(t, s).get('/clinic/reports/appointments?from=2026-01-01&to=2026-12-31')).statusCode).toBe(403);
    }
    // Tenant isolation: clinic B's manager never sees clinic A's therapists.
    const mgrB = await loginAs(t, MANAGER_B, 'clinic_manager');
    const b = (await api(t, mgrB).get('/clinic/dashboard')).json().data;
    expect(b.therapists.some((x: { id: string }) => x.id === th.id)).toBe(false);
  });

  it('reports as JSON and XLSX, audited, with a bounded date range', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const year = new Date().getFullYear();
    const q = `from=${year}-01-01&to=${year}-12-31`;
    const j = await api(t, mgr).get(`/clinic/reports/appointments?${q}`);
    expect(j.statusCode).toBe(200);
    expect(j.json().data.columns.length).toBe(8);
    expect(j.json().data.rows.length).toBeGreaterThan(0);
    for (const kind of ['payments', 'intake']) expect((await api(t, mgr).get(`/clinic/reports/${kind}?${q}`)).statusCode).toBe(200);

    const x = await api(t, mgr).get(`/clinic/reports/appointments?${q}&format=xlsx`);
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    expect(x.rawPayload.subarray(0, 2).toString()).toBe('PK');

    expect((await api(t, mgr).get('/clinic/reports/appointments?from=2020-01-01&to=2026-01-01')).statusCode).toBe(422);
    expect((await api(t, mgr).get('/clinic/reports/clinical?from=2026-01-01&to=2026-02-01')).statusCode).toBe(422);
    const a = await t.admin.query(`select count(*)::int as n from audit_records where action = 'clinic.report.appointments' and metadata->>'format' = 'xlsx'`);
    expect(a.rows[0].n).toBeGreaterThan(0);
  });
});

describe('platform owner', () => {
  it('is refused to anyone not in platform_staff, including clinic managers', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    for (const url of ['/platform/tenants', '/platform/health', '/platform/me']) expect((await api(t, mgr).get(url)).statusCode).toBe(403);
    expect((await api(t, mgr).post('/platform/tenants', { slug: 'evil-clinic', name: 'Evil', managerPhone: '09351112233' })).statusCode).toBe(403);
    expect((await api(t, mgr).get('/me')).json().data.platformRole).toBeNull();
  });

  it('provisions a clinic and its manager, changes its status, sees technical status only', async () => {
    const owner = await platformUser('platform_owner');
    expect((await api(t, owner).get('/me')).json().data.platformRole).toBe('platform_owner');
    const managerPhone = newPhone();
    const slug = 'pilot-' + Math.random().toString(36).slice(2, 8);
    const r = await api(t, owner).post('/platform/tenants', { slug, name: 'کلینیک آزمایشی', managerPhone: '0' + managerPhone.slice(3), status: 'trial' });
    expect(r.statusCode).toBe(201);
    expect((await api(t, owner).post('/platform/tenants', { slug, name: 'تکراری', managerPhone: '0' + newPhone().slice(3) })).statusCode).toBe(409);

    const mgr = await loginAs(t, managerPhone, 'clinic_manager');
    expect((await api(t, mgr).get('/clinic/dashboard')).statusCode).toBe(200);
    const pol = await t.admin.query(`select count(*)::int as n from retention_policies where tenant_id = $1`, [r.json().data.tenantId]);
    expect(pol.rows[0].n).toBe(6);

    const list = (await api(t, owner).get('/platform/tenants')).json().data;
    const row = list.find((x: { slug: string }) => x.slug === slug);
    expect(row.managers).toBe(1);
    expect(JSON.stringify(list)).not.toMatch(/phone|\+98/);

    expect((await api(t, owner).post(`/platform/tenants/${row.id}/status`, { status: 'suspended' })).statusCode).toBe(200);
    expect((await api(t, mgr).get('/clinic/dashboard')).statusCode).toBe(403);
    await api(t, owner).post(`/platform/tenants/${row.id}/status`, { status: 'active' });

    const h = await api(t, owner).get('/platform/health');
    expect(h.statusCode).toBe(200);
    expect(h.json().data.migrations).toContain('006_admin_platform_retention.sql');
    expect(h.body).not.toMatch(CLINICAL_KEYS);

    // Platform staff have no clinic membership, so clinical routes are closed to them.
    expect((await api(t, owner).get('/cases')).statusCode).toBe(403);
    const support = await platformUser('platform_support');
    expect((await api(t, support).post('/platform/tenants', { slug: 'x-' + slug, name: 'X Clinic', managerPhone: '0' + newPhone().slice(3) })).statusCode).toBe(403);
    expect((await api(t, support).get('/platform/tenants')).statusCode).toBe(200);
  });
});

describe('support access grants', () => {
  it('ticket → request → manager approval → scoped, time-boxed read → audit → expiry and revoke', async () => {
    const tenantA = await tenantOf('clinic-a');
    const support = await platformUser('platform_support');
    const read = (scope: string) => api(t, support).get(`/platform/support/${tenantA}/${scope}`);

    const req = await api(t, support).post('/platform/support', { tenantId: tenantA, ticketRef: 'TCK-1042', reason: 'تنظیمات پیامک کار نمی‌کند', scope: 'members', durationMinutes: 30 });
    expect(req.statusCode).toBe(201);
    const id = req.json().data.id;
    expect((await read('members')).json().error.code).toBe('NO_ACTIVE_GRANT');

    const mgrB = await loginAs(t, MANAGER_B, 'clinic_manager');
    expect((await api(t, mgrB).post(`/clinic/support-access/${id}/approve`)).statusCode).toBe(404);
    expect((await api(t, (await setupTherapist(t)).s).get('/clinic/support-access')).statusCode).toBe(403);

    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const listed = (await api(t, mgr).get('/clinic/support-access')).json().data;
    expect(listed.requests.some((x: { id: string; status: string }) => x.id === id && x.status === 'pending')).toBe(true);
    expect((await api(t, mgr).post(`/clinic/support-access/${id}/approve`)).statusCode).toBe(200);
    expect((await api(t, mgr).post(`/clinic/support-access/${id}/approve`)).statusCode).toBe(409);

    const ok = await read('members');
    expect(ok.statusCode).toBe(200);
    const data = ok.json().data.data;
    expect(typeof data.patients).toBe('number');
    expect(data.staff.every((s: { phone: string; role: string }) => s.phone.includes('****') && s.role !== 'patient')).toBe(true);
    expect((await read('settings')).statusCode).toBe(403);   // another scope needs its own grant
    expect((await read('clinical')).statusCode).toBe(422);   // there is no clinical scope at all

    const log = (await api(t, mgr).get('/clinic/support-access')).json().data.accessLog;
    expect(log.some((l: { action: string; result: string }) => l.action === 'support.read.members' && l.result === 'success')).toBe(true);
    expect(log.some((l: { action: string; result: string }) => l.action === 'support.read.members' && l.result === 'denied')).toBe(true);

    await t.admin.query(`update support_access_requests set expires_at = now() - interval '1 minute' where id = $1`, [id]);
    expect((await read('members')).statusCode).toBe(403);

    const r2 = (await api(t, support).post('/platform/support', { tenantId: tenantA, ticketRef: 'TCK-1043', reason: 'بررسی برنامه', scope: 'schedule', durationMinutes: 15 })).json().data.id;
    await api(t, mgr).post(`/clinic/support-access/${r2}/approve`);
    expect((await read('schedule')).statusCode).toBe(200);
    expect((await read('schedule')).body).not.toMatch(/patient/);
    expect((await api(t, mgr).post(`/clinic/support-access/${r2}/revoke`)).statusCode).toBe(200);
    expect((await read('schedule')).statusCode).toBe(403);

    // Another support user cannot ride on someone else's grant.
    const other = await platformUser('platform_support');
    const r3 = (await api(t, support).post('/platform/support', { tenantId: tenantA, ticketRef: 'TCK-1044', reason: 'تنظیمات کلینیک', scope: 'settings', durationMinutes: 15 })).json().data.id;
    await api(t, mgr).post(`/clinic/support-access/${r3}/approve`);
    expect((await api(t, other).get(`/platform/support/${tenantA}/settings`)).statusCode).toBe(403);
    expect((await read('settings')).statusCode).toBe(200);
  });
});

describe('retention engine', () => {
  it('append-only tables stay append-only for the application role, even with the retention setting', async () => {
    const c = await t.pool.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.retention', 'on', true)`);
      await expect(c.query(`delete from audit_records where false or true`)).rejects.toThrow();
      await c.query('rollback');
    } finally { c.release(); }
  });

  it('purges old audio objects and message text per clinic policy; audit retention stays within 5–10 years', async () => {
    const th = await setupTherapist(t, { managerPhone: MANAGER_B });
    const p = await newPatient(t, 'clinic-b');
    const care = await activeCare(t, p, th, 1);
    const tenant = await tenantOf('clinic-b');
    const caseId = (await api(t, th.s).get('/cases')).json().data[0].id;
    const a = (await t.admin.query(`select patient_membership_id, therapist_membership_id from appointments where id = $1`, [care.appointmentId])).rows[0];
    const vs = (await t.admin.query(
      `insert into voice_sessions (tenant_id, appointment_id, patient_membership_id, therapist_membership_id, status, recording_state, recording_consent_version)
       values ($1,$2,$3,$4,'ended','stopped','v1') returning id`, [tenant, care.appointmentId, a.patient_membership_id, a.therapist_membership_id])).rows[0].id;
    const rid = (await t.admin.query(
      `insert into recordings (tenant_id, voice_session_id, therapy_case_id, mime_type, patient_consent_version, status, chunk_count, total_bytes, started_at, finalized_at)
       values ($1,$2,$3,'audio/webm','v1','available',1,10, now() - interval '200 days', now() - interval '200 days') returning id`, [tenant, vs, caseId])).rows[0].id;
    const key = `${tenant}/${rid}/0`;
    await (t.deps.objectStore as MemoryObjectStore).put(key, Buffer.alloc(10, 1));
    await t.admin.query(`insert into recording_chunks (recording_id, tenant_id, seq, bytes, sha256, object_key) values ($1,$2,0,10,$3,$4)`, [rid, tenant, Buffer.alloc(32), key]);

    const msg = await api(t, p).post(`/my-care/${caseId}/messages`, { body: 'پیام قدیمی آزمایشی' });
    const msgId = msg.json().data.id;
    await t.admin.query(`update messages set created_at = now() - interval '400 days' where id = $1`, [msgId]);

    const mgr = await loginAs(t, MANAGER_B, 'clinic_manager');
    expect((await api(t, mgr).put('/clinic/retention', { dataType: 'message', retainDays: 365 })).statusCode).toBe(200);
    expect((await api(t, mgr).put('/clinic/retention', { dataType: 'audit', retainDays: 30 })).statusCode).toBe(422);
    expect((await api(t, mgr).put('/clinic/retention', { dataType: 'backup', retainDays: 30 })).statusCode).toBe(422);
    await expect(t.admin.query(`update retention_policies set retain_days = 10 where tenant_id = $1 and data_type = 'audit'`, [tenant])).rejects.toThrow();

    const res = await runRetentionTick(t.deps);
    expect(res.audio).toBeGreaterThan(0);
    expect((t.deps.objectStore as MemoryObjectStore).objects.has(key)).toBe(false);
    const rec = (await t.admin.query(`select status, purged_at, (select count(*)::int from recording_chunks where recording_id = $1) as chunks from recordings where id = $1`, [rid])).rows[0];
    expect(rec.status).toBe('purged');
    expect(rec.chunks).toBe(0);
    const m = (await t.admin.query(`select length(body_enc) as len, purged_at from messages where id = $1`, [msgId])).rows[0];
    expect(m.len).toBe(0);
    expect(m.purged_at).not.toBeNull();
    expect(res.db.some((x) => x.tenant_id === tenant && x.data_type === 'message')).toBe(true);

    // Clinic A keeps messages (default policy: keep), so nothing there was touched.
    expect(res.db.some((x) => x.data_type === 'message' && x.tenant_id !== tenant)).toBe(false);
    const view = (await api(t, p).get(`/my-care/${caseId}/messages`));
    expect(view.statusCode).toBe(200);
    const runs = (await api(t, mgr).get('/clinic/retention')).json().data;
    expect(runs.runs.some((r: { dataType: string }) => r.dataType === 'audio')).toBe(true);
  });
});

describe('data-subject rights', () => {
  it('the patient exports their own data; deletion is decided by the clinic manager', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const care = await activeCare(t, p, th, 2);
    const caseId = (await api(t, p).get('/my-care')).json().data[0].id;
    await api(t, p).post(`/my-care/${caseId}/messages`, { body: 'سلام، این پیام آزمایشی است' });
    await api(t, p).post(`/my-care/${caseId}/progress`, { measure: 'mood', score: 6 });

    const ex = await api(t, p).get('/me/data-export');
    expect(ex.statusCode).toBe(200);
    expect(ex.headers['content-disposition']).toContain('attachment');
    const data = JSON.parse(ex.body);
    expect(data.messages.some((m: { text: string }) => m.text === 'سلام، این پیام آزمایشی است')).toBe(true);
    expect(data.scores[0].score).toBe(6);
    expect(data.consents.length).toBeGreaterThan(1);
    expect(data.appointments.length).toBeGreaterThan(0);
    expect(JSON.stringify(data)).not.toMatch(/clinical_note|content_enc|patient_note/);
    expect((await api(t, th.s).get('/me/data-export')).statusCode).toBe(403);

    const del = await api(t, p).post('/me/deletion-request');
    expect(del.statusCode).toBe(201);
    expect((await api(t, p).post('/me/deletion-request')).statusCode).toBe(409);
    const reqId = del.json().data.id;

    const mgrB = await loginAs(t, MANAGER_B, 'clinic_manager');
    expect((await api(t, mgrB).post(`/clinic/data-requests/${reqId}/approve`)).statusCode).toBe(404);
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const list = (await api(t, mgr).get('/clinic/data-requests')).json().data;
    expect(list.some((x: { id: string; kind: string }) => x.id === reqId && x.kind === 'deletion')).toBe(true);
    expect((await api(t, mgr).post(`/clinic/data-requests/${reqId}/approve`)).statusCode).toBe(200);
    expect((await api(t, mgr).post(`/clinic/data-requests/${reqId}/approve`)).statusCode).toBe(404);

    const after = (await t.admin.query(
      `select m.status, pp.first_name, pp.occupation, pp.marital_status, pp.address, (select status from appointments where id = $1) as appt
         from clinic_memberships m left join patient_profiles pp on pp.membership_id = m.id
        where m.id = (select patient_membership_id from appointments where id = $1)`, [care.appointmentId])).rows[0];
    expect(after.status).toBe('revoked');
    expect(after).toMatchObject({ first_name: null, occupation: null, marital_status: null, address: null });
    expect(after.appt).toBe('cancelled');
    expect((await api(t, p).get('/my-care')).statusCode).toBe(401);  // sessions of the closed account are revoked
  });
});

void idem;

describe('platform dashboards', () => {
  const PRIVATE = /"(patientId|phone|email|firstName|lastName|amount\w*|paid\w*|fee\w*)"|\+98/;

  it('owner: growth, weekly sessions and clinics to follow up, as counts only', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const care = await activeCare(t, p, th, 0);
    const owner = await platformUser('platform_owner');
    const get = async () => (await api(t, owner).get('/platform/dashboard')).json().data;
    const before = await get();
    // A session held 40 days ago belongs to the previous month and to one of the eight weekly blocks.
    await t.admin.query(`update appointments set status = 'completed', period = tstzrange(now() - interval '40 days', now() - interval '40 days' + interval '50 minutes') where id = $1`, [care.appointmentId]);
    const slug = 'dash-' + newPhone().slice(-7);
    const { tenantId } = (await api(t, owner).post('/platform/tenants', { slug, name: 'کلینیک بی‌درمانگر', managerPhone: '0' + newPhone().slice(3) })).json().data;

    const res = await api(t, owner).get('/platform/dashboard');
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(Object.keys(d).sort()).toEqual(['health', 'owner', 'role']);
    expect(d.owner.sessions.prev30d).toBe(before.owner.sessions.prev30d + 1);
    expect(d.owner.sessions.last30d).toBe(before.owner.sessions.last30d);
    expect(d.owner.sessions.weekly).toHaveLength(8);
    const sum = (x: typeof d) => x.owner.sessions.weekly.reduce((n: number, w: { count: number }) => n + w.count, 0);
    expect(sum(d)).toBe(sum(before) + 1);
    expect(d.owner.sessions.weekly[2].count).toBe(before.owner.sessions.weekly[2].count + 1); // days 35 to 41
    expect(d.owner.clinics.total).toBe(before.owner.clinics.total + 1);
    const flag = (x: typeof d) => x.owner.followUp.find((c: { id: string }) => c.id === tenantId)?.reason;
    expect(flag(d)).toBe('no_therapist');
    await api(t, owner).post(`/platform/tenants/${tenantId}/status`, { status: 'suspended' });
    expect(flag(await get())).toBe('suspended');
    expect(res.body).not.toMatch(PRIVATE);
    expect(res.body).not.toMatch(CLINICAL_KEYS);
  });

  it('support: own requests and clinics with technical trouble, never the owner view', async () => {
    const tenantB = await tenantOf('clinic-b');
    const support = await platformUser('platform_support');
    const other = await platformUser('platform_support');
    await api(t, other).post('/platform/support', { tenantId: tenantB, ticketRef: 'TCK-OTHER', reason: 'درخواست همکار دیگر', scope: 'settings', durationMinutes: 30 });
    await api(t, support).post('/platform/support', { tenantId: tenantB, ticketRef: 'TCK-MINE', reason: 'بررسی تنظیمات', scope: 'settings', durationMinutes: 30 });
    await t.admin.query(`insert into notifications (tenant_id, user_id, kind, channel, status) select $1, id, 'appointment_reminder', 'sms', 'failed' from users where phone_e164 = $2`, [tenantB, MANAGER_B]);

    const res = await api(t, support).get('/platform/dashboard');
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(Object.keys(d).sort()).toEqual(['health', 'role', 'support']);
    expect(d.support.mine).toEqual({ active: 0, pending: 1, last30d: 1 });
    expect(d.support.open.map((x: { ticketRef: string }) => x.ticketRef)).toEqual(['TCK-MINE']);
    expect(d.support.trouble.find((x: { id: string }) => x.id === tenantB).smsFailed24h).toBeGreaterThan(0);
    expect(res.body).not.toMatch(PRIVATE);
    expect(res.body).not.toMatch(CLINICAL_KEYS);

    // The database itself refuses the owner function to support staff.
    const { rows: [u] } = await t.admin.query(`select id from users where phone_e164 = $1`, [support.phone]);
    const c = await t.pool.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.user_id', $1, true)`, [u.id]);
      expect((await c.query(`select app.is_platform('platform_support') as ok`)).rows[0].ok).toBe(true);
      await expect(c.query(`select app.platform_owner_dashboard()`)).rejects.toMatchObject({ code: '42501' });
    } finally { await c.query('rollback'); c.release(); }
  });

  it('is closed to clinic managers and to anyone signed out', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).get('/platform/dashboard')).statusCode).toBe(403);
    expect((await api(t, null).get('/platform/dashboard')).statusCode).toBe(401);
  });
});
