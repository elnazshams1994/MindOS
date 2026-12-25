// Phase 3: field encryption, clinical access matrix, RLS defence in depth, summaries/memory, homework,
// messaging and the crisis path. All data is synthetic.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FieldCrypto, LocalKeyProvider } from '../src/lib/field-crypto.ts';
import { withTx } from '../src/lib/db.ts';
import { detectCrisis } from '../src/modules/clinical/crisis.ts';
import { runWorkerTick } from '../src/modules/notifications/worker.ts';
import {
  MANAGER_A, MANAGER_B, activeCare, activeMembershipId, api, loginAs, makeApp, newPatient, newStaff,
  setupTherapist, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

let slotN = 0;
/** Therapist + patient with an active care relationship; returns the therapy case id. */
async function careFixture() {
  const th = await setupTherapist(t);
  const p = await newPatient(t);
  const care = await activeCare(t, p, th, slotN++ % 5);
  const cases = (await api(t, th.s).get('/cases')).json().data as { id: string }[];
  expect(cases).toHaveLength(1);
  return { th, p, caseId: cases[0]!.id, ...care };
}

/** Moves an appointment into the past and marks it completed (time travel for tests). */
async function completeInPast(appointmentId: string) {
  await t.admin.query(
    `update appointments set period = tstzrange(now() - interval '3 hours', now() - interval '2 hours 10 minutes'), status = 'completed'
      where id = $1`, [appointmentId]);
}

const tenantOf = async (caseId: string) => (await t.admin.query(`select tenant_id from therapy_cases where id = $1`, [caseId])).rows[0].tenant_id;

describe('field-level encryption', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001';
  it('round-trips, binds to row/column/tenant (AAD), detects tampering and survives key rotation', async () => {
    const tid = (await t.admin.query(`select id from tenants limit 1`)).rows[0].id as string;
    const fc = t.deps.fieldCrypto;
    await withTx(t.pool, { tenantId: tid }, async (c) => {
      const ref = { tenantId: tid, table: 'clinical_notes', column: 'body', rowId: 'r1' };
      const blob = await fc.encrypt(c, ref, 'متن آزمایشی محرمانه');
      expect(blob.includes(Buffer.from('محرمانه'))).toBe(false);
      expect(await fc.decrypt(c, ref, blob)).toBe('متن آزمایشی محرمانه');
      await expect(fc.decrypt(c, { ...ref, rowId: 'r2' }, blob)).rejects.toThrow();
      await expect(fc.decrypt(c, { ...ref, column: 'other' }, blob)).rejects.toThrow();
      await expect(fc.decrypt(c, { ...ref, tenantId }, blob)).rejects.toThrow();
      const tampered = Buffer.from(blob); const last = tampered.length - 1; tampered.writeUInt8(tampered.readUInt8(last) ^ 1, last);
      await expect(fc.decrypt(c, ref, tampered)).rejects.toThrow();
      await fc.rotate(c, tid);
      const blob2 = await fc.encrypt(c, ref, 'بعد از چرخش');
      expect(blob2.subarray(1, 17).equals(blob.subarray(1, 17))).toBe(false); // new key id
      expect(await fc.decrypt(c, ref, blob)).toBe('متن آزمایشی محرمانه'); // old data still readable
      expect(await fc.decrypt(c, ref, blob2)).toBe('بعد از چرخش');
    });
  });

  it('a different KEK cannot unwrap the tenant data keys', async () => {
    const tid = (await t.admin.query(`select id from tenants limit 1`)).rows[0].id as string;
    const ref = { tenantId: tid, table: 'x', column: 'y', rowId: 'z' };
    const blob = await withTx(t.pool, { tenantId: tid }, (c) => t.deps.fieldCrypto.encrypt(c, ref, 'secret'));
    const other = new FieldCrypto(new LocalKeyProvider(randomBytes(32).toString('base64')));
    await expect(withTx(t.pool, { tenantId: tid }, (c) => other.decrypt(c, ref, blob))).rejects.toThrow();
  });

  it('clinical text is never stored in plaintext', async () => {
    const f = await careFixture();
    const marker = 'نشانگر-آزمایشی-' + Date.now();
    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/notes`, { body: marker })).statusCode).toBe(201);
    expect((await api(t, f.p).post(`/my-care/${f.caseId}/messages`, { body: marker })).statusCode).toBe(201);
    expect((await api(t, f.p).post('/private-notes', { body: marker })).statusCode).toBe(201);
    const needle = Buffer.from(marker, 'utf8');
    for (const [table, col] of [['clinical_note_versions', 'body_enc'], ['messages', 'body_enc'], ['patient_private_notes', 'body_enc']]) {
      const rows = (await t.admin.query(`select ${col} as b from ${table}`)).rows as { b: Buffer }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some((r) => r.b.includes(needle))).toBe(false);
    }
    // Nor in the audit trail.
    const a = await t.admin.query(`select count(*)::int as n from audit_records where metadata::text like $1 or coalesce(reason,'') like $1`, [`%${marker}%`]);
    expect(a.rows[0].n).toBe(0);
  });
});

describe('clinical access matrix', () => {
  it('only the therapist of the case can open it; others get 404/403 and denials are audited', async () => {
    const f = await careFixture();
    const otherTherapist = await setupTherapist(t);
    const reception = await newStaff(t, 'reception');
    const manager = await loginAs(t, MANAGER_A, 'clinic_manager');
    const otherClinicTherapist = await setupTherapist(t, { managerPhone: MANAGER_B });

    expect((await api(t, f.th.s).get(`/cases/${f.caseId}`)).statusCode).toBe(200);
    expect((await api(t, otherTherapist.s).get(`/cases/${f.caseId}`)).statusCode).toBe(404);
    expect((await api(t, otherTherapist.s).post(`/cases/${f.caseId}/notes`, { body: 'x' })).statusCode).toBe(404);
    expect((await api(t, otherClinicTherapist.s).get(`/cases/${f.caseId}`)).statusCode).toBe(404);
    expect((await api(t, reception).get(`/cases/${f.caseId}`)).statusCode).toBe(403);
    expect((await api(t, manager).get(`/cases/${f.caseId}`)).statusCode).toBe(403);
    expect((await api(t, manager).get('/therapist/dashboard')).statusCode).toBe(403);
    expect((await api(t, f.p).get(`/cases/${f.caseId}`)).statusCode).toBe(403); // patient cannot use therapist routes

    const otherPatient = await newPatient(t);
    expect((await api(t, otherPatient).get(`/my-care/${f.caseId}`)).statusCode).toBe(404);
    expect((await api(t, otherPatient).post(`/my-care/${f.caseId}/messages`, { body: 'x' })).statusCode).toBe(404);
    expect((await api(t, otherTherapist.s).get('/cases')).json().data).toHaveLength(0);

    const denied = await t.admin.query(
      `select count(*)::int as n from audit_records where action = 'clinical.case.access' and result = 'denied' and resource_id = $1`, [f.caseId]);
    expect(denied.rows[0].n).toBeGreaterThanOrEqual(3);
  });

  it('the database itself hides clinical rows from non-parties (RLS defence in depth)', async () => {
    const f = await careFixture();
    await api(t, f.th.s).post(`/cases/${f.caseId}/notes`, { body: 'یادداشت' });
    await api(t, f.p).post('/private-notes', { body: 'خصوصی' });
    const tenantId = await tenantOf(f.caseId);
    const users = await t.admin.query<{ id: string; user_id: string; role: string }>(
      `select id, user_id, role from clinic_memberships where tenant_id = $1`, [tenantId]);
    const mgr = users.rows.find((m) => m.role === 'clinic_manager')!;
    const thId = f.th.id;
    const th = users.rows.find((m) => m.id === thId)!;
    const pid = await activeMembershipId(t, f.p);
    const pt = users.rows.find((m) => m.id === pid)!;

    const count = (ctx: { membershipId: string; userId: string }, sql: string) =>
      withTx(t.pool, { tenantId, ...ctx }, async (c) => (await c.query(sql, [f.caseId])).rows[0].n as number);
    const notesSql = `select count(*)::int as n from clinical_notes where therapy_case_id = $1`;

    expect(await count({ membershipId: th.id, userId: th.user_id }, notesSql)).toBe(1);
    expect(await count({ membershipId: mgr.id, userId: mgr.user_id }, notesSql)).toBe(0);
    expect(await count({ membershipId: pt.id, userId: pt.user_id }, notesSql)).toBe(0); // patients never see clinical notes
    // A membership id that is not the current user's is ignored.
    expect(await count({ membershipId: th.id, userId: mgr.user_id }, notesSql)).toBe(0);
    // Private notes: the therapist sees none of them.
    const privSql = `select count(*)::int as n from patient_private_notes where $1::uuid is not null`;
    expect(await count({ membershipId: th.id, userId: th.user_id }, privSql)).toBe(0);
    expect(await count({ membershipId: pt.id, userId: pt.user_id }, privSql)).toBe(1);
    // Patients cannot insert therapist-only rows directly.
    await expect(withTx(t.pool, { tenantId, membershipId: pt.id, userId: pt.user_id }, (c) =>
      c.query(`insert into clinical_notes (id, tenant_id, therapy_case_id, therapist_membership_id) values (gen_random_uuid(), $1, $2, $3)`,
        [tenantId, f.caseId, th.id]))).rejects.toThrow();
  });

  it('clinical history is append-only and messages cannot be deleted', async () => {
    const f = await careFixture();
    const tenantId = await tenantOf(f.caseId);
    await api(t, f.th.s).post(`/cases/${f.caseId}/notes`, { body: 'v1' });
    await api(t, f.p).post(`/my-care/${f.caseId}/messages`, { body: 'سلام' });
    const th = (await t.admin.query(`select user_id from clinic_memberships where id = $1`, [f.th.id])).rows[0].user_id;
    const ctx = { tenantId, membershipId: f.th.id, userId: th };
    await expect(withTx(t.pool, ctx, (c) => c.query(`update clinical_note_versions set version = 9 where therapy_case_id = $1`, [f.caseId]))).rejects.toThrow();
    await expect(withTx(t.pool, ctx, (c) => c.query(`delete from messages where therapy_case_id = $1`, [f.caseId]))).rejects.toThrow();
    await expect(t.admin.query(`delete from messages where therapy_case_id = $1`, [f.caseId])).rejects.toThrow(/append-only/);
  });

  it('writes need an active care relationship; reads remain after it ends', async () => {
    const f = await careFixture();
    await t.admin.query(`update care_relationships set status = 'ended' where id = $1`, [f.careRelationshipId]);
    expect((await api(t, f.th.s).get(`/cases/${f.caseId}`)).statusCode).toBe(200);
    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/notes`, { body: 'x' })).statusCode).toBe(409);
    expect((await api(t, f.p).post(`/my-care/${f.caseId}/messages`, { body: 'x' })).statusCode).toBe(409);
  });
});

