import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requireAuth } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { matchTotp, newTotpSecret, base32, otpauthUrl } from '../../lib/totp.ts';
import { audit, securityEvent } from '../audit/audit.ts';

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const VALID_HOURS = 12;

export type MfaState = 'enroll' | 'verify' | 'ok';

/** Where this login session stands. 'ok' only with an enrolled factor and a code entered in the last 12 hours. */
export async function mfaState(c: pg.PoolClient, userId: string, sessionId: string): Promise<MfaState> {
  const r = await c.query<{ enrolled: boolean; fresh: boolean }>(
    `select exists (select 1 from platform_mfa where user_id = $1 and confirmed_at is not null) as enrolled,
            coalesce((select mfa_verified_at > now() - make_interval(hours => $3) from auth_sessions where id = $2 and user_id = $1), false) as fresh`,
    [userId, sessionId, VALID_HOURS]);
  return !r.rows[0]!.enrolled ? 'enroll' : r.rows[0]!.fresh ? 'ok' : 'verify';
}

/** Guard for every platform route: a stolen phone number (SIM swap) alone must not open the platform panel. */
export function requirePlatformMfa() {
  const auth = requireAuth();
  return async function (this: FastifyInstance, req: FastifyRequest, reply: Parameters<typeof auth>[1]) {
    await auth.call(this, req, reply);
    const a = req.auth!;
    const state = await withTx(req.server.deps.pool, { userId: a.userId }, async (c) => {
      const p = await c.query<{ p: boolean }>(`select app.is_platform(null) as p`);
      if (!p.rows[0]!.p) throw Errors.forbidden();
      return mfaState(c, a.userId, a.sessionId);
    });
    if (state !== 'ok') throw new AppError(403, 'MFA_REQUIRED', 'A second factor is required');
  };
}

export async function platformMfaRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const limited = { preHandler: requireAuth(), config: { rateLimit: { max: deps.authRateLimitMax ?? 10, timeWindow: '1 minute' } } };
  const requireStaff = async (c: pg.PoolClient) => {
    if (!(await c.query<{ p: boolean }>(`select app.is_platform(null) as p`)).rows[0]!.p) throw Errors.forbidden();
  };

  // New secret, shown once. Allowed only until the first correct code; afterwards another owner must reset it.
  app.post('/platform/mfa/enroll', limited, async (req) => {
    const a = req.auth!;
    return withTx(deps.pool, { userId: a.userId }, async (c) => {
      await requireStaff(c);
      const secret = newTotpSecret();
      const r = await c.query(
        `insert into platform_mfa (user_id, secret_enc) values ($1, $2)
         on conflict (user_id) do update set secret_enc = excluded.secret_enc, last_step = 0 where platform_mfa.confirmed_at is null`,
        [a.userId, await deps.fieldCrypto.wrapSecret(a.userId, secret)]);
      if (!r.rowCount) throw Errors.conflict('Already enrolled');
      const phone = (await c.query<{ phone_e164: string }>(`select phone_e164 from users where id = $1`, [a.userId])).rows[0]!.phone_e164;
      return ok({ secret: base32(secret), otpauthUrl: otpauthUrl(secret, phone) });
    });
  });

  app.post('/platform/mfa/verify', limited, async (req) => {
    const a = req.auth!;
    const { code } = parse(z.object({
      code: z.string().transform((v) => v.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/\s/g, '')).pipe(z.string().regex(/^\d{6}$/)),
    }), req.body);
    // The failure counter is committed before the error is returned.
    const outcome = await withTx(deps.pool, { userId: a.userId }, async (c) => {
      await requireStaff(c);
      const m = (await c.query<{ secret_enc: Buffer; confirmed: boolean; last_step: string; failed: number; locked: boolean }>(
        `select secret_enc, confirmed_at is not null as confirmed, last_step, failed, coalesce(locked_until > now(), false) as locked
           from platform_mfa where user_id = $1 for update`, [a.userId])).rows[0];
      if (!m) throw Errors.conflict('Not enrolled');
      if (m.locked) return 'locked' as const;
      const step = matchTotp(await deps.fieldCrypto.unwrapSecret(a.userId, m.secret_enc), code, Number(m.last_step));
      if (step === null) {
        const lock = m.failed + 1 >= MAX_FAILED;
        await c.query(`update platform_mfa set failed = $2, locked_until = case when $3 then now() + make_interval(mins => $4) end where user_id = $1`,
          [a.userId, lock ? 0 : m.failed + 1, lock, LOCK_MINUTES]);
        await securityEvent(c, { severity: lock ? 'high' : 'low', eventType: lock ? 'platform_mfa_locked' : 'platform_mfa_failed', userId: a.userId,
          sessionId: a.sessionId, ip: req.ip, correlationId: req.id });
        return 'invalid' as const;
      }
      await c.query(`update platform_mfa set confirmed_at = coalesce(confirmed_at, now()), last_step = $2, failed = 0, locked_until = null where user_id = $1`, [a.userId, step]);
      await c.query(`update auth_sessions set mfa_verified_at = now() where id = $1 and user_id = $2`, [a.sessionId, a.userId]);
      await audit(c, { actorUserId: a.userId, action: m.confirmed ? 'platform.mfa.verify' : 'platform.mfa.enroll', resourceType: 'auth_session',
        resourceId: a.sessionId, result: 'success', correlationId: req.id, ip: req.ip });
      return 'ok' as const;
    });
    if (outcome === 'locked') throw Errors.tooMany();
    if (outcome === 'invalid') throw new AppError(422, 'INVALID_MFA', 'The code is not correct');
    return ok({ mfa: 'ok' });
  });
}
