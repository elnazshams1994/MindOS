// Encrypted backups (Phase 7).
//  - tenant: logical, per-clinic export of every row that belongs to the clinic (plus the user records
//    its memberships point to), gzip + AES-256-GCM. Restorable per clinic; used by the restore test.
//  - full: pg_dump -Fc of the whole database through the same encryption (needs pg_dump on PATH: the
//    production host). Point-in-time recovery comes from WAL archiving in the database platform (see runbook).
// Sessions, refresh tokens, OTPs and idempotency keys are never backed up. Encrypted fields stay encrypted
// (their keys are wrapped by Vault/KMS), so a backup file alone reveals no clinical content even before
// the backup encryption.
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import pg from 'pg';

const MAGIC = Buffer.from('MINDOSB1');           // 8 bytes, then 12-byte IV, ciphertext, 16-byte tag
const NOT_BACKED_UP = new Set(['backup_runs']);  // operational, per installation

export function backupKey(env = process.env): Buffer {
  const k = Buffer.from(env.BACKUP_KEY ?? '', 'base64');
  if (k.length !== 32) throw new Error('BACKUP_KEY must be 32 bytes, base64-encoded (kept offline, separate from the database host)');
  return k;
}

/** Streams `source` → gzip → AES-256-GCM → file. Returns size and sha256 of the file. */
async function writeEncrypted(source: Readable, file: string, key: Buffer, gzip = true): Promise<{ bytes: number; sha256: string }> {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({ transform(chunk, _e, cb) { hash.update(chunk); bytes += chunk.length; cb(null, chunk); } });
  tap.write(Buffer.concat([MAGIC, iv]));
  const stages: NodeJS.ReadWriteStream[] = gzip ? [createGzip({ level: 6 }), cipher] : [cipher];
  await pipeline(source, ...stages, new Transform({
    transform(chunk, _e, cb) { cb(null, chunk); },
    flush(cb) { cb(null, cipher.getAuthTag()); },
  }), tap, out);
  return { bytes, sha256: hash.digest('hex') };
}

/** Decrypts a backup file and yields its plaintext lines (tenant backups). Fails on a wrong key or any tampering. */
export async function* readTenantBackup(file: string, key: Buffer): AsyncGenerator<string> {
  const size = (await stat(file)).size;
  const fh = await open(file, 'r');
  const head = Buffer.alloc(20); const tag = Buffer.alloc(16);
  await fh.read(head, 0, 20, 0); await fh.read(tag, 0, 16, size - 16); await fh.close();
  if (!head.subarray(0, 8).equals(MAGIC)) throw new Error('Not a MindOS backup file');
  const decipher = createDecipheriv('aes-256-gcm', key, head.subarray(8, 20));
  decipher.setAuthTag(tag);
  const gunzip = createGunzip();
  const src = createReadStream(file, { start: 20, end: size - 17 });
  src.pipe(decipher).pipe(gunzip);
  decipher.on('error', (e) => gunzip.destroy(e));
  let rest = '';
  for await (const chunk of gunzip) {
    rest += chunk.toString('utf8');
    let i;
    while ((i = rest.indexOf('\n')) >= 0) { yield rest.slice(0, i); rest = rest.slice(i + 1); }
  }
  if (rest) yield rest;
}

export interface Manifest {
  format: 'mindos-tenant-backup/1'; tenantId: string; slug: string; createdAt: string; migrations: string[]; tables: Record<string, number>;
}

async function tenantTables(c: pg.Client): Promise<string[]> {
  const r = await c.query<{ table_name: string }>(
    `select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenant_id'
       and table_name in (select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')
     order by table_name`);
  return r.rows.map((x) => x.table_name).filter((t) => !NOT_BACKED_UP.has(t));
}

