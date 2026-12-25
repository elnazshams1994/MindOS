import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { PhoneSchema } from '../../lib/phone.ts';
import { audit } from '../audit/audit.ts';
import { lockAppointment, maybeConfirm } from '../scheduling/core.ts';

/**
 * Reception and cash desk (L1/L2 only, no clinical data): walk-in patients, cash and card-terminal receipts, and
 * one register per person per day. MindOS moves no money: it records what the desk received.
 * Lock order everywhere: appointment, then register, then payment.
 */
type Ctx = ReturnType<typeof tenantCtx>;
const D = { preHandler: requirePermission('desk.cash') };
const Rials = z.number().int().min(0).max(100_000_000_000);
const IdParams = z.object({ id: z.string().uuid() });
const Ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const WalkInBody = z.object({
  phone: PhoneSchema,
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
});
const OpenBody = z.object({ openingFloatRials: Rials });
const CloseBody = z.object({ countedCashRials: Rials, countedCardRials: Rials, note: z.string().trim().max(300).optional() });
const PayBody = z.object({
  method: z.enum(['cash', 'card_terminal']),
  amountRials: Rials.min(1),
  reference: z.string().trim().max(40).optional(),
});
const VoidBody = z.object({ reason: z.string().trim().min(3).max(200) });
const RangeQuery = z.object({ from: Ymd, to: Ymd })
  .refine((q) => q.from <= q.to && (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 92, 'Range up to three months');

const TODAY = `(select (now() at time zone t.timezone)::date from tenants t where t.id = app.current_tenant())`;

interface Register { id: string; owner: string; open: boolean; today: boolean }
export async function lockRegister(c: pg.PoolClient, id: string): Promise<Register | null> {
  const r = await c.query<Register>(
    `select id, owner_membership_id as owner, closed_at is null as open, business_date = ${TODAY} as today
       from cash_registers where id = $1 for update`, [id]);
  return r.rows[0] ?? null;
}

const REGISTER_COLUMNS = `r.id, to_char(r.business_date, 'YYYY-MM-DD') as "businessDate", r.business_date = ${TODAY} as "isToday",
  r.opened_at as "openedAt", r.closed_at as "closedAt", r.opening_float_rials::float8 as "openingFloatRials",
  coalesce(u.display_name, case m.role when 'clinic_manager' then 'مدیر کلینیک' else 'پذیرش' end) as "ownerName",
  right(u.phone_e164, 4) as "ownerPhoneEnd", r.owner_membership_id = $1 as mine,
  s.cash::float8 as "cashRials", s.card::float8 as "cardRials", s.n as "receipts", s.back::float8 as "cashRefundRials",
  coalesce(r.expected_cash_rials, r.opening_float_rials + s.cash - s.back)::float8 as "expectedCashRials",
  r.counted_cash_rials::float8 as "countedCashRials", r.counted_card_rials::float8 as "countedCardRials", r.note`;
// Money counts as received even if it was refunded later; only voided entries do not count.
const REGISTER_FROM = `cash_registers r
  join clinic_memberships m on m.id = r.owner_membership_id join users u on u.id = m.user_id
  cross join lateral (
    select coalesce(sum(p.amount_rials) filter (where p.register_id = r.id and p.provider = 'cash'), 0) as cash,
           coalesce(sum(p.amount_rials) filter (where p.register_id = r.id and p.provider = 'card_terminal'), 0) as card,
           count(*) filter (where p.register_id = r.id)::int as n,
           coalesce(sum(p.amount_rials) filter (where p.refund_register_id = r.id), 0) as back
      from payments p where (p.register_id = r.id or p.refund_register_id = r.id) and p.status in ('paid','refunded')) s`;

async function details(c: pg.PoolClient, ctx: Ctx, id: string) {
  const r = (await c.query(`select ${REGISTER_COLUMNS} from ${REGISTER_FROM} where r.id = $2`, [ctx.membershipId, id])).rows[0];
  if (!r || (!r.mine && ctx.role !== 'clinic_manager')) throw Errors.notFound();
  const entries = await c.query(
    `select p.id, 'receipt' as kind, p.provider as method, p.amount_rials::float8 as "amountRials",
            p.provider_ref as reference, p.created_at as at,
            p.status = 'voided' as voided, p.void_reason as "voidReason",
            p.status = 'paid' and p.refund_decision is null as voidable,
            pp.first_name as "firstName", pp.last_name as "lastName", lower(a.period) as "appointmentStart"
       from payments p join appointments a on a.id = p.appointment_id
       left join patient_profiles pp on pp.membership_id = a.patient_membership_id
      where p.register_id = $1
     union all
     select p.id, 'refund', p.provider, p.amount_rials::float8, p.refund_ref, p.refund_decided_at, false, null, false,
            pp.first_name, pp.last_name, lower(a.period)
       from payments p join appointments a on a.id = p.appointment_id
       left join patient_profiles pp on pp.membership_id = a.patient_membership_id
      where p.refund_register_id = $1
      order by at desc`, [id]);
  return { ...r, entries: entries.rows };
}

export async function deskRoutes(app: FastifyInstance) {
  const deps = app.deps;

  // ---- Walk-in patient ------------------------------------------------------------------------
  // The patient completes the consents and the registration profile (name prefilled) at their own first sign-in.
  // Same answer whether or not the phone number already has a MindOS account elsewhere.
  app.post('/desk/patients', { preHandler: requirePermission('patients.register') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(WalkInBody, req.body);
    const result = await withTx(deps.pool, ctx, async (c) => {
      await c.query(`insert into users (phone_e164, created_by) values ($1, $2) on conflict (phone_e164) do nothing`, [b.phone, ctx.userId]);
      const user = (await c.query<{ id: string }>(`select id from users where phone_e164 = $1`, [b.phone])).rows[0]!;
      const ins = await c.query<{ id: string }>(
        `insert into clinic_memberships (tenant_id, user_id, role, status, joined_via, created_by, profile_pending)
         values ($1, $2, 'patient', 'pending_consent', 'reception', $3, true)
         on conflict (tenant_id, user_id, role) do nothing returning id`, [ctx.tenantId, user.id, ctx.userId]);
      const created = ins.rowCount === 1;
      const m = (await c.query<{ id: string; status: string }>(
        `select id, status from clinic_memberships where tenant_id = $1 and user_id = $2 and role = 'patient'`, [ctx.tenantId, user.id])).rows[0]!;
      if (!['active', 'pending_consent'].includes(m.status)) throw Errors.conflict('This patient account is closed or suspended');
      if (created) {
        await c.query(
          `insert into patient_profiles (tenant_id, membership_id, user_id, first_name, last_name, created_by) values ($1, $2, $3, $4, $5, $6)`,
          [ctx.tenantId, m.id, user.id, b.firstName, b.lastName, ctx.userId]);
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'patient.desk_register',
          resourceType: 'clinic_membership', resourceId: m.id, result: 'success', correlationId: req.id, ip: req.ip });
      }
      // An existing patient keeps their own name; the desk sees who it is instead of overwriting it.
      const p = (await c.query<{ firstName: string | null; lastName: string | null }>(
        `select first_name as "firstName", last_name as "lastName" from patient_profiles where membership_id = $1`, [m.id])).rows[0];
      return { membershipId: m.id, created, firstName: p?.firstName ?? null, lastName: p?.lastName ?? null };
    });
    reply.code(result.created ? 201 : 200);
    return ok(result);
  });

  // ---- Registers --------------------------------------------------------------------------------
  app.get('/desk/registers/current', D, async (req) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ id: string }>(`select id from cash_registers where owner_membership_id = $1 and closed_at is null`, [ctx.membershipId]);
      return ok(r.rows[0] ? await details(c, ctx, r.rows[0].id) : null);
    });
  });

  // Reception sees their own registers, the manager sees everyone's.
  app.get('/desk/registers', D, async (req) => {
    const ctx = tenantCtx(req);
    const q = parse(RangeQuery, req.query);
    const r = await withTx(deps.pool, ctx, (c) => c.query(
      `select ${REGISTER_COLUMNS} from ${REGISTER_FROM}
        where r.business_date between $2::date and $3::date and ($4 or r.owner_membership_id = $1)
        order by r.business_date desc, r.opened_at desc limit 300`,
      [ctx.membershipId, q.from, q.to, ctx.role === 'clinic_manager']));
    return ok(r.rows);
  });

  app.get('/desk/registers/:id', D, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    return ok(await withTx(deps.pool, ctx, (c) => details(c, ctx, id)));
  });

  app.post('/desk/registers', D, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(OpenBody, req.body);
    const id = await withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into cash_registers (tenant_id, owner_membership_id, business_date, opening_float_rials)
         values ($1, $2, ${TODAY}, $3) on conflict (owner_membership_id) where closed_at is null do nothing returning id`,
        [ctx.tenantId, ctx.membershipId, b.openingFloatRials]);
      if (!r.rows[0]) throw Errors.conflict('A register is already open');
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'register.open',
        resourceType: 'cash_register', resourceId: r.rows[0].id, result: 'success', correlationId: req.id, ip: req.ip });
      return r.rows[0].id;
    });
    reply.code(201);
    return ok({ id });
  });

  // The owner closes it; the manager can close one that was left open.
  app.post('/desk/registers/:id/close', D, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(CloseBody, req.body);
    return ok(await withTx(deps.pool, ctx, async (c) => {
      const reg = await lockRegister(c, id);
      if (!reg || (reg.owner !== ctx.membershipId && ctx.role !== 'clinic_manager')) throw Errors.notFound();
      if (!reg.open) throw Errors.conflict('The register is already closed');
      const d = await details(c, ctx, id);
      if ((d.expectedCashRials !== b.countedCashRials || d.cardRials !== b.countedCardRials) && !b.note) {
        throw new AppError(422, 'REGISTER_NOTE_REQUIRED', 'Explain the difference');
      }
      await c.query(
        `update cash_registers set closed_at = now(), closed_by = $2, expected_cash_rials = $3, expected_card_rials = $4,
                counted_cash_rials = $5, counted_card_rials = $6, note = $7 where id = $1`,
        [id, ctx.userId, d.expectedCashRials, d.cardRials, b.countedCashRials, b.countedCardRials, b.note || null]);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'register.close',
        resourceType: 'cash_register', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip,
        metadata: { balanced: d.expectedCashRials === b.countedCashRials && d.cardRials === b.countedCardRials } });
      return details(c, ctx, id);
    }));
  });

  // ---- Receipts ---------------------------------------------------------------------------------
  app.post('/desk/appointments/:id/payments', D, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(PayBody, req.body);
    return idempotent(req, reply, 'POST /desk/appointments/payments', async () => {
      const result = await withTx(deps.pool, ctx, async (c) => {
        const a = await lockAppointment(c, id);
        if (!a) throw Errors.notFound();
        if (a.status === 'cancelled' || a.payment_status === 'refunded') throw Errors.conflict('No payment is due');
        const open = (await c.query<{ id: string }>(
          `select id from cash_registers where owner_membership_id = $1 and closed_at is null`, [ctx.membershipId])).rows[0];
        const reg = open && (await lockRegister(c, open.id));
        if (!reg?.open) throw new AppError(409, 'REGISTER_NOT_OPEN', 'Open your register first');
        if (!reg.today) throw new AppError(409, 'REGISTER_OLD', 'Close the register of the previous day first');
        const paid = Number((await c.query<{ s: string }>(
          `select coalesce(sum(amount_rials), 0) as s from payments where appointment_id = $1 and status = 'paid' and not duplicate`, [id])).rows[0]!.s);
        const remaining = Number(a.fee_rials) - paid;
        if (remaining <= 0) throw Errors.conflict('This appointment is already settled');
        if (b.amountRials > remaining) throw new AppError(422, 'AMOUNT_TOO_HIGH', 'More than the remaining amount');
        // A slot held for online payment is confirmed by the full amount only, otherwise the hold would still expire.
        if (a.payment_status === 'pending' && b.amountRials !== remaining) throw new AppError(422, 'FULL_AMOUNT_REQUIRED', 'The full amount is required');
        const p = await c.query<{ id: string }>(
          `insert into payments (tenant_id, appointment_id, amount_rials, provider, provider_ref, status, created_by, verified_at, register_id)
           values ($1, $2, $3, $4, $5, 'paid', $6, now(), $7) returning id`,
          [ctx.tenantId, id, b.amountRials, b.method, b.reference || null, ctx.userId, reg.id]);
        const settled = b.amountRials === remaining;
        if (settled) {
          await c.query(`update appointments set payment_status = 'paid', payment_due_at = null, updated_by = $2 where id = $1`, [id, ctx.userId]);
          a.payment_status = 'paid';
          await maybeConfirm(c, a, { userId: ctx.userId, role: ctx.role });
        }
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'payment.desk_receive',
          resourceType: 'payment', resourceId: p.rows[0]!.id, result: 'success', correlationId: req.id, ip: req.ip, metadata: { method: b.method } });
        return { id: p.rows[0]!.id, remainingRials: remaining - b.amountRials, paymentStatus: a.payment_status };
      });
      return { status: 201, body: ok(result) };
    });
  });

  // Correct a wrong entry while the register is still open.
  app.post('/desk/payments/:id/void', D, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(VoidBody, req.body);
    await withTx(deps.pool, ctx, async (c) => {
      const f = (await c.query<{ appointment_id: string; register_id: string | null }>(`select appointment_id, register_id from payments where id = $1`, [id])).rows[0];
      if (!f?.register_id) throw Errors.notFound();
      const a = await lockAppointment(c, f.appointment_id);
      const reg = await lockRegister(c, f.register_id);
      if (!reg || (reg.owner !== ctx.membershipId && ctx.role !== 'clinic_manager')) throw Errors.notFound();
      const p = (await c.query<{ status: string; decided: boolean; appointment_id: string }>(
        `select status, refund_decision is not null as decided, appointment_id from payments where id = $1 for update`, [id])).rows[0]!;
      // The appointment check covers a receipt that moved to a rescheduled appointment in the meantime.
      if (!reg.open || p.status !== 'paid' || p.decided || p.appointment_id !== a?.id) throw Errors.conflict();
      await c.query(`update payments set status = 'voided', voided_at = now(), voided_by = $2, void_reason = $3 where id = $1`, [id, ctx.userId, b.reason]);
      // The appointment keeps its confirmation; the amount is due at the desk again.
      if (a.payment_status === 'paid') await c.query(`update appointments set payment_status = 'not_required', updated_by = $2 where id = $1`, [a.id, ctx.userId]);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'payment.desk_void',
        resourceType: 'payment', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
    });
    return ok({ id, status: 'voided' });
  });
}
