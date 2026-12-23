import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../../lib/authz.ts';
import { keyedHash, otpCode, safeEqual } from '../../lib/crypto.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { PhoneSchema } from '../../lib/phone.ts';
import { audit, securityEvent } from '../audit/audit.ts';
import { SmsText } from './sms.ts';
import {
  REFRESH_COOKIE,
  clearRefreshCookie,
  createSession,
  issueRefreshToken,
  refreshHash,
  setRefreshCookie,
} from './session.ts';

const OtpRequestBody = z.object({ phone: PhoneSchema });
const OtpVerifyBody = z.object({
  challengeId: z.string().uuid(),
  code: z
    .string()
    .transform((v) => v.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).trim())
    .pipe(z.string().regex(/^\d{6}$/)),
});

/** Browsers cannot set custom headers cross-site without CORS approval; combined with SameSite=Strict this blocks CSRF on refresh. */
const CSRF_HEADER = 'x-mindos-csrf';

export async function authRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const cfg = deps.config;
  const authLimit = { rateLimit: { max: deps.authRateLimitMax ?? 10, timeWindow: '1 minute' } };

  // --- OTP request -------------------------------------------------------------------------
  // Same response whether or not the number is registered (no account enumeration).
  app.post('/auth/otp/request', { config: authLimit }, async (req) => {
    const { phone } = parse(OtpRequestBody, req.body);

    const result = await withTx(deps.pool, {}, async (c) => {
      const recent = await c.query<{ n: string }>(
        `select count(*) as n from otp_challenges
          where phone_e164 = $1 and created_at > now() - make_interval(secs => $2)`,
        [phone, cfg.otpWindowSec],
      );
      if (Number(recent.rows[0]?.n ?? 0) >= cfg.otpMaxPerWindow) return { limited: true as const };

      await c.query(
        `update otp_challenges set invalidated_at = now()
          where phone_e164 = $1 and consumed_at is null and invalidated_at is null`,
        [phone],
      );
      const id = randomUUID();
      const code = cfg.DEV_FIXED_OTP ?? otpCode(); // the fixed code is refused in staging/production (config)
      await c.query(
        `insert into otp_challenges (id, phone_e164, code_hash, max_attempts, expires_at)
         values ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
        [id, phone, keyedHash(cfg.OTP_PEPPER, 'otp', id, code), cfg.otpMaxAttempts, cfg.otpTtlSec],
      );
      return { limited: false as const, id, code };
    });

    if (result.limited) {
      await securityEvent(deps.pool, { severity: 'low', eventType: 'otp_rate_limited', ip: req.ip, correlationId: req.id });
      throw Errors.tooMany();
    }
    await deps.sms.send(phone, SmsText.otp(result.code));
    return ok({ challengeId: result.id, expiresInSec: cfg.otpTtlSec });
  });

  // --- OTP verify --------------------------------------------------------------------------
  app.post('/auth/otp/verify', { config: authLimit }, async (req, reply) => {
    const body = parse(OtpVerifyBody, req.body);
    const meta = { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null };

    type Outcome =
      | { kind: 'invalid'; locked?: boolean; phone?: string }
      | { kind: 'blocked'; userId: string }
      | { kind: 'ok'; userId: string; isNewUser: boolean; refreshToken: string; accessToken: string };

    // Failed attempts are committed before the error is returned, so counters cannot be reset by an error.
    const outcome = await withTx(deps.pool, {}, async (c): Promise<Outcome> => {
      const r = await c.query<{ phone_e164: string; code_hash: Buffer; attempts: number; max_attempts: number; usable: boolean }>(
        `select phone_e164, code_hash, attempts, max_attempts,
                (consumed_at is null and invalidated_at is null and expires_at > now()) as usable
           from otp_challenges where id = $1 for update`,
        [body.challengeId],
      );
      const ch = r.rows[0];
      if (!ch || !ch.usable || ch.attempts >= ch.max_attempts) return { kind: 'invalid' };

      const matches = safeEqual(ch.code_hash, keyedHash(cfg.OTP_PEPPER, 'otp', body.challengeId, body.code));
      if (!matches) {
        const attempts = ch.attempts + 1;
        await c.query(
          `update otp_challenges set attempts = $2, invalidated_at = case when $2 >= max_attempts then now() end where id = $1`,
          [body.challengeId, attempts],
        );
        return { kind: 'invalid', locked: attempts >= ch.max_attempts, phone: ch.phone_e164 };
      }

      await c.query(`update otp_challenges set consumed_at = now() where id = $1`, [body.challengeId]);
      const inserted = await c.query<{ id: string }>(
        `insert into users (phone_e164) values ($1) on conflict (phone_e164) do nothing returning id`,
        [ch.phone_e164],
      );
      const isNewUser = inserted.rowCount === 1;
      const u = await c.query<{ id: string; status: string; deleted_at: Date | null }>(
        `select id, status, deleted_at from users where phone_e164 = $1`,
        [ch.phone_e164],
      );
      const user = u.rows[0]!;
      if (user.status !== 'active' || user.deleted_at) return { kind: 'blocked', userId: user.id };

      const s = await createSession(deps, c, user.id, meta);
      await audit(c, {
        actorUserId: user.id,
        action: 'auth.login',
        resourceType: 'auth_session',
        resourceId: s.sessionId,
        result: 'success',
        correlationId: req.id,
        ip: req.ip,
        metadata: { method: 'otp', newIdentity: isNewUser },
      });
      return { kind: 'ok', userId: user.id, isNewUser, refreshToken: s.refreshToken, accessToken: s.accessToken };
    });

    if (outcome.kind === 'invalid') {
      if (outcome.locked) {
        await securityEvent(deps.pool, {
          severity: 'medium', eventType: 'otp_locked_after_max_attempts', ip: req.ip, correlationId: req.id,
        });
      }
      throw Errors.invalidCredentials();
    }
    if (outcome.kind === 'blocked') {
      await audit(deps.pool, {
        actorUserId: outcome.userId, action: 'auth.login', result: 'denied', reason: 'account_not_active',
        correlationId: req.id, ip: req.ip,
      });
      throw Errors.forbidden();
    }
    setRefreshCookie(deps, reply, outcome.refreshToken);
    return ok({ accessToken: outcome.accessToken, expiresInSec: cfg.accessTokenTtlSec, isNewUser: outcome.isNewUser });
  });

  // --- Refresh (rotation + reuse detection) -------------------------------------------------
  app.post('/auth/refresh', { config: authLimit }, async (req, reply) => {
    if (req.headers[CSRF_HEADER] !== '1') throw Errors.forbidden();
    const presented = req.cookies[REFRESH_COOKIE];
    if (!presented) throw Errors.unauthenticated();

    type Outcome =
      | { kind: 'invalid' }
      | { kind: 'reuse'; sessionId: string; userId: string }
      | { kind: 'ok'; refreshToken: string; accessToken: string };

    const outcome = await withTx(deps.pool, {}, async (c): Promise<Outcome> => {
      const r = await c.query<{ id: string; session_id: string; used: boolean; token_valid: boolean; user_id: string; session_valid: boolean }>(
        `select rt.id, rt.session_id, (rt.used_at is not null) as used, (rt.expires_at > now()) as token_valid,
                s.user_id,
                (s.revoked_at is null and s.idle_expires_at > now() and s.absolute_expires_at > now()
                  and u.status = 'active' and u.deleted_at is null) as session_valid
           from refresh_tokens rt
           join auth_sessions s on s.id = rt.session_id
           join users u on u.id = s.user_id
          where rt.token_hash = $1
          for update of rt, s`,
        [refreshHash(deps, presented)],
      );
      const t = r.rows[0];
      if (!t) return { kind: 'invalid' };
      if (t.used) {
        // A rotated token was presented again: assume theft, kill the whole session.
        await c.query(
          `update auth_sessions set revoked_at = coalesce(revoked_at, now()), revoke_reason = coalesce(revoke_reason, 'refresh_token_reuse') where id = $1`,
          [t.session_id],
        );
        return { kind: 'reuse', sessionId: t.session_id, userId: t.user_id };
      }
      if (!t.token_valid || !t.session_valid) return { kind: 'invalid' };

      await c.query(`update refresh_tokens set used_at = now() where id = $1`, [t.id]);
      await c.query(
        `update auth_sessions set last_seen_at = now(),
                idle_expires_at = least(now() + make_interval(secs => $2), absolute_expires_at)
          where id = $1`,
        [t.session_id, cfg.sessionIdleTtlSec],
      );
      const refreshToken = await issueRefreshToken(deps, c, t.session_id, t.id);
      const accessToken = await deps.tokens.sign({ sub: t.user_id, sid: t.session_id });
      return { kind: 'ok', refreshToken, accessToken };
    });

    if (outcome.kind === 'reuse') {
      await securityEvent(deps.pool, {
        severity: 'high', eventType: 'refresh_token_reuse', userId: outcome.userId, sessionId: outcome.sessionId,
        ip: req.ip, correlationId: req.id,
      });
    }
    if (outcome.kind !== 'ok') {
      clearRefreshCookie(reply);
      throw Errors.unauthenticated();
    }
    setRefreshCookie(deps, reply, outcome.refreshToken);
    return ok({ accessToken: outcome.accessToken, expiresInSec: cfg.accessTokenTtlSec });
  });

  // --- Logout --------------------------------------------------------------------------------
  app.post('/auth/logout', { preHandler: requireAuth() }, async (req, reply) => {
    const a = req.auth!;
    await withTx(deps.pool, { userId: a.userId }, async (c) => {
      await c.query(
        `update auth_sessions set revoked_at = now(), revoke_reason = 'logout' where id = $1 and revoked_at is null`,
        [a.sessionId],
      );
      await audit(c, {
        tenantId: a.membership?.tenantId, actorUserId: a.userId, actorRole: a.membership?.role,
        action: 'auth.logout', resourceType: 'auth_session', resourceId: a.sessionId, result: 'success',
        correlationId: req.id, ip: req.ip,
      });
    });
    clearRefreshCookie(reply);
    return ok({ loggedOut: true });
  });
}
