import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requireAuth } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { maskPhone, normalizeIranMobile } from '../../lib/phone.ts';
import { mfaState, platformMfaRoutes, requirePlatformMfa } from './mfa.ts';

/**
 * Platform staff (owner / support). They hold no clinic membership, so RLS gives them nothing;
 * every cross-tenant read or write is a security-definer function that checks platform_staff first.
 * No function here returns clinical data.
 */
const Tenant = z.object({ tenantId: z.string().uuid() });

function mapDbError(e: unknown): never {
  const code = (e as { code?: string }).code;
  if (code === '42501') throw Errors.forbidden();
  if (code === 'P0002') throw Errors.notFound();
  if (code === '23505') throw Errors.conflict('This slug or manager already exists');
  if (code === '22023' || code === '23514') throw Errors.unprocessable('Invalid value');
  throw e;
}

export async function platformRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const P = { preHandler: requirePlatformMfa() };
  await app.register(platformMfaRoutes);
  const tx = async <R>(req: FastifyRequest, fn: (c: pg.PoolClient) => Promise<R>) => {
    try {
      return await withTx(deps.pool, { userId: req.auth!.userId }, fn);
    } catch (e) {
      if (e instanceof AppError) throw e;
      mapDbError(e);
    }
  };

  // Works before the second factor: tells the panel which step comes next.
  app.get('/platform/me', { preHandler: requireAuth() }, async (req) => tx(req, async (c) => {
    const r = await c.query<{ role: string }>(
      `select ps.role from platform_staff ps where ps.user_id = $1 and ps.status = 'active' and app.is_platform(null)`, [req.auth!.userId]);
    if (!r.rows[0]) throw Errors.forbidden();
    return ok({ role: r.rows[0].role, mfa: await mfaState(c, req.auth!.userId, req.auth!.sessionId) });
  }));

  app.get('/platform/tenants', P, async (req) => tx(req, async (c) => ok((await c.query(
    `select id, slug, name, status, created_at as "createdAt", managers, therapists, reception, patients, last_activity as "lastActivity"
       from app.platform_tenants()`)).rows)));

  app.post('/platform/tenants', P, async (req, reply) => {
    const b = parse(z.object({
      slug: z.string().regex(/^[a-z0-9-]{3,40}$/),
      name: z.string().trim().min(2).max(200),
      managerPhone: z.string().min(10).max(16),
      status: z.enum(['trial', 'active']).default('trial'),
    }), req.body);
    const phone = normalizeIranMobile(b.managerPhone);
    if (!phone) throw Errors.unprocessable('Invalid mobile number');
    const r = await tx(req, async (c) => (await c.query<{ tenant_id: string; membership_id: string }>(
      `select tenant_id, membership_id from app.platform_provision($1, $2, $3, $4)`, [b.slug, b.name, phone, b.status])).rows[0]!);
    reply.code(201);
    return ok({ tenantId: r.tenant_id, managerMembershipId: r.membership_id });
  });

  app.post('/platform/tenants/:tenantId/status', P, async (req) => {
    const { tenantId } = parse(Tenant, req.params);
    const { status } = parse(z.object({ status: z.enum(['trial', 'active', 'suspended']) }), req.body);
    await tx(req, (c) => c.query(`select app.platform_set_tenant_status($1, $2)`, [tenantId, status]));
    return ok({ tenantId, status });
  });

  const health = async (c: pg.PoolClient) => {
    const h = (await c.query<{ j: Record<string, unknown> }>(`select app.platform_health() as j`)).rows[0]!.j;
    const b = (await c.query<{ j: Record<string, unknown> }>(`select app.platform_backup_status() as j`)).rows[0]!.j;
    // Background jobs (may run in a separate worker process): a stale job means reminders, AI or retention have stopped.
    const jobs = (await c.query(`select job, instance, last_ok_at as "lastOkAt", last_error_at as "lastErrorAt", last_error_type as "lastErrorType", stale from app.jobs_status()`)).rows;
    return { ...h, backup: b, jobs, engines: { stt: !!deps.ai.stt, llm: !!deps.ai.llm }, turnConfigured: deps.config.turnUrls.length > 0,
      uptimeSeconds: Math.round(process.uptime()) };
  };

  app.get('/platform/health', P, async (req) => tx(req, async (c) => ok(await health(c))));

  // The panel's first page. The role is read from the database; each function checks it again.
  app.get('/platform/dashboard', P, async (req) => tx(req, async (c) => {
    const owner = (await c.query<{ o: boolean }>(`select app.is_platform('platform_owner') as o`)).rows[0]!.o;
    const d = (await c.query<{ j: Record<string, unknown> }>(
      owner ? `select app.platform_owner_dashboard() as j` : `select app.platform_support_dashboard() as j`)).rows[0]!.j;
    return ok({ role: owner ? 'platform_owner' : 'platform_support', [owner ? 'owner' : 'support']: d, health: await health(c) });
  }));

  // ---- Recording / STT / AI: on only with a recorded legal + clinical approval (the database enforces it) ----
  app.get('/platform/tenants/:tenantId/features', P, async (req) => {
    const { tenantId } = parse(Tenant, req.params);
    return tx(req, async (c) => ok((await c.query<{ j: unknown }>(`select app.platform_tenant_features($1) as j`, [tenantId])).rows[0]!.j));
  });

  app.post('/platform/tenants/:tenantId/features', P, async (req) => {
    const { tenantId } = parse(Tenant, req.params);
    const Ref = z.string().trim().min(3).max(120);
    const b = parse(z.discriminatedUnion('enabled', [
      z.object({ feature: z.enum(['recording', 'stt', 'ai']), enabled: z.literal(true), legalRef: Ref, legalApprover: Ref, clinicalRef: Ref, clinicalApprover: Ref }),
      z.object({ feature: z.enum(['recording', 'stt', 'ai']), enabled: z.literal(false) }),
    ]), req.body);
    await tx(req, (c) => c.query(`select app.platform_set_feature($1, $2, $3, $4, $5, $6, $7)`, b.enabled
      ? [tenantId, b.feature, true, b.legalRef, b.legalApprover, b.clinicalRef, b.clinicalApprover]
      : [tenantId, b.feature, false, null, null, null, null]));
    return ok({ tenantId, feature: b.feature, enabled: b.enabled });
  });

  // ---- Incident response ----
  app.get('/platform/alerts', P, async (req) => tx(req, async (c) => ok((await c.query(
    `select id, rule, severity, subject, tenant_name as "tenantName", hits, first_seen as "firstSeen", last_seen as "lastSeen", status
       from app.platform_alerts()`)).rows)));

  app.post('/platform/alerts/:id/ack', P, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    await tx(req, (c) => c.query(`select app.platform_ack_alert($1)`, [id]));
    return ok({ id, status: 'acknowledged' });
  });

  app.post('/platform/sessions/revoke', P, async (req) => {
    const b = parse(z.union([z.object({ tenantId: z.string().uuid() }), z.object({ phone: z.string().min(10).max(16) })]), req.body);
    let phone: string | null = null;
    if ('phone' in b) { phone = normalizeIranMobile(b.phone); if (!phone) throw Errors.unprocessable('Invalid mobile number'); }
    const n = await tx(req, async (c) => (await c.query<{ n: number }>(`select app.platform_revoke_sessions($1, $2) as n`,
      ['tenantId' in b ? b.tenantId : null, phone])).rows[0]!.n);
    return ok({ revoked: n });
  });

  // ---- Platform staff (owner only) ----
  app.get('/platform/staff', P, async (req) => tx(req, async (c) => ok((await c.query<{ phone: string }>(
    `select id, phone, role, status, mfa, is_self as "isSelf", created_at as "createdAt" from app.platform_staff_list()`)).rows
    .map((s) => ({ ...s, phone: maskPhone(s.phone) })))));

  app.post('/platform/staff', P, async (req, reply) => {
    const b = parse(z.object({ phone: z.string().min(10).max(16), role: z.enum(['platform_owner', 'platform_support']) }), req.body);
    const phone = normalizeIranMobile(b.phone);
    if (!phone) throw Errors.unprocessable('Invalid mobile number');
    const id = await tx(req, async (c) => (await c.query<{ id: string }>(`select app.platform_staff_add($1, $2) as id`, [phone, b.role])).rows[0]!.id);
    reply.code(201);
    return ok({ id, role: b.role });
  });

  for (const [path, action] of [['revoke', 'revoke'], ['reset-mfa', 'reset_mfa']] as const) {
    app.post(`/platform/staff/:id/${path}`, P, async (req) => {
      const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
      await tx(req, (c) => c.query(`select app.platform_staff_change($1, $2)`, [id, action]));
      return ok({ id });
    });
  }

  // ---- Support access ----
  app.get('/platform/support', P, async (req) => tx(req, async (c) => ok((await c.query(
    `select id, tenant_id as "tenantId", tenant_name as "tenantName", ticket_ref as "ticketRef", scope, duration_minutes as "durationMinutes",
            status, expires_at as "expiresAt", active, created_at as "createdAt" from app.support_my_requests()`)).rows)));

  app.post('/platform/support', P, async (req, reply) => {
    const b = parse(z.object({
      tenantId: z.string().uuid(),
      ticketRef: z.string().regex(/^[A-Z0-9-]{3,40}$/),
      reason: z.string().trim().min(5).max(500),
      scope: z.enum(['settings', 'members', 'schedule']),
      durationMinutes: z.number().int().min(15).max(240),
    }), req.body);
    const id = await tx(req, async (c) => (await c.query<{ id: string }>(
      `select app.support_request($1, $2, $3, $4, $5) as id`, [b.tenantId, b.ticketRef, b.reason, b.scope, b.durationMinutes])).rows[0]!.id);
    reply.code(201);
    return ok({ id, status: 'pending' });
  });

  app.get('/platform/support/:tenantId/:scope', P, async (req) => {
    const p = parse(z.object({ tenantId: z.string().uuid(), scope: z.enum(['settings', 'members', 'schedule']) }), req.params);
    const data = await tx(req, async (c) => (await c.query<{ j: unknown }>(`select app.support_read_${p.scope}($1) as j`, [p.tenantId])).rows[0]!.j);
    // The denied attempt is already in the clinic's audit log (written by the same function).
    if (data === null) throw new AppError(403, 'NO_ACTIVE_GRANT', 'No approved, unexpired support access for this clinic and scope');
    return ok({ scope: p.scope, data });
  });
}
