import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * Web Push without third-party libraries:
 *  - message encryption: RFC 8291 (aes128gcm, RFC 8188), so the push service (Google, Mozilla, Apple)
 *    only ever relays ciphertext;
 *  - sender identification: VAPID, RFC 8292 (ES256 JWT).
 * Payloads are neutral texts and a path inside the app, never clinical content or names.
 */
const b64u = (b: Buffer) => b.toString('base64url');
const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();

export interface PushSubscriptionKeys { endpoint: string; p256dh: string; auth: string }

export interface EncryptOptions { salt?: Buffer; ephemeralPrivate?: Buffer } // fixed values only in tests

/** RFC 8291 §3.4: one record, padding delimiter 0x02, record size 4096. */
export function encryptPayload(plaintext: Buffer, uaPublicB64: string, authB64: string, o: EncryptOptions = {}): Buffer {
  const uaPublic = Buffer.from(uaPublicB64, 'base64url');
  const auth = Buffer.from(authB64, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('Invalid p256dh key');
  if (auth.length !== 16) throw new Error('Invalid auth secret');
  if (plaintext.length > 3000) throw new Error('Payload too large');
  const ecdh = createECDH('prime256v1');
  if (o.ephemeralPrivate) ecdh.setPrivateKey(o.ephemeralPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = o.salt ?? randomBytes(16);

  const prkKey = hmac(auth, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

export class Vapid {
  private key: KeyObject;
  readonly publicKey: string;
  constructor(publicKeyB64: string, privateKeyB64: string, private subject: string) {
    const pub = Buffer.from(publicKeyB64, 'base64url');
    const priv = Buffer.from(privateKeyB64, 'base64url');
    if (pub.length !== 65 || priv.length !== 32) throw new Error('Invalid VAPID keys');
    if (!/^(mailto:|https:\/\/)/.test(subject)) throw new Error('VAPID subject must be mailto: or https:');
    this.key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64u(priv), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
    this.publicKey = publicKeyB64;
  }
  /** `Authorization: vapid t=<jwt>, k=<public key>` for one push service origin. */
  header(endpoint: string, now = Math.floor(Date.now() / 1000)): string {
    const aud = new URL(endpoint).origin;
    const head = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: now + 12 * 3600, sub: this.subject })));
    const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${head}.${claims}.${b64u(sig)}, k=${this.publicKey}`;
  }
}

/** Generates a VAPID key pair (scripts/vapid-keys.ts). */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { publicKey: b64u(e.getPublicKey()), privateKey: b64u(e.getPrivateKey()) };
}

/**
 * Only real browser push services may be contacted: the endpoint comes from the client, so without
 * this check the server could be made to send requests anywhere (SSRF).
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/];
export function allowedEndpoint(endpoint: string, extraHosts: string[] = []): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const h = u.hostname.toLowerCase();
  return PUSH_HOSTS.some((re) => re.test(h)) || extraHosts.includes(h);
}

export type PushOutcome = 'sent' | 'gone' | 'retry';

export interface PushSender {
  send(sub: PushSubscriptionKeys, payload: object, o?: { urgency?: 'normal' | 'high'; ttlSec?: number }): Promise<PushOutcome>;
}

export class WebPushSender implements PushSender {
  constructor(private vapid: Vapid, private timeoutMs = 10_000, private fetchImpl: typeof fetch = fetch) {}
  async send(sub: PushSubscriptionKeys, payload: object, o: { urgency?: 'normal' | 'high'; ttlSec?: number } = {}): Promise<PushOutcome> {
    const body = encryptPayload(Buffer.from(JSON.stringify(payload)), sub.p256dh, sub.auth);
    try {
      const r = await this.fetchImpl(sub.endpoint, {
        method: 'POST', body: new Uint8Array(body), redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          authorization: this.vapid.header(sub.endpoint), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
          ttl: String(o.ttlSec ?? 24 * 3600), urgency: o.urgency ?? 'normal',
        },
      });
      if (r.status === 201 || r.status === 200 || r.status === 202) return 'sent';
      if (r.status === 404 || r.status === 410) return 'gone';           // subscription expired or unsubscribed
      if (r.status === 400 || r.status === 403 || r.status === 413) return 'gone'; // will never succeed as is
      return 'retry';                                                    // 429, 5xx
    } catch {
      return 'retry';
    }
  }
}
