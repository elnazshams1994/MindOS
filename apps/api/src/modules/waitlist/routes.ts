import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { maskPhone } from '../../lib/phone.ts';
import { audit } from '../audit/audit.ts';
import { loadTherapist } from '../scheduling/core.ts';

/** The therapist's shareable link and the waiting list, for patients and for the desk (L1/L2 only, no clinical data). */
const unique = <T>(xs: T[]) => [...new Set(xs)];
const JoinBody = z.object({
  therapistMembershipId: z.string().uuid(),
  /** When the patient can come; empty = any time. */
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]).transform(unique),
  dayParts: z.array(z.enum(['morning', 'afternoon', 'evening'])).max(3).default([]).transform(unique),
  mode: z.enum(['in_person', 'online', 'any']).default('any'),
});
const DeskJoinBody = JoinBody.and(z.object({ patientMembershipId: z.string().uuid() }));
const IdParams = z.object({ id: z.string().uuid() });
const CodeParams = z.object({ code: z.string().regex(/^[a-z0-9]{10}$/) });
const DeskQuery = z.object({ state: z.enum(['open', 'closed']).default('open') });
const DESK = { preHandler: requirePermission('waitlist.desk') };
const PATIENT = { preHandler: requirePermission('waitlist.patient') };

const PREFERENCES = `w.preferred_weekdays as weekdays, w.preferred_parts as "dayParts", w.preferred_mode as mode`;

/** Joins the list, or updates the preferences of the entry that is already open (the place in the queue stays). */
async function join(c: pg.PoolClient, v: { tenantId: string; patient: string; source: 'patient' | 'reception' }, b: z.infer<typeof JoinBody>) {
  const r = await c.query<{ id: string; created: boolean }>(
    `insert into waitlist_entries (tenant_id, patient_membership_id, therapist_membership_id, preferred_weekdays, preferred_parts, preferred_mode, source)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (patient_membership_id, therapist_membership_id) where status in ('waiting','notified')
     do update set preferred_weekdays = excluded.preferred_weekdays, preferred_parts = excluded.preferred_parts, preferred_mode = excluded.preferred_mode
     returning id, xmax = 0 as created`,
    [v.tenantId, v.patient, b.therapistMembershipId, b.weekdays, b.dayParts, b.mode, v.source],
  );
  return r.rows[0]!;
}

