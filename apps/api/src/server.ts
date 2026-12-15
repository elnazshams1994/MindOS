import { buildApp } from './app.ts';
import { loadConfig } from './lib/config.ts';
import { createPool } from './lib/db.ts';
import { TokenService } from './lib/jwt.ts';
import { DevOutboxSms } from './modules/auth/sms.ts';
import { startWorker } from './modules/notifications/worker.ts';
import { MockGateway } from './modules/payments/gateway.ts';
import { FieldCrypto, LocalKeyProvider } from './lib/field-crypto.ts';
import { LocalObjectStore } from './modules/voice/store.ts';
import { buildEngines } from './modules/ai/engines.ts';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const deps = {
  config, pool, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec), sms: new DevOutboxSms(),
  gateway: new MockGateway(config.API_ORIGIN), fieldCrypto: new FieldCrypto(new LocalKeyProvider(config.MINDOS_KEK)),
  objectStore: new LocalObjectStore(config.OBJECT_STORE_DIR),
  ai: buildEngines(config),
};
const app = await buildApp(deps, { logger: true });
const stopWorker = startWorker(deps, 15_000, (e) => app.log.error({ err: { type: (e as Error).name } }, 'worker tick failed'));
await app.listen({ host: '127.0.0.1', port: config.PORT });

const shutdown = async () => {
  stopWorker();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
