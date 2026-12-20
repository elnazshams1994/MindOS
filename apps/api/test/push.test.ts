// Phase 9: Web Push — RFC 8291 encryption, VAPID, endpoint allowlist, device opt-in, delivery, SMS fallback.
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWorkerTick } from '../src/modules/notifications/worker.ts';
import { allowedEndpoint, encryptPayload, generateVapidKeys, Vapid, type PushOutcome, type PushSender, type PushSubscriptionKeys } from '../src/modules/push/webpush.ts';
import { api, idem, makeApp, newPatient, setupTherapist, activeCare, type Session, type TestCtx } from './helpers.ts';

class FakeSender implements PushSender {
  calls: { sub: PushSubscriptionKeys; payload: { title: string; body: string; url: string; tag: string }; urgency?: string }[] = [];
  outcome: PushOutcome = 'sent';
  async send(sub: PushSubscriptionKeys, payload: object, o: { urgency?: 'normal' | 'high' } = {}) {
    this.calls.push({ sub, payload: payload as FakeSender['calls'][number]['payload'], urgency: o.urgency });
    return this.outcome;
  }
  to(endpoint: string) { return this.calls.filter((c) => c.sub.endpoint === endpoint); }
}

const sender = new FakeSender();
const vapidKeys = generateVapidKeys();
let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000, push: { sender, publicKey: vapidKeys.publicKey, allowedHosts: ['push.test'] } }); });
afterAll(async () => { await t.close(); });

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
/** The browser's side of RFC 8291, written independently of the server code. */
function decrypt(msg: Buffer, uaPrivate: Buffer, uaPublic: Buffer, auth: Buffer): Buffer {
  const salt = msg.subarray(0, 16);
  const idlen = msg[20]!;
  const asPublic = msg.subarray(21, 21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const shared = ecdh.computeSecret(asPublic);
  const ikm = hmac(hmac(auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const body = msg.subarray(21 + idlen);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(body.subarray(body.length - 16));
  const plain = Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
  return plain.subarray(0, plain.length - 1);
}

describe('message encryption and VAPID', () => {
  it('matches the RFC 8291 Appendix A test vector', () => {
    const out = encryptPayload(Buffer.from('When I grow up, I want to be a watermelon'),
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
      { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), ephemeralPrivate: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') });
    expect(out.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  });

  it('a browser key pair decrypts what the server sends; each message uses fresh keys', () => {
    const ua = createECDH('prime256v1'); ua.generateKeys();
    const auth = Buffer.from('0123456789abcdef');
    const payload = Buffer.from(JSON.stringify({ title: 'MindOS', body: 'یک پیام تازه دارید.' }));
    const a = encryptPayload(payload, ua.getPublicKey().toString('base64url'), auth.toString('base64url'));
    const b = encryptPayload(payload, ua.getPublicKey().toString('base64url'), auth.toString('base64url'));
    expect(a.equals(b)).toBe(false);
    expect(decrypt(a, ua.getPrivateKey(), ua.getPublicKey(), auth).equals(payload)).toBe(true);
    expect(() => encryptPayload(payload, 'AAAA', auth.toString('base64url'))).toThrow(/p256dh/);
  });

  it('signs a VAPID JWT for the push service origin that verifies with the public key', () => {
    const v = new Vapid(vapidKeys.publicKey, vapidKeys.privateKey, 'mailto:ops@mindos.invalid');
    const h = v.header('https://fcm.googleapis.com/fcm/send/abc', 1_800_000_000);
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h)!;
    expect(k).toBe(vapidKeys.publicKey);
    const [head, claims, sig] = jwt!.split('.');
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: 1_800_000_000 + 43200, sub: 'mailto:ops@mindos.invalid' });
    const pub = Buffer.from(vapidKeys.publicKey, 'base64url');
    const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } });
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig!, 'base64url'))).toBe(true);
    expect(() => new Vapid(vapidKeys.publicKey, vapidKeys.privateKey, 'ops')).toThrow(/subject/);
  });

  it('contacts only the browser vendors\' push services (no SSRF through the endpoint)', () => {
    expect(allowedEndpoint('https://fcm.googleapis.com/fcm/send/x')).toBe(true);
    expect(allowedEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true);
    expect(allowedEndpoint('https://web.push.apple.com/QG')).toBe(true);
    expect(allowedEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x')).toBe(true);
    expect(allowedEndpoint('http://fcm.googleapis.com/fcm/send/x')).toBe(false);
    expect(allowedEndpoint('https://fcm.googleapis.com.evil.example/x')).toBe(false);
    expect(allowedEndpoint('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(allowedEndpoint('https://user:pw@fcm.googleapis.com/x')).toBe(false);
    expect(allowedEndpoint('https://fcm.googleapis.com:8443/x')).toBe(false);
    expect(allowedEndpoint('https://push.test/x', ['push.test'])).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
let n = 0;
async function subscribe(s: Session) {
  const ua = createECDH('prime256v1'); ua.generateKeys();
  const endpoint = `https://push.test/sub/${Date.now()}-${++n}`;
  const r = await api(t, s).post('/push/subscriptions', { endpoint, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, n).toString('base64url') } });
  expect(r.statusCode).toBe(201);
  return endpoint;
}
const userOf = async (s: Session) => (await api(t, s).get('/me')).json().data.user.id as string;
const tenantA = async () => (await t.admin.query(`select id from tenants where slug = 'clinic-a'`)).rows[0].id as string;
async function queue(userId: string, kind: string, channel: 'in_app' | 'sms') {
  return (await t.admin.query(`insert into notifications (tenant_id, user_id, kind, channel) values ($1,$2,$3,$4) returning id`,
    [await tenantA(), userId, kind, channel])).rows[0].id as string;
}
const row = async (id: string) => (await t.admin.query(`select status, push_status from notifications where id = $1`, [id])).rows[0];
const remindersConsent = (s: Session, decision = 'granted') =>
  api(t, s).post('/consents', { consentType: 'reminders_notifications', decision, policyVersion: '2026-12-draft-1' }, idem());

describe('device opt-in', () => {
  it('subscribes only to allowed push services; push config is public to signed-in users only', async () => {
    const p = await newPatient(t);
    const cfg = (await api(t, p).get('/push/config')).json().data;
    expect(cfg).toEqual({ enabled: true, publicKey: vapidKeys.publicKey });
    expect((await api(t, null).get('/push/config')).statusCode).toBe(401);
    const ua = createECDH('prime256v1'); ua.generateKeys();
    const bad = await api(t, p).post('/push/subscriptions', { endpoint: 'https://internal.example/hook', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: 'AAAAAAAAAAAAAAAAAAAAAA' } });
    expect(bad.json().error.code).toBe('PUSH_ENDPOINT_NOT_ALLOWED');
    const endpoint = await subscribe(p);
    const other = await newPatient(t);
    expect((await api(t, other).post('/push/subscriptions/remove', { endpoint })).statusCode).toBe(404); // not theirs
    expect((await api(t, p).post('/push/subscriptions/remove', { endpoint })).statusCode).toBe(200);
  });

  it('when push is not configured, subscribing is refused and nothing waits for push', async () => {
    const off = await makeApp({ otpMaxPerWindow: 1000 });
    try {
      const p = await newPatient(off);
      expect((await api(off, p).get('/push/config')).json().data.enabled).toBe(false);
      expect((await api(off, p).post('/push/subscriptions', { endpoint: 'https://push.test/x', keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) } })).json().error.code).toBe('PUSH_DISABLED');
    } finally { await off.close(); }
  });
});

