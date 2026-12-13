// Starts the local development PostgreSQL and keeps it running until Ctrl+C.
// Data lives on an NTFS drive under the user's home (PostgreSQL does not support FAT32).
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapRolesAndDatabase, startCluster } from './pg-cluster.ts';

const dataDir = process.env.MINDOS_PG_DIR ?? path.join(os.homedir(), '.mindos', 'pgdata-dev');
const opts = {
  dataDir,
  port: 54329,
  persistent: true,
  database: 'mindos',
  adminPassword: 'dev_admin_pw',
  appPassword: 'dev_app_pw',
};
const fresh = !existsSync(path.join(dataDir, 'PG_VERSION'));
const cluster = await startCluster(opts, fresh);
await bootstrapRolesAndDatabase(opts);
console.log(`dev PostgreSQL ready on 127.0.0.1:${opts.port} (data: ${dataDir}). Ctrl+C to stop.`);
const stop = async () => { await cluster.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
