import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { audit } from '../audit/audit.ts';
import { notify, userIdOfMembership } from '../notifications/service.ts';
import {
  assertBookable, insertAppointment, loadSettings, loadTherapist, lockAppointment, maybeConfirm, paymentTerms, transition,
} from '../scheduling/core.ts';
import { SUPPORT_AREAS } from '../therapists/routes.ts';

const RequestBody = z.object({
  supportAreas: z.array(z.enum(SUPPORT_AREAS)).min(1).max(3),
  preferredMode: z.enum(['in_person', 'online', 'any']),
});
const SelectBody = z.object({
  therapistMembershipId: z.string().uuid(),
  start: z.string().datetime({ offset: true }),
  mode: z.enum(['in_person', 'online']),
});
const IdParams = z.object({ id: z.string().uuid() });

/**
 * Rule-based matching (no AI in the MVP): visible therapists accepting new patients, compatible
 * session mode, with at least one availability rule; ranked by overlap of support areas.
 */
async function match(c: import('pg').PoolClient, supportAreas: string[], preferredMode: string) {
  const r = await c.query<{ membershipId: string; displayName: string | null; title: string | null; bio: string | null;
    supportAreas: string[]; sessionModes: string[]; sessionFeeRials: number; sessionMinutes: number; score: number }>(
    `select p.membership_id as "membershipId", p.display_name as "displayName", p.title, p.bio,
            p.support_areas as "supportAreas", p.session_modes as "sessionModes",
            p.session_fee_rials::float8 as "sessionFeeRials", p.session_minutes as "sessionMinutes",
            cardinality(array(select unnest(p.support_areas) intersect select unnest($1::text[]))) as score
       from therapist_profiles p join clinic_memberships m on m.id = p.membership_id
      where m.status = 'active' and p.is_visible and p.accepting_new_patients
        and ($2 = 'any' or $2 = any(p.session_modes))
        and exists (select 1 from therapist_availability_rules r where r.therapist_membership_id = p.membership_id)
      order by score desc, p.display_name nulls last
      limit 10`,
    [supportAreas, preferredMode],
  );
  return r.rows;
}

