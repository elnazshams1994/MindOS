import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { maskPhone, normalizeIranMobile } from '../../lib/phone.ts';
import { audit } from '../audit/audit.ts';
import { notify, userIdOfMembership } from '../notifications/service.ts';
import {
  assertBookable, insertAppointment, loadSettings, loadTherapist, lockAppointment, maybeConfirm, paymentTerms,
  settingsFor, transition, type AppointmentRow, type AppointmentStatus,
} from './core.ts';

const IdParams = z.object({ id: z.string().uuid() });
const BookBody = z.object({
  therapistMembershipId: z.string().uuid(),
  start: z.string().datetime({ offset: true }),
  mode: z.enum(['in_person', 'online']),
});
const DeskBookBody = BookBody.extend({ patientMembershipId: z.string().uuid(), firstSession: z.boolean().default(false) });
const RescheduleBody = z.object({ start: z.string().datetime({ offset: true }), mode: z.enum(['in_person', 'online']) });
const CancelBody = z.object({
  reason: z.enum(['patient_request', 'therapist_unavailable', 'clinic', 'other']).default('other'),
}).default({ reason: 'other' });
const ScheduleQuery = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
});
const PatientSearch = z.object({ q: z.string().trim().min(2).max(40) });
const WaitlistBody = z.object({ therapistMembershipId: z.string().uuid() });

// L2 projection: time, type, mode, status, payment status, names. Never clinical content.
const APPT_COLUMNS = `a.id, lower(a.period) as start, upper(a.period) as "end", a.status, a.appointment_type as type,
  a.mode, a.payment_status as "paymentStatus", a.fee_rials::float8 as "feeRials", a.payment_due_at as "paymentDueAt",
  a.late_cancellation as "lateCancellation", a.cancel_reason as "cancelReason", a.therapist_membership_id as "therapistMembershipId",
  tp.display_name as "therapistName"`;

type Who = 'patient' | 'therapist' | 'desk';
function who(role: string): Who {
  if (role === 'patient') return 'patient';
  if (role === 'therapist') return 'therapist';
  return 'desk';
}

/** Object-level authorization for a single appointment. Other people's appointments look like 404. */
function canAccess(a: AppointmentRow, ctx: ReturnType<typeof tenantCtx>): boolean {
  const w = who(ctx.role);
  if (w === 'patient') return a.patient_membership_id === ctx.membershipId;
  if (w === 'therapist') return a.therapist_membership_id === ctx.membershipId;
  return true;
}

async function loadOwned(c: pg.PoolClient, id: string, ctx: ReturnType<typeof tenantCtx>) {
  const a = await lockAppointment(c, id);
  if (!a || !canAccess(a, ctx)) throw Errors.notFound();
  return a;
}

const ANY_APPOINTMENT_ROLE = ['patient', 'therapist', 'reception', 'clinic_manager'];
async function requireAppointmentRole(req: FastifyRequest) {
  const ctx = tenantCtx(req);
  if (!ANY_APPOINTMENT_ROLE.includes(ctx.role)) throw Errors.forbidden();
}

