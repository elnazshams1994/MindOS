import { buildApp } from './app.ts';
import { startJobs } from './jobs/runner.ts';
import { buildDeps } from './lib/build-deps.ts';
import { loadConfig } from './lib/config.ts';
import { createPool } from './lib/db.ts';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const deps = buildDeps(config, pool);
const app = await buildApp(deps, { logger: true });
// RUN_JOBS=off when background jobs run in their own process (src/worker.ts), e.g. with several API instances.
const stopJobs = config.RUN_JOBS === 'inline'
  ? startJobs(deps, 15_000, (job, e) => app.log.error({ job, err: { type: (e as Error).name } }, 'job failed'))
  : async () => {};
await app.listen({ host: config.HOST, port: config.PORT });

const shutdown = async () => {
  await stopJobs();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
