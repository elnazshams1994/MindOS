// Background job worker: notifications, push/SMS, AI/STT and retention, without the HTTP API.
// Run one or more next to API instances started with RUN_JOBS=off. Singleton jobs are serialized
// across processes with Postgres advisory locks; AI jobs are shared with skip-locked claims.
import { startJobs } from './jobs/runner.ts';
import { buildDeps } from './lib/build-deps.ts';
import { loadConfig } from './lib/config.ts';
import { createPool } from './lib/db.ts';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const deps = buildDeps(config, pool);
const log = (job: string, e: unknown) =>
  // Error type only: messages can carry identifiers.
  console.error(JSON.stringify({ level: 'error', msg: 'job failed', job, type: (e as Error)?.name ?? 'Error', at: new Date().toISOString() }));
const stop = startJobs(deps, 15_000, log);
console.log(JSON.stringify({ level: 'info', msg: 'worker started', pid: process.pid }));

const shutdown = async () => {
  await stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
