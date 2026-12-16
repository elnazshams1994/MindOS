import { createHash, createHmac } from 'node:crypto';
import { KEY_RE, type ObjectStore } from './store.ts';

/**
 * S3-compatible object store (MinIO on the internal network). Objects are already encrypted with the
 * field-crypto envelope before they get here; the bucket should also use server-side encryption.
 * Requests are signed with AWS Signature V4 (path-style URLs, as MinIO expects).
 */
const sha256 = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');
const hmac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export interface SignInput {
  method: string; host: string; path: string; query?: Record<string, string>; headers: Record<string, string>;
  payloadHash: string; accessKey: string; secretKey: string; region: string; amzDate: string;
}

/** Returns the Authorization header value. Exported for the signature test vector. */
export function sigV4(i: SignInput): string {
  const date = i.amzDate.slice(0, 8);
  const headers: Record<string, string> = { host: i.host };
  for (const [k, v] of Object.entries(i.headers)) headers[k.toLowerCase()] = v.trim();
  const names = Object.keys(headers).sort();
  const canonicalQuery = Object.entries(i.query ?? {}).map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&');
  const canonical = [i.method, i.path.split('/').map(enc).join('/'), canonicalQuery,
    names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), i.payloadHash].join('\n');
  const scope = `${date}/${i.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', i.amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + i.secretKey, date), i.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${i.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
}

export class S3ObjectStore implements ObjectStore {
  private readonly base: URL;
  constructor(endpoint: string, private readonly bucket: string, private readonly region: string,
    private readonly accessKey: string, private readonly secretKey: string, private readonly timeoutMs = 30_000) {
    this.base = new URL(endpoint);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Invalid S3 bucket name');
  }

  private async send(method: 'PUT' | 'GET' | 'DELETE', key: string, body?: Buffer): Promise<Response> {
    if (!KEY_RE.test(key)) throw new Error('Invalid object key');
    const path = `/${this.bucket}/${key}`;
    const payloadHash = sha256(body ?? '');
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const headers: Record<string, string> = { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (method === 'PUT') { headers['content-type'] = 'application/octet-stream'; headers['if-none-match'] = '*'; }
    const authorization = sigV4({ method, host: this.base.host, path, headers, payloadHash, accessKey: this.accessKey,
      secretKey: this.secretKey, region: this.region, amzDate });
    return fetch(new URL(path, this.base), {
      method, headers: { ...headers, authorization }, body: body ? new Uint8Array(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  async put(key: string, data: Buffer) {
    const r = await this.send('PUT', key, data);   // If-None-Match: chunks are immutable, never overwritten
    if (!r.ok) throw new Error(`Object store PUT failed with HTTP ${r.status}`);
  }
  async get(key: string) {
    const r = await this.send('GET', key);
    if (!r.ok) throw new Error(`Object store GET failed with HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
  async delete(key: string) {
    const r = await this.send('DELETE', key);
    if (!r.ok && r.status !== 404) throw new Error(`Object store DELETE failed with HTTP ${r.status}`);
  }
}