/** Logical per-clinic backup, read in one repeatable-read snapshot (consistent across tables). */
export async function backupTenant(adminUrl: string, slug: string, file: string, key: Buffer) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  const started = new Date();
  try {
    await c.query('begin isolation level repeatable read read only');
    const t = await c.query<{ id: string }>(`select id from tenants where slug = $1`, [slug]);
    if (!t.rows[0]) throw new Error('Unknown clinic slug');
    const tenantId = t.rows[0].id;
    const migrations = (await c.query<{ version: string }>(`select version from schema_migrations order by version`)).rows.map((r) => r.version);
    const tables: Record<string, number> = {};
    const sources: { table: string; sql: string; params: unknown[] }[] = [
      { table: 'tenants', sql: `select row_to_json(x)::text as j from tenants x where id = $1`, params: [tenantId] },
      { table: 'users', sql: `select row_to_json(x)::text as j from users x where id in (select user_id from clinic_memberships where tenant_id = $1)`, params: [tenantId] },
      ...(await tenantTables(c)).map((table) => ({ table, sql: `select row_to_json(x)::text as j from ${pg.escapeIdentifier(table)} x where tenant_id = $1`, params: [tenantId] })),
    ];
    async function* lines() {
      for (const s of sources) {
        tables[s.table] = 0;
        await c.query(`declare bk no scroll cursor for ${s.sql.replace('$1', pg.escapeLiteral(tenantId))}`);
        for (;;) {
          const r = await c.query<{ j: string }>('fetch 2000 from bk');
          if (!r.rows.length) break;
          for (const row of r.rows) { tables[s.table]!++; yield `{"t":${JSON.stringify(s.table)},"r":${row.j}}\n`; }
        }
        await c.query('close bk');
      }
      const manifest: Manifest = { format: 'mindos-tenant-backup/1', tenantId, slug, createdAt: started.toISOString(), migrations, tables };
      yield JSON.stringify({ manifest }) + '\n';
    }
    const res = await writeEncrypted(Readable.from(lines()), file, key);
    await c.query('commit');
    await recordRun(c, { kind: 'tenant', tenantId, status: 'succeeded', started, ...res, location: file.split(/[\\/]/).pop()!, details: { tables: Object.keys(tables).length } });
    return { tenantId, tables, ...res };
  } catch (e) {
    await c.query('rollback').catch(() => {});
    await recordRun(c, { kind: 'tenant', status: 'failed', started, errorCode: 'backup_error' }).catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

/** Whole-database backup with pg_dump (custom format) through the same encryption. */
export async function backupFull(adminUrl: string, file: string, key: Buffer) {
  const started = new Date();
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    const child = spawn('pg_dump', ['--format=custom', '--compress=0', '--no-password', '--dbname', adminUrl], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const exit = new Promise<number>((resolve, reject) => { child.on('error', reject); child.on('close', (code) => resolve(code ?? 1)); });
    const res = await writeEncrypted(child.stdout, file, key, true);
    if ((await exit) !== 0) throw new Error(`pg_dump failed: ${stderr.split('\n')[0]?.slice(0, 200)}`);
    await recordRun(c, { kind: 'full', status: 'succeeded', started, ...res, location: file.split(/[\\/]/).pop()! });
    return res;
  } catch (e) {
    await recordRun(c, { kind: 'full', status: 'failed', started, errorCode: 'pg_dump_failed' }).catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

export async function recordRun(c: pg.Client, r: { kind: string; tenantId?: string; status: string; started: Date; bytes?: number; sha256?: string;
  location?: string; errorCode?: string; details?: Record<string, unknown> }) {
  await c.query(`insert into backup_runs (kind, tenant_id, status, started_at, bytes, sha256, location, error_code, details) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [r.kind, r.tenantId ?? null, r.status, r.started, r.bytes ?? null, r.sha256 ?? null, r.location ?? null, r.errorCode ?? null, JSON.stringify(r.details ?? {})]);
}

/** Restores a tenant backup into an (empty) database as superuser, triggers/FK checks off during load. */
export async function restoreTenant(superUrl: string, file: string, key: Buffer): Promise<{ manifest: Manifest; restored: Record<string, number> }> {
  const c = new pg.Client({ connectionString: superUrl });
  await c.connect();
  const restored: Record<string, number> = {};
  let manifest: Manifest | null = null;
  try {
    await c.query('begin');
    await c.query(`set local session_replication_role = replica`);
    for await (const line of readTenantBackup(file, key)) {
      if (!line) continue;
      const o = JSON.parse(line) as { t?: string; r?: unknown; manifest?: Manifest };
      if (o.manifest) { manifest = o.manifest; continue; }
      const t = pg.escapeIdentifier(o.t!);
      await c.query(`insert into ${t} select * from json_populate_record(null::${t}, $1::json)`, [JSON.stringify(o.r)]);
      restored[o.t!] = (restored[o.t!] ?? 0) + 1;
    }
    if (!manifest) throw new Error('Backup has no manifest (truncated?)');
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
  return { manifest, restored };
}

void Writable;
