import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { audit, securityEvent } from '../audit/audit.ts';
import { lockRegister } from '../desk/routes.ts';
import { lockAppointment } from '../scheduling/core.ts';
import { MockGateway } from './gateway.ts';
import { loadMerchantId, settlePayment } from './settle.ts';

const IdParams = z.object({ id: z.string().uuid() });
const AuthorityParams = z.object({ authority: z.string().regex(/^[A-Za-z0-9_-]{6,80}$/) });
// Zarinpal returns `Authority` and `Status`; the mock uses `authority`.
const CallbackQuery = z.object({ authority: z.string().optional(), Authority: z.string().optional(), Status: z.string().optional() })
  .transform((q) => ({ authority: q.authority ?? q.Authority, cancelled: q.Status === 'NOK' }))
  .pipe(z.object({ authority: z.string().regex(/^[A-Za-z0-9_-]{6,80}$/), cancelled: z.boolean() }));
const RefundBody = z.object({ decision: z.enum(['refunded', 'kept']), reference: z.string().trim().max(80).optional(),
  /** The open register the cash was handed back from; absent = refunded another way. */
  fromRegisterId: z.string().uuid().optional() })
  .refine((b) => !b.fromRegisterId || b.decision === 'refunded', 'fromRegisterId only with a refund');
const MockComplete = z.object({ result: z.enum(['ok', 'cancel']) });

