import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  /** inline: the API process also runs background jobs; off: they run in src/worker.ts. */
  RUN_JOBS: z.enum(['inline', 'off']).default('inline'),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  OTP_PEPPER: z.string().min(16),
  SMS_PROVIDER: z.enum(['dev-outbox', 'memory']).default('dev-outbox'),
  /** Private test instances only: every login code is this value, so anyone who can reach the app can sign in as anyone. */
  DEV_FIXED_OTP: z.string().regex(/^\d{6}$/).optional(),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  /** Public origin of the API as seen by browsers and payment gateways (dev: same as web via proxy). */
  API_ORIGIN: z.string().url().optional(),
  /** Key-encryption key for field encryption (32 bytes, base64). Dev/test only — production uses Vault/KMS. */
  MINDOS_KEK: z.string().min(40).optional(),
  /** TURN for voice sessions (coturn, use-auth-secret). Comma-separated turn:/turns: URLs. Required outside dev. */
  TURN_URLS: z.string().optional(),
  TURN_SECRET: z.string().min(16).optional(),
  /** Where encrypted recording chunks are written in development (production: MinIO adapter, Phase 7). */
  OBJECT_STORE_DIR: z.string().default('.data/objects'),
  /** STT/AI engines: self-hosted only. 'dev' = synthetic output for development and tests. */
  AI_ENGINE: z.enum(['none', 'dev', 'selfhosted']).default('none'),
  STT_URL: z.string().url().optional(),
  STT_MODEL: z.string().default('Systran/faster-whisper-large-v3'),
  LLM_URL: z.string().url().optional(),
  LLM_MODEL: z.string().default('unset'),
  /** Extra internal host names allowed for the engines (private IPs, localhost, *.internal are always allowed). */
  AI_ALLOWED_HOSTS: z.string().optional(),
  /** Field-encryption key provider: 'local' (dev/test KEK in MINDOS_KEK) or Vault Transit (required in production). */
  KEY_PROVIDER: z.enum(['local', 'vault']).default('local'),
  VAULT_ADDR: z.string().url().optional(),
  VAULT_TOKEN: z.string().min(8).optional(),
  VAULT_TRANSIT_KEY: z.string().default('mindos-kek'),
  /** Recording chunks: local files (dev) or an S3-compatible store such as MinIO (required in production). */
  OBJECT_STORE: z.enum(['local', 's3']).default('local'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().min(8).optional(),
  /** Internal host names allowed for Vault and the object store (private IPs, localhost, *.internal always are). */
  INTERNAL_HOSTS: z.string().optional(),
  /** Payment gateway adapter. Each clinic enters its own merchant id in the manager panel. */
  PAYMENT_PROVIDER: z.enum(['mock', 'zarinpal']).default('mock'),
  /** Zarinpal's test environment (no money moves). Not allowed in production. */
  ZARINPAL_SANDBOX: z.enum(['on', 'off']).default('off'),
  /** Address the API listens on (0.0.0.0 inside a container). */
  HOST: z.string().default('127.0.0.1'),
  /** Reverse proxies allowed to set X-Forwarded-For (comma-separated IPs/CIDRs). Without it rate limits see only the proxy. */
  TRUST_PROXY: z.string().optional(),
  /** Upload malware scanning: the EICAR-only dev scanner, or ClamAV (clamd over TCP, required in production). */
  MALWARE_SCANNER: z.enum(['dev', 'clamd']).default('dev'),
  CLAMD_HOST: z.string().optional(),
  CLAMD_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  /** Web Push (VAPID). Optional: without keys, push is off and SMS is used as before. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  /** Extra push-service hosts (tests/staging only); the browser vendors' services are always allowed. */
  PUSH_ALLOWED_HOSTS: z.string().optional(),
});

