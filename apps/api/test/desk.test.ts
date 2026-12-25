// Reception and cash desk: walk-in patients, first session at the desk, receipts, registers, isolation.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MANAGER_A, MANAGER_B, PROFILE, acceptConsents, activeCare, api, idem, loginAs, makeApp, newPatient, newPhone, newStaff, setupTherapist, slots, type Session, type TestCtx,
} from './helpers.ts';

const FEE = 5_000_000;
let t: TestCtx, desk: Session, mgr: Session, th: { s: Session; id: string };
beforeAll(async () => {
  t = await makeApp({ otpMaxPerWindow: 1000 });
  mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
  th = await setupTherapist(t, { fee: FEE });
});
beforeEach(async () => { desk = await newStaff(t, 'reception'); });
afterAll(async () => { await t.close(); });

const walkIn = (s: Session, phone = newPhone()) => api(t, s).post('/desk/patients', { phone, firstName: 'سارا', lastName: 'آزمایشی' });
async function open(s: Session, openingFloatRials = 0) {
  const r = await api(t, s).post('/desk/registers', { openingFloatRials });
  expect(r.statusCode).toBe(201);
  return r.json().data.id as string;
}
/** A walk-in with a first session booked at the desk. Not yet accepted by the therapist. */
async function booked() {
  const patient = (await walkIn(desk)).json().data.membershipId as string;
  const start = (await slots(t, desk, th.id))[0]!.start;
  const r = await api(t, desk).post('/desk/appointments', { patientMembershipId: patient, therapistMembershipId: th.id, start, mode: 'in_person', firstSession: true }, idem());
  expect(r.statusCode).toBe(201);
  return { patient, id: r.json().data.id as string };
}
const pay = (s: Session, id: string, amountRials: number, method = 'cash') => api(t, s).post(`/desk/appointments/${id}/payments`, { method, amountRials }, idem());
const current = async (s: Session) => (await api(t, s).get('/desk/registers/current')).json().data;
const appt = async (id: string) => (await t.admin.query(`select status, payment_status from appointments where id = $1`, [id])).rows[0];

describe('walk-in patients', () => {
  it('desk registers a patient, who still gives the consents at their own first sign-in', async () => {
    const phone = newPhone();
    const r = await walkIn(desk, phone);
    expect(r.statusCode).toBe(201);
    const again = await api(t, desk).post('/desk/patients', { phone, firstName: 'نام', lastName: 'دیگر' });
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ created: false, firstName: 'سارا', membershipId: r.json().data.membershipId });
    const found = await api(t, desk).get(`/desk/patients?q=${encodeURIComponent(phone)}`);
    expect(found.json().data).toHaveLength(1);
    const p = await loginAs(t, phone, 'patient');
    expect((await api(t, p).get('/appointments/mine')).json().error.code).toBe('CONSENT_REQUIRED');
  });

  it('after the consents a walk-in completes the registration profile, with the name already filled in', async () => {
    const phone = newPhone();
    await walkIn(desk, phone);
    const p = await loginAs(t, phone, 'patient');
    await acceptConsents(t, p);
    expect((await api(t, p).get('/me')).json().data.activeMembership).toMatchObject({ status: 'active', profilePending: true });
    expect((await api(t, p).get('/appointments/mine')).json().error.code).toBe('PROFILE_REQUIRED');
    expect((await api(t, p).get('/patient/profile')).json().data).toMatchObject({ firstName: 'سارا', lastName: 'آزمایشی', birthYear: null });
    expect((await api(t, p).put('/patient/profile', PROFILE)).statusCode).toBe(200);
    expect((await api(t, p).get('/appointments/mine')).statusCode).toBe(200);
    // Registering the same number again at the desk does not reopen the step.
    expect((await walkIn(desk, phone)).statusCode).toBe(200);
    expect((await api(t, p).get('/appointments/mine')).statusCode).toBe(200);
  });

  it('only the desk may register patients or use a register; a suspended account is refused', async () => {
    const p = await newPatient(t);
    for (const s of [p, th.s]) {
      expect((await walkIn(s)).statusCode).toBe(403);
      expect((await api(t, s).get('/desk/registers/current')).statusCode).toBe(403);
      expect((await api(t, s).post('/desk/registers', { openingFloatRials: 0 })).statusCode).toBe(403);
    }
    const phone = newPhone();
    const id = (await walkIn(desk, phone)).json().data.membershipId;
    await t.admin.query(`update clinic_memberships set status = 'suspended' where id = $1`, [id]);
    expect((await walkIn(desk, phone)).statusCode).toBe(409);
  });

  it('a first session waits for the therapist; accepting confirms it', async () => {
    const b = await booked();
    expect((await appt(b.id)).status).toBe('pending_confirmation');
    const start = (await slots(t, desk, th.id))[1]!.start;
    const second = await api(t, desk).post('/desk/appointments', { patientMembershipId: b.patient, therapistMembershipId: th.id, start, mode: 'in_person', firstSession: true }, idem());
    expect(second.statusCode).toBe(409);
    const cr = (await t.admin.query(`select care_relationship_id as id from appointments where id = $1`, [b.id])).rows[0].id;
    expect((await api(t, th.s).post(`/care-relationships/${cr}/accept`)).statusCode).toBe(200);
    expect((await appt(b.id)).status).toBe('confirmed');
  });

  it('cannot book a patient or therapist of another clinic', async () => {
    const other = await loginAs(t, MANAGER_B, 'clinic_manager');
    const foreign = (await walkIn(other)).json().data.membershipId;
    const start = (await slots(t, desk, th.id))[0]!.start;
    expect((await api(t, desk).post('/desk/appointments', { patientMembershipId: foreign, therapistMembershipId: th.id, start, mode: 'in_person', firstSession: true }, idem())).statusCode).toBe(404);
  });
});

