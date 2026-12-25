// Phase 11: payment gateway adapter, lost-callback settlement, refund records, second factor and staff management of the platform.
import { migrationChecksum } from '../scripts/migrate-lib.ts';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/lib/config.ts';
import { base32, currentStep, matchTotp, totpAt } from '../src/lib/totp.ts';
import { runWorkerTick } from '../src/modules/notifications/worker.ts';
import { ZarinpalGateway } from '../src/modules/payments/gateway.ts';
import { runSettlementTick } from '../src/modules/payments/settle.ts';
import { activeCare, api, idem, login, loginAs, makeApp, MANAGER_A, MANAGER_B, newPatient, newPhone, newPlatformUser, newStaff, setupTherapist,
  type Session, type TestCtx } from './helpers.ts';

let t: TestCtx;
let mgr: Session;
beforeAll(async () => {
  t = await makeApp({ otpMaxPerWindow: 1000 });
  mgr = await loginAs(t, MANAGER_B, 'clinic_manager');
  await api(t, mgr).put('/clinic/settings', { cancellationWindowHours: 24, minBookingLeadMinutes: 120, bookingHorizonDays: 30, bufferMinutes: 10,
    paymentMode: 'before_confirmation', paymentHoldMinutes: 30 });
  expect((await api(t, mgr).put('/clinic/payment-config', { isEnabled: true })).statusCode).toBe(200);
});
afterAll(async () => { await t.close(); });

const appt = async (id: string) => (await t.admin.query(`select status, payment_status from appointments where id = $1`, [id])).rows[0];
const payOf = async (authority: string) => (await t.admin.query(`select * from payments where authority = $1`, [authority])).rows[0];
async function unpaid() {
  const th = await setupTherapist(t, { managerPhone: MANAGER_B, fee: 15_000_000 });
  const p = await newPatient(t, 'clinic-b');
  return { p, th, ...(await activeCare(t, p, th, 0)) };
}
async function start(p: Session, appointmentId: string): Promise<string> {
  const r = await api(t, p).post(`/appointments/${appointmentId}/payments`, undefined, idem());
  expect(r.statusCode).toBe(201);
  return r.json().data.redirectUrl.split('/').pop();
}
const callback = async (query: string) => (await t.app.inject({ method: 'GET', url: `/api/v1/payments/callback?${query}` })).headers.location as string;
const age = (authority: string) => t.admin.query(`update payments set created_at = now() - interval '10 minutes', checked_at = null where authority = $1`, [authority]);

