import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { inject } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/lib/config.ts';
import { TokenService } from '../src/lib/jwt.ts';
import { MemorySms } from '../src/modules/auth/sms.ts';
import { MockGateway } from '../src/modules/payments/gateway.ts';
import type { Deps } from '../src/lib/types.ts';
import { FieldCrypto, LocalKeyProvider } from '../src/lib/field-crypto.ts';
import { MemoryObjectStore } from '../src/modules/voice/store.ts';
import { DevLlmEngine, DevSttEngine } from '../src/modules/ai/engines.ts';

export const MANAGER_A = '+989120000101';
export const MANAGER_B = '+989120000201';

export interface TestCtx {
  app: FastifyInstance;
  sms: MemorySms;
  gateway: MockGateway;
  deps: Deps;
  pool: pg.Pool;
  admin: pg.Pool;
  close: () => Promise<void>;
}

export async function makeApp(overrides: { authRateLimitMax?: number; otpMaxPerWindow?: number; scanner?: Deps['scanner']; push?: Deps['push'] } = {}): Promise<TestCtx> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('appUrl'),
    JWT_SECRET: 'test-secret-test-secret-test-secret-test-secret',
    OTP_PEPPER: 'test-pepper-test-pepper',
    SMS_PROVIDER: 'memory',
    MINDOS_KEK: Buffer.alloc(32, 7).toString('base64'),
  });
  if (overrides.otpMaxPerWindow) config.otpMaxPerWindow = overrides.otpMaxPerWindow;
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 5 });
  const admin = new pg.Pool({ connectionString: inject('adminUrl'), max: 2 });
  const sms = new MemorySms();
  const gateway = new MockGateway(config.API_ORIGIN);
  const deps: Deps = {
    config, pool, sms, gateway, fieldCrypto: new FieldCrypto(new LocalKeyProvider(config.MINDOS_KEK!)), objectStore: new MemoryObjectStore(), ai: { stt: new DevSttEngine(), llm: new DevLlmEngine() }, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec),
    authRateLimitMax: overrides.authRateLimitMax ?? 10_000,
    globalRateLimitMax: 100_000,
    scanner: overrides.scanner,
    push: overrides.push,
  };
  const app = await buildApp(deps);
  return { app, sms, gateway, deps, pool, admin, close: async () => { await app.close(); await pool.end(); await admin.end(); } };
}

export function newPhone(): string {
  return '+98935' + String(randomInt(0, 10_000_000)).padStart(7, '0');
}

export function codeFrom(sms: MemorySms, phone: string): string {
  const text = sms.last(phone);
  const m = text?.match(/(\d{6})/);
  if (!m) throw new Error('no OTP sent to ' + phone);
  return m[1]!;
}

export interface Session {
  token: string;
  refreshCookie: string;
  phone: string;
}

export async function login(t: TestCtx, phone: string): Promise<Session> {
  const r1 = await t.app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone } });
  if (r1.statusCode !== 200) throw new Error('otp request failed ' + r1.body);
  const challengeId = r1.json().data.challengeId;
  const r2 = await t.app.inject({
    method: 'POST', url: '/api/v1/auth/otp/verify', payload: { challengeId, code: codeFrom(t.sms, phone) },
  });
  if (r2.statusCode !== 200) throw new Error('otp verify failed ' + r2.body);
  const cookie = r2.cookies.find((c) => c.name === 'mindos_rt')!;
  return { token: r2.json().data.accessToken, refreshCookie: cookie.value, phone };
}

export function api(t: TestCtx, s: Session | null) {
  const headers = (extra: Record<string, string> = {}) => ({ ...(s ? { authorization: `Bearer ${s.token}` } : {}), ...extra });
  return {
    get: (url: string, h?: Record<string, string>) => t.app.inject({ method: 'GET', url: '/api/v1' + url, headers: headers(h) }),
    post: (url: string, payload?: unknown, h?: Record<string, string>) =>
      t.app.inject({ method: 'POST', url: '/api/v1' + url, payload: payload as object, headers: headers(h) }),
    put: (url: string, payload?: unknown, h?: Record<string, string>) =>
      t.app.inject({ method: 'PUT', url: '/api/v1' + url, payload: payload as object, headers: headers(h) }),
    del: (url: string, h?: Record<string, string>) => t.app.inject({ method: 'DELETE', url: '/api/v1' + url, headers: headers(h) }),
  };
}

/** Logs in and activates the first membership with the given role (or the only one). */
export async function loginAs(t: TestCtx, phone: string, role?: string): Promise<Session> {
  const s = await login(t, phone);
  const me = await api(t, s).get('/me');
  const m = me.json().data.memberships.find((x: { role: string }) => !role || x.role === role);
  if (!m) throw new Error('no membership for ' + phone);
  const r = await api(t, s).post('/me/active-membership', { membershipId: m.id });
  if (r.statusCode !== 200) throw new Error('select membership failed ' + r.body);
  return s;
}

/** Platform staff member signed in with the second factor already passed (the MFA flow itself: phase11.test.ts). */
export async function newPlatformUser(t: TestCtx, role: 'platform_owner' | 'platform_support' = 'platform_owner'): Promise<Session> {
  const phone = newPhone();
  await t.admin.query(`insert into users (phone_e164) values ($1)`, [phone]);
  await t.admin.query(`insert into platform_staff (user_id, role) select id, $2 from users where phone_e164 = $1`, [phone, role]);
  await t.admin.query(`insert into platform_mfa (user_id, secret_enc, confirmed_at) select id, 'x', now() from users where phone_e164 = $1`, [phone]);
  const s = await login(t, phone);
  await t.admin.query(`update auth_sessions set mfa_verified_at = now() where user_id = (select id from users where phone_e164 = $1)`, [phone]);
  return s;
}