export async function paymentRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const gateway = deps.gateway;

  // Patient starts payment for their own appointment that is waiting for payment.
  app.post('/appointments/:id/payments', { preHandler: requirePermission('payments.patient') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    return idempotent(req, reply, 'POST /appointments/payments', async () => {
      const { amount, merchantId } = await withTx(deps.pool, ctx, async (c) => {
        const a = await lockAppointment(c, id);
        if (!a || a.patient_membership_id !== ctx.membershipId) throw Errors.notFound();
        if (a.status !== 'pending_confirmation' || a.payment_status !== 'pending') throw Errors.conflict('No payment is due');
        const cfg = await c.query<{ provider: string; is_enabled: boolean }>(`select provider, is_enabled from payment_configurations where tenant_id = $1`, [ctx.tenantId]);
        if (!cfg.rows[0]?.is_enabled || cfg.rows[0].provider !== gateway.name) throw Errors.conflict('Online payment is not available');
        const merchantId = gateway.needsMerchant ? await loadMerchantId(deps, c, ctx.tenantId) : null;
        if (gateway.needsMerchant && !merchantId) throw Errors.conflict('Online payment is not available');
        return { amount: Number(a.fee_rials), merchantId };
      });
      // Gateway call happens outside the DB transaction.
      const g = await gateway.create({
        amountRials: amount, merchantId,
        callbackUrl: `${deps.config.API_ORIGIN}/api/v1/payments/callback`,
        description: 'MindOS appointment', // neutral: never the clinic type, therapist or patient
      }).catch((e: Error) => {
        req.log.warn({ err: { type: e.name, code: (e as { code?: string }).code } }, 'payment gateway request failed');
        throw new AppError(502, 'GATEWAY_UNAVAILABLE', 'The payment gateway is not available');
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

  // The patient's own account: sessions with something left to pay, and every payment that was received.
  // "Left to pay" follows the reception desk's rule: nothing for a cancelled or refunded session.
  app.get('/payments/mine', { preHandler: requirePermission('payments.patient') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) => c.query(
      `select a.id as "appointmentId", lower(a.period) as start, upper(a.period) as end, a.status, a.mode, a.fee_rials::float8 as "feeRials",
              case when a.status = 'cancelled' or a.payment_status = 'refunded' then 0
                   else greatest(0, a.fee_rials - coalesce(p.paid, 0)) end::float8 as "dueRials",
              a.status = 'pending_confirmation' and a.payment_status = 'pending' and coalesce(pc.is_enabled, false) as "payableOnline",
              tp.display_name as "therapistName", coalesce(p.list, '[]') as payments
         from appointments a
         join therapist_profiles tp on tp.membership_id = a.therapist_membership_id
         left join payment_configurations pc on pc.tenant_id = a.tenant_id
         left join lateral (
           select sum(x.amount_rials) filter (where x.status = 'paid' and not x.duplicate) as paid,
                  json_agg(json_build_object('id', x.id, 'amountRials', x.amount_rials::float8, 'method', x.provider, 'reference', x.provider_ref,
                    'paidAt', coalesce(x.verified_at, x.created_at), 'refunded', x.status = 'refunded', 'duplicate', x.duplicate, 'decision', x.refund_decision)) as list
             from payments x where x.appointment_id = a.id and x.status in ('paid','refunded')) p on true
        where a.tenant_id = $1 and a.patient_membership_id = $2
          and (p.list is not null or (a.status <> 'cancelled' and a.payment_status <> 'refunded' and a.fee_rials > 0))
        order by lower(a.period) desc limit 200`, [ctx.tenantId, ctx.membershipId]));
    return ok(r.rows);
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
    // "NOK" (cancelled by the payer) is not verified and changes nothing; the settlement job still checks it later.
    const outcome = q.cancelled ? 'failed' : await settlePayment(deps, { id: p.id, tenantId: p.tenant_id }, { correlationId: req.id, ip: req.ip });
    return reply.redirect(`${web}?payment=${outcome}`);
  });

  // ---- Refund records (clinic manager) ------------------------------------------------------------
  // Money the clinic holds for an appointment that will not take place, or paid twice. MindOS moves no money:
  // the clinic refunds through its gateway panel or at the desk, then records the decision here.
  app.get('/clinic/refunds', { preHandler: requirePermission('clinic.payments.configure') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) => c.query(
      `select p.id, p.amount_rials::float8 as "amountRials", p.provider as method, p.provider_ref as "providerRef", p.verified_at as "paidAt", p.duplicate,
              lower(a.period) as "appointmentStart", a.cancel_reason as "cancelReason", a.late_cancellation as "lateCancellation",
              pp.first_name as "firstName", pp.last_name as "lastName",
              p.refund_decision as decision, p.refund_ref as "refundRef", p.refund_decided_at as "decidedAt"
         from payments p join appointments a on a.id = p.appointment_id
         left join patient_profiles pp on pp.membership_id = a.patient_membership_id
        where p.tenant_id = $1 and (p.refund_decision is not null or (p.status = 'paid' and (a.status = 'cancelled' or p.duplicate)))
        order by (p.refund_decision is not null), coalesce(p.refund_decided_at, p.verified_at) desc limit 100`, [ctx.tenantId]));
    return ok(r.rows);
  });

  app.post('/clinic/refunds/:id', { preHandler: requirePermission('clinic.payments.configure') }, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(RefundBody, req.body);
    await withTx(deps.pool, ctx, async (c) => {
      const found = await c.query<{ appointment_id: string }>(`select appointment_id from payments where id = $1 and tenant_id = $2`, [id, ctx.tenantId]);
      if (!found.rows[0]) throw Errors.notFound();
      const a = await lockAppointment(c, found.rows[0].appointment_id);
      if (b.fromRegisterId) {
        const reg = await lockRegister(c, b.fromRegisterId);
        if (!reg) throw Errors.notFound();
        if (!reg.open || !reg.today) throw new AppError(409, 'REGISTER_NOT_OPEN', 'The register is not open');
      }
      const p = (await c.query<{ status: string; duplicate: boolean; decided: boolean; appointment_id: string }>(
        `select status, duplicate, refund_decision is not null as decided, appointment_id from payments where id = $1 for update`, [id])).rows[0]!;
      if (p.status !== 'paid' || p.decided || p.appointment_id !== a?.id || !(p.duplicate || a.status === 'cancelled')) throw Errors.conflict();
      await c.query(
        `update payments set refund_decision = $2, refund_ref = $3, refund_decided_at = now(), refund_decided_by = $4, refund_register_id = $5,
                status = case when $2 = 'refunded' then 'refunded' else status end where id = $1`,
        [id, b.decision, b.reference ?? null, ctx.userId, b.fromRegisterId ?? null]);
      if (b.decision === 'refunded' && !p.duplicate) {
        // A split desk payment is refunded part by part: the appointment is "refunded" once nothing is left.
        await c.query(`update appointments set payment_status = 'refunded' where id = $1
                         and not exists (select 1 from payments where appointment_id = $1 and status = 'paid' and not duplicate)`, [a.id]);
      }
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'payment.refund_decision',
        resourceType: 'payment', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip, metadata: { decision: b.decision } });
    });
    return ok({ id, decision: b.decision });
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
