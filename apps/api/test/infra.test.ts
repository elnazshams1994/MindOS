// Phase 7: production adapters, fail-closed config, feature approvals, security alerts, incident actions, backups.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { loadConfig } from '../src/lib/config.ts';
import { VaultTransitKeyProvider } from '../src/lib/vault.ts';
import { S3ObjectStore, sigV4 } from '../src/modules/voice/s3-store.ts';
import { backupTenant, readTenantBackup } from '../scripts/backup-lib.ts';
import { restoreTest } from '../scripts/restore-test.ts';
import { activeCare, api, login, loginAs, makeApp, MANAGER_A, MANAGER_B, newPatient, newPlatformUser, newPhone, setupTherapist, type Session, type TestCtx } from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const platformUser = (role: 'platform_owner' | 'platform_support'): Promise<Session> => newPlatformUser(t, role);
function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}
const body = (req: import('node:http').IncomingMessage) => new Promise<Buffer>((r) => { const b: Buffer[] = []; req.on('data', (d) => b.push(d)); req.on('end', () => r(Buffer.concat(b))); });

describe('production config', () => {
  const base = { NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@10.0.0.5/db', JWT_SECRET: 'x'.repeat(40), OTP_PEPPER: 'y'.repeat(20),
    TURN_URLS: 'turns:turn.internal:5349', TURN_SECRET: 'z'.repeat(20) };
  it('refuses dev SMS, local keys, local storage and the mock payment gateway outside development', () => {
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'dev-outbox' })).toThrow(/SMS provider/);
    for (const NODE_ENV of ['staging', 'production']) expect(() => loadConfig({ ...base, NODE_ENV, DEV_FIXED_OTP: '000000' })).toThrow(/DEV_FIXED_OTP/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', DEV_FIXED_OTP: '0' })).toThrow(/DEV_FIXED_OTP/);
    // Even with everything else set, there is no real SMS adapter yet, so production cannot start (pilot blocker).
    expect(() => loadConfig({ ...base, KEY_PROVIDER: 'vault', VAULT_ADDR: 'https://vault.internal', VAULT_TOKEN: 'tok-12345678',
      OBJECT_STORE: 's3', S3_ENDPOINT: 'https://minio.internal', S3_BUCKET: 'mindos', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b'.repeat(10) })).toThrow(/SMS provider/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', KEY_PROVIDER: 'vault' })).toThrow(/VAULT_ADDR/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', MINDOS_KEK: Buffer.alloc(32).toString('base64'), OBJECT_STORE: 's3' })).toThrow(/S3_ENDPOINT/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development' })).toThrow(/MINDOS_KEK/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', MINDOS_KEK: Buffer.alloc(32).toString('base64'), MALWARE_SCANNER: 'clamd' })).toThrow(/CLAMD_HOST/);
  });
});

describe('production adapters', () => {
  it('signs S3 requests exactly as AWS documents (SigV4 GET Object example)', () => {
    const auth = sigV4({
      method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt',
      headers: { Range: 'bytes=0-9', 'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'x-amz-date': '20130524T000000Z' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', amzDate: '20130524T000000Z',
    });
    expect(auth).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
      + 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });

  it('S3 store: put / get / idempotent delete, never overwrites, refuses foreign keys', async () => {
    const objects = new Map<string, Buffer>();
    const seenAuth: string[] = [];
    const { server, url } = await listen(async (req, res) => {
      seenAuth.push(String(req.headers.authorization));
      const k = req.url!;
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && objects.has(k)) { res.writeHead(412).end(); return; }
        objects.set(k, await body(req)); res.writeHead(200).end(); return;
      }
      if (req.method === 'GET') { const o = objects.get(k); if (!o) { res.writeHead(404).end(); return; } res.writeHead(200).end(o); return; }
      if (req.method === 'DELETE') { const had = objects.delete(k); res.writeHead(had ? 204 : 404).end(); return; }
      res.writeHead(405).end();
    });
    try {
      const s = new S3ObjectStore(url, 'mindos-test', 'us-east-1', 'ak', 'secret-key-123');
      const key = `${crypto.randomUUID()}/${crypto.randomUUID()}/0`;
      await s.put(key, Buffer.from('encrypted-bytes'));
      expect((await s.get(key)).toString()).toBe('encrypted-bytes');
      await expect(s.put(key, Buffer.from('other'))).rejects.toThrow(/412/);
      await s.delete(key);
      await s.delete(key); // already gone: not an error
      await expect(s.get(key)).rejects.toThrow(/404/);
      await expect(s.put('../../etc/passwd', Buffer.from('x'))).rejects.toThrow(/Invalid object key/);
      expect(seenAuth.every((a) => a.startsWith('AWS4-HMAC-SHA256 Credential=ak/'))).toBe(true);
    } finally { server.close(); }
  });

  it('Vault transit: data keys are wrapped and unwrapped by Vault; errors never echo Vault responses', async () => {
    const kek = randomBytes(32);
    const { server, url } = await listen(async (req, res) => {
      if (req.headers['x-vault-token'] !== 'test-token-1') { res.writeHead(403).end('{"errors":["permission denied: secret-detail"]}'); return; }
      const j = JSON.parse((await body(req)).toString());
      if (req.url === '/v1/transit/encrypt/mindos-kek') {
        const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', kek, iv);
        const ct = Buffer.concat([iv, c.update(Buffer.from(j.plaintext, 'base64')), c.final(), c.getAuthTag()]);
        res.end(JSON.stringify({ data: { ciphertext: 'vault:v1:' + ct.toString('base64') } })); return;
      }
      if (req.url === '/v1/transit/decrypt/mindos-kek') {
        const b = Buffer.from(String(j.ciphertext).slice(9), 'base64');
        const d = createDecipheriv('aes-256-gcm', kek, b.subarray(0, 12)); d.setAuthTag(b.subarray(b.length - 16));
        res.end(JSON.stringify({ data: { plaintext: Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString('base64') } })); return;
      }
      res.writeHead(404).end();
    });
    try {
      const p = new VaultTransitKeyProvider(url, 'test-token-1', 'mindos-kek');
      const dek = randomBytes(32);
      const wrapped = await p.wrap(dek);
      expect(wrapped.toString()).toMatch(/^vault:v1:/);
      expect(wrapped.includes(dek)).toBe(false);
      expect((await p.unwrap(wrapped)).equals(dek)).toBe(true);
      const bad = new VaultTransitKeyProvider(url, 'wrong-token', 'mindos-kek');
      const err = await bad.wrap(dek).catch((e: Error) => e.message);
      expect(err).toMatch(/HTTP 403/);
      expect(err).not.toMatch(/secret-detail/);
      expect(() => new VaultTransitKeyProvider(url, 't', '../sys')).toThrow(/key name/);
    } finally { server.close(); }
  });
});

