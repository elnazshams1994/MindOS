// Local PostgreSQL cluster for development and tests (binaries come from npm; no system install).
// NOT used in staging/production — there PostgreSQL runs on a private network managed by infra.
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

export interface ClusterOptions {
  dataDir: string;
  port: number;
  persistent: boolean;
  database: string;
  adminPassword: string;
  appPassword: string;
}

export const SUPERUSER = 'postgres';
export const SUPERUSER_PASSWORD = 'local-superuser-dev-only';

export async function startCluster(o: ClusterOptions, init: boolean): Promise<EmbeddedPostgres> {
  const cluster = new EmbeddedPostgres({
    databaseDir: o.dataDir,
    port: o.port,
    user: SUPERUSER,
    password: SUPERUSER_PASSWORD,
    persistent: o.persistent,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
    onLog: () => {},
    onError: (e) => console.error('[postgres]', String(e).trim()),
  });
  if (init) await cluster.initialise();
  await cluster.start();
  return cluster;
}

/** Create the two application roles and the database (idempotent). */
export async function bootstrapRolesAndDatabase(o: ClusterOptions): Promise<void> {
  const su = new pg.Client({ host: '127.0.0.1', port: o.port, user: SUPERUSER, password: SUPERUSER_PASSWORD, database: 'postgres' });
  await su.connect();
  try {
    const q = (sql: string) => su.query(sql);
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const roles = await su.query<{ rolname: string }>(`select rolname from pg_roles where rolname in ('mindos_admin','mindos_app')`);
    const have = new Set(roles.rows.map((r) => r.rolname));
    if (!have.has('mindos_admin')) await q(`create role mindos_admin login nosuperuser bypassrls password ${lit(o.adminPassword)}`);
    if (!have.has('mindos_app')) await q(`create role mindos_app login nosuperuser nobypassrls password ${lit(o.appPassword)}`);
    const db = await su.query(`select 1 from pg_database where datname = $1`, [o.database]);
    if (db.rowCount === 0) await q(`create database ${o.database} owner mindos_admin`);
  } finally {
    await su.end();
  }
  // Lock down the public schema in the new database.
  const su2 = new pg.Client({ host: '127.0.0.1', port: o.port, user: SUPERUSER, password: SUPERUSER_PASSWORD, database: o.database });
  await su2.connect();
  try {
    await su2.query(`revoke create on schema public from public`);
    await su2.query(`alter schema public owner to mindos_admin`);
    await su2.query(`grant usage on schema public to mindos_app`);
  } finally {
    await su2.end();
  }
}
