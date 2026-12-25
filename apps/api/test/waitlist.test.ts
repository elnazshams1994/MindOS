import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  MANAGER_A, MANAGER_B, acceptConsents, activeMembershipId, api, idem, login, loginAs, makeApp, newPatient, newPhone, newStaff, setupTherapist, slots,
  PROFILE, type Session, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
let desk: Session;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); desk = await newStaff(t, 'reception'); });
afterAll(async () => { await t.close(); });

const codeOf = async (id: string) => (await t.admin.query(`select link_code from therapist_profiles where membership_id = $1`, [id])).rows[0].link_code as string;
const queue = async (s: Session, state = 'open') => (await api(t, s).get(`/desk/waitlist?state=${state}`)).json().data as
  { entries: { id: string; patientMembershipId: string; therapistMembershipId: string; phone: string; status: string; source: string; weekdays: number[]; dayParts: string[]; mode: string; inCare: boolean }[]; averageWaitDays: number | null };
const entryOf = async (patientId: string, state = 'open') => (await queue(desk, state)).entries.find((e) => e.patientMembershipId === patientId);
const setTherapist = async (id: string, patch: Record<string, unknown>) => {
  const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
  const r = await api(t, mgr).put('/clinic/therapists/' + id, { isVisible: true, acceptingNewPatients: true, sessionFeeRials: 0, sessionMinutes: 50, ...patch });
  expect(r.statusCode).toBe(200);
};

describe("therapist's link", () => {
  it('shows the public profile without sign-in and nothing else', async () => {
    const th = await setupTherapist(t, { fee: 5_000_000 });
    const r = await api(t, null).get('/therapist-links/' + await codeOf(th.id));
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.json().data).sort()).toEqual(['acceptingNewPatients', 'allowPatientSelfRegistration', 'bio', 'clinicName', 'clinicSlug',
      'displayName', 'membershipId', 'sessionFeeRials', 'sessionMinutes', 'sessionModes', 'supportAreas', 'title']);
    expect(r.json().data).toMatchObject({ membershipId: th.id, clinicSlug: 'clinic-a', sessionFeeRials: 5_000_000 });
    expect((await api(t, th.s).get('/therapist/profile')).json().data.linkCode).toBe(await codeOf(th.id));
  });

  it('does not open for an unknown code, a hidden therapist or a suspended one', async () => {
    const th = await setupTherapist(t, { visible: false });
    const url = '/therapist-links/' + await codeOf(th.id);
    expect((await api(t, null).get(url)).statusCode).toBe(404);
    await setTherapist(th.id, {});
    expect((await api(t, null).get(url)).statusCode).toBe(200);
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).post(`/clinic/members/${th.id}/suspend`)).statusCode).toBe(200);
    expect((await api(t, null).get(url)).statusCode).toBe(404);
    expect((await api(t, null).get('/therapist-links/aaaaaaaaaa')).statusCode).toBe(404);
    expect((await api(t, null).get('/therapist-links/NOT-A-CODE')).statusCode).toBe(422);
  });

  it('a new visitor registers, waits with preferred times, and joining again only updates them', async () => {
    const th = await setupTherapist(t);
    const { clinicSlug, membershipId } = (await api(t, null).get('/therapist-links/' + await codeOf(th.id))).json().data;
    const s = await login(t, newPhone());
    expect((await api(t, s).post(`/clinics/${clinicSlug}/patient-registrations`)).statusCode).toBe(201);
    const body = { therapistMembershipId: membershipId, weekdays: [6, 1, 1], dayParts: ['evening'], mode: 'online' };
    expect((await api(t, s).post('/waitlist', body)).statusCode).toBe(403); // consents and profile come first
    await acceptConsents(t, s);
    await api(t, s).put('/patient/profile', PROFILE);
    expect((await api(t, s).post('/waitlist', body)).statusCode).toBe(201);
    const id = await activeMembershipId(t, s);
    const first = await entryOf(id);
    expect(first).toMatchObject({ weekdays: [6, 1], dayParts: ['evening'], mode: 'online', source: 'patient', status: 'waiting', inCare: false });
    expect((await api(t, s).post('/waitlist', { therapistMembershipId: membershipId, weekdays: [2] })).statusCode).toBe(200);
    expect(await entryOf(id)).toMatchObject({ id: first!.id, weekdays: [2], dayParts: [], mode: 'any' });
    expect((await api(t, s).post('/waitlist', { ...body, weekdays: [7] })).statusCode).toBe(422);
  });
});