describe('Zarinpal adapter', () => {
  let server: Server, base: string;
  let answer: { status: number; body: unknown } = { status: 200, body: {} };
  const seen: { url: string; body: Record<string, unknown> }[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
        seen.push({ url: req.url!, body: JSON.parse(b) });
        res.writeHead(answer.status, { 'content-type': 'application/json' }).end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); });
  const merchantId = '11111111-2222-4333-8444-555555555555';
  const A = 'A0000000000000000000000000000wwOGYpd';

  it('requests in rials and builds the StartPay address', async () => {
    answer = { status: 200, body: { data: { code: 100, authority: A }, errors: [] } };
    const g = new ZarinpalGateway({ baseUrl: base });
    expect(await g.create({ amountRials: 15_000_000, callbackUrl: 'https://c.example/cb', description: 'x', merchantId })).toEqual({ authority: A, redirectUrl: `${base}/pg/StartPay/${A}` });
    expect(seen.at(-1)).toEqual({ url: '/pg/v4/payment/request.json', body: { merchant_id: merchantId, amount: 15_000_000, currency: 'IRR', callback_url: 'https://c.example/cb', description: 'x' } });
  });

  it('verify: 100 and 101 are paid, documented codes are unpaid, anything else is unknown', async () => {
    const g = new ZarinpalGateway({ baseUrl: base, timeoutMs: 2000 });
    const v = () => g.verify({ authority: A, amountRials: 1000, merchantId });
    for (const code of [100, 101]) {
      answer = { status: 200, body: { data: { code, ref_id: 201 }, errors: [] } };
      expect(await v()).toEqual({ ok: true, providerRef: '201' });
    }
    answer = { status: 401, body: { data: [], errors: { code: -51, message: 'x', validations: [] } } };
    expect(await v()).toEqual({ ok: false });
    for (const bad of [{ status: 200, body: { data: [], errors: { code: -52 } } }, { status: 502, body: '<html>' }, { status: 200, body: {} }]) {
      answer = bad;
      await expect(v()).rejects.toThrow('gateway_unavailable');
    }
    answer = { status: 200, body: { data: [], errors: { code: -10 } } };
    await expect(g.create({ amountRials: 1, callbackUrl: 'https://c', description: 'x', merchantId })).rejects.toThrow('gateway_rejected');
  });

  it('end to end with the clinic\'s own merchant id, stored encrypted and never returned', async () => {
    const z = await makeApp({ otpMaxPerWindow: 1000 });
    await z.app.close();
    const { buildApp } = await import('../src/app.ts');
    const deps = { ...z.deps, gateway: new ZarinpalGateway({ baseUrl: base }) };
    const zt: TestCtx = { ...z, app: await buildApp(deps), deps };
    try {
      const m = await loginAs(zt, MANAGER_B, 'clinic_manager');
      expect((await api(zt, m).put('/clinic/payment-config', { provider: 'mock', isEnabled: true })).statusCode).toBe(422);
      expect((await api(zt, m).put('/clinic/payment-config', { isEnabled: true })).statusCode).toBe(422); // no merchant id yet
      expect((await api(zt, m).put('/clinic/payment-config', { isEnabled: true, merchantId })).statusCode).toBe(200);
      const settings = await api(zt, m).get('/clinic/settings');
      expect(settings.json().data).toMatchObject({ paymentProvider: 'zarinpal', paymentMerchantSet: true });
      expect(settings.body).not.toContain(merchantId);
      const raw = await t.admin.query<{ m: Buffer }>(`select merchant_enc as m from payment_configurations where merchant_enc is not null`);
      expect(raw.rows).toHaveLength(1);
      expect(raw.rows[0]!.m.includes(Buffer.from(merchantId))).toBe(false);

      const { p, appointmentId } = await unpaid();
      const auth = 'A' + Math.random().toString(36).slice(2).padEnd(35, '0');
      answer = { status: 200, body: { data: { code: 100, authority: auth }, errors: [] } };
      expect((await api(zt, p).post(`/appointments/${appointmentId}/payments`, undefined, idem())).statusCode).toBe(201);
      expect(seen.at(-1)!.body.merchant_id).toBe(merchantId);

      // Gateway down during the callback: nothing is decided; the job settles it later.
      answer = { status: 503, body: 'down' };
      const cb = await zt.app.inject({ method: 'GET', url: `/api/v1/payments/callback?Authority=${auth}&Status=OK` });
      expect(cb.headers.location).toContain('payment=pending');
      expect(await appt(appointmentId)).toMatchObject({ payment_status: 'pending' });
      answer = { status: 200, body: { data: { code: 100, ref_id: 777 }, errors: [] } };
      await age(auth);
      expect((await runSettlementTick(deps)).paid).toBe(1);
      expect(await appt(appointmentId)).toMatchObject({ status: 'confirmed', payment_status: 'paid' });
      expect((await payOf(auth)).provider_ref).toBe('777');

      // The gateway refuses the request: a clean error, no payment row.
      const other = await unpaid();
      answer = { status: 200, body: { data: [], errors: { code: -11 } } };
      const refused = await api(zt, other.p).post(`/appointments/${other.appointmentId}/payments`, undefined, idem());
      expect(refused.statusCode).toBe(502);
      expect(refused.json().error.code).toBe('GATEWAY_UNAVAILABLE');
    } finally {
      await zt.app.close(); await z.pool.end(); await z.admin.end();
      expect((await api(t, mgr).put('/clinic/payment-config', { isEnabled: true })).statusCode).toBe(200);
    }
  });

  it('the sandbox is refused in production', () => {
    const c = { NODE_ENV: 'development', DATABASE_URL: 'postgres://u:p@h/db', JWT_SECRET: 'x'.repeat(40), OTP_PEPPER: 'y'.repeat(20), MINDOS_KEK: Buffer.alloc(32).toString('base64') };
    expect(loadConfig({ ...c, PAYMENT_PROVIDER: 'zarinpal', ZARINPAL_SANDBOX: 'on' }).ZARINPAL_SANDBOX).toBe('on');
    expect(() => loadConfig({ ...c, NODE_ENV: 'production', ZARINPAL_SANDBOX: 'on' })).toThrow(/ZARINPAL_SANDBOX/);
  });
});

