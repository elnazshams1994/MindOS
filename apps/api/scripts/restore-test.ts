// Restore test (run monthly, and before every release):
//   npx tsx --env-file=.env scripts/restore-test.ts <backup-file.mbk>
// Restores a tenant backup into a throwaway PostgreSQL cluster, checks every table's row count against the
// manifest, decrypts one encrypted field with the configured key provider, measures the time (RTO input),
// records the result in backup_runs of the source database, and deletes the throwaway cluster.
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { FieldCrypto, LocalKeyProvider } from '../src/lib/field-crypto.ts';
import { VaultTransitKeyProvider } from '../src/lib/vault.ts';
import { backupKey, recordRun, restoreTenant } from './backup-lib.ts';
import { runMigrations } from './migrate-lib.ts';
import { bootstrapRolesAndDatabase, startCluster, SUPERUSER, SUPERUSER_PASSWORD } from './pg-cluster.ts';

export async function restoreTest(file: string, sourceAdminUrl: string, env = process.env) {
  const started = new Date();
  const t0 = performance.now();
  const port = 54349 + Math.floor(Math.random() * 100);
  const opts = { dataDir: path.join(os.tmpdir(), `mindos-restore-${process.pid}-${port}`), port, persistent: true, database: 'mindos_restore',
    adminPassword: 'restore_admin_' + port, appPassword: 'restore_app_' + port };
  const cluster = await startCluster(opts, true);
  const src = new pg.Client({ connectionString: sourceAdminUrl });
  await src.connect();
  try {
    await bootstrapRolesAndDatabase(opts);
    const adminUrl = `postgres://mindos_admin:${opts.adminPassword}@127.0.0.1:${port}/${opts.database}`;
    await runMigrations(adminUrl, () => {});
    const superUrl = `postgres://${SUPERUSER}:${SUPERUSER_PASSWORD}@127.0.0.1:${port}/${opts.database}`;
    const { manifest, restored } = await restoreTenant(superUrl, file, backupKey(env));

    const problems: string[] = [];
    const target = new pg.Client({ connectionString: adminUrl });
    await target.connect();
    try {
      const have = (await target.query<{ version: string }>('select version from schema_migrations order by version')).rows.map((r) => r.version);
      const missing = manifest.migrations.filter((m) => !have.includes(m));
      if (missing.length) problems.push(`backup is newer than this code: ${missing.join(', ')}`);
      for (const [table, n] of Object.entries(manifest.tables)) {
        const where = table === 'tenants' ? 'id = $1' : table === 'users' ? 'id in (select user_id from clinic_memberships where tenant_id = $1)' : 'tenant_id = $1';
        const c = (await target.query<{ n: number }>(`select count(*)::int as n from ${pg.escapeIdentifier(table)} where ${where}`, [manifest.tenantId])).rows[0]!.n;
        if (c !== n || (restored[table] ?? 0) !== n) problems.push(`${table}: manifest ${n}, restored ${restored[table] ?? 0}, in database ${c}`);
      }
      // Encrypted fields must still decrypt: the backup keeps wrapped keys, the key provider unwraps them.
      let decrypted: string = 'no encrypted rows in this backup';
      const kp = env.KEY_PROVIDER === 'vault'
        ? new VaultTransitKeyProvider(env.VAULT_ADDR!, env.VAULT_TOKEN!, env.VAULT_TRANSIT_KEY ?? 'mindos-kek')
        : new LocalKeyProvider(env.MINDOS_KEK!);
      const fc = new FieldCrypto(kp);
      const sample = await target.query<{ id: string; body_enc: Buffer }>(
        `select id, body_enc from messages where tenant_id = $1 and purged_at is null order by created_at limit 1`, [manifest.tenantId]);
      if (sample.rows[0]) {
        try {
          const v = await fc.decrypt(target as unknown as pg.PoolClient, { tenantId: manifest.tenantId, table: 'messages', column: 'body', rowId: sample.rows[0].id }, sample.rows[0].body_enc);
          decrypted = v !== null ? 'ok' : 'empty';
        } catch { problems.push('an encrypted field did not decrypt with the configured key provider'); decrypted = 'failed'; }
      }
      const seconds = Math.round((performance.now() - t0) / 100) / 10;
      const status = problems.length ? 'failed' : 'succeeded';
      await recordRun(src, { kind: 'restore_test', tenantId: manifest.tenantId, status, started, location: path.basename(file),
        errorCode: problems.length ? 'restore_mismatch' : undefined,
        details: { seconds, tables: Object.keys(manifest.tables).length, rows: Object.values(restored).reduce((x, y) => x + y, 0), decrypted, problems: problems.slice(0, 10) } });
      return { status, seconds, manifest, restored, decrypted, problems };
    } finally {
      await target.end();
    }
  } catch (e) {
    await recordRun(src, { kind: 'restore_test', status: 'failed', started, location: path.basename(file), errorCode: 'restore_error' }).catch(() => {});
    throw e;
  } finally {
    await src.end();
    await cluster.stop();
    await rm(opts.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

if (process.argv[1] && /restore-test\.ts$/.test(process.argv[1])) {
  const file = process.argv[2];
  const url = process.env.DATABASE_ADMIN_URL;
  if (!file || !url) { console.error('usage: restore-test.ts <backup.mbk>  (needs DATABASE_ADMIN_URL, BACKUP_KEY)'); process.exit(2); }
  const r = await restoreTest(path.resolve(file), url);
  console.log(JSON.stringify({ status: r.status, seconds: r.seconds, decrypted: r.decrypted, rows: Object.values(r.restored).reduce((x, y) => x + y, 0), problems: r.problems }));
  process.exit(r.status === 'succeeded' ? 0 : 1);
}