describe('receipts', () => {
  it('needs an open register, accepts a split amount and never more than the fee', async () => {
    const b = await booked();
    expect((await pay(desk, b.id, FEE)).json().error.code).toBe('REGISTER_NOT_OPEN');
    await open(desk, 1_000_000);
    expect((await api(t, desk).post('/desk/registers', { openingFloatRials: 0 })).statusCode).toBe(409);
    expect((await pay(desk, b.id, FEE + 1)).json().error.code).toBe('AMOUNT_TOO_HIGH');
    expect((await pay(desk, b.id, 2_000_000)).json().data).toMatchObject({ remainingRials: 3_000_000, paymentStatus: 'not_required' });
    expect((await pay(desk, b.id, 3_000_000, 'card_terminal')).json().data).toMatchObject({ remainingRials: 0, paymentStatus: 'paid' });
    expect((await pay(desk, b.id, 1)).statusCode).toBe(409);
    expect(await current(desk)).toMatchObject({ cashRials: 2_000_000, cardRials: 3_000_000, expectedCashRials: 3_000_000, receipts: 2 });
  });

  it('two receipts at the same moment cannot exceed the fee', async () => {
    const b = await booked();
    await open(desk);
    const r = await Promise.all([pay(desk, b.id, FEE), pay(desk, b.id, FEE)]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 409]);
  });

  it('a slot held for online payment takes the full amount only, and is then confirmed', async () => {
    const p = await newPatient(t);
    const { appointmentId } = await activeCare(t, p, th, 4);
    await t.admin.query(`update appointments set status = 'pending_confirmation', payment_status = 'pending', payment_due_at = now() + interval '10 minutes' where id = $1`, [appointmentId]);
    await open(desk);
    expect((await pay(desk, appointmentId, 1000)).json().error.code).toBe('FULL_AMOUNT_REQUIRED');
    expect((await pay(desk, appointmentId, FEE)).statusCode).toBe(201);
    expect(await appt(appointmentId)).toEqual({ status: 'confirmed', payment_status: 'paid' });
  });

  it('a wrong entry is voided with a reason and stays visible', async () => {
    const b = await booked();
    await open(desk);
    const id = (await pay(desk, b.id, FEE)).json().data.id;
    const colleague = await newStaff(t, 'reception');
    expect((await api(t, colleague).post(`/desk/payments/${id}/void`, { reason: 'اشتباه' })).statusCode).toBe(404);
    expect((await api(t, desk).post(`/desk/payments/${id}/void`, { reason: 'مبلغ اشتباه' })).statusCode).toBe(200);
    expect((await api(t, desk).post(`/desk/payments/${id}/void`, { reason: 'مبلغ اشتباه' })).statusCode).toBe(409);
    expect((await appt(b.id)).payment_status).toBe('not_required');
    const reg = await current(desk);
    expect(reg).toMatchObject({ cashRials: 0, receipts: 0 });
    expect(reg.entries[0]).toMatchObject({ voided: true, voidReason: 'مبلغ اشتباه' });
    expect((await pay(desk, b.id, FEE, 'card_terminal')).statusCode).toBe(201);
  });

  it('a part payment follows the appointment when it is rescheduled', async () => {
    const b = await booked();
    await open(desk);
    await pay(desk, b.id, 2_000_000);
    const s = (await slots(t, desk, th.id))[6]!;
    const moved = await api(t, desk).post(`/appointments/${b.id}/reschedule`, { start: s.start, mode: 'in_person' }, idem());
    expect(moved.statusCode).toBe(201);
    expect((await pay(desk, moved.json().data.id, FEE)).json().error.code).toBe('AMOUNT_TOO_HIGH');
    expect((await pay(desk, moved.json().data.id, 3_000_000)).json().data.paymentStatus).toBe('paid');
  });

  it('cancelled after a split payment: each part is refunded, cash out of the register', async () => {
    const b = await booked();
    const reg = await open(desk);
    const cash = (await pay(desk, b.id, 2_000_000)).json().data.id;
    const card = (await pay(desk, b.id, 3_000_000, 'card_terminal')).json().data.id;
    expect((await api(t, desk).post(`/appointments/${b.id}/cancel`, { reason: 'clinic' })).statusCode).toBe(200);
    expect((await pay(desk, b.id, 1000)).statusCode).toBe(409);
    expect((await api(t, mgr).post(`/clinic/refunds/${cash}`, { decision: 'kept', fromRegisterId: reg })).statusCode).toBe(422);
    expect((await api(t, mgr).post(`/clinic/refunds/${cash}`, { decision: 'refunded', fromRegisterId: reg })).statusCode).toBe(200);
    expect((await appt(b.id)).payment_status).toBe('paid');
    expect((await api(t, mgr).post(`/clinic/refunds/${card}`, { decision: 'refunded' })).statusCode).toBe(200);
    expect((await appt(b.id)).payment_status).toBe('refunded');
    const r = await current(desk);
    expect(r).toMatchObject({ cashRials: 2_000_000, cardRials: 3_000_000, cashRefundRials: 2_000_000, expectedCashRials: 0 });
    expect(r.entries.map((e: { kind: string }) => e.kind).sort()).toEqual(['receipt', 'receipt', 'refund']);
  });
});