describe('notes, summaries and therapy memory', () => {
  it('notes are versioned with optimistic concurrency', async () => {
    const f = await careFixture();
    const n = (await api(t, f.th.s).post(`/cases/${f.caseId}/notes`, { body: 'نسخه اول' })).json().data;
    expect((await api(t, f.th.s).put(`/cases/${f.caseId}/notes/${n.id}`, { body: 'نسخه دوم', expectedVersion: 1 })).statusCode).toBe(200);
    expect((await api(t, f.th.s).put(`/cases/${f.caseId}/notes/${n.id}`, { body: 'قدیمی', expectedVersion: 1 })).statusCode).toBe(409);
    const v = (await api(t, f.th.s).get(`/cases/${f.caseId}/notes/${n.id}/versions`)).json().data;
    expect(v.map((x: { body: string }) => x.body)).toEqual(['نسخه دوم', 'نسخه اول']);
    const c = (await api(t, f.th.s).get(`/cases/${f.caseId}`)).json().data;
    expect(c.notes[0].body).toBe('نسخه دوم');
  });

  it('summary flow: draft → under review → approved builds memory; only the shared takeaway reaches the patient', async () => {
    const f = await careFixture();
    const url = `/cases/${f.caseId}/sessions/${f.appointmentId}/summary`;
    const body = { content: { themes: 'موضوع آزمایشی', interventions: 'مداخله', plan: 'برنامه' }, patientNote: 'نکته برای مراجع' };
    expect((await api(t, f.th.s).put(url, body)).statusCode).toBe(409); // session not completed yet
    await completeInPast(f.appointmentId);
    const sm = (await api(t, f.th.s).put(url, body)).json().data;
    expect(sm.status).toBe('draft');
    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/summaries/${sm.id}/approve`)).statusCode).toBe(409); // must be reviewed first
    expect((await api(t, f.p).get(`/my-care/${f.caseId}`)).json().data.memory).toHaveLength(0);

    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/summaries/${sm.id}/submit`)).statusCode).toBe(200);
    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/summaries/${sm.id}/approve`, { shareWithPatient: false })).json().data.status).toBe('approved');
    expect((await api(t, f.th.s).put(url, body)).statusCode).toBe(409); // approved is locked

    const mine = async () => (await api(t, f.p).get(`/my-care/${f.caseId}`)).json().data.memory as { content: string }[];
    expect(await mine()).toHaveLength(0); // not shared yet
    const memory = (await api(t, f.th.s).get(`/cases/${f.caseId}`)).json().data.memory as { id: string; kind: string }[];
    expect(memory.map((m) => m.kind).sort()).toEqual(['clinical_summary', 'session_takeaway']);
    const takeaway = memory.find((m) => m.kind === 'session_takeaway')!;
    const clinical = memory.find((m) => m.kind === 'clinical_summary')!;
    expect((await api(t, f.th.s).put(`/cases/${f.caseId}/memory/${clinical.id}`, { visibleToPatient: true })).statusCode).toBe(404);
    expect((await api(t, f.th.s).put(`/cases/${f.caseId}/memory/${takeaway.id}`, { visibleToPatient: true })).statusCode).toBe(200);
    const shared = await mine();
    expect(shared).toHaveLength(1);
    expect(shared[0]!.content).toBe('نکته برای مراجع');
    expect(JSON.stringify(shared)).not.toContain('موضوع آزمایشی');
  });

  it('hidden goals are not visible to the patient', async () => {
    const f = await careFixture();
    await api(t, f.th.s).post(`/cases/${f.caseId}/goals`, { horizon: 'short', title: 'هدف مشترک' });
    await api(t, f.th.s).post(`/cases/${f.caseId}/goals`, { horizon: 'long', title: 'هدف درمانگر', visibleToPatient: false });
    const goals = (await api(t, f.p).get(`/my-care/${f.caseId}`)).json().data.goals as { title: string }[];
    expect(goals.map((g) => g.title)).toEqual(['هدف مشترک']);
    expect((await api(t, f.th.s).get(`/cases/${f.caseId}`)).json().data.goals).toHaveLength(2);
  });
});

describe('homework and progress', () => {
  it('checklist homework: patient progress, late submission, therapist review, then locked', async () => {
    const f = await careFixture();
    const due = new Date(Date.now() - 3600_000).toISOString();
    const hw = (await api(t, f.th.s).post(`/cases/${f.caseId}/homework`,
      { kind: 'checklist', title: 'تمرین تنفس', checklist: ['صبح', 'شب'], dueAt: due })).json().data;
    const url = `/my-care/${f.caseId}/homework/${hw.id}`;
    expect((await api(t, f.p).put(url, { progress: [true, false] })).json().data.status).toBe('in_progress');
    const sub = (await api(t, f.p).put(url, { progress: [true, true], response: 'انجام شد', submit: true })).json().data;
    expect(sub).toMatchObject({ status: 'submitted', lateSubmission: true });
    expect((await api(t, f.p).put(url, { response: 'تغییر' })).statusCode).toBe(409);
    expect((await api(t, f.th.s).get('/therapist/dashboard')).json().data.homeworkToReview).toBe(1);
    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/homework/${hw.id}/review`, { feedback: 'عالی' })).statusCode).toBe(200);
    const h = (await api(t, f.p).get(`/my-care/${f.caseId}`)).json().data.homework[0];
    expect(h).toMatchObject({ status: 'reviewed', progress: [true, true], response: 'انجام شد', feedback: 'عالی', checklist: ['صبح', 'شب'] });
  });

  it('a saved note stays private to the patient until it is submitted', async () => {
    const f = await careFixture();
    const hw = (await api(t, f.th.s).post(`/cases/${f.caseId}/homework`,
      { kind: 'checklist', title: 'آرام‌سازی', instructions: 'هر شب', checklist: ['تنفس', 'نوشتن'] })).json().data;
    const url = `/my-care/${f.caseId}/homework/${hw.id}`;
    const seenBy = async (who: typeof f.p, path: string) => (await api(t, who).get(path)).json().data.homework[0];
    await api(t, f.p).put(url, { progress: [true, false], response: 'پیش‌نویس من' });
    expect(await seenBy(f.th.s, `/cases/${f.caseId}`)).toMatchObject({ status: 'in_progress', response: null, instructions: 'هر شب' });
    expect((await seenBy(f.p, `/my-care/${f.caseId}`)).response).toBe('پیش‌نویس من');
    await api(t, f.p).put(url, { submit: true });
    expect(await seenBy(f.th.s, `/cases/${f.caseId}`)).toMatchObject({ status: 'submitted', response: 'پیش‌نویس من' });
  });

  it('progress records from both parties', async () => {
    const f = await careFixture();
    expect((await api(t, f.p).post(`/my-care/${f.caseId}/progress`, { measure: 'mood', score: 4, note: 'روز سخت' })).statusCode).toBe(201);
    expect((await api(t, f.th.s).post(`/cases/${f.caseId}/progress`, { measure: 'anxiety', score: 6 })).statusCode).toBe(201);
    expect((await api(t, f.p).post(`/my-care/${f.caseId}/progress`, { measure: 'mood', score: 11 })).statusCode).toBe(422);
    const pr = (await api(t, f.th.s).get(`/cases/${f.caseId}`)).json().data.progress;
    expect(pr.map((x: { recordedBy: string }) => x.recordedBy)).toEqual(['patient', 'therapist']);
    expect(pr[0].note).toBe('روز سخت');
  });
});