describe('settlement', () => {
  it('a payment whose callback never arrived is found by the worker, before the hold expires', async () => {
    const { p, appointmentId } = await unpaid();
    const a = await start(p, appointmentId);
    t.gateway.complete(a, 'ok'); // paid, then the browser was closed
    await age(a);
    await t.admin.query(`update appointments set payment_due_at = now() - interval '1 minute' where id = $1`, [appointmentId]);
    await runWorkerTick(t.deps);
    expect(await appt(appointmentId)).toMatchObject({ status: 'confirmed', payment_status: 'paid' });
  });

  it('"failed" and "NOK" are not final: a later real payment with the same authority still counts', async () => {
    const { p, appointmentId } = await unpaid();
    const a = await start(p, appointmentId);
    expect(await callback(`authority=${a}&Status=OK`)).toContain('payment=failed');
    expect(await callback(`authority=${a}&Status=NOK`)).toContain('payment=failed');
    t.gateway.complete(a, 'ok');
    expect(await callback(`authority=${a}&Status=OK`)).toContain('payment=ok');
    expect(await appt(appointmentId)).toMatchObject({ status: 'confirmed', payment_status: 'paid' });
  });

  it('is not re-verified more than once in 5 minutes', async () => {
    const { p, appointmentId } = await unpaid();
    await age(await start(p, appointmentId));
    expect((await runSettlementTick(t.deps)).checked).toBeGreaterThanOrEqual(1);
    expect((await runSettlementTick(t.deps)).checked).toBe(0);
  });
});

