// Phase 2: therapist directory, matching, care relationships, scheduling, payment, notifications.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWorkerTick } from '../src/modules/notifications/worker.ts';
import {
  MANAGER_A, MANAGER_B, activeCare, api, idem, loginAs, makeApp, newPatient, newStaff, requestAndSelect,
  setupTherapist, slots, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const apptStatus = async (id: string) =>
  (await t.admin.query(`select status, payment_status, late_cancellation, cancel_reason from appointments where id = $1`, [id])).rows[0];

describe('therapist directory and matching', () => {
  it('hidden therapists are not shown to patients and their slots are not reachable', async () => {
    const hidden = await setupTherapist(t, { visible: false });
    const p = await newPatient(t);
    const list = (await api(t, p).get('/therapists')).json().data.map((x: { membershipId: string }) => x.membershipId);
    expect(list).not.toContain(hidden.id);
    expect((await api(t, p).get(`/therapists/${hidden.id}/slots`)).statusCode).toBe(404);
    // Staff still see them.
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).get('/therapists')).json().data.map((x: { membershipId: string }) => x.membershipId)).toContain(hidden.id);
  });

  it('rule-based matching ranks therapists by support-area overlap', async () => {
    const a = await setupTherapist(t, { areas: ['grief', 'trauma'] });
    const p = await newPatient(t);
    const r = await api(t, p).post('/therapy-requests', { supportAreas: ['grief', 'trauma'], preferredMode: 'online' });
    expect(r.statusCode).toBe(201);
    expect(r.json().data.matches[0].membershipId).toBe(a.id);
  });

  it('slots respect availability, lead time and session length', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const s = await slots(t, p, th.id);
    expect(s.length).toBeGreaterThan(10);
    const first = new Date(s[0]!.start).getTime();
    expect(first).toBeGreaterThan(Date.now() + 119 * 60_000);
    expect(new Date(s[0]!.end).getTime() - first).toBe(50 * 60_000);
  });
});

describe('care relationship and initial appointment', () => {
  it('select → pending; therapist accepts → active care, therapy case, confirmed appointment', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const sl = (await slots(t, p, th.id))[0]!;
    const sel = await requestAndSelect(t, p, th.id, sl.start);
    expect(sel.statusCode).toBe(201);
    const { appointmentId, careRelationshipId } = sel.json().data;
    expect((await apptStatus(appointmentId)).status).toBe('pending_confirmation');

    const pending = (await api(t, th.s).get('/care-relationships')).json().data;
    expect(pending.find((x: { id: string }) => x.id === careRelationshipId).supportAreas).toEqual(['anxiety']);

    expect((await api(t, th.s).post(`/care-relationships/${careRelationshipId}/accept`)).statusCode).toBe(200);
    expect((await apptStatus(appointmentId)).status).toBe('confirmed');
    const cases = await t.admin.query(`select count(*)::int as n from therapy_cases where care_relationship_id = $1`, [careRelationshipId]);
    expect(cases.rows[0].n).toBe(1);
    const n = (await api(t, p).get('/notifications')).json().data.map((x: { kind: string }) => x.kind);
    expect(n).toContain('appointment_confirmed');
  });

  it('declined care cancels the appointment and lets the patient choose again', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const sl = (await slots(t, p, th.id))[1]!;
    const sel = await requestAndSelect(t, p, th.id, sl.start);
    const { appointmentId, careRelationshipId } = sel.json().data;
    expect((await api(t, th.s).post(`/care-relationships/${careRelationshipId}/decline`)).statusCode).toBe(200);
    expect((await apptStatus(appointmentId)).cancel_reason).toBe('care_declined');
    const reqs = (await api(t, p).get('/therapy-requests/mine')).json().data.requests;
    expect(reqs[0].status).toBe('matched');
  });

  it('a therapist cannot accept another therapist\'s care request', async () => {
    const th1 = await setupTherapist(t);
    const th2 = await setupTherapist(t);
    const p = await newPatient(t);
    const sel = await requestAndSelect(t, p, th1.id, (await slots(t, p, th1.id))[2]!.start);
    expect((await api(t, th2.s).post(`/care-relationships/${sel.json().data.careRelationshipId}/accept`)).statusCode).toBe(404);
  });
});

