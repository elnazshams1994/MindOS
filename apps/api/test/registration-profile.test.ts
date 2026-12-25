// Sign-up completion: required and optional profile fields after the consents. All data is synthetic.
import { birthYearAllowed } from '../src/modules/identity/routes.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROFILE, activeCare, activeMembershipId, api, makeApp, newPatient, setupTherapist, type TestCtx } from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const pending = async (s: Parameters<typeof api>[1]) => (await api(t, s).get('/me')).json().data.activeMembership.profilePending;

describe('registration profile', () => {
  it('a new patient is held at the profile step until the required fields are saved', async () => {
    const p = await newPatient(t, 'clinic-a', { profile: false });
    expect(await pending(p)).toBe(true);
    const blocked = await api(t, p).get('/appointments/mine');
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PROFILE_REQUIRED');
    // Own profile, own data and the clinic's contact details stay reachable.
    for (const url of ['/patient/profile', '/consents/me', '/clinic/info', '/me/data-export']) {
      expect((await api(t, p).get(url)).statusCode, url).toBe(200);
    }
    expect((await api(t, p).put('/patient/profile', PROFILE)).statusCode).toBe(200);
    expect(await pending(p)).toBe(false);
    expect((await api(t, p).get('/appointments/mine')).statusCode).toBe(200);
  });

  it.each(Object.keys(PROFILE))('%s is required', async (field) => {
    const p = await newPatient(t, 'clinic-a', { profile: false });
    for (const v of [undefined, null, field === 'birthYear' ? 2999 : '  ']) {
      const r = await api(t, p).put('/patient/profile', { ...PROFILE, [field]: v });
      expect(r.statusCode).toBe(422);
      expect(r.json().error.details[0].field).toBe(field);
    }
    expect(await pending(p)).toBe(true);
  });

  it('the birth year must give an age from 5 to 100, by the Jalali year', () => {
    const allowed = (jalali: number, now: string) => birthYearAllowed(jalali + 621, new Date(now));
    // 1405, including the winter months when the Gregorian year is already 2027.
    for (const now of ['2026-12-25T09:00:00Z', '2027-02-01T09:00:00Z']) {
      expect([1304, 1305, 1400, 1401, 1405, 1406].map((y) => allowed(y, now))).toEqual([false, true, true, false, false, false]);
    }
    expect(allowed(1401, '2027-04-01T09:00:00Z')).toBe(true); // 1406
  });

  it('optional fields may be left out, are stored when given, and can be cleared', async () => {
    const p = await newPatient(t);
    expect((await api(t, p).get('/patient/profile')).json().data).toEqual({ ...PROFILE, gender: null, city: null, address: null, referrer: null });
    const extra = { gender: 'female', city: 'تهران', address: 'خیابان آزمایشی ۱', referrer: 'یک دوست' };
    expect((await api(t, p).put('/patient/profile', { ...PROFILE, ...extra })).json().data).toEqual({ ...PROFILE, ...extra });
    expect(JSON.parse((await api(t, p).get('/me/data-export')).body).profile).toMatchObject(extra);
    await api(t, p).put('/patient/profile', { ...PROFILE, ...extra, address: '' });
    expect((await api(t, p).get('/patient/profile')).json().data.address).toBeNull();
  });

  it('memberships from before this step are not held back', async () => {
    const p = await newPatient(t, 'clinic-a', { profile: false });
    await t.admin.query(`update clinic_memberships set profile_pending = false where id = $1`, [await activeMembershipId(t, p)]);
    expect((await api(t, p).get('/appointments/mine')).statusCode).toBe(200);
  });

  it('the therapist sees the clinical background but not the address or referrer', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    await api(t, p).put('/patient/profile', { ...PROFILE, address: 'خیابان آزمایشی ۱', referrer: 'یک دوست' });
    await activeCare(t, p, th, 0);
    const cases = (await api(t, th.s).get('/cases')).json().data;
    const patient = (await api(t, th.s).get('/cases/' + cases[0].id)).json().data.patient;
    expect(patient).toEqual({ ...PROFILE, gender: null });
  });
});