describe('refund records', () => {
  const list = async (s = mgr) => (await api(t, s).get('/clinic/refunds')).json().data as { id: string; duplicate: boolean; decision: string | null }[];

  it('paid twice: the second payment is kept as a duplicate and can be refunded without touching the appointment', async () => {
    const { p, appointmentId } = await unpaid();
    const [a, b] = [await start(p, appointmentId), await start(p, appointmentId)];
    for (const x of [a, b]) { t.gateway.complete(x, 'ok'); expect(await callback(`authority=${x}&Status=OK`)).toContain('payment=ok'); }
    const first = await payOf(a), second = await payOf(b);
    expect([first.duplicate, second.duplicate]).toEqual([false, true]);
    expect((await list()).map((x) => x.id)).toContain(second.id);
    expect((await api(t, mgr).post(`/clinic/refunds/${first.id}`, { decision: 'refunded' })).statusCode).toBe(409); // live appointment
    expect((await api(t, mgr).post(`/clinic/refunds/${second.id}`, { decision: 'refunded', reference: 'R-1' })).statusCode).toBe(200);
    expect(await appt(appointmentId)).toMatchObject({ status: 'confirmed', payment_status: 'paid' });
  });

  it('cancelled after payment: only the manager of that clinic decides, once, and it is audited', async () => {
    const { p, appointmentId } = await unpaid();
    const a = await start(p, appointmentId);
    t.gateway.complete(a, 'ok'); await callback(`authority=${a}&Status=OK`);
    await api(t, p).post(`/appointments/${appointmentId}/cancel`, {});
    const { id } = await payOf(a);
    expect((await api(t, mgr).get('/clinic/dashboard')).json().data.alerts.refundsPending).toBeGreaterThanOrEqual(1);
    const otherClinic = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, otherClinic).post(`/clinic/refunds/${id}`, { decision: 'refunded' })).statusCode).toBe(404);
    expect((await list(otherClinic)).map((x) => x.id)).not.toContain(id);
    for (const s of [p, await newStaff(t, 'reception', MANAGER_B)]) {
      expect((await api(t, s).get('/clinic/refunds')).statusCode).toBe(403);
      expect((await api(t, s).post(`/clinic/refunds/${id}`, { decision: 'refunded' })).statusCode).toBe(403);
    }
    expect((await api(t, mgr).post(`/clinic/refunds/${id}`, { decision: 'refunded', reference: 'X' })).statusCode).toBe(200);
    expect((await api(t, mgr).post(`/clinic/refunds/${id}`, { decision: 'kept' })).statusCode).toBe(409);
    expect(await appt(appointmentId)).toMatchObject({ status: 'cancelled', payment_status: 'refunded' });
    expect(await callback(`authority=${a}&Status=OK`)).toContain('payment=ok'); // replay changes nothing
    expect((await payOf(a)).status).toBe('refunded');
    const au = await t.admin.query(`select 1 from audit_records where action = 'payment.refund_decision' and resource_id = $1`, [id]);
    expect(au.rowCount).toBe(1);
  });
});