describe('private notes', () => {
  it('only the patient can read, edit and delete them', async () => {
    const f = await careFixture();
    const n = (await api(t, f.p).post('/private-notes', { body: 'فقط من' })).json().data;
    expect((await api(t, f.p).put(`/private-notes/${n.id}`, { body: 'ویرایش' })).statusCode).toBe(200);
    expect((await api(t, f.p).get('/private-notes')).json().data[0].body).toBe('ویرایش');
    expect((await api(t, f.th.s).get('/private-notes')).statusCode).toBe(403);
    const other = await newPatient(t);
    expect((await api(t, other).get('/private-notes')).json().data).toHaveLength(0);
    expect((await api(t, other).put(`/private-notes/${n.id}`, { body: 'x' })).statusCode).toBe(404);
    expect((await api(t, other).del(`/private-notes/${n.id}`)).statusCode).toBe(404);
    expect((await api(t, f.p).del(`/private-notes/${n.id}`)).statusCode).toBe(200);
  });
});

describe('messaging and crisis path', () => {
  it('detects crisis language in Persian variants and not in ordinary text', () => {
    expect(detectCrisis('دیگه نمی‌خوام زنده باشم')).toContain('suicidal_ideation');
    expect(detectCrisis('ديگه ميخوام خودمو بکشم')).toContain('suicidal_ideation'); // Arabic yeh, no ZWNJ
    expect(detectCrisis('به فکر خودکشی افتادم')).toContain('suicidal_ideation');
    expect(detectCrisis('دیشب رگم رو زدم')).toContain('self_harm');
    expect(detectCrisis('سلام، جلسه‌ی بعد را می‌شود جابه‌جا کرد؟')).toEqual([]);
    expect(detectCrisis('این تمرین خیلی خسته‌ام کرد')).toEqual([]);
  });

  it('normal messages: thread, unread counts, read receipts', async () => {
    const f = await careFixture();
    expect((await api(t, f.p).post(`/my-care/${f.caseId}/messages`, { body: 'سلام دکتر' })).json().data.crisis).toBeNull();
    expect((await api(t, f.th.s).get('/therapist/dashboard')).json().data.unreadMessages).toBe(1);
    const thread = (await api(t, f.th.s).get(`/cases/${f.caseId}/messages`)).json().data;
    expect(thread.map((m: { body: string }) => m.body)).toEqual(['سلام دکتر']);
    expect((await api(t, f.th.s).get('/therapist/dashboard')).json().data.unreadMessages).toBe(0);
    await api(t, f.th.s).post(`/cases/${f.caseId}/messages`, { body: 'سلام، خوش آمدید' });
    const mine = (await api(t, f.p).get(`/my-care/${f.caseId}/messages`)).json();
    expect(mine.data).toHaveLength(2);
    expect(mine.meta.emergencyResources.length).toBeGreaterThan(0);
  });

  it('crisis message: resources to the patient at once, separate alert + content-free SMS to the therapist', async () => {
    const f = await careFixture();
    const r = (await api(t, f.p).post(`/my-care/${f.caseId}/messages`, { body: 'دیگه نمی‌خوام زنده باشم' })).json().data;
    expect(r.crisis.resources.map((x: { phone: string }) => x.phone)).toContain('123');

    const dash = (await api(t, f.th.s).get('/therapist/dashboard')).json().data;
    expect(dash.crisisAlerts).toHaveLength(1);
    expect(dash.crisisAlerts[0]).toMatchObject({ caseId: f.caseId, categories: ['suicidal_ideation'], status: 'open' });
    expect(JSON.stringify(dash.crisisAlerts)).not.toContain('زنده');
    // The patient does not see the triage flag.
    const pm = (await api(t, f.p).get(`/my-care/${f.caseId}/messages`)).json().data[0];
    expect(pm.crisisFlag).toBeUndefined();
    expect((await api(t, f.th.s).get(`/cases/${f.caseId}/messages`)).json().data[0].crisisFlag).toBe(true);

    // SMS goes out without the reminders consent and carries no content.
    const thPhone = f.th.s.phone;
    for (let i = 0; i < 20; i++) { const x = await runWorkerTick(t.deps); if (x.sent + x.skipped === 0) break; }
    const sms = t.sms.last(thPhone)!;
    expect(sms).toContain('فوری');
    expect(sms).not.toContain('زنده');

    const other = await setupTherapist(t);
    const alertId = dash.crisisAlerts[0].id;
    expect((await api(t, other.s).post(`/crisis-alerts/${alertId}/acknowledge`)).statusCode).toBe(404);
    expect((await api(t, f.th.s).post(`/crisis-alerts/${alertId}/acknowledge`)).json().data.status).toBe('acknowledged');
    expect((await api(t, f.th.s).post(`/crisis-alerts/${alertId}/resolve`)).json().data.status).toBe('resolved');
    expect((await api(t, f.th.s).get('/therapist/dashboard')).json().data.crisisAlerts).toHaveLength(0);
  });

  it('a patient cannot raise an alert for a case that is not theirs', async () => {
    const f = await careFixture();
    const other = await newPatient(t);
    const tenantId = await tenantOf(f.caseId);
    const om = await activeMembershipId(t, other);
    const ou = (await t.admin.query(`select user_id from clinic_memberships where id = $1`, [om])).rows[0].user_id;
    const msg = (await t.admin.query(`select id from messages limit 1`)).rows[0]?.id ?? '00000000-0000-4000-8000-000000000000';
    await expect(withTx(t.pool, { tenantId, membershipId: om, userId: ou }, (c) =>
      c.query(`select app.raise_crisis_alert($1, $2, array['suicidal_ideation'])`, [f.caseId, msg]))).rejects.toThrow();
  });
});

