import type { PushSender } from '../modules/push/webpush.ts';
import type { MalwareScanner } from '../modules/attachments/scanner.ts';
import type pg from 'pg';
import type { Config } from './config.ts';
import type { TokenService } from './jwt.ts';
import type { SmsSender } from '../modules/auth/sms.ts';
import type { PaymentGateway } from '../modules/payments/gateway.ts';
import type { FieldCrypto } from './field-crypto.ts';
import type { ObjectStore } from '../modules/voice/store.ts';
import type { AiEngines } from '../modules/ai/engines.ts';

export type Role = 'patient' | 'therapist' | 'reception' | 'clinic_manager';

export interface ActiveMembership {
  id: string;
  tenantId: string;
  role: Role;
  status: 'pending_consent' | 'active' | 'suspended' | 'revoked';
  tenantStatus: 'trial' | 'active' | 'suspended' | 'archived';
  /** A newly registered patient who has not completed the required profile yet. */
  profilePending: boolean;
}

export interface AuthContext {
  userId: string;
  sessionId: string;
  membership: ActiveMembership | null;
}

export interface Deps {
  config: Config;
  pool: pg.Pool;
  tokens: TokenService;
  sms: SmsSender;
  gateway: PaymentGateway;
  fieldCrypto: FieldCrypto;
  objectStore: ObjectStore;
  /** Malware scanner for uploads (ClamAV in production; the EICAR-only dev scanner when absent). */
  scanner?: MalwareScanner;
  /** Web Push sender and VAPID public key (absent = push off). */
  push?: { sender: PushSender; publicKey: string; allowedHosts: string[] };
  /** Self-hosted STT/LLM engines (null = not configured; jobs then wait). */
  ai: AiEngines;
  /** Per-IP limit for /auth/* endpoints per minute. */
  authRateLimitMax?: number;
  /** Per-IP limit for all endpoints per minute. */
  globalRateLimitMax?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
  interface FastifyInstance {
    deps: Deps;
  }
}