describe('delivery and SMS fallback', () => {
  it('in-app notifications are pushed with a neutral text, nothing clinical', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    await activeCare(t, p, th, 0);
    const endpoint = await subscribe(p);
    const caseId = (await api(t, th.s).get('/cases')).json().data[0].id;
    expect((await api(t, th.s).post(`/cases/${caseId}/messages`, { body: 'متن محرمانه‌ی آزمایشی درباره‌ی جلسه' })).statusCode).toBe(201);
    await runWorkerTick(t.deps);
    const got = sender.to(endpoint).filter((c) => c.payload.tag === 'new_message');
    expect(got).toHaveLength(1);
    expect(got[0]!.payload).toEqual({ title: 'MindOS', body: 'یک پیام تازه دارید.', url: '/', tag: 'new_message' });
    expect(JSON.stringify(got[0]!.payload)).not.toMatch(/محرمانه|کلینیک|درمانگر/);
  });

  it('a delivered push replaces a reminder SMS; a failed push or no device means the SMS is sent', async () => {
    const p = await newPatient(t);
    await remindersConsent(p);
    const uid = await userOf(p);
    const endpoint = await subscribe(p);
    const smsBefore = t.sms.sent.filter((m) => m.to === p.phone).length;

    const replaced = await queue(uid, 'appointment_confirmed', 'sms');
    await runWorkerTick(t.deps);
    expect(await row(replaced)).toEqual({ status: 'sent', push_status: 'sent' });
    expect(t.sms.sent.filter((m) => m.to === p.phone).length).toBe(smsBefore);
    expect(sender.to(endpoint).at(-1)!.payload.body).toBe('یک به‌روزرسانی نوبت دارید.');

    sender.outcome = 'retry';
    const fellBack = await queue(uid, 'appointment_confirmed', 'sms');
    await runWorkerTick(t.deps);
    sender.outcome = 'sent';
    expect(await row(fellBack)).toEqual({ status: 'sent', push_status: 'failed' });
    expect(t.sms.sent.filter((m) => m.to === p.phone).length).toBe(smsBefore + 1);

    const noDevice = await newPatient(t);
    await remindersConsent(noDevice);
    const id = await queue(await userOf(noDevice), 'appointment_confirmed', 'sms');
    await runWorkerTick(t.deps);
    expect((await row(id)).status).toBe('sent');
    expect(t.sms.last(noDevice.phone)).toBeTruthy();
  });

  it('crisis alerts go by push (high urgency) and by SMS, always', async () => {
    const th = await setupTherapist(t);
    const endpoint = await subscribe(th.s);
    const uid = await userOf(th.s);
    const id = await queue(uid, 'crisis_alert', 'sms');
    await runWorkerTick(t.deps);
    expect(sender.to(endpoint).at(-1)!.urgency).toBe('high');
    expect(await row(id)).toEqual({ status: 'sent', push_status: 'sent' });
    expect(t.sms.last(th.s.phone)).toMatch(/فوری/);
  });

  it('expired subscriptions are closed; signing out stops pushes to that device; revoked consent stops pushes', async () => {
    const p = await newPatient(t);
    const uid = await userOf(p);
    const gone = await subscribe(p);
    sender.outcome = 'gone';
    await queue(uid, 'homework_assigned', 'in_app');
    await runWorkerTick(t.deps);
    sender.outcome = 'sent';
    expect((await t.admin.query(`select revoke_reason from push_subscriptions where endpoint = $1`, [gone])).rows[0].revoke_reason).toBe('gone');

    const live = await subscribe(p);
    await remindersConsent(p, 'revoked');
    await queue(uid, 'homework_assigned', 'in_app');
    await runWorkerTick(t.deps);
    expect(sender.to(live)).toHaveLength(0);
    await remindersConsent(p, 'granted');

    expect((await api(t, p).post('/auth/logout')).statusCode).toBeLessThan(300);
    await queue(uid, 'homework_assigned', 'in_app');
    await runWorkerTick(t.deps);
    expect(sender.to(live)).toHaveLength(0);
    expect((await t.admin.query(`select revoke_reason from push_subscriptions where endpoint = $1`, [live])).rows[0].revoke_reason).toBe('session_ended');
  });
});