export const PROFILE = { firstName: 'سارا', lastName: 'آزمایشی', birthYear: 1990, occupation: 'معلم', education: 'bachelor', maritalStatus: 'single' };

export async function acceptConsents(t: TestCtx, s: Session) {
  for (const type of ['privacy_policy', 'terms_of_service']) {
    const c = await api(t, s).post('/consents', { consentType: type, decision: 'granted', policyVersion: '2026-12-draft-1' },
      { 'idempotency-key': `k-${type}-${Math.random().toString(36).slice(2)}` });
    if (c.statusCode !== 201) throw new Error('consent failed ' + c.body);
  }
}

/** Registers a new patient at a clinic, completes the required consents and (unless told otherwise) the profile. */
export async function newPatient(t: TestCtx, slug = 'clinic-a', o: { profile?: boolean } = {}): Promise<Session> {
  const s = await login(t, newPhone());
  const r = await api(t, s).post(`/clinics/${slug}/patient-registrations`);
  if (r.statusCode !== 201) throw new Error('registration failed ' + r.body);
  await acceptConsents(t, s);
  if (o.profile !== false) {
    const pr = await api(t, s).put('/patient/profile', PROFILE);
    if (pr.statusCode !== 200) throw new Error('profile failed ' + pr.body);
  }
  return s;
}

/** Invites a staff member via the manager and accepts with their own login. */
export async function newStaff(t: TestCtx, role: 'therapist' | 'reception', managerPhone = MANAGER_A): Promise<Session> {
  const manager = await loginAs(t, managerPhone, 'clinic_manager');
  const phone = newPhone();
  const inv = await api(t, manager).post('/clinic/invitations', { phone, role }, { 'idempotency-key': 'inv-' + phone.slice(1) });
  if (inv.statusCode !== 201) throw new Error('invite failed ' + inv.body);
  const token = t.sms.last(phone)!.match(/#t=([A-Za-z0-9_-]+)/)![1]!;
  const s = await login(t, phone);
  const acc = await api(t, s).post('/invitations/accept', { token });
  if (acc.statusCode !== 200) throw new Error('accept failed ' + acc.body);
  return s;
}

export async function activeMembershipId(t: TestCtx, s: Session): Promise<string> {
  return (await api(t, s).get('/me')).json().data.activeMembership.id;
}

const ALL_WEEK = [0, 1, 2, 3, 4, 5, 6].flatMap((weekday) => [
  { weekday, start: '08:00', end: '14:00', mode: 'in_person' },
  { weekday, start: '14:00', end: '20:00', mode: 'online' },
]);

/** Therapist invited, profile filled, made visible by the manager, available every day. */
export async function setupTherapist(
  t: TestCtx,
  o: { managerPhone?: string; fee?: number; areas?: string[]; visible?: boolean } = {},
): Promise<{ s: Session; id: string }> {
  const managerPhone = o.managerPhone ?? MANAGER_A;
  const s = await newStaff(t, 'therapist', managerPhone);
  const id = await activeMembershipId(t, s);
  const p = await api(t, s).put('/therapist/profile', {
    displayName: 'دکتر آزمایشی ' + id.slice(0, 4), title: 'روان‌شناس بالینی', bio: null,
    supportAreas: o.areas ?? ['anxiety', 'stress'], sessionModes: ['in_person', 'online'],
  });
  if (p.statusCode !== 200) throw new Error('profile ' + p.body);
  const av = await api(t, s).put('/therapist/availability', { rules: ALL_WEEK });
  if (av.statusCode !== 200) throw new Error('availability ' + av.body);
  const mgr = await loginAs(t, managerPhone, 'clinic_manager');
  const v = await api(t, mgr).put('/clinic/therapists/' + id, {
    isVisible: o.visible ?? true, acceptingNewPatients: true, sessionFeeRials: o.fee ?? 0, sessionMinutes: 50,
  });
  if (v.statusCode !== 200) throw new Error('visibility ' + v.body);
  return { s, id };
}

export async function slots(t: TestCtx, s: Session, therapistId: string, mode = 'in_person'): Promise<{ start: string; end: string; mode: string }[]> {
  const r = await api(t, s).get('/therapists/' + therapistId + '/slots?days=10&mode=' + mode);
  if (r.statusCode !== 200) throw new Error('slots ' + r.body);
  return r.json().data;
}

let keyN = 0;
export const idem = () => ({ 'idempotency-key': 'k' + Date.now() + '-' + ++keyN + '-' + Math.random().toString(36).slice(2, 8) });

/** Patient requests therapy and selects the therapist at the given slot. Returns appointment id. */
export async function requestAndSelect(t: TestCtx, p: Session, therapistId: string, start: string, mode = 'in_person') {
  const r = await api(t, p).post('/therapy-requests', { supportAreas: ['anxiety'], preferredMode: 'any' });
  if (r.statusCode !== 201) throw new Error('request ' + r.body);
  return api(t, p).post('/therapy-requests/' + r.json().data.id + '/select', { therapistMembershipId: therapistId, start, mode }, idem());
}

/** Full path to an active care relationship with a confirmed initial appointment. */
export async function activeCare(t: TestCtx, p: Session, th: { s: Session; id: string }, slotIndex: number) {
  const sl = (await slots(t, p, th.id))[slotIndex]!;
  const sel = await requestAndSelect(t, p, th.id, sl.start);
  if (sel.statusCode !== 201) throw new Error('select ' + sel.body);
  const cr = sel.json().data.careRelationshipId;
  const acc = await api(t, th.s).post('/care-relationships/' + cr + '/accept');
  if (acc.statusCode !== 200) throw new Error('accept ' + acc.body);
  return { careRelationshipId: cr as string, appointmentId: sel.json().data.appointmentId as string };
}
