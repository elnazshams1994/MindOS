import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, codeFrom, login, makeApp, newPhone, type TestCtx } from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.close(); });

const requestOtp = (phone: string) => api(t, null).post('/auth/otp/request', { phone });
const verify = (challengeId: string, code: string) => api(t, null).post('/auth/otp/verify', { challengeId, code });

describe('OTP authentication', () => {
  it('accepts Persian digits and local formats, normalizes to E.164', async () => {
    const r = await api(t, null).post('/auth/otp/request', { phone: '۰۹۳۵ ۱۲۳ ۴۵۶۷' });
    expect(r.statusCode).toBe(200);
    expect(t.sms.last('+989351234567')).toBeDefined();
  });

  it('rejects invalid phone numbers without echoing the value', async () => {
    const r = await requestOtp('12345');
    expect(r.statusCode).toBe(422);
    expect(r.body).not.toContain('12345');
  });

  it('gives the same response for new and existing numbers (no enumeration)', async () => {
    const existing = newPhone();
    await login(t, existing);
    const a = await requestOtp(existing);
    const b = await requestOtp(newPhone());
    expect(Object.keys(a.json().data)).toEqual(Object.keys(b.json().data));
  });

  it('uses the fixed code only when a test instance sets one', async () => {
    t.deps.config.DEV_FIXED_OTP = '000000';
    try {
      const phone = newPhone();
      const id = (await requestOtp(phone)).json().data.challengeId;
      expect(codeFrom(t.sms, phone)).toBe('000000');
      expect((await verify(id, '111111')).statusCode).toBe(401);
      expect((await verify(id, '000000')).statusCode).toBe(200);
    } finally { delete t.deps.config.DEV_FIXED_OTP; }
  });

  it('OTP is single-use', async () => {
    const phone = newPhone();
    const r = await requestOtp(phone);
    const id = r.json().data.challengeId;
    const code = codeFrom(t.sms, phone);
    expect((await verify(id, code)).statusCode).toBe(200);
    expect((await verify(id, code)).statusCode).toBe(401);
  });

  it('locks the challenge after max wrong attempts, even for the right code', async () => {
    const phone = newPhone();
    const id = (await requestOtp(phone)).json().data.challengeId;
    const code = codeFrom(t.sms, phone);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await verify(id, wrong)).statusCode).toBe(401);
    expect((await verify(id, code)).statusCode).toBe(401);
    const ev = await t.admin.query(`select count(*)::int as n from security_events where event_type = 'otp_locked_after_max_attempts'`);
    expect(ev.rows[0].n).toBeGreaterThan(0);
  });

  it('a new OTP request invalidates the previous code', async () => {
    const phone = newPhone();
    const first = (await requestOtp(phone)).json().data.challengeId;
    const firstCode = codeFrom(t.sms, phone);
    await requestOtp(phone);
    expect((await verify(first, firstCode)).statusCode).toBe(401);
  });

  it('expired OTP is rejected', async () => {
    const phone = newPhone();
    const id = (await requestOtp(phone)).json().data.challengeId;
    await t.admin.query(`update otp_challenges set expires_at = now() - interval '1 second' where id = $1`, [id]);
    expect((await verify(id, codeFrom(t.sms, phone))).statusCode).toBe(401);
  });

  it('rate-limits OTP requests per phone', async () => {
    const phone = newPhone();
    for (let i = 0; i < 3; i++) expect((await requestOtp(phone)).statusCode).toBe(200);
    expect((await requestOtp(phone)).statusCode).toBe(429);
  });

  it('OTP codes and tokens are never stored in plain text', async () => {
    const phone = newPhone();
    const s = await login(t, phone);
    const code = codeFrom(t.sms, phone);
    const rows = await t.admin.query(`select encode(code_hash, 'escape') as h from otp_challenges where phone_e164 = $1`, [phone]);
    for (const r of rows.rows) expect(r.h).not.toContain(code);
    const rt = await t.admin.query(`select count(*)::int as n from refresh_tokens where encode(token_hash, 'escape') like '%' || $1 || '%'`, [s.refreshCookie]);
    expect(rt.rows[0].n).toBe(0);
  });
});

describe('sessions and refresh tokens', () => {
  const refresh = (cookie: string, csrf = true) =>
    t.app.inject({
      method: 'POST', url: '/api/v1/auth/refresh', cookies: { mindos_rt: cookie },
      headers: csrf ? { 'x-mindos-csrf': '1' } : {},
    });

  it('rotates the refresh token', async () => {
    const s = await login(t, newPhone());
    const r = await refresh(s.refreshCookie);
    expect(r.statusCode).toBe(200);
    const next = r.cookies.find((c) => c.name === 'mindos_rt')!.value;
    expect(next).not.toBe(s.refreshCookie);
    expect(r.cookies.find((c) => c.name === 'mindos_rt')!.httpOnly).toBe(true);
  });

  it('reuse of a rotated refresh token revokes the whole session', async () => {
    const s = await login(t, newPhone());
    const r1 = await refresh(s.refreshCookie);
    const next = r1.cookies.find((c) => c.name === 'mindos_rt')!.value;
    expect((await refresh(s.refreshCookie)).statusCode).toBe(401); // replay of old token
    expect((await refresh(next)).statusCode).toBe(401); // legitimate-looking token is dead too
    expect((await api(t, s).get('/me')).statusCode).toBe(401); // access token's session is revoked
    const ev = await t.admin.query(`select count(*)::int as n from security_events where event_type = 'refresh_token_reuse'`);
    expect(ev.rows[0].n).toBeGreaterThan(0);
  });

  it('refresh requires the anti-CSRF header', async () => {
    const s = await login(t, newPhone());
    expect((await refresh(s.refreshCookie, false)).statusCode).toBe(403);
  });

  it('logout revokes the session immediately', async () => {
    const s = await login(t, newPhone());
    expect((await api(t, s).get('/me')).statusCode).toBe(200);
    expect((await api(t, s).post('/auth/logout')).statusCode).toBe(200);
    expect((await api(t, s).get('/me')).statusCode).toBe(401);
    expect((await refresh(s.refreshCookie)).statusCode).toBe(401);
  });

  it('rejects forged or tampered access tokens', async () => {
    const s = await login(t, newPhone());
    const parts = s.token.split('.');
    const tampered = [parts[0], Buffer.from(JSON.stringify({ sub: '00000000-0000-0000-0000-000000000000', sid: 'x' })).toString('base64url'), parts[2]].join('.');
    expect((await api(t, { ...s, token: tampered }).get('/me')).statusCode).toBe(401);
    expect((await api(t, { ...s, token: 'garbage' }).get('/me')).statusCode).toBe(401);
  });

  it('suspended identity cannot use an existing session', async () => {
    const phone = newPhone();
    const s = await login(t, phone);
    await t.admin.query(`update users set status = 'suspended' where phone_e164 = $1`, [phone]);
    expect((await api(t, s).get('/me')).statusCode).toBe(401);
  });

  it('every response carries a correlation id and no-store', async () => {
    const r = await api(t, null).get('/health');
    expect(r.headers['x-correlation-id']).toMatch(/[0-9a-f-]{36}/);
    expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe('rate limiting', () => {
  it('limits auth endpoints per IP', async () => {
    const limited = await makeApp({ authRateLimitMax: 3 });
    try {
      const codes = [];
      for (let i = 0; i < 4; i++) {
        codes.push((await limited.app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone: newPhone() } })).statusCode);
      }
      expect(codes).toEqual([200, 200, 200, 429]);
    } finally {
      await limited.close();
    }
  });
});