describe('waiting list at the desk', () => {
  it('is only for the desk and only shows the own clinic', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    await api(t, p).post('/waitlist', { therapistMembershipId: th.id });
    const entry = (await entryOf(await activeMembershipId(t, p)))!;
    for (const s of [p, th.s]) {
      expect((await api(t, s).get('/desk/waitlist')).statusCode).toBe(403);
      expect((await api(t, s).post(`/desk/waitlist/${entry.id}/contact`)).statusCode).toBe(403);
      expect((await api(t, s).post(`/desk/waitlist/${entry.id}/remove`)).statusCode).toBe(403);
    }
    expect((await api(t, null).get('/desk/waitlist')).statusCode).toBe(401);
    const mgrB = await loginAs(t, MANAGER_B, 'clinic_manager');
    expect((await queue(mgrB)).entries.some((e) => e.id === entry.id)).toBe(false);
    expect((await api(t, mgrB).post(`/desk/waitlist/${entry.id}/contact`)).statusCode).toBe(404);
    expect((await api(t, mgrB).post(`/desk/waitlist/${entry.id}/remove`)).statusCode).toBe(404);
    const pB = await newPatient(t, 'clinic-b');
    expect((await api(t, desk).post('/desk/waitlist', { patientMembershipId: await activeMembershipId(t, pB), therapistMembershipId: th.id })).statusCode).toBe(404);
    expect((await t.admin.query(`select tenant_id from waitlist_entries where id = $1`, [entry.id])).rows[0].tenant_id).toBe(inject('tenants').a);
  });

  it('keeps the phone masked until it is opened, and records who opened it', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    await api(t, p).post('/waitlist', { therapistMembershipId: th.id });
    const e = (await entryOf(await activeMembershipId(t, p)))!;
    expect(e.phone).not.toContain(p.phone.slice(3, 10));
    const r = await api(t, desk).post(`/desk/waitlist/${e.id}/contact`);
    expect(r.json().data.phone).toBe(p.phone);
    const a = await t.admin.query(`select 1 from audit_records where action = 'waitlist.contact_view' and resource_id = $1 and result = 'success'`, [e.id]);
    expect(a.rowCount).toBe(1);
    expect((await api(t, desk).post(`/desk/waitlist/${e.id}/remove`)).statusCode).toBe(200);
    expect((await api(t, desk).post(`/desk/waitlist/${e.id}/contact`)).statusCode).toBe(404);
    expect((await entryOf(e.patientMembershipId, 'closed'))!.status).toBe('cancelled');
    expect((await api(t, p).get('/waitlist/mine')).json().data).toEqual([]);
  });

  it('the desk adds a walk-in for a full therapist and books them from the list', async () => {
    const th = await setupTherapist(t);
    await setTherapist(th.id, { acceptingNewPatients: false });
    const w = (await api(t, desk).post('/desk/patients', { phone: newPhone(), firstName: 'مینا', lastName: 'منتظر' })).json().data;
    const slot = (await slots(t, desk, th.id))[3]!;
    const booking = { patientMembershipId: w.membershipId, therapistMembershipId: th.id, start: slot.start, mode: 'in_person', firstSession: true };
    expect((await api(t, desk).post('/desk/appointments', booking, idem())).statusCode).toBe(409); // full, and not on the list
    expect((await api(t, desk).post('/desk/waitlist', { patientMembershipId: w.membershipId, therapistMembershipId: th.id, dayParts: ['morning'] })).statusCode).toBe(201);
    expect(await entryOf(w.membershipId)).toMatchObject({ source: 'reception', dayParts: ['morning'] });
    expect((await api(t, desk).post('/desk/appointments', booking, idem())).statusCode).toBe(201);
    expect(await entryOf(w.membershipId)).toBeUndefined();
    expect((await entryOf(w.membershipId, 'closed'))!.status).toBe('booked');
    expect((await queue(desk)).averageWaitDays).toBeGreaterThanOrEqual(0);
  });

  it("a patient's own first booking also ends the wait", async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    await api(t, p).post('/waitlist', { therapistMembershipId: th.id });
    const req = (await api(t, p).post('/therapy-requests', { supportAreas: ['stress'], preferredMode: 'any' })).json().data;
    const slot = (await slots(t, p, th.id))[2]!;
    expect((await api(t, p).post(`/therapy-requests/${req.id}/select`, { therapistMembershipId: th.id, start: slot.start, mode: 'in_person' }, idem())).statusCode).toBe(201);
    expect((await api(t, p).get('/waitlist/mine')).json().data).toEqual([]);
  });
});