describe('booking integrity', () => {
  it('no double booking: two patients racing for the same slot → exactly one wins', async () => {
    const th = await setupTherapist(t);
    const [p1, p2] = await Promise.all([newPatient(t), newPatient(t)]);
    const sl = (await slots(t, p1, th.id))[3]!;
    const [r1, r2] = await Promise.all([requestAndSelect(t, p1, th.id, sl.start), requestAndSelect(t, p2, th.id, sl.start)]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);
    const n = await t.admin.query(
      `select count(*)::int as n from appointments where therapist_membership_id = $1 and lower(period) = $2 and status <> 'cancelled'`,
      [th.id, sl.start]);
    expect(n.rows[0].n).toBe(1);
  });

  it('the database itself rejects overlapping appointments (exclusion constraint)', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const { appointmentId } = await activeCare(t, p, th, 0);
    await expect(t.admin.query(
      `insert into appointments (tenant_id, patient_membership_id, therapist_membership_id, care_relationship_id, appointment_type,
         mode, period, status) select tenant_id, patient_membership_id, therapist_membership_id, care_relationship_id, 'follow_up',
         mode, tstzrange(lower(period) + interval '10 minutes', upper(period) + interval '10 minutes'), 'confirmed'
         from appointments where id = $1`, [appointmentId],
    )).rejects.toThrow(/appointments_no_(therapist|patient)_overlap/);
  });

  it('booking outside availability is rejected', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const sl = (await slots(t, p, th.id))[0]!;
    const odd = new Date(new Date(sl.start).getTime() + 7 * 60_000).toISOString();
    expect((await requestAndSelect(t, p, th.id, odd)).statusCode).toBe(409);
    const night = new Date(new Date(sl.start).getTime() - 10 * 3600_000).toISOString();
    expect((await requestAndSelect(t, p, th.id, night)).statusCode).toBe(409);
  });

  it('follow-up booking requires an active care relationship', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const sl = (await slots(t, p, th.id))[5]!;
    expect((await api(t, p).post('/appointments', { therapistMembershipId: th.id, start: sl.start, mode: 'in_person' }, idem())).statusCode).toBe(403);
    await activeCare(t, p, th, 0);
    const sl2 = (await slots(t, p, th.id))[5]!;
    const r = await api(t, p).post('/appointments', { therapistMembershipId: th.id, start: sl2.start, mode: 'in_person' }, idem());
    expect(r.statusCode).toBe(201);
    expect(r.json().data.status).toBe('confirmed');
  });

  it('time off removes slots', async () => {
    const th = await setupTherapist(t);
    const before = await slots(t, th.s, th.id);
    const first = before[0]!;
    await api(t, th.s).post('/therapist/time-off', { start: first.start, end: new Date(new Date(first.start).getTime() + 86_400_000).toISOString() });
    const after = await slots(t, th.s, th.id);
    expect(after.some((s) => s.start === first.start)).toBe(false);
  });
});

describe('object-level access to appointments', () => {
  it('a patient cannot see or cancel another patient\'s appointment', async () => {
    const th = await setupTherapist(t);
    const p1 = await newPatient(t);
    const p2 = await newPatient(t);
    const { appointmentId } = await activeCare(t, p1, th, 0);
    expect((await api(t, p2).get('/appointments/mine')).json().data.map((a: { id: string }) => a.id)).not.toContain(appointmentId);
    expect((await api(t, p2).post(`/appointments/${appointmentId}/cancel`, {})).statusCode).toBe(404);
    expect((await apptStatus(appointmentId)).status).toBe('confirmed');
  });

  it('a therapist sees only their own schedule and cannot act on others\' appointments', async () => {
    const th1 = await setupTherapist(t);
    const th2 = await setupTherapist(t);
    const p = await newPatient(t);
    const { appointmentId } = await activeCare(t, p, th1, 0);
    const from = new Date().toISOString(), to = new Date(Date.now() + 20 * 86_400_000).toISOString();
    const sched = (await api(t, th2.s).get(`/schedule?from=${from}&to=${to}`)).json().data;
    expect(sched.map((a: { id: string }) => a.id)).not.toContain(appointmentId);
    expect((await api(t, th2.s).post(`/appointments/${appointmentId}/cancel`, {})).statusCode).toBe(404);
  });

  it('reception sees the clinic schedule (L2 only) but not therapy requests or care decisions', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const { appointmentId, careRelationshipId } = await activeCare(t, p, th, 0);
    const rec = await newStaff(t, 'reception');
    const from = new Date().toISOString(), to = new Date(Date.now() + 20 * 86_400_000).toISOString();
    const r = await api(t, rec).get(`/schedule?from=${from}&to=${to}`);
    expect(r.statusCode).toBe(200);
    const row = r.json().data.find((a: { id: string }) => a.id === appointmentId);
    expect(row).toBeDefined();
    expect(JSON.stringify(r.json())).not.toMatch(/supportAreas|anxiety/);
    expect((await api(t, rec).get('/care-relationships')).statusCode).toBe(403);
    expect((await api(t, rec).post(`/care-relationships/${careRelationshipId}/accept`)).statusCode).toBe(403);
    expect((await api(t, rec).get('/therapy-requests/mine')).statusCode).toBe(403);
  });

  it('a manager of another clinic cannot touch this clinic\'s therapists', async () => {
    const th = await setupTherapist(t);
    const mgrB = await loginAs(t, MANAGER_B, 'clinic_manager');
    const r = await api(t, mgrB).put(`/clinic/therapists/${th.id}`, { isVisible: false, acceptingNewPatients: false, sessionFeeRials: 0, sessionMinutes: 50 });
    expect(r.statusCode).toBe(404);
  });
});

