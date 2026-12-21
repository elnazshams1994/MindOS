// Patient panel completion: clinic profile (L1) and pre-session forms (L3). All data is synthetic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MANAGER_A, MANAGER_B, api, loginAs, makeApp, newPatient, newStaff, requestAndSelect, setupTherapist, slots, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const info = {
  phone: '021-8800 1234', address: 'تهران، خیابان آزمایشی ۱', mapUrl: 'https://maps.example.test/clinic-a', hours: 'شنبه تا پنج‌شنبه ۹ تا ۲۰',
  about: 'کلینیک آزمایشی', services: ['مشاوره فردی', 'زوج‌درمانی'], faq: [{ q: 'جلسه چقدر است؟', a: '۵۰ دقیقه' }],
  cancellationNote: 'لغو دیرهنگام نیمی از هزینه را دارد.',
};
const intake = { reason: 'اضطراب در محیط کار (آزمایشی)', hopes: 'آرام‌تر شدن', previousTherapy: 'none',
  medications: '', medicalConditions: '', emergencyContactName: 'مریم', emergencyContactPhone: '09120000000' };

let n = 0;
/** Patient who chose a therapist: the care relationship is pending, the first session booked. */
async function chosen() {
  const th = await setupTherapist(t);
  const p = await newPatient(t);
  const sl = (await slots(t, p, th.id))[n++ % 5]!;
  const sel = await requestAndSelect(t, p, th.id, sl.start);
  expect(sel.statusCode).toBe(201);
  return { th, p, careId: sel.json().data.careRelationshipId as string };
}

describe('clinic profile', () => {
  it('manager edits, every member reads with the enforced cancellation window, nobody else writes', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).put('/clinic/info', info)).statusCode).toBe(200);
    const p = await newPatient(t);
    const r = await api(t, p).get('/clinic/info');
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toMatchObject({ ...info, cancellationWindowHours: 24 });
    expect(typeof r.json().data.name).toBe('string');
    expect((await api(t, p).put('/clinic/info', info)).statusCode).toBe(403);
    const rec = await newStaff(t, 'reception');
    expect((await api(t, rec).put('/clinic/info', info)).statusCode).toBe(403);
    expect((await api(t, rec).get('/clinic/info')).statusCode).toBe(200);
  });

  it('rejects unsafe values (http map link, bad phone) without echoing them', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const bad = await api(t, mgr).put('/clinic/info', { ...info, mapUrl: 'http://maps.example.test/x' });
    expect(bad.statusCode).toBe(422);
    expect(bad.body).not.toContain('maps.example.test/x');
    expect((await api(t, mgr).put('/clinic/info', { ...info, phone: '<script>' })).statusCode).toBe(422);
  });

  it('is tenant-isolated: another clinic sees its own profile only', async () => {
    const mgrB = await loginAs(t, MANAGER_B, 'clinic_manager');
    const r = await api(t, mgrB).get('/clinic/info');
    expect(r.statusCode).toBe(200);
    expect(r.json().data.address).not.toBe(info.address);
  });
});

describe('pre-session forms', () => {
  it('patient submits; answers are encrypted at rest; GAD-7 score is computed by the server', async () => {
    const { p } = await chosen();
    expect((await api(t, p).put('/me/forms/intake', { answers: intake })).statusCode).toBe(200);
    expect((await api(t, p).put('/me/forms/gad7', { answers: { items: [1, 2, 1, 0, 3, 1, 2] } })).statusCode).toBe(200);
    // A client-sent score is not accepted (strict schema).
    expect((await api(t, p).put('/me/forms/gad7', { answers: { items: [0, 0, 0, 0, 0, 0, 0], score: 21 } })).statusCode).toBe(422);
    expect((await api(t, p).put('/me/forms/gad7', { answers: { items: [4, 0, 0, 0, 0, 0, 0] } })).statusCode).toBe(422);

    const mine = (await api(t, p).get('/me/forms')).json().data as { kind: string; answers: Record<string, unknown>; band?: string }[];
    expect(mine.map((f) => f.kind)).toEqual(['gad7', 'intake']);
    expect(mine[0]).toMatchObject({ answers: { score: 10 }, band: 'moderate' });
    expect(mine[1]!.answers.reason).toBe(intake.reason);

    const raw = (await t.admin.query(`select answers_enc from intake_forms where kind = 'intake' order by submitted_at desc limit 1`)).rows[0];
    expect(Buffer.from(raw.answers_enc).toString('utf8')).not.toContain('اضطراب');
  });

  it('shows the emergency lines when the intake text suggests a crisis', async () => {
    const { p } = await chosen();
    const r = await api(t, p).put('/me/forms/intake', { answers: { ...intake, reason: 'به خودکشی فکر می‌کنم' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().data.crisis.resources.length).toBeGreaterThan(0);
    expect((await api(t, p).put('/me/forms/intake', { answers: intake })).json().data.crisis).toBeNull();
  });

  it('resubmitting replaces the answers and bumps the version', async () => {
    const { p } = await chosen();
    await api(t, p).put('/me/forms/intake', { answers: intake });
    await api(t, p).put('/me/forms/intake', { answers: { ...intake, reason: 'دلیل تازه (آزمایشی)' } });
    const mine = (await api(t, p).get('/me/forms')).json().data;
    expect(mine).toHaveLength(1);
    expect(mine[0].answers.reason).toBe('دلیل تازه (آزمایشی)');
    const v = (await t.admin.query(`select max(version)::int as v from intake_forms where kind = 'intake'`)).rows[0].v;
    expect(v).toBeGreaterThanOrEqual(2);
  });

  it('the chosen therapist reads them (audited); another therapist gets 404 (audited denial)', async () => {
    const { p, th, careId } = await chosen();
    await api(t, p).put('/me/forms/intake', { answers: intake });
    const r = await api(t, th.s).get(`/care-relationships/${careId}/forms`);
    expect(r.statusCode).toBe(200);
    expect(r.json().data[0].answers.reason).toBe(intake.reason);
    const reads = (await t.admin.query(
      `select count(*)::int as n from audit_records where action = 'intake.form.read' and result = 'success' and resource_id = $1`, [careId])).rows[0].n;
    expect(reads).toBe(1);

    const other = await setupTherapist(t);
    expect((await api(t, other.s).get(`/care-relationships/${careId}/forms`)).statusCode).toBe(404);
    const denied = (await t.admin.query(
      `select count(*)::int as n from audit_records where action = 'intake.form.read' and result = 'denied' and resource_id = $1`, [careId])).rows[0].n;
    expect(denied).toBe(1);
  });

  it('RLS: another patient, reception and the manager cannot see a patient\'s forms', async () => {
    const { p } = await chosen();
    await api(t, p).put('/me/forms/intake', { answers: intake });
    const other = await newPatient(t);
    expect((await api(t, other).get('/me/forms')).json().data).toEqual([]);
    const rec = await newStaff(t, 'reception');
    expect((await api(t, rec).get('/me/forms')).statusCode).toBe(403);
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).get('/me/forms')).statusCode).toBe(403);
  });

  it('are part of the patient\'s data export', async () => {
    const { p } = await chosen();
    await api(t, p).put('/me/forms/intake', { answers: intake });
    const r = await api(t, p).get('/me/data-export');
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).preSessionForms[0]).toMatchObject({ form: 'intake', answers: { reason: intake.reason } });
  });
});