describe('registers', () => {
  it('closing compares counted and expected money, asks for a note, and is final', async () => {
    const b = await booked();
    const id = await open(desk, 500_000);
    const payment = (await pay(desk, b.id, FEE)).json().data.id;
    const close = (body: object) => api(t, desk).post(`/desk/registers/${id}/close`, body);
    expect((await close({ countedCashRials: FEE, countedCardRials: 0 })).json().error.code).toBe('REGISTER_NOTE_REQUIRED');
    const done = await close({ countedCashRials: FEE, countedCardRials: 0, note: 'کسری پول خرد' });
    expect(done.json().data).toMatchObject({ expectedCashRials: FEE + 500_000, countedCashRials: FEE, note: 'کسری پول خرد' });
    expect((await close({ countedCashRials: FEE, countedCardRials: 0 })).statusCode).toBe(409);
    expect((await api(t, desk).post(`/desk/payments/${payment}/void`, { reason: 'دیر شد' })).statusCode).toBe(409);
    await expect(t.admin.query(`update cash_registers set note = 'x' where id = $1`, [id])).rejects.toThrow(/closed cash register/);
    expect(await current(desk)).toBeNull();
  });

  it('yesterday\'s open register must be closed before taking money', async () => {
    const b = await booked();
    const id = await open(desk);
    await t.admin.query(`update cash_registers set business_date = business_date - 1 where id = $1`, [id]);
    expect((await pay(desk, b.id, FEE)).json().error.code).toBe('REGISTER_OLD');
    expect((await api(t, mgr).post(`/desk/registers/${id}/close`, { countedCashRials: 0, countedCardRials: 0 })).statusCode).toBe(200);
  });

  it('reception sees only their own registers, the manager sees the clinic\'s, another clinic sees none', async () => {
    const mine = await open(desk);
    const colleague = await newStaff(t, 'reception');
    const theirs = await open(colleague);
    const today = (await current(desk)).businessDate;
    const ids = async (s: Session) => (await api(t, s).get(`/desk/registers?from=${today}&to=${today}`)).json().data.map((r: { id: string }) => r.id);
    expect(await ids(desk)).toEqual([mine]);
    expect((await api(t, desk).get(`/desk/registers/${theirs}`)).statusCode).toBe(404);
    expect(await ids(mgr)).toEqual(expect.arrayContaining([mine, theirs]));
    const other = await loginAs(t, MANAGER_B, 'clinic_manager');
    expect(await ids(other)).toEqual([]);
    expect((await api(t, other).get(`/desk/registers/${mine}`)).statusCode).toBe(404);
  });
});