describe('recording / STT / AI need recorded legal and clinical approval', () => {
  it('the database refuses to switch a feature on without approval; the owner records it; the manager can only switch off', async () => {
    const owner = await platformUser('platform_owner');
    const slug = 'gate-' + Math.random().toString(36).slice(2, 8);
    const mgrPhone = newPhone();
    const created = await api(t, owner).post('/platform/tenants', { slug, name: 'کلینیک آزمون گیت', managerPhone: '0' + mgrPhone.slice(3) });
    const tenantId = created.json().data.tenantId;

    await expect(t.admin.query(`update clinic_settings set recording_enabled = true where tenant_id = $1`, [tenantId])).rejects.toThrow(/approval/);
    const missing = await api(t, owner).post(`/platform/tenants/${tenantId}/features`, { feature: 'stt', enabled: true, legalRef: 'L-1' });
    expect(missing.statusCode).toBe(422);
    const on = await api(t, owner).post(`/platform/tenants/${tenantId}/features`, {
      feature: 'recording', enabled: true, legalRef: 'LEGAL-1405-17', legalApprover: 'مشاور حقوقی ساختگی', clinicalRef: 'CLIN-1405-09', clinicalApprover: 'مشاور بالینی ساختگی' });
    expect(on.statusCode).toBe(200);
    const f = (await api(t, owner).get(`/platform/tenants/${tenantId}/features`)).json().data;
    expect(f.flags.recording).toBe(true);
    expect(f.approvals[0].legalRef).toBe('LEGAL-1405-17');

    const support = await platformUser('platform_support');
    expect((await api(t, support).post(`/platform/tenants/${tenantId}/features`, { feature: 'recording', enabled: false })).statusCode).toBe(403);

    const mgr = await loginAs(t, mgrPhone, 'clinic_manager');
    expect((await api(t, mgr).get('/clinic/features')).json().data.approvals).toHaveLength(1);
    expect((await api(t, mgr).post('/clinic/features/recording/disable')).statusCode).toBe(200);
    const after = (await api(t, owner).get(`/platform/tenants/${tenantId}/features`)).json().data;
    expect(after.flags.recording).toBe(false);
    expect(after.approvals).toHaveLength(0);   // switching off revokes the approval: a new one is needed
    await expect(t.admin.query(`update clinic_settings set recording_enabled = true where tenant_id = $1`, [tenantId])).rejects.toThrow(/approval/);
  });
});

