import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { keyedHash, randomToken } from '../../lib/crypto.ts';
import { withTx } from '../../lib/db.ts';
import type { ActiveMembership, AuthContext, Deps } from '../../lib/types.ts';

export const REFRESH_COOKIE = 'mindos_rt';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

export function refreshHash(deps: Deps, token: string): Buffer {
  return keyedHash(deps.config.OTP_PEPPER, 'refresh', token);
}

/** Creates a session and its first refresh token inside the given transaction. */
export async function createSession(
  deps: Deps,
  c: pg.PoolClient,
  userId: string,
  meta: { ip: string | null; userAgent: string | null },
): Promise<{ sessionId: string; refreshToken: string; accessToken: string }> {
  const cfg = deps.config;
  const sessionId = randomUUID();
  await c.query(
    `insert into auth_sessions (id, user_id, ip, user_agent, idle_expires_at, absolute_expires_at)
     values ($1, $2, $3, $4, now() + make_interval(secs => $5), now() + make_interval(secs => $6))`,
    [sessionId, userId, meta.ip, meta.userAgent?.slice(0, 300) ?? null, cfg.sessionIdleTtlSec, cfg.sessionAbsoluteTtlSec],
  );
  const refreshToken = await issueRefreshToken(deps, c, sessionId, null);
  const accessToken = await deps.tokens.sign({ sub: userId, sid: sessionId });
  return { sessionId, refreshToken, accessToken };
}

export async function issueRefreshToken(deps: Deps, c: pg.PoolClient, sessionId: string, parentId: string | null) {
  const token = randomToken(32);
  await c.query(
    `insert into refresh_tokens (session_id, token_hash, parent_id, expires_at)
     values ($1, $2, $3, now() + make_interval(secs => $4))`,
    [sessionId, refreshHash(deps, token), parentId, deps.config.refreshTokenTtlSec],
  );
  return token;
}

export function setRefreshCookie(deps: Deps, reply: FastifyReply, token: string) {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: deps.config.isProd,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    maxAge: deps.config.refreshTokenTtlSec,
  });
}

export function clearRefreshCookie(reply: FastifyReply) {
  reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
}

/**
 * Resolves the caller from the bearer token. Every request re-reads the session, user and
 * membership from the database, so revocation and suspension take effect immediately.
 */
export async function resolveAuth(req: FastifyRequest): Promise<AuthContext | null> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return resolveToken(req.server.deps, header.slice(7));
}

/** Same as resolveAuth for a raw access token (used by the voice WebSocket, whose token arrives in a message). */
export async function resolveToken(deps: Deps, token: string): Promise<AuthContext | null> {
  const claims = await deps.tokens.verify(token);
  if (!claims) return null;

  return withTx(deps.pool, { userId: claims.sub }, async (c) => {
    const s = await c.query<{ active_membership_id: string | null }>(
      `select s.active_membership_id
         from auth_sessions s join users u on u.id = s.user_id
        where s.id = $1 and s.user_id = $2 and s.revoked_at is null
          and s.idle_expires_at > now() and s.absolute_expires_at > now()
          and u.status = 'active' and u.deleted_at is null`,
      [claims.sid, claims.sub],
    );
    const row = s.rows[0];
    if (!row) return null;

    let membership: ActiveMembership | null = null;
    if (row.active_membership_id) {
      const m = await c.query<{ id: string; tenant_id: string; role: ActiveMembership['role']; status: ActiveMembership['status']; tenant_status: ActiveMembership['tenantStatus']; profile_pending: boolean }>(
        `select m.id, m.tenant_id, m.role, m.status, m.profile_pending, t.status as tenant_status
           from clinic_memberships m join tenants t on t.id = m.tenant_id
          where m.id = $1 and m.user_id = $2`,
        [row.active_membership_id, claims.sub],
      );
      const mr = m.rows[0];
      if (mr) membership = { id: mr.id, tenantId: mr.tenant_id, role: mr.role, status: mr.status, tenantStatus: mr.tenant_status, profilePending: mr.profile_pending };
    }
    return { userId: claims.sub, sessionId: claims.sid, membership };
  });
}
