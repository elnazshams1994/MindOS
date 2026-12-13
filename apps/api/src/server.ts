import { buildApp } from './app.ts';
import { loadConfig } from './lib/config.ts';
import { createPool } from './lib/db.ts';
import { TokenService } from './lib/jwt.ts';
import { DevOutboxSms } from './modules/auth/sms.ts';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = await buildApp(
  { config, pool, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec), sms: new DevOutboxSms() },
  { logger: true },
);
await app.listen({ host: '127.0.0.1', port: config.PORT });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
