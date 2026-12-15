import pg from 'pg';

export type Queryable = pg.Pool | pg.PoolClient;

export interface DbContext {
  tenantId?: string | null;
  userId?: string | null;
  /** Active clinic membership; clinical tables are scoped to the parties of a therapy case (migration 003). */
  membershipId?: string | null;
}

/**
 * Runs fn in a transaction with the tenant/user context bound for Row-Level Security.
 * The context comes only from the authenticated server-side session, never from request input.
 */
export async function withTx<T>(pool: pg.Pool, ctx: DbContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.membership_id', $3, true)`, [
      ctx.tenantId ?? '',
      ctx.userId ?? '',
      ctx.membershipId ?? '',
    ]);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export function createPool(url: string): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 10, application_name: 'mindos-api' });
}
