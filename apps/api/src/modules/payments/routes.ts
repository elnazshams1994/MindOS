import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { audit, securityEvent } from '../audit/audit.ts';
import { lockAppointment, maybeConfirm } from '../scheduling/core.ts';
import { MockGateway } from './gateway.ts';

const IdParams = z.object({ id: z.string().uuid() });
const AuthorityParams = z.object({ authority: z.string().regex(/^[A-Za-z0-9_-]{6,80}$/) });
const CallbackQuery = z.object({ authority: z.string().regex(/^[A-Za-z0-9_-]{6,80}$/) }).passthrough();
const MockComplete = z.object({ result: z.enum(['ok', 'cancel']) });

export async function paymentRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const gateway = deps.gateway;

  // Patient starts payment for their own appointment that is waiting for payment.
  app.post('/appointments/:id/payments', { preHandler: requirePermission('payments.patient') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    return idempotent(req, reply, 'POST /appointments/payments', async () => {
      const amount = await withTx(deps.pool, ctx, async (c) => {
        const a = await lockAppointment(c, id);
        if (!a || a.patient_membership_id !== ctx.membershipId) throw Errors.notFound();
        if (a.status !== 'pending_confirmation' || a.payment_status !== 'pending') throw Errors.conflict('No payment is due');
        const cfg = await c.query<{ provider: string; is_enabled: boolean }>(`select provider, is_enabled from payment_configurations where tenant_id = $1`, [ctx.tenantId]);
        if (!cfg.rows[0]?.is_enabled || cfg.rows[0].provider !== gateway.name) throw Errors.conflict('Online payment is not available');
        return Number(a.fee_rials);
      });
      // Gateway call happens outside the DB transaction.
      const g = await gateway.create({
        amountRials: amount,
        callbackUrl: `${deps.config.API_ORIGIN}/api/v1/payments/callback`,
        description: 'MindOS appointment',
      });
      await withTx(deps.pool, ctx, async (c) => {
        await c.query(
          `insert into payments (tenant_id, appointment_id, amount_rials, provider, authority, created_by)
           values ($1, $2, $3, $4, $5, $6)`,
          [ctx.tenantId, id, amount, gateway.name, g.authority, ctx.userId],
        );
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'payment.initiate',
          resourceType: 'appointment', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
      });
      return { status: 201, body: ok({ redirectUrl: g.redirectUrl }) };
    });
  });

  // Gateway redirect target. The query string is attacker-controlled: the result is decided only by
  // server-to-server verification against the stored amount. Idempotent for repeated callbacks.
  app.get('/payments/callback', async (req, reply) => {
    const q = parse(CallbackQuery, req.query);
    const found = await deps.pool.query<{ id: string; tenant_id: string }>(`select * from app.find_payment_by_authority($1)`, [q.authority]);
    const p = found.rows[0];
    const web = `${deps.config.WEB_ORIGIN}/appointments`;
    if (!p) {
      await securityEvent(deps.pool, { severity: 'medium', eventType: 'payment_callback_unknown_authority', ip: req.ip, correlationId: req.id });
      return reply.redirect(`${web}?payment=failed`);
    }
    const outcome = await withTx(deps.pool, { tenantId: p.tenant_id }, async (c) => {
      const pr = await c.query<{ status: string; amount_rials: string; appointment_id: string }>(
        `select status, amount_rials, appointment_id from payments where id = $1 for update`, [p.id]);
      const pay = pr.rows[0]!;
      if (pay.status === 'paid') return 'ok';
      if (pay.status !== 'initiated') return 'failed';
      const v = await gateway.verify({ authority: q.authority, amountRials: Number(pay.amount_rials) });
      const a = await lockAppointment(c, pay.appointment_id);
      if (!v.ok) {
        await c.query(`update payments set status = 'failed', verified_at = now() where id = $1`, [p.id]);
        await audit(c, { tenantId: p.tenant_id, action: 'payment.verify', resourceType: 'appointment', resourceId: pay.appointment_id,
          result: 'failed', correlationId: req.id, ip: req.ip });
        return 'failed';
      }
      await c.query(`update payments set status = 'paid', provider_ref = $2, verified_at = now() where id = $1`, [p.id, v.providerRef ?? null]);
      if (a && a.payment_status === 'pending' && a.status === 'pending_confirmation') {
        await c.query(`update appointments set payment_status = 'paid', payment_due_at = null where id = $1`, [a.id]);
        a.payment_status = 'paid';
        await maybeConfirm(c, a, { userId: null, role: 'system' });
      } else {
        // Paid after the hold expired or the appointment changed: keep the record for a refund by the clinic.
        await securityEvent(c, { severity: 'low', eventType: 'payment_for_inactive_appointment', tenantId: p.tenant_id, correlationId: req.id });
      }
      await audit(c, { tenantId: p.tenant_id, action: 'payment.verify', resourceType: 'appointment', resourceId: pay.appointment_id,
        result: 'success', correlationId: req.id, ip: req.ip });
      return 'ok';
    });
    return reply.redirect(`${web}?payment=${outcome}`);
  });

  // ---- Mock gateway pages (development/test only) -----------------------------------------------
  if (gateway instanceof MockGateway && !deps.config.isProd) {
    app.get('/payments/mock-gateway/:authority', async (req, reply) => {
      const { authority } = parse(AuthorityParams, req.params);
      if (!gateway.has(authority)) throw Errors.notFound();
      const base = `/api/v1/payments/mock-gateway/${authority}/complete`;
      return reply.type('text/html; charset=utf-8').send(
        `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>درگاه آزمایشی</title></head>
         <body><h1>درگاه پرداخت آزمایشی (فقط محیط توسعه)</h1><p>هیچ پولی جابه‌جا نمی‌شود.</p>
         <p><a href="${base}?result=ok">پرداخت موفق</a></p><p><a href="${base}?result=cancel">انصراف</a></p></body></html>`,
      );
    });
    app.get('/payments/mock-gateway/:authority/complete', async (req, reply) => {
      const { authority } = parse(AuthorityParams, req.params);
      const { result } = parse(MockComplete, req.query);
      gateway.complete(authority, result);
      return reply.redirect(`/api/v1/payments/callback?authority=${authority}&Status=${result === 'ok' ? 'OK' : 'NOK'}`);
    });
  }
}