describe('platform second factor', () => {
  const fromBase32 = (s: string) => {
    let bits = ''; for (const ch of s) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0');
    return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  };
  const bare = async () => {
    const phone = newPhone();
    await t.admin.query(`insert into users (phone_e164) values ($1)`, [phone]);
    await t.admin.query(`insert into platform_staff (user_id, role) select id, 'platform_owner' from users where phone_e164 = $1`, [phone]);
    return { phone, s: await login(t, phone) };
  };

  it('matches the RFC 6238 test vectors and accepts a code once', () => {
    const k = Buffer.from('12345678901234567890');
    expect(totpAt(k, Math.floor(59 / 30))).toBe('287082');
    expect(totpAt(k, Math.floor(1111111109 / 30))).toBe('081804');
    expect(totpAt(k, Math.floor(20000000000 / 30))).toBe('353130');
    expect(base32(k)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const step = matchTotp(k, '287082', 0, 59_000);
    expect(step).toBe(1);
    expect(matchTotp(k, '287082', step!, 59_000)).toBeNull();
  });

  it('nothing opens before enrolment and a code; each new sign-in asks again', async () => {
    const { phone, s } = await bare();
    expect((await api(t, s).get('/platform/me')).json().data.mfa).toBe('enroll');
    for (const u of ['/platform/dashboard', '/platform/tenants', '/platform/health', '/platform/alerts', '/platform/support', '/platform/staff']) {
      const r = await api(t, s).get(u);
      expect([u, r.statusCode, r.json().error.code]).toEqual([u, 403, 'MFA_REQUIRED']);
    }
    const secret = fromBase32((await api(t, s).post('/platform/mfa/enroll')).json().data.secret);
    const now = currentStep();
    expect((await api(t, s).post('/platform/mfa/verify', { code: totpAt(secret, now - 1) })).statusCode).toBe(200);
    expect((await api(t, s).get('/platform/tenants')).statusCode).toBe(200);
    expect((await api(t, s).post('/platform/mfa/enroll')).statusCode).toBe(409);

    const s2 = await login(t, phone);
    expect((await api(t, s2).get('/platform/me')).json().data.mfa).toBe('verify');
    expect((await api(t, s2).get('/platform/tenants')).statusCode).toBe(403);
    expect((await api(t, s2).post('/platform/mfa/verify', { code: totpAt(secret, now - 1) })).statusCode).toBe(422); // replay
    expect((await api(t, s2).post('/platform/mfa/verify', { code: totpAt(secret, now) })).statusCode).toBe(200);
    expect((await api(t, s2).get('/platform/tenants')).statusCode).toBe(200);
    await t.admin.query(`update auth_sessions set mfa_verified_at = now() - interval '13 hours' where user_id = (select id from users where phone_e164 = $1)`, [phone]);
    expect((await api(t, s2).get('/platform/tenants')).statusCode).toBe(403);
  });

  it('locks after 5 wrong codes, even for the right one', async () => {
    const { s } = await bare();
    const secret = fromBase32((await api(t, s).post('/platform/mfa/enroll')).json().data.secret);
    const right = totpAt(secret, currentStep());
    const valid = new Set([-1, 0, 1, 2].map((d) => totpAt(secret, currentStep() + d)));
    const wrong = ['000000', '111111', '222222', '333333', '444444', '555555', '666666', '777777', '888888'].filter((c) => !valid.has(c));
    for (const code of wrong.slice(0, 5)) expect((await api(t, s).post('/platform/mfa/verify', { code })).statusCode).toBe(422);
    expect((await api(t, s).post('/platform/mfa/verify', { code: right })).statusCode).toBe(429);
  });

  it('is not offered to people outside the platform team', async () => {
    expect((await api(t, mgr).post('/platform/mfa/enroll')).statusCode).toBe(403);
    expect((await api(t, mgr).get('/platform/staff')).statusCode).toBe(403);
  });

  it('owner adds, resets and revokes staff; never themselves; support cannot', async () => {
    const owner = await newPlatformUser(t);
    const support = await newPlatformUser(t, 'platform_support');
    expect((await api(t, support).get('/platform/staff')).statusCode).toBe(403);
    expect((await api(t, support).post('/platform/staff', { phone: newPhone(), role: 'platform_owner' })).statusCode).toBe(403);
    const phone = newPhone();
    const add = await api(t, owner).post('/platform/staff', { phone: '0' + phone.slice(3), role: 'platform_support' });
    expect(add.statusCode).toBe(201);
    const id = add.json().data.id;
    expect((await api(t, owner).post('/platform/staff', { phone, role: 'platform_support' })).statusCode).toBe(409);
    expect((await api(t, owner).post('/platform/staff', { phone: MANAGER_A, role: 'platform_support' })).statusCode).toBe(409); // clinic member
    const list = (await api(t, owner).get('/platform/staff'));
    expect(list.body).not.toContain(phone);
    const self = list.json().data.filter((x: { isSelf: boolean }) => x.isSelf);
    expect(self).toHaveLength(1);
    expect((await api(t, owner).post(`/platform/staff/${self[0].id}/revoke`)).statusCode).toBe(403);

    const s = await login(t, phone);
    expect((await api(t, s).get('/platform/me')).json().data).toMatchObject({ role: 'platform_support', mfa: 'enroll' });
    expect((await api(t, owner).post(`/platform/staff/${id}/reset-mfa`)).statusCode).toBe(200);
    expect((await api(t, s).get('/platform/me')).statusCode).toBe(401); // sessions ended
    expect((await api(t, owner).post(`/platform/staff/${id}/revoke`)).statusCode).toBe(200);
    expect((await api(t, await login(t, phone)).get('/platform/me')).statusCode).toBe(403);
  });
});

describe('migration checksums', () => {
  it('ignore line endings but not content', () => {
    const lf = migrationChecksum('create table a (\n  id int\n);\n'), crlf = migrationChecksum('create table a (\r\n  id int\r\n);\r\n');
    expect(crlf).toEqual(lf);
    expect(lf.accepted).not.toContain(migrationChecksum('create table a (\n  id bigint\n);\n').checksum);
  });
});
