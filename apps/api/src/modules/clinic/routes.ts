import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, requirePermission, tenantCtx } from '../../lib/authz.ts';
import { keyedHash, randomToken } from '../../lib/crypto.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { Pagination, ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { PhoneSchema, maskPhone } from '../../lib/phone.ts';
import { audit, securityEvent } from '../audit/audit.ts';
import { SmsText } from '../auth/sms.ts';

const IdParams = z.object({ id: z.string().uuid() });
const MembersQuery = Pagination.extend({
  role: z.enum(['patient', 'therapist', 'reception', 'clinic_manager']).optional(),
  status: z.enum(['pending_consent', 'active', 'suspended', 'revoked']).optional(),
});
const InviteBody = z.object({ phone: PhoneSchema, role: z.enum(['therapist', 'reception']) });
const AcceptBody = z.object({ token: z.string().min(20).max(100) });

export async function clinicRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const inviteHash = (token: string) => keyedHash(deps.config.OTP_PEPPER, 'invitation', token);

  // ---- Members (L1 only; clinic manager never sees clinical data) --------------------------
  app.get('/clinic/members', { preHandler: requirePermission('clinic.members.read') }, async (req) => {
    const ctx = tenantCtx(req);
    const q = parse(MembersQuery, req.query);
    return withTx(deps.pool, ctx, async (c) => {
      // Tenant filter comes from RLS (app.current_tenant()); the explicit filter is defence in depth.
      const where = ['m.tenant_id = $1'];
      const args: unknown[] = [ctx.tenantId];
      if (q.role) { args.push(q.role); where.push(`m.role = $${args.length}`); }
      if (q.status) { args.push(q.status); where.push(`m.status = $${args.length}`); }
      const total = await c.query<{ n: string }>(`select count(*) as n from clinic_memberships m where ${where.join(' and ')}`, args);
      args.push(q.pageSize, (q.page - 1) * q.pageSize);
      const rows = await c.query<{ id: string; role: string; status: string; display_name: string | null; phone_e164: string; created_at: Date }>(
        `select m.id, m.role, m.status, u.display_name, u.phone_e164, m.created_at
           from clinic_memberships m join users u on u.id = m.user_id
          where ${where.join(' and ')}
          order by m.created_at desc, m.id
          limit $${args.length - 1} offset $${args.length}`,
        args,
      );
      return ok(
        rows.rows.map((r) => ({
          id: r.id, role: r.role, status: r.status, displayName: r.display_name,
          phoneMasked: maskPhone(r.phone_e164), joinedAt: r.created_at,
        })),
        { page: q.page, pageSize: q.pageSize, total: Number(total.rows[0]?.n ?? 0) },
      );
    });
  });

  for (const [action, from, to] of [
    ['suspend', 'active', 'suspended'],
    ['reactivate', 'suspended', 'active'],
  ] as const) {
    app.post(`/clinic/members/:id/${action}`, { preHandler: requirePermission('clinic.members.manage') }, async (req) => {
      const ctx = tenantCtx(req);
      const { id } = parse(IdParams, req.params);
      const result = await withTx(deps.pool, ctx, async (c) => {
        const m = await c.query<{ user_id: string; role: string; status: string }>(
          `select user_id, role, status from clinic_memberships where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tenantId],
        );
        const row = m.rows[0];
        if (!row) return 'not_found' as const;
        // Managers cannot change themselves or other managers (that is a platform-level action).
        if (row.user_id === ctx.userId || row.role === 'clinic_manager') return 'forbidden' as const;
        if (row.status !== from) return 'conflict' as const;
        await c.query(`update clinic_memberships set status = $2, updated_by = $3 where id = $1`, [id, to, ctx.userId]);
        await audit(c, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `clinic.member.${action}`,
          resourceType: 'clinic_membership', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip,
          metadata: { targetRole: row.role },
        });
        return 'ok' as const;
      });
      if (result === 'not_found') throw Errors.notFound();
      if (result === 'forbidden') throw Errors.forbidden();
      if (result === 'conflict') throw Errors.conflict();
      return ok({ id, status: to });
    });
  }

  // ---- Invitations: one-time, expiring, revocable, audited, tenant+role scoped -------------
  app.post('/clinic/invitations', { preHandler: requirePermission('clinic.invitations.manage') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const body = parse(InviteBody, req.body);
    return idempotent(req, reply, 'POST /clinic/invitations', async () => {
      const token = randomToken(32);
      const created = await withTx(deps.pool, ctx, async (c) => {
        const existing = await c.query(
          `select 1 from clinic_memberships m join users u on u.id = m.user_id
            where m.tenant_id = $1 and u.phone_e164 = $2 and m.role = $3 and m.status <> 'revoked'`,
          [ctx.tenantId, body.phone, body.role],
        );
        if (existing.rowCount) return null;
        // Only one pending invitation per phone+role.
        await c.query(
          `update invitations set status = 'revoked', updated_by = $4
            where tenant_id = $1 and phone_e164 = $2 and role = $3 and status = 'pending'`,
          [ctx.tenantId, body.phone, body.role, ctx.userId],
        );
        const r = await c.query<{ id: string; expires_at: Date }>(
          `insert into invitations (tenant_id, phone_e164, role, token_hash, expires_at, created_by)
           values ($1, $2, $3, $4, now() + make_interval(secs => $5), $6) returning id, expires_at`,
          [ctx.tenantId, body.phone, body.role, inviteHash(token), deps.config.invitationTtlSec, ctx.userId],
        );
        const t = await c.query<{ name: string }>(`select name from tenants where id = $1`, [ctx.tenantId]);
        await audit(c, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.invitation.create',
          resourceType: 'invitation', resourceId: r.rows[0]!.id, result: 'success', correlationId: req.id, ip: req.ip,
          metadata: { invitedRole: body.role },
        });
        return { ...r.rows[0]!, clinicName: t.rows[0]!.name };
      });
      if (!created) throw Errors.conflict('This person is already a member with this role');
      // Token travels in the URL fragment, which browsers do not send to servers or proxies.
      await deps.sms.send(body.phone, SmsText.invitation(created.clinicName, `${deps.config.WEB_ORIGIN}/invite#t=${token}`));
      return {
        status: 201,
        body: ok({ id: created.id, role: body.role, phoneMasked: maskPhone(body.phone), status: 'pending', expiresAt: created.expires_at }),
      };
    });
  });

  app.get('/clinic/invitations', { preHandler: requirePermission('clinic.invitations.manage') }, async (req) => {
    const ctx = tenantCtx(req);
    const q = parse(Pagination, req.query);
    return withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ id: string; phone_e164: string; role: string; status: string; expired: boolean; expires_at: Date; created_at: Date }>(
        `select id, phone_e164, role, status, (status = 'pending' and expires_at <= now()) as expired, expires_at, created_at
           from invitations where tenant_id = $1
          order by created_at desc, id limit $2 offset $3`,
        [ctx.tenantId, q.pageSize, (q.page - 1) * q.pageSize],
      );
      return ok(
        r.rows.map((x) => ({
          id: x.id, role: x.role, phoneMasked: maskPhone(x.phone_e164),
          status: x.expired ? 'expired' : x.status, expiresAt: x.expires_at, createdAt: x.created_at,
        })),
        { page: q.page, pageSize: q.pageSize },
      );
    });
  });

  app.post('/clinic/invitations/:id/revoke', { preHandler: requirePermission('clinic.invitations.manage') }, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const n = await withTx(deps.pool, ctx, async (c) => {
      const u = await c.query(
        `update invitations set status = 'revoked', updated_by = $3 where id = $1 and tenant_id = $2 and status = 'pending'`,
        [id, ctx.tenantId, ctx.userId],
      );
      if (u.rowCount) {
        await audit(c, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.invitation.revoke',
          resourceType: 'invitation', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip,
        });
      }
      return u.rowCount;
    });
    if (!n) throw Errors.notFound();
    return ok({ id, status: 'revoked' });
  });

  // ---- Accept invitation: the signed-in identity's phone must match the invited phone ------
  app.post('/invitations/accept', { preHandler: requireAuth() }, async (req) => {
    const a = req.auth!;
    const { token } = parse(AcceptBody, req.body);
    const found = await deps.pool.query<{ id: string; tenant_id: string; phone_e164: string; role: string; status: string; expires_at: Date }>(
      `select * from app.find_invitation_by_token($1)`,
      [inviteHash(token)],
    );
    const inv = found.rows[0];
    if (!inv) throw Errors.gone();

    const denied = async (reason: string) =>
      audit(deps.pool, {
        tenantId: inv.tenant_id, actorUserId: a.userId, action: 'clinic.invitation.accept', resourceType: 'invitation',
        resourceId: inv.id, result: 'denied', reason, correlationId: req.id, ip: req.ip,
      });

    if (inv.status !== 'pending') { await denied(`status_${inv.status}`); throw Errors.gone(); }
    if (inv.expires_at.getTime() <= Date.now()) {
      await withTx(deps.pool, { tenantId: inv.tenant_id }, (c) =>
        c.query(`update invitations set status = 'expired' where id = $1 and status = 'pending'`, [inv.id]));
      await denied('expired');
      throw Errors.gone();
    }
    const u = await deps.pool.query<{ phone_e164: string }>(`select phone_e164 from users where id = $1`, [a.userId]);
    if (u.rows[0]?.phone_e164 !== inv.phone_e164) {
      await denied('phone_mismatch');
      await securityEvent(deps.pool, {
        severity: 'medium', eventType: 'invitation_phone_mismatch', userId: a.userId, tenantId: inv.tenant_id,
        sessionId: a.sessionId, ip: req.ip, correlationId: req.id,
      });
      throw Errors.forbidden();
    }

    const membershipId = await withTx(deps.pool, { tenantId: inv.tenant_id, userId: a.userId }, async (c) => {
      // Re-check under lock so the same token can never be used twice.
      const lock = await c.query(`select 1 from invitations where id = $1 and status = 'pending' for update`, [inv.id]);
      if (!lock.rowCount) return null;
      const m = await c.query<{ id: string }>(
        `insert into clinic_memberships (tenant_id, user_id, role, status, joined_via, created_by)
         values ($1, $2, $3, 'active', 'invitation', $2)
         on conflict (tenant_id, user_id, role) do nothing returning id`,
        [inv.tenant_id, a.userId, inv.role],
      );
      if (!m.rows[0]) return null;
      if (inv.role === 'therapist') {
        await c.query(
          `insert into therapist_profiles (tenant_id, membership_id) values ($1, $2) on conflict do nothing`,
          [inv.tenant_id, m.rows[0].id],
        );
      }
      await c.query(
        `update invitations set status = 'accepted', accepted_by = $2, accepted_at = now(), updated_by = $2 where id = $1`,
        [inv.id, a.userId],
      );
      await c.query(`update auth_sessions set active_membership_id = $1 where id = $2`, [m.rows[0].id, a.sessionId]);
      await audit(c, {
        tenantId: inv.tenant_id, actorUserId: a.userId, actorRole: inv.role, action: 'clinic.invitation.accept',
        resourceType: 'invitation', resourceId: inv.id, result: 'success', correlationId: req.id, ip: req.ip,
      });
      return m.rows[0].id;
    });
    if (!membershipId) throw Errors.conflict('Invitation already used or membership exists');
    return ok({ membershipId, role: inv.role });
  });
}