export async function careRoutes(app: FastifyInstance) {
  const deps = app.deps;

  // ---- Patient: therapy request + matching --------------------------------------------------
  app.post('/therapy-requests', { preHandler: requirePermission('therapy_request.self') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(RequestBody, req.body);
    const result = await withTx(deps.pool, ctx, async (c) => {
      // One open request at a time.
      await c.query(
        `update therapy_requests set status = 'cancelled'
          where patient_membership_id = $1 and status in ('submitted','under_review','matched')`,
        [ctx.membershipId],
      );
      const r = await c.query<{ id: string }>(
        `insert into therapy_requests (tenant_id, patient_membership_id, support_areas, preferred_mode, status)
         values ($1, $2, $3, $4, 'matched') returning id`,
        [ctx.tenantId, ctx.membershipId, b.supportAreas, b.preferredMode],
      );
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'therapy_request.create',
        resourceType: 'therapy_request', resourceId: r.rows[0]!.id, result: 'success', correlationId: req.id, ip: req.ip });
      return { id: r.rows[0]!.id, matches: await match(c, b.supportAreas, b.preferredMode) };
    });
    reply.code(201);
    return ok(result);
  });

  app.get('/therapy-requests/mine', { preHandler: requirePermission('therapy_request.self') }, async (req) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ id: string; status: string; supportAreas: string[]; preferredMode: string; createdAt: Date }>(
        `select id, status, support_areas as "supportAreas", preferred_mode as "preferredMode", created_at as "createdAt"
           from therapy_requests where patient_membership_id = $1 order by created_at desc limit 20`,
        [ctx.membershipId],
      );
      const open = r.rows.find((x) => x.status === 'matched');
      return ok({ requests: r.rows, matches: open ? await match(c, open.supportAreas, open.preferredMode) : [] });
    });
  });

  // Selecting a therapist opens a care relationship (pending therapist acceptance) and an initial appointment.
  app.post('/therapy-requests/:id/select', { preHandler: requirePermission('therapy_request.self') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(SelectBody, req.body);
    return idempotent(req, reply, 'POST /therapy-requests/select', async () => {
      const result = await withTx(deps.pool, ctx, async (c) => {
        const tr = await c.query<{ status: string; supportAreas: string[]; preferredMode: string }>(
          `select status, support_areas as "supportAreas", preferred_mode as "preferredMode" from therapy_requests
            where id = $1 and patient_membership_id = $2 for update`,
          [id, ctx.membershipId],
        );
        if (!tr.rows[0]) throw Errors.notFound();
        if (tr.rows[0].status !== 'matched') throw Errors.conflict('This request is no longer open');
        // Any eligible therapist may be chosen (the ranked list is a suggestion, not a limit).
        const eligible = await c.query(
          `select 1 from therapist_profiles p join clinic_memberships m on m.id = p.membership_id
            where p.membership_id = $1 and m.status = 'active' and p.is_visible and p.accepting_new_patients
              and ($2 = 'any' or $2 = any(p.session_modes)) and $3 = any(p.session_modes)`,
          [b.therapistMembershipId, tr.rows[0].preferredMode, b.mode],
        );
        if (!eligible.rowCount) throw Errors.forbidden();

        const therapist = (await loadTherapist(c, b.therapistMembershipId))!;
        const settings = await loadSettings(c, ctx.tenantId);
        const slot = await assertBookable(c, therapist, settings, new Date(b.start), b.mode);

        const existing = await c.query(
          `select 1 from care_relationships where patient_membership_id = $1 and therapist_membership_id = $2
              and status in ('requested','pending','active','paused')`,
          [ctx.membershipId, b.therapistMembershipId],
        );
        if (existing.rowCount) throw Errors.conflict('You already have a care relationship with this therapist');

        const cr = await c.query<{ id: string }>(
          `insert into care_relationships (tenant_id, patient_membership_id, therapist_membership_id, therapy_request_id, status, created_by)
           values ($1, $2, $3, $4, 'pending', $5) returning id`,
          [ctx.tenantId, ctx.membershipId, b.therapistMembershipId, id, ctx.userId],
        );
        const fee = Number(therapist.session_fee_rials);
        const terms = paymentTerms(settings, fee);
        const appt = await insertAppointment(c, {
          tenantId: ctx.tenantId, patientMembershipId: ctx.membershipId, therapistMembershipId: b.therapistMembershipId,
          careRelationshipId: cr.rows[0]!.id, type: 'initial_consultation', mode: b.mode, slot, feeRials: fee,
          paymentStatus: terms.paymentStatus, paymentDueAt: terms.paymentDueAt, createdBy: ctx.userId, actorRole: ctx.role,
        });
        await c.query(
          `update therapy_requests set status = 'appointment_pending', selected_therapist_membership_id = $2 where id = $1`,
          [id, b.therapistMembershipId],
        );
        await notify(c, { tenantId: ctx.tenantId, userId: await userIdOfMembership(c, b.therapistMembershipId), kind: 'care_request', channel: 'in_app' });
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'care_relationship.request',
          resourceType: 'care_relationship', resourceId: cr.rows[0]!.id, result: 'success', correlationId: req.id, ip: req.ip });
        return { careRelationshipId: cr.rows[0]!.id, appointmentId: appt.id, paymentStatus: appt.payment_status, status: appt.status };
      });
      return { status: 201, body: ok(result) };
    });
  });

  // ---- Care relationships --------------------------------------------------------------------
  app.get('/care-relationships', { preHandler: requirePermission('care.therapist') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select cr.id, cr.status, cr.created_at as "createdAt", cr.started_at as "startedAt",
                pp.first_name as "patientFirstName", pp.last_name as "patientLastName",
                tr.support_areas as "supportAreas", tr.preferred_mode as "preferredMode"
           from care_relationships cr
           left join patient_profiles pp on pp.membership_id = cr.patient_membership_id
           left join therapy_requests tr on tr.id = cr.therapy_request_id
          where cr.therapist_membership_id = $1 and cr.status in ('pending','active','paused')
          order by cr.status = 'pending' desc, cr.created_at desc`,
        [ctx.membershipId],
      ));
    return ok(r.rows);
  });

  app.get('/care-relationships/mine', { preHandler: requirePermission('care.patient') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select cr.id, cr.status, cr.therapist_membership_id as "therapistMembershipId", p.display_name as "therapistName"
           from care_relationships cr join therapist_profiles p on p.membership_id = cr.therapist_membership_id
          where cr.patient_membership_id = $1 and cr.status in ('pending','active','paused')`,
        [ctx.membershipId],
      ));
    return ok(r.rows);
  });

  for (const action of ['accept', 'decline'] as const) {
    app.post(`/care-relationships/:id/${action}`, { preHandler: requirePermission('care.therapist') }, async (req) => {
      const ctx = tenantCtx(req);
      const { id } = parse(IdParams, req.params);
      const result = await withTx(deps.pool, ctx, async (c) => {
        const cr = await c.query<{ status: string; patient_membership_id: string; therapy_request_id: string | null }>(
          `select status, patient_membership_id, therapy_request_id from care_relationships
            where id = $1 and therapist_membership_id = $2 for update`,
          [id, ctx.membershipId],
        );
        const row = cr.rows[0];
        if (!row) throw Errors.notFound(); // not theirs → looks like not found
        if (row.status !== 'pending') throw Errors.conflict();
        const actor = { userId: ctx.userId, role: ctx.role };
        const appts = await c.query<{ id: string }>(
          `select id from appointments where care_relationship_id = $1 and status = 'pending_confirmation'`, [id]);

        if (action === 'accept') {
          await c.query(`update care_relationships set status = 'active', started_at = now(), updated_by = $2 where id = $1`, [id, ctx.userId]);
          await c.query(
            `insert into therapy_cases (tenant_id, care_relationship_id, patient_membership_id, therapist_membership_id)
             values ($1, $2, $3, $4)`,
            [ctx.tenantId, id, row.patient_membership_id, ctx.membershipId],
          );
          for (const a of appts.rows) await maybeConfirm(c, (await lockAppointment(c, a.id))!, actor);
        } else {
          await c.query(`update care_relationships set status = 'cancelled', ended_at = now(), updated_by = $2 where id = $1`, [id, ctx.userId]);
          for (const a of appts.rows) await transition(c, (await lockAppointment(c, a.id))!, 'cancelled', actor, { reason: 'care_declined' });
          if (row.therapy_request_id) {
            // Patient can choose another therapist from the same request.
            await c.query(`update therapy_requests set status = 'matched', selected_therapist_membership_id = null where id = $1`, [row.therapy_request_id]);
          }
        }
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `care_relationship.${action}`,
          resourceType: 'care_relationship', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
        return { id, status: action === 'accept' ? 'active' : 'cancelled' };
      });
      return ok(result);
    });
  }
}
