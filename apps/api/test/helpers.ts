import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { inject } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/lib/config.ts';
import { TokenService } from '../src/lib/jwt.ts';
import { MemorySms } from '../src/modules/auth/sms.ts';

export const MANAGER_A = '+989120000101';
export const MANAGER_B = '+989120000201';

export interface TestCtx {
  app: FastifyInstance;
  sms: MemorySms;
  pool: pg.Pool;
  admin: pg.Pool;
  close: () => Promise<void>;
}

export async function makeApp(overrides: { authRateLimitMax?: number; otpMaxPerWindow?: number } = {}): Promise<TestCtx> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('appUrl'),
    JWT_SECRET: 'test-secret-test-secret-test-secret-test-secret',
    OTP_PEPPER: 'test-pepper-test-pepper',
    SMS_PROVIDER: 'memory',
  });
  if (overrides.otpMaxPerWindow) config.otpMaxPerWindow = overrides.otpMaxPerWindow;
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 5 });
  const admin = new pg.Pool({ connectionString: inject('adminUrl'), max: 2 });
  const sms = new MemorySms();
  const app = await buildApp({
    config, pool, sms, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec),
    authRateLimitMax: overrides.authRateLimitMax ?? 10_000,
  });
  return { app, sms, pool, admin, close: async () => { await app.close(); await pool.end(); await admin.end(); } };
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

/** Registers a new patient at a clinic and completes the required consents. */
export async function newPatient(t: TestCtx, slug = 'clinic-a'): Promise<Session> {
  const s = await login(t, newPhone());
  const r = await api(t, s).post(`/clinics/${slug}/patient-registrations`);
  if (r.statusCode !== 201) throw new Error('registration failed ' + r.body);
  for (const type of ['privacy_policy', 'terms_of_service']) {
    const c = await api(t, s).post('/consents', { consentType: type, decision: 'granted', policyVersion: '2026-12-draft-1' },
      { 'idempotency-key': `k-${type}-${Math.random().toString(36).slice(2)}` });
    if (c.statusCode !== 201) throw new Error('consent failed ' + c.body);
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
