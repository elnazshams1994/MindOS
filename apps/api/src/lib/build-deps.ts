import type { Config } from './config.ts';
import { TokenService } from './jwt.ts';
import { DevOutboxSms } from '../modules/auth/sms.ts';
import { MockGateway, ZarinpalGateway } from '../modules/payments/gateway.ts';
import { FieldCrypto, LocalKeyProvider } from './field-crypto.ts';
import { LocalObjectStore } from '../modules/voice/store.ts';
import { assertInternalHost, buildEngines } from '../modules/ai/engines.ts';
import { VaultTransitKeyProvider } from './vault.ts';
import { S3ObjectStore } from '../modules/voice/s3-store.ts';
import { ClamdScanner, DevScanner } from '../modules/attachments/scanner.ts';
import { Vapid, WebPushSender } from '../modules/push/webpush.ts';
import type pg from 'pg';
import type { Deps } from './types.ts';

/** Production wiring shared by the API server and the job worker. */
export function buildDeps(config: Config, pool: pg.Pool): Deps {
  const internal = [config.INTERNAL_HOSTS, config.AI_ALLOWED_HOSTS].join(',').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  // Keys and recordings stay inside the clinic's network: refuse to start against a public host.
  const keyProvider = config.KEY_PROVIDER === 'vault'
    ? (assertInternalHost(config.VAULT_ADDR!, internal), new VaultTransitKeyProvider(config.VAULT_ADDR!, config.VAULT_TOKEN!, config.VAULT_TRANSIT_KEY))
    : new LocalKeyProvider(config.MINDOS_KEK!);
  const objectStore = config.OBJECT_STORE === 's3'
    ? (assertInternalHost(config.S3_ENDPOINT!, internal), new S3ObjectStore(config.S3_ENDPOINT!, config.S3_BUCKET!, config.S3_REGION, config.S3_ACCESS_KEY!, config.S3_SECRET_KEY!))
    : new LocalObjectStore(config.OBJECT_STORE_DIR);
  const scanner = config.MALWARE_SCANNER === 'clamd'
    ? (assertInternalHost(`tcp://${config.CLAMD_HOST}:${config.CLAMD_PORT}`, internal), new ClamdScanner(config.CLAMD_HOST!, config.CLAMD_PORT))
    : new DevScanner();
  // Push services are external (Google, Mozilla, Apple, Microsoft): they relay only encrypted, neutral payloads.
  const push = config.VAPID_PUBLIC_KEY
    ? { sender: new WebPushSender(new Vapid(config.VAPID_PUBLIC_KEY, config.VAPID_PRIVATE_KEY!, config.VAPID_SUBJECT!)), publicKey: config.VAPID_PUBLIC_KEY,
        allowedHosts: (config.PUSH_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) }
    : undefined;
  return {
    config, pool, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec), sms: new DevOutboxSms(),
    gateway: config.PAYMENT_PROVIDER === 'zarinpal' ? new ZarinpalGateway({ sandbox: config.ZARINPAL_SANDBOX === 'on' }) : new MockGateway(config.API_ORIGIN),
    fieldCrypto: new FieldCrypto(keyProvider),
    objectStore, scanner, push,
    ai: buildEngines(config),
  };
}