describe('security alerts and incident response', () => {
  it('a cross-tenant probe becomes a critical alert; OTP abuse from one address becomes an alert; staff acknowledge', async () => {
    const thB = await setupTherapist(t, { managerPhone: MANAGER_B });
    const pB = await newPatient(t, 'clinic-b');
    await activeCare(t, pB, thB, 3);
    const caseB = (await api(t, thB.s).get('/cases')).json().data[0].id;
    const thA = await setupTherapist(t);
    expect((await api(t, thA.s).get(`/cases/${caseB}`)).statusCode).toBe(404);   // nothing revealed to the prober
    const ev = await t.admin.query(`select count(*)::int as n from security_events where event_type = 'cross_tenant_attempt'`);
    expect(ev.rows[0].n).toBeGreaterThan(0);

    for (let i = 0; i < 6; i++) await t.admin.query(`insert into security_events (severity, event_type, ip) values ('low', 'otp_rate_limited', '203.0.113.77')`);
    const c = await t.pool.connect();
    try { await c.query('select app.detect_security_alerts()'); } finally { c.release(); }

    const owner = await platformUser('platform_support');
    const alerts = (await api(t, owner).get('/platform/alerts')).json().data;
    const probe = alerts.find((a: { rule: string }) => a.rule === 'cross_tenant_attempt');
    expect(probe.severity).toBe('critical');
    expect(alerts.some((a: { rule: string; subject: string }) => a.rule === 'auth_abuse' && a.subject === '203.0.113.77')).toBe(true);
    expect(JSON.stringify(alerts)).not.toMatch(/\+98/);
    expect((await api(t, owner).post(`/platform/alerts/${probe.id}/ack`)).statusCode).toBe(200);
    expect((await api(t, owner).post(`/platform/alerts/${probe.id}/ack`)).statusCode).toBe(404);

    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, mgr).get('/platform/alerts')).statusCode).toBe(403);
  });

  it('the owner can sign out every session of a clinic, or one account everywhere', async () => {
    const owner = await platformUser('platform_owner');
    const p = await newPatient(t, 'clinic-b');
    expect((await api(t, p).get('/me')).statusCode).toBe(200);
    const tenantB = (await t.admin.query(`select id from tenants where slug = 'clinic-b'`)).rows[0].id;
    const r = await api(t, owner).post('/platform/sessions/revoke', { tenantId: tenantB });
    expect(r.statusCode).toBe(200);
    expect(r.json().data.revoked).toBeGreaterThan(0);
    expect((await api(t, p).get('/me')).statusCode).toBe(401);

    const p2 = await newPatient(t);
    expect((await api(t, owner).post('/platform/sessions/revoke', { phone: '0' + p2.phone.slice(3) })).json().data.revoked).toBeGreaterThan(0);
    expect((await api(t, p2).get('/me')).statusCode).toBe(401);
    const support = await platformUser('platform_support');
    expect((await api(t, support).post('/platform/sessions/revoke', { tenantId: tenantB })).statusCode).toBe(403);
    const ev = await t.admin.query(`select count(*)::int as n from security_events where event_type = 'incident_sessions_revoked'`);
    expect(ev.rows[0].n).toBeGreaterThanOrEqual(2);
  });
});

describe('encrypted tenant backup and restore test', () => {
  it('backs up one clinic, detects tampering and a wrong key, and restores it with matching counts and decryptable fields', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    await activeCare(t, p, th, 4);
    const caseId = (await api(t, p).get('/my-care')).json().data[0].id;
    expect((await api(t, p).post(`/my-care/${caseId}/messages`, { body: 'پیام ساختگی برای آزمون پشتیبان' })).statusCode).toBe(201);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'mindos-bk-'));
    const key = randomBytes(32);
    try {
      const file = path.join(dir, 'clinic-a.mbk');
      const b = await backupTenant(inject('adminUrl'), 'clinic-a', file, key);
      expect(b.tables.messages).toBeGreaterThan(0);
      const raw = await readFile(file);
      expect(raw.includes(Buffer.from('clinic-a'))).toBe(false);            // nothing readable in the file
      expect(raw.includes(Buffer.from('+98912'))).toBe(false);

      const wrong = async () => { for await (const _ of readTenantBackup(file, randomBytes(32))) { /* drain */ } };
      await expect(wrong()).rejects.toThrow();
      const tampered = path.join(dir, 'tampered.mbk');
      const copy = Buffer.from(raw); copy[Math.floor(copy.length / 2)]! ^= 0xff;
      await writeFile(tampered, copy);
      const bad = async () => { for await (const _ of readTenantBackup(tampered, key)) { /* drain */ } };
      await expect(bad()).rejects.toThrow();

      const r = await restoreTest(file, inject('adminUrl'), { BACKUP_KEY: key.toString('base64'), MINDOS_KEK: Buffer.alloc(32, 7).toString('base64') });
      expect(r.problems).toEqual([]);
      expect(r.status).toBe('succeeded');
      expect(r.decrypted).toBe('ok');
      const run = await t.admin.query(`select status, details from backup_runs where kind = 'restore_test' order by finished_at desc limit 1`);
      expect(run.rows[0].status).toBe('succeeded');
      expect(Number(run.rows[0].details.seconds)).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