describe('appointment lifecycle', () => {
  it('reception checks in; therapist completes; history is kept', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const { appointmentId } = await activeCare(t, p, th, 0);
    const rec = await newStaff(t, 'reception');
    expect((await api(t, th.s).post(`/appointments/${appointmentId}/check-in`)).statusCode).toBe(403);
    expect((await api(t, rec).post(`/appointments/${appointmentId}/check-in`)).statusCode).toBe(200);
    expect((await api(t, th.s).post(`/appointments/${appointmentId}/complete`)).statusCode).toBe(200);
    expect((await api(t, rec).post(`/appointments/${appointmentId}/cancel`, {})).statusCode).toBe(409);
    const ev = await t.admin.query(`select to_status from appointment_events where appointment_id = $1 order by occurred_at`, [appointmentId]);
    expect(ev.rows.map((r) => r.to_status)).toEqual(['pending_confirmation', 'confirmed', 'checked_in', 'completed']);
  });

  it('no-show cannot be recorded before the appointment starts', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const { appointmentId } = await activeCare(t, p, th, 0);
    expect((await api(t, th.s).post(`/appointments/${appointmentId}/no-show`)).statusCode).toBe(409);
  });

  it('reschedule cancels the old appointment and links the new one', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const { appointmentId } = await activeCare(t, p, th, 30);
    const target = (await slots(t, p, th.id))[40]!;
    const r = await api(t, p).post(`/appointments/${appointmentId}/reschedule`, { start: target.start, mode: 'in_person' }, idem());
    expect(r.statusCode).toBe(201);
    expect((await apptStatus(appointmentId)).cancel_reason).toBe('rescheduled');
    const next = await t.admin.query(`select rescheduled_from_id, status from appointments where id = $1`, [r.json().data.id]);
    expect(next.rows[0]).toEqual({ rescheduled_from_id: appointmentId, status: 'confirmed' });
  });

  it('waiting list patients are notified when a slot opens', async () => {
    const th = await setupTherapist(t);
    const p1 = await newPatient(t);
    const p2 = await newPatient(t);
    const { appointmentId } = await activeCare(t, p1, th, 0);
    expect((await api(t, p2).post('/waitlist', { therapistMembershipId: th.id })).statusCode).toBe(201);
    await api(t, p1).post(`/appointments/${appointmentId}/cancel`, {});
    const kinds = (await api(t, p2).get('/notifications')).json().data.map((x: { kind: string }) => x.kind);
    expect(kinds).toContain('waitlist_slot_open');
    expect((await api(t, p2).get('/waitlist/mine')).json().data[0].status).toBe('notified');
  });
});