describe("the patient's own account", () => {
  it('lists what is left to pay and each payment, for the signed-in patient only', async () => {
    const p = await newPatient(t);
    const other = await newPatient(t);
    const patient = (await t.admin.query(`select m.id from clinic_memberships m join users u on u.id = m.user_id where u.phone_e164 = $1 and m.role = 'patient'`, [p.phone])).rows[0].id;
    const start = (await slots(t, desk, th.id))[0]!.start;
    const b = await api(t, desk).post('/desk/appointments', { patientMembershipId: patient, therapistMembershipId: th.id, start, mode: 'in_person', firstSession: true }, idem());
    const id = b.json().data.id as string;
    const mine = async (s: Session) => (await api(t, s).get('/payments/mine')).json().data;
    expect(await mine(p)).toMatchObject([{ appointmentId: id, feeRials: FEE, dueRials: FEE, payableOnline: false, payments: [] }]);

    await open(desk);
    const first = await pay(desk, id, 2_000_000);
    expect(first.statusCode).toBe(201);
    expect(await mine(p)).toMatchObject([{ dueRials: FEE - 2_000_000, payments: [{ amountRials: 2_000_000, method: 'cash', refunded: false }] }]);
    await pay(desk, id, 3_000_000, 'card_terminal');
    expect((await mine(p))[0]).toMatchObject({ dueRials: 0 });
    // A voided receipt is not a payment, and the amount is due again.
    await api(t, desk).post(`/desk/payments/${first.json().data.id}/void`, { reason: 'اشتباه ثبت شد' });
    const after = (await mine(p))[0];
    expect(after.dueRials).toBe(2_000_000);
    expect(after.payments).toHaveLength(1);

    // A cancelled session is no longer due, but the money already paid for it stays visible.
    await api(t, desk).post(`/appointments/${id}/cancel`, {});
    expect((await mine(p))[0]).toMatchObject({ status: 'cancelled', dueRials: 0, payments: [{ amountRials: 3_000_000 }] });

    expect(await mine(other)).toEqual([]);
    expect((await api(t, desk).get('/payments/mine')).statusCode).toBe(403);
    expect((await api(t, th.s).get('/payments/mine')).statusCode).toBe(403);
  });
});
