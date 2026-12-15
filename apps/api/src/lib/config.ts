import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  OTP_PEPPER: z.string().min(16),
  SMS_PROVIDER: z.enum(['dev-outbox', 'memory']).default('dev-outbox'),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  /** Public origin of the API as seen by browsers and payment gateways (dev: same as web via proxy). */
  API_ORIGIN: z.string().url().optional(),
  /** Key-encryption key for field encryption (32 bytes, base64). Dev/test only — production uses Vault/KMS. */
  MINDOS_KEK: z.string().min(40),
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
  if (isProd && (c.SMS_PROVIDER === 'dev-outbox' || c.SMS_PROVIDER === 'memory')) {
    throw new Error('A real SMS provider adapter is required outside development/test');
  }
  if (isProd && c.AI_ENGINE === 'dev') throw new Error('AI_ENGINE=dev produces synthetic output and is not allowed outside development/test');
  if (isProd && (!c.TURN_URLS || !c.TURN_SECRET)) {
    throw new Error('TURN_URLS and TURN_SECRET are required outside development/test');
  }
  if (isProd) {
    // The local KEK provider is for development only; a Vault/KMS provider is required (Phase 7).
    throw new Error('Field encryption requires a Vault/KMS key provider outside development/test');
  }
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