export async function schedulingRoutes(app: FastifyInstance) {
  const deps = app.deps;

  // ---- Patient ---------------------------------------------------------------------------
  app.get('/appointments/mine', { preHandler: requirePermission('appointments.patient') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select ${APPT_COLUMNS} from appointments a
           join therapist_profiles tp on tp.membership_id = a.therapist_membership_id
          where a.patient_membership_id = $1
          order by (upper(a.period) < now()), case when upper(a.period) >= now() then lower(a.period) end asc,
                   lower(a.period) desc
          limit 100`,
        [ctx.membershipId],
      ));
    return ok(r.rows);
  });

  // Follow-up booking requires an active care relationship with this therapist.
  app.post('/appointments', { preHandler: requirePermission('appointments.patient') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(BookBody, req.body);
    return idempotent(req, reply, 'POST /appointments', async () => {
      const appt = await withTx(deps.pool, ctx, async (c) => {
        const cr = await c.query<{ id: string }>(
          `select id from care_relationships where patient_membership_id = $1 and therapist_membership_id = $2 and status = 'active'`,
          [ctx.membershipId, b.therapistMembershipId],
        );
        if (!cr.rows[0]) throw Errors.forbidden();
        const therapist = await loadTherapist(c, b.therapistMembershipId);
        if (!therapist || therapist.membership_status !== 'active') throw Errors.notFound();
        const settings = await loadSettings(c, ctx.tenantId);
        const slot = await assertBookable(c, therapist, settings, new Date(b.start), b.mode);
        const fee = Number(therapist.session_fee_rials);
        const terms = paymentTerms(settings, fee);
        const a = await insertAppointment(c, {
          tenantId: ctx.tenantId, patientMembershipId: ctx.membershipId, therapistMembershipId: b.therapistMembershipId,
          careRelationshipId: cr.rows[0].id, type: 'follow_up', mode: b.mode, slot, feeRials: fee,
          paymentStatus: terms.paymentStatus, paymentDueAt: terms.paymentDueAt, createdBy: ctx.userId, actorRole: ctx.role,
        });
        await maybeConfirm(c, a, { userId: ctx.userId, role: ctx.role });
        await c.query(`update waitlist_entries set status = 'booked' where patient_membership_id = $1 and therapist_membership_id = $2 and status in ('waiting','notified')`,
          [ctx.membershipId, b.therapistMembershipId]);
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'appointment.book',
          resourceType: 'appointment', resourceId: a.id, result: 'success', correlationId: req.id, ip: req.ip });
        return a;
      });
      return { status: 201, body: ok({ id: appt.id, status: appt.status, paymentStatus: appt.payment_status }) };
    });
  });

  // ---- Cancel (patient own / therapist own / desk) with the clinic's cancellation policy -----
  app.post('/appointments/:id/cancel', { preHandler: requireAppointmentRole }, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(CancelBody, req.body ?? {});
    return withTx(deps.pool, ctx, async (c) => {
      const a = await loadOwned(c, id, ctx);
      if (a.start.getTime() <= Date.now()) throw Errors.conflict('Past appointments cannot be cancelled');
      const settings = await loadSettings(c, ctx.tenantId);
      const late = who(ctx.role) === 'patient' && a.start.getTime() - Date.now() < settings.cancellation_window_hours * 3_600_000;
      const reason = who(ctx.role) === 'patient' ? 'patient_request' : b.reason;
      await transition(c, a, 'cancelled', { userId: ctx.userId, role: ctx.role }, { reason, lateCancellation: late });
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'appointment.cancel',
        resourceType: 'appointment', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip,
        metadata: { lateCancellation: late } });
      return ok({ id, status: 'cancelled', lateCancellation: late });
    });
  });

  // ---- Reschedule: cancel + new appointment linked to the old one (history kept) -------------
  app.post('/appointments/:id/reschedule', { preHandler: requireAppointmentRole }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(RescheduleBody, req.body);
    if (who(ctx.role) === 'therapist') throw Errors.forbidden();
    return idempotent(req, reply, 'POST /appointments/reschedule', async () => {
      const result = await withTx(deps.pool, ctx, async (c) => {
        const a = await loadOwned(c, id, ctx);
        if (!['pending_confirmation', 'confirmed'].includes(a.status)) throw Errors.conflict();
        const settings = await loadSettings(c, ctx.tenantId);
        if (who(ctx.role) === 'patient' && a.start.getTime() - Date.now() < settings.cancellation_window_hours * 3_600_000) {
          throw Errors.conflict('Too close to the appointment to reschedule online; please contact the clinic');
        }
        const actor = { userId: ctx.userId, role: ctx.role };
        await transition(c, a, 'cancelled', actor, { reason: 'rescheduled' });
        const therapist = (await loadTherapist(c, a.therapist_membership_id))!;
        const slot = await assertBookable(c, therapist, settingsFor(ctx.role, settings), new Date(b.start), b.mode);
        const next = await insertAppointment(c, {
          tenantId: ctx.tenantId, patientMembershipId: a.patient_membership_id, therapistMembershipId: a.therapist_membership_id,
          careRelationshipId: a.care_relationship_id, type: a.appointment_type as 'initial_consultation' | 'follow_up', mode: b.mode, slot,
          feeRials: Number(a.fee_rials),
          // A settled payment moves with the appointment; an unpaid hold restarts.
          paymentStatus: a.payment_status === 'pending' ? 'pending' : (a.payment_status as 'not_required' | 'paid'),
          paymentDueAt: a.payment_status === 'pending' ? new Date(Date.now() + settings.payment_hold_minutes * 60_000) : null,
          createdBy: ctx.userId, actorRole: ctx.role, rescheduledFromId: a.id,
        });
        // Also a part paid at the desk, while the appointment itself is not settled yet.
        await c.query(`update payments set appointment_id = $2 where appointment_id = $1 and status = 'paid'`, [a.id, next.id]);
        await maybeConfirm(c, next, actor);
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'appointment.reschedule',
          resourceType: 'appointment', resourceId: next.id, result: 'success', correlationId: req.id, ip: req.ip,
          metadata: { from: a.id } });
        return { id: next.id, status: next.status, rescheduledFrom: a.id };
      });
      return { status: 201, body: ok(result) };
    });
  });

  // ---- Reception desk / therapist status changes ----------------------------------------------
  const statusActions: { path: string; to: AppointmentStatus; roles: Who[] }[] = [
    { path: 'check-in', to: 'checked_in', roles: ['desk'] },
    { path: 'start', to: 'in_progress', roles: ['therapist', 'desk'] },
    { path: 'complete', to: 'completed', roles: ['therapist', 'desk'] },
    { path: 'no-show', to: 'no_show', roles: ['therapist', 'desk'] },
  ];
  for (const act of statusActions) {
    app.post(`/appointments/:id/${act.path}`, { preHandler: requireAppointmentRole }, async (req) => {
      const ctx = tenantCtx(req);
      if (!act.roles.includes(who(ctx.role))) {
        await audit(deps.pool, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `appointment.${act.path}`,
          result: 'denied', correlationId: req.id, ip: req.ip });
        throw Errors.forbidden();
      }
      const { id } = parse(IdParams, req.params);
      return withTx(deps.pool, ctx, async (c) => {
        const a = await loadOwned(c, id, ctx);
        if (act.to === 'no_show' && a.start.getTime() > Date.now()) throw Errors.conflict('No-show can only be recorded after the start time');
        await transition(c, a, act.to, { userId: ctx.userId, role: ctx.role });
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `appointment.${act.path}`,
          resourceType: 'appointment', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
        return ok({ id, status: act.to });
      });
    });
  }

  // Therapist: own schedule. Desk: whole clinic. Both see L2 only.
  app.get('/schedule', { preHandler: requireAppointmentRole }, async (req) => {
    const ctx = tenantCtx(req);
    const w = who(ctx.role);
    if (w === 'patient') throw Errors.forbidden();
    const q = parse(ScheduleQuery, req.query);
    const from = new Date(q.from), to = new Date(q.to);
    if (to <= from || to.getTime() - from.getTime() > 31 * 86_400_000) throw Errors.unprocessable('Range must be 1-31 days');
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select ${APPT_COLUMNS}, a.patient_membership_id as "patientMembershipId",
                pp.first_name as "patientFirstName", pp.last_name as "patientLastName",
                case when $4 then (select coalesce(sum(p.amount_rials), 0)::float8 from payments p
                                    where p.appointment_id = a.id and p.status = 'paid' and not p.duplicate) end as "paidRials"
           from appointments a
           join therapist_profiles tp on tp.membership_id = a.therapist_membership_id
           left join patient_profiles pp on pp.membership_id = a.patient_membership_id
          where a.period && tstzrange($1, $2) and ($3::uuid is null or a.therapist_membership_id = $3)
          order by lower(a.period)`,
        [from, to, w === 'therapist' ? ctx.membershipId : null, w === 'desk'],
      ));
    return ok(r.rows);
  });

  // Desk booking on behalf of a patient. Payment is taken at the clinic, so the slot is not held for online payment.
  // Follow-up: requires an active care relationship. First session: opens a pending relationship, exactly as when the
  // patient chooses a therapist, so the therapist still has to accept before the appointment is confirmed.
  app.post('/desk/appointments', { preHandler: requirePermission('appointments.desk') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(DeskBookBody, req.body);
    return idempotent(req, reply, 'POST /desk/appointments', async () => {
      const appt = await withTx(deps.pool, ctx, async (c) => {
        const therapist = await loadTherapist(c, b.therapistMembershipId);
        if (!therapist || therapist.membership_status !== 'active') throw Errors.notFound();
        const open = (await c.query<{ id: string; status: string }>(
          `select id, status from care_relationships where patient_membership_id = $1 and therapist_membership_id = $2
              and status in ('requested','pending','active','paused')`,
          [b.patientMembershipId, b.therapistMembershipId],
        )).rows[0];
        let careId = open?.id;
        if (b.firstSession) {
          if (open) throw Errors.conflict('The patient already has a care relationship with this therapist');
          const patient = await c.query(
            `select 1 from clinic_memberships where id = $1 and role = 'patient' and status in ('active','pending_consent')`, [b.patientMembershipId]);
          if (!patient.rowCount) throw Errors.notFound();
          if (!therapist.accepting_new_patients) throw Errors.conflict('The therapist is not accepting new patients');
          careId = (await c.query<{ id: string }>(
            `insert into care_relationships (tenant_id, patient_membership_id, therapist_membership_id, status, created_by)
             values ($1, $2, $3, 'pending', $4) returning id`,
            [ctx.tenantId, b.patientMembershipId, b.therapistMembershipId, ctx.userId])).rows[0]!.id;
          await notify(c, { tenantId: ctx.tenantId, userId: await userIdOfMembership(c, b.therapistMembershipId), kind: 'care_request', channel: 'in_app' });
        } else if (open?.status !== 'active') {
          throw Errors.conflict('The patient has no active care relationship with this therapist');
        }
        const settings = settingsFor(ctx.role, await loadSettings(c, ctx.tenantId));
        const slot = await assertBookable(c, therapist, settings, new Date(b.start), b.mode);
        const a = await insertAppointment(c, {
          tenantId: ctx.tenantId, patientMembershipId: b.patientMembershipId, therapistMembershipId: b.therapistMembershipId,
          careRelationshipId: careId!, type: b.firstSession ? 'initial_consultation' : 'follow_up', mode: b.mode, slot, feeRials: Number(therapist.session_fee_rials),
          paymentStatus: 'not_required', paymentDueAt: null, createdBy: ctx.userId, actorRole: ctx.role,
        });
        await maybeConfirm(c, a, { userId: ctx.userId, role: ctx.role });
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'appointment.desk_book',
          resourceType: 'appointment', resourceId: a.id, result: 'success', correlationId: req.id, ip: req.ip });
        return a;
      });
      return { status: 201, body: ok({ id: appt.id, status: appt.status }) };
    });
  });

  // Desk patient lookup (L1 only) with their active therapists, for booking.
  app.get('/desk/patients', { preHandler: requirePermission('patients.directory') }, async (req) => {
    const ctx = tenantCtx(req);
    const { q } = parse(PatientSearch, req.query);
    const phone = normalizeIranMobile(q);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query<{ membershipId: string; firstName: string | null; lastName: string | null; phone: string; therapists: unknown }>(
        `select m.id as "membershipId", pp.first_name as "firstName", pp.last_name as "lastName", u.phone_e164 as phone,
                coalesce((select json_agg(json_build_object('membershipId', cr.therapist_membership_id, 'name', tp.display_name))
                            from care_relationships cr join therapist_profiles tp on tp.membership_id = cr.therapist_membership_id
                           where cr.patient_membership_id = m.id and cr.status = 'active'), '[]') as therapists
           from clinic_memberships m
           join users u on u.id = m.user_id
           left join patient_profiles pp on pp.membership_id = m.id
          where m.role = 'patient' and m.status in ('active','pending_consent')
            and ($2::text is not null and u.phone_e164 = $2
                 or pp.first_name ilike '%' || $1 || '%' or pp.last_name ilike '%' || $1 || '%')
          order by pp.last_name nulls last limit 20`,
        [q.replace(/[%_\\]/g, ''), phone],
      ));
    return ok(r.rows.map((x) => ({ ...x, phone: maskPhone(x.phone) })));
  });

  // ---- Waiting list ------------------------------------------------------------------------
  app.post('/waitlist', { preHandler: requirePermission('waitlist.patient') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(WaitlistBody, req.body);
    const r = await withTx(deps.pool, ctx, async (c) => {
      const t = await loadTherapist(c, b.therapistMembershipId);
      if (!t || !t.is_visible || t.membership_status !== 'active') throw Errors.notFound();
      return c.query<{ id: string }>(
        `insert into waitlist_entries (tenant_id, patient_membership_id, therapist_membership_id)
         values ($1, $2, $3) on conflict do nothing returning id`,
        [ctx.tenantId, ctx.membershipId, b.therapistMembershipId],
      );
    });
    reply.code(r.rows[0] ? 201 : 200);
    return ok({ joined: true });
  });

  app.get('/waitlist/mine', { preHandler: requirePermission('waitlist.patient') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select w.id, w.status, w.therapist_membership_id as "therapistMembershipId", tp.display_name as "therapistName"
           from waitlist_entries w join therapist_profiles tp on tp.membership_id = w.therapist_membership_id
          where w.patient_membership_id = $1 and w.status in ('waiting','notified') order by w.created_at`,
        [ctx.membershipId],
      ));
    return ok(r.rows);
  });

  app.post('/waitlist/:id/cancel', { preHandler: requirePermission('waitlist.patient') }, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(`update waitlist_entries set status = 'cancelled' where id = $1 and patient_membership_id = $2 and status in ('waiting','notified')`,
        [id, ctx.membershipId]));
    if (!r.rowCount) throw Errors.notFound();
    return ok({ id, status: 'cancelled' });
  });
}
