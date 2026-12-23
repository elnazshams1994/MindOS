import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Checksum of the content, whatever line endings git gave the file. `accepted` also covers databases migrated from a CRLF checkout. */
export function migrationChecksum(text: string): { checksum: string; accepted: string[] } {
  const lf = text.replace(/\r\n/g, '\n');
  const checksum = sha256(lf);
  return { checksum, accepted: [checksum, sha256(lf.replace(/\n/g, '\r\n'))] };
}

/** Versioned, checksummed, forward-only migrations (Ch1: versioned migrations). Runs as mindos_admin. */
export async function runMigrations(adminUrl: string, log = console.log): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`create table if not exists schema_migrations (
      version text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    const applied = new Map(
      (await client.query<{ version: string; checksum: string }>('select version, checksum from schema_migrations')).rows.map((r) => [r.version, r.checksum]),
    );
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      const { checksum, accepted } = migrationChecksum(sql);
      const prev = applied.get(file);
      if (prev) {
        if (!accepted.includes(prev)) throw new Error(`Migration ${file} was modified after being applied. Write a new migration instead.`);
        continue;
      }
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (version, checksum) values ($1, $2)', [file, checksum]);
        await client.query('commit');
        log(`applied ${file}`);
      } catch (e) {
        await client.query('rollback');
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
}
