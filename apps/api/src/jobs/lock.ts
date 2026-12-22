import type pg from 'pg';

/**
 * Runs fn only if no other process holds the named lock (Postgres session advisory lock).
 * Used for steps that must not run twice at once when several workers are running
 * (expiring holds, security alert detection, retention). Returns undefined when skipped.
 */
export async function withJobLock<R>(pool: pg.Pool, name: string, fn: () => Promise<R>): Promise<R | undefined> {
  const client = await pool.connect();
  try {
    const got = (await client.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext('mindos.job.' || $1)) as ok`, [name])).rows[0]!.ok;
    if (!got) return undefined;
    try { return await fn(); }
    finally { await client.query(`select pg_advisory_unlock(hashtext('mindos.job.' || $1))`, [name]).catch(() => {}); }
  } finally { client.release(); }
}