export async function waitlistRoutes(app: FastifyInstance) {
  const deps = app.deps;

  // ---- Public page behind the therapist's link (no sign-in) -----------------------------------
  app.get('/therapist-links/:code', async (req) => {
    const { code } = parse(CodeParams, req.params);
    const r = await deps.pool.query(
      `select membership_id as "membershipId", clinic_slug as "clinicSlug", clinic_name as "clinicName",
              self_registration as "allowPatientSelfRegistration", display_name as "displayName", title, bio,
              support_areas as "supportAreas", session_modes as "sessionModes", session_minutes as "sessionMinutes",
              session_fee_rials::float8 as "sessionFeeRials", accepting_new_patients as "acceptingNewPatients"
         from app.find_therapist_by_link($1)`, [code]);
    if (!r.rows[0]) throw Errors.notFound();
    return ok(r.rows[0]);
  });

  // ---- Patient ----------------------------------------------------------------------------------
  app.post('/waitlist', PATIENT, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(JoinBody, req.body);
    const r = await withTx(deps.pool, ctx, async (c) => {
      const t = await loadTherapist(c, b.therapistMembershipId);
      if (!t || !t.is_visible || t.membership_status !== 'active') throw Errors.notFound();
      return join(c, { tenantId: ctx.tenantId, patient: ctx.membershipId, source: 'patient' }, b);
    });
    reply.code(r.created ? 201 : 200);
    return ok({ joined: true });
  });

  app.get('/waitlist/mine', PATIENT, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select w.id, w.status, w.therapist_membership_id as "therapistMembershipId", tp.display_name as "therapistName", ${PREFERENCES}
           from waitlist_entries w join therapist_profiles tp on tp.membership_id = w.therapist_membership_id
          where w.patient_membership_id = $1 and w.status in ('waiting','notified') order by w.created_at`,
        [ctx.membershipId],
      ));
    return ok(r.rows);
  });

  app.post('/waitlist/:id/cancel', PATIENT, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(`update waitlist_entries set status = 'cancelled' where id = $1 and patient_membership_id = $2 and status in ('waiting','notified')`,
        [id, ctx.membershipId]));
    if (!r.rowCount) throw Errors.notFound();
    return ok({ id, status: 'cancelled' });
  });

  // ---- Reception desk ---------------------------------------------------------------------------
  // Open entries in queue order, or what was closed in the last 90 days.
  app.get('/desk/waitlist', DESK, async (req) => {
    const ctx = tenantCtx(req);
    const { state } = parse(DeskQuery, req.query);
    return withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ phone: string }>(
        `select w.id, w.status, w.source, w.created_at as "createdAt", w.updated_at as "updatedAt", ${PREFERENCES},
                w.patient_membership_id as "patientMembershipId", pp.first_name as "firstName", pp.last_name as "lastName", u.phone_e164 as phone,
                w.therapist_membership_id as "therapistMembershipId", tp.display_name as "therapistName",
                exists (select 1 from care_relationships cr where cr.patient_membership_id = w.patient_membership_id
                          and cr.therapist_membership_id = w.therapist_membership_id and cr.status = 'active') as "inCare"
           from waitlist_entries w
           join clinic_memberships m on m.id = w.patient_membership_id and m.status in ('active','pending_consent')
           join users u on u.id = m.user_id
           join clinic_memberships tm on tm.id = w.therapist_membership_id and tm.status = 'active'
           join therapist_profiles tp on tp.membership_id = w.therapist_membership_id
           left join patient_profiles pp on pp.membership_id = m.id
          where case when $1 = 'open' then w.status in ('waiting','notified')
                     else w.status in ('booked','cancelled') and w.updated_at > now() - interval '90 days' end
          order by case when $1 = 'open' then w.created_at end, w.updated_at desc
          limit 500`, [state]);
      const avg = await c.query<{ days: number | null }>(
        `select (avg(extract(epoch from updated_at - created_at)) / 86400)::float8 as days
           from waitlist_entries where status = 'booked' and updated_at > now() - interval '90 days'`);
      return ok({ entries: r.rows.map((x) => ({ ...x, phone: maskPhone(x.phone) })), averageWaitDays: avg.rows[0]!.days });
    });
  });

  app.post('/desk/waitlist', DESK, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(DeskJoinBody, req.body);
    const r = await withTx(deps.pool, ctx, async (c) => {
      const t = await loadTherapist(c, b.therapistMembershipId);
      const patient = await c.query(
        `select 1 from clinic_memberships where id = $1 and role = 'patient' and status in ('active','pending_consent')`, [b.patientMembershipId]);
      if (!t || t.membership_status !== 'active' || !patient.rowCount) throw Errors.notFound();
      const e = await join(c, { tenantId: ctx.tenantId, patient: b.patientMembershipId, source: 'reception' }, b);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'waitlist.desk_add',
        resourceType: 'waitlist_entry', resourceId: e.id, result: 'success', correlationId: req.id, ip: req.ip });
      return e;
    });
    reply.code(r.created ? 201 : 200);
    return ok(r);
  });

  // Phone numbers stay masked in lists. To call someone who is waiting, the desk opens one number at a time, and that is recorded.
  app.post('/desk/waitlist/:id/contact', DESK, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    return withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ phone: string }>(
        `select u.phone_e164 as phone from waitlist_entries w
           join clinic_memberships m on m.id = w.patient_membership_id and m.status in ('active','pending_consent')
           join users u on u.id = m.user_id
          where w.id = $1 and w.status in ('waiting','notified')`, [id]);
      if (!r.rows[0]) throw Errors.notFound();
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'waitlist.contact_view',
        resourceType: 'waitlist_entry', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
      return ok({ phone: r.rows[0].phone });
    });
  });

  app.post('/desk/waitlist/:id/remove', DESK, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    await withTx(deps.pool, ctx, async (c) => {
      const r = await c.query(`update waitlist_entries set status = 'cancelled' where id = $1 and status in ('waiting','notified')`, [id]);
      if (!r.rowCount) throw Errors.notFound();
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'waitlist.desk_remove',
        resourceType: 'waitlist_entry', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
    });
    return ok({ id, status: 'cancelled' });
  });
}