export type Config = Omit<z.infer<typeof Env>, 'API_ORIGIN'> & {
  API_ORIGIN: string;
  isProd: boolean;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  sessionIdleTtlSec: number;
  sessionAbsoluteTtlSec: number;
  otpTtlSec: number;
  otpMaxAttempts: number;
  otpMaxPerWindow: number;
  otpWindowSec: number;
  invitationTtlSec: number;
  turnUrls: string[];
  /** Production relays all media through TURN, so the two parties never learn each other's IP address. */
  voiceRelayOnly: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Fail closed: never start with missing/weak security configuration.
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  const c = parsed.data;
  const isProd = c.NODE_ENV === 'production' || c.NODE_ENV === 'staging';
  if (c.NODE_ENV === 'production' && c.ZARINPAL_SANDBOX === 'on') throw new Error('ZARINPAL_SANDBOX is not allowed in production');
  if (isProd && c.DEV_FIXED_OTP) throw new Error('DEV_FIXED_OTP disables login security and is not allowed outside development/test');
  if (isProd && (c.SMS_PROVIDER === 'dev-outbox' || c.SMS_PROVIDER === 'memory')) {
    throw new Error('A real SMS provider adapter is required outside development/test');
  }
  if (isProd && c.AI_ENGINE === 'dev') throw new Error('AI_ENGINE=dev produces synthetic output and is not allowed outside development/test');
  if (isProd && (!c.TURN_URLS || !c.TURN_SECRET)) {
    throw new Error('TURN_URLS and TURN_SECRET are required outside development/test');
  }
  if (isProd && c.KEY_PROVIDER !== 'vault') throw new Error('Field encryption requires KEY_PROVIDER=vault outside development/test');
  if (c.KEY_PROVIDER === 'vault' && (!c.VAULT_ADDR || !c.VAULT_TOKEN)) throw new Error('KEY_PROVIDER=vault needs VAULT_ADDR and VAULT_TOKEN');
  if (c.KEY_PROVIDER === 'local' && !c.MINDOS_KEK) throw new Error('KEY_PROVIDER=local needs MINDOS_KEK');
  if (isProd && c.OBJECT_STORE !== 's3') throw new Error('Recordings require OBJECT_STORE=s3 (MinIO) outside development/test');
  if (c.OBJECT_STORE === 's3' && (!c.S3_ENDPOINT || !c.S3_BUCKET || !c.S3_ACCESS_KEY || !c.S3_SECRET_KEY)) {
    throw new Error('OBJECT_STORE=s3 needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY');
  }
  if (isProd && c.MALWARE_SCANNER !== 'clamd') throw new Error('Uploads require MALWARE_SCANNER=clamd (ClamAV) outside development/test');
  if (c.MALWARE_SCANNER === 'clamd' && !c.CLAMD_HOST) throw new Error('MALWARE_SCANNER=clamd needs CLAMD_HOST');
  const vapidSet = [c.VAPID_PUBLIC_KEY, c.VAPID_PRIVATE_KEY, c.VAPID_SUBJECT].filter(Boolean).length;
  if (vapidSet !== 0 && vapidSet !== 3) throw new Error('Web Push needs VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together');
  if (isProd && c.PUSH_ALLOWED_HOSTS) throw new Error('PUSH_ALLOWED_HOSTS is for tests and staging only');
  if (isProd && c.PAYMENT_PROVIDER === 'mock') throw new Error('A real payment gateway adapter is required outside development/test');
  return {
    ...c,
    API_ORIGIN: c.API_ORIGIN ?? c.WEB_ORIGIN,
    isProd,
    accessTokenTtlSec: 10 * 60,
    refreshTokenTtlSec: 14 * 24 * 3600,
    sessionIdleTtlSec: 14 * 24 * 3600,
    sessionAbsoluteTtlSec: 30 * 24 * 3600,
    otpTtlSec: 120,
    otpMaxAttempts: 5,
    otpMaxPerWindow: 3,
    otpWindowSec: 10 * 60,
    invitationTtlSec: 72 * 3600,
    turnUrls: (c.TURN_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean),
    voiceRelayOnly: isProd,
  };
}