describe('clinic B: cancellation policy, payment, reminders', () => {
  let mgr: Awaited<ReturnType<typeof loginAs>>;
  beforeAll(async () => {
    mgr = await loginAs(t, MANAGER_B, 'clinic_manager');
    const s = await api(t, mgr).put('/clinic/settings', {
      cancellationWindowHours: 168, minBookingLeadMinutes: 120, bookingHorizonDays: 30, bufferMinutes: 10,
      paymentMode: 'before_confirmation', paymentHoldMinutes: 30,
    });
    expect(s.statusCode).toBe(200);
    expect((await api(t, mgr).put('/clinic/payment-config', { provider: 'mock', isEnabled: true })).statusCode).toBe(200);
  });

  it('late cancellation by a patient is allowed but flagged', async () => {
    const th = await setupTherapist(t, { managerPhone: MANAGER_B });
    const p = await newPatient(t, 'clinic-b');
    const { appointmentId } = await activeCare(t, p, th, 0); // free therapist → no payment
    expect((await apptStatus(appointmentId)).status).toBe('confirmed');
    const r = await api(t, p).post(`/appointments/${appointmentId}/cancel`, {});
    expect(r.json().data.lateCancellation).toBe(true);
  });

  it('paid flow: hold → pay through gateway → verified server-side → confirmed; callback replay is harmless', async () => {
    const th = await setupTherapist(t, { managerPhone: MANAGER_B, fee: 15_000_000 });
    const p = await newPatient(t, 'clinic-b');
    const { appointmentId } = await activeCare(t, p, th, 0);
    expect(await apptStatus(appointmentId)).toMatchObject({ status: 'pending_confirmation', payment_status: 'pending' });

    const start = await api(t, p).post(`/appointments/${appointmentId}/payments`, undefined, idem());
    expect(start.statusCode).toBe(201);
    const authority = start.json().data.redirectUrl.split('/').pop();
    const done = await t.app.inject({ method: 'GET', url: `/api/v1/payments/mock-gateway/${authority}/complete?result=ok` });
    const cb = await t.app.inject({ method: 'GET', url: done.headers.location as string });
    expect(cb.headers.location).toContain('payment=ok');
    expect(await apptStatus(appointmentId)).toMatchObject({ status: 'confirmed', payment_status: 'paid' });

    const again = await t.app.inject({ method: 'GET', url: done.headers.location as string });
    expect(again.headers.location).toContain('payment=ok');
    const paid = await t.admin.query(`select count(*)::int as n from payments where appointment_id = $1 and status = 'paid'`, [appointmentId]);
    expect(paid.rows[0].n).toBe(1);
  });

  it('a forged "OK" callback without real payment does not confirm the appointment', async () => {
    const th = await setupTherapist(t, { managerPhone: MANAGER_B, fee: 15_000_000 });
    const p = await newPatient(t, 'clinic-b');
    const { appointmentId } = await activeCare(t, p, th, 0);
    const start = await api(t, p).post(`/appointments/${appointmentId}/payments`, undefined, idem());
    const authority = start.json().data.redirectUrl.split('/').pop();
    const cb = await t.app.inject({ method: 'GET', url: `/api/v1/payments/callback?authority=${authority}&Status=OK` });
    expect(cb.headers.location).toContain('payment=failed');
    expect(await apptStatus(appointmentId)).toMatchObject({ status: 'pending_confirmation', payment_status: 'pending' });
    const unknown = await t.app.inject({ method: 'GET', url: `/api/v1/payments/callback?authority=MOCK-doesnotexist&Status=OK` });
    expect(unknown.headers.location).toContain('payment=failed');
  });

  it('another patient cannot pay for (or see) someone else\'s appointment', async () => {
    const th = await setupTherapist(t, { managerPhone: MANAGER_B, fee: 15_000_000 });
    const p1 = await newPatient(t, 'clinic-b');
    const p2 = await newPatient(t, 'clinic-b');
    const { appointmentId } = await activeCare(t, p1, th, 0);
    expect((await api(t, p2).post(`/appointments/${appointmentId}/payments`, undefined, idem())).statusCode).toBe(404);
  });

  it('unpaid holds expire and free the slot', async () => {
    const th = await setupTherapist(t, { managerPhone: MANAGER_B, fee: 15_000_000 });
    const p = await newPatient(t, 'clinic-b');
    const sl = (await slots(t, p, th.id))[0]!;
    const { appointmentId } = await activeCare(t, p, th, 0);
    await t.admin.query(`update appointments set payment_due_at = now() - interval '1 minute' where id = $1`, [appointmentId]);
    const tick = await runWorkerTick(t.deps);
    expect(tick.expired).toBeGreaterThanOrEqual(1);
    expect(await apptStatus(appointmentId)).toMatchObject({ status: 'cancelled', cancel_reason: 'payment_timeout' });
    expect((await slots(t, p, th.id)).some((s) => s.start === sl.start)).toBe(true);
  });
});

describe('SMS notifications', () => {
  it('sent only with reminders consent and never contain clinical content', async () => {
    const th = await setupTherapist(t, { areas: ['depression'] });
    const withConsent = await newPatient(t);
    await api(t, withConsent).post('/consents', { consentType: 'reminders_notifications', decision: 'granted', policyVersion: '2026-12-draft-1' }, idem());
    const without = await newPatient(t);
    await activeCare(t, withConsent, th, 0);
    await activeCare(t, without, th, 3);
    // Drain the queue (each tick handles at most 50 messages).
    for (let i = 0; i < 20; i++) { const r = await runWorkerTick(t.deps); if (r.sent + r.skipped === 0) break; }

    const msgs = t.sms.sent.filter((m) => m.to === withConsent.phone);
    expect(msgs.some((m) => m.text.includes('تأیید'))).toBe(true);
    for (const m of msgs) expect(m.text).not.toMatch(/anxiety|depression|اضطراب|افسردگی/);
    expect(t.sms.sent.filter((m) => m.to === without.phone && !/کد ورود/.test(m.text))).toHaveLength(0);

    const reminders = await t.admin.query(
      `select count(*)::int as n from notifications n join users u on u.id = n.user_id
        where u.phone_e164 = $1 and n.kind = 'appointment_reminder' and n.status = 'pending'`, [withConsent.phone]);
    expect(reminders.rows[0].n).toBeGreaterThanOrEqual(1);
  });
});
