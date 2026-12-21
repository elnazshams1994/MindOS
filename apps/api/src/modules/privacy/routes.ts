import type { FastifyInstance } from 'fastify';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok } from '../../lib/http.ts';
import { audit } from '../audit/audit.ts';
import { sealer } from '../clinical/access.ts';

/**
 * Data-subject rights for the patient:
 *  - export: everything the patient can already see, as one JSON file, generated on request and never stored;
 *  - deletion: a request the clinic manager decides (clinical records have their own legal retention).
 * Queries run as the patient, so RLS limits them to the patient's own rows.
 */
export async function privacyRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const P = { preHandler: requirePermission('patient.profile.self') };

  app.get('/me/data-export', P, async (req, reply) => {
    const ctx = tenantCtx(req);
    const data = await withTx(deps.pool, ctx, async (c) => {
      const s = sealer(deps.fieldCrypto, c, ctx.tenantId);
      const one = async (sql: string, p: unknown[] = []) => (await c.query(sql, p)).rows;
      const user = await one(`select phone_e164 as phone, display_name as "displayName", created_at as "createdAt" from users where id = $1`, [ctx.userId]);
      const profile = await one(`select first_name as "firstName", last_name as "lastName", birth_year as "birthYear" from patient_profiles where membership_id = $1`, [ctx.membershipId]);
      const consents = await one(`select consent_type as type, decision, policy_version as version, created_at as at from consent_records
                                   where membership_id = $1 order by created_at`, [ctx.membershipId]);
      const appointments = await one(
        `select lower(a.period) as start, upper(a.period) as "end", a.status, a.mode, a.appointment_type as type, a.fee_rials as "feeRials",
                tp.display_name as therapist
           from appointments a left join therapist_profiles tp on tp.membership_id = a.therapist_membership_id
          where a.patient_membership_id = $1 order by lower(a.period)`, [ctx.membershipId]);
      const payments = await one(
        `select p.amount_rials as "amountRials", p.status, p.created_at as at, p.provider_ref as reference
           from payments p join appointments a on a.id = p.appointment_id
          where a.patient_membership_id = $1 order by p.created_at`, [ctx.membershipId]);
      const cases = (await c.query<{ id: string }>(`select id from therapy_cases where patient_membership_id = $1`, [ctx.membershipId])).rows.map((r) => r.id);

      const messages = [];
      for (const m of (await c.query(`select id, sender_role, body_enc, created_at, purged_at from messages where therapy_case_id = any($1) order by created_at`, [cases])).rows) {
        messages.push({ from: m.sender_role, at: m.created_at, text: m.purged_at ? null : await s.dec('messages', 'body', m.id, m.body_enc), purged: !!m.purged_at });
      }
      const homework = [];
      for (const h of (await c.query(`select * from homework where therapy_case_id = any($1) and status <> 'cancelled' order by created_at`, [cases])).rows) {
        homework.push({
          title: await s.dec('homework', 'title', h.id, h.title_enc),
          instructions: await s.dec('homework', 'instructions', h.id, h.instructions_enc),
          checklist: await s.decJson('homework', 'checklist', h.id, h.checklist_enc),
          progress: await s.decJson('homework', 'progress', h.id, h.progress_enc),
          response: await s.dec('homework', 'response', h.id, h.response_enc),
          feedback: await s.dec('homework', 'feedback', h.id, h.feedback_enc),
          status: h.status, assignedAt: h.created_at,
        });
      }
      const scores = [];
      for (const p of (await c.query(`select id, measure, score, recorded_by, recorded_at, note_enc from progress_records where therapy_case_id = any($1) order by recorded_at`, [cases])).rows) {
        scores.push({ measure: p.measure, score: p.score, by: p.recorded_by, at: p.recorded_at, note: await s.dec('progress_records', 'note', p.id, p.note_enc) });
      }
      const takeaways = [];
      for (const t of (await c.query(`select id, content_enc, created_at from therapy_memory_items where therapy_case_id = any($1) and visible_to_patient order by created_at`, [cases])).rows) {
        takeaways.push({ at: t.created_at, text: await s.dec('therapy_memory_items', 'content', t.id, t.content_enc) });
      }
      const goals = [];
      for (const g of (await c.query(`select id, title_enc, status from goals where therapy_case_id = any($1) and visible_to_patient`, [cases])).rows) {
        goals.push({ title: await s.dec('goals', 'title', g.id, g.title_enc), status: g.status });
      }
      const privateNotes = [];
      for (const n of (await c.query(`select id, body_enc, created_at from patient_private_notes order by created_at`)).rows) {
        privateNotes.push({ at: n.created_at, text: await s.dec('patient_private_notes', 'body', n.id, n.body_enc) });
      }
      const preSessionForms = [];
      for (const f of (await c.query(`select id, kind, answers_enc, submitted_at from intake_forms where patient_membership_id = $1 order by kind`, [ctx.membershipId])).rows) {
        preSessionForms.push({ form: f.kind, submittedAt: f.submitted_at, answers: await s.decJson('intake_forms', 'answers', f.id, f.answers_enc) });
      }
      await c.query(`insert into data_subject_requests (tenant_id, membership_id, user_id, kind, status, outcome, decided_at)
                     values ($1, $2, $3, 'export', 'completed', 'delivered', now())`, [ctx.tenantId, ctx.membershipId, ctx.userId]);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'privacy.export', patientId: ctx.membershipId,
        result: 'success', correlationId: req.id, ip: req.ip });
      return {
        generatedAt: new Date().toISOString(),
        note: 'This file contains the information you can see in MindOS. Clinical notes written by your therapist for their own work are not included; you can ask the clinic for them.',
        account: user[0], profile: profile[0] ?? null, consents, appointments, payments, messages, homework, scores, goals, takeaways, privateNotes, preSessionForms,
      };
    });
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="mindos-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
    reply.header('cache-control', 'no-store');
    return reply.send(JSON.stringify(data, null, 2));
  });

  app.get('/me/data-requests', P, async (req) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, async (c) => ok((await c.query(
      `select id, kind, status, outcome, created_at as "createdAt", decided_at as "decidedAt" from data_subject_requests
        where membership_id = $1 order by created_at desc limit 20`, [ctx.membershipId])).rows));
  });

  app.post('/me/deletion-request', P, async (req, reply) => {
    const ctx = tenantCtx(req);
    const id = await withTx(deps.pool, ctx, async (c) => {
      let r;
      try {
        await c.query('savepoint dsr');
        r = await c.query<{ id: string }>(`insert into data_subject_requests (tenant_id, membership_id, user_id, kind) values ($1, $2, $3, 'deletion') returning id`,
          [ctx.tenantId, ctx.membershipId, ctx.userId]);
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw Errors.conflict('A deletion request is already pending');
        throw e;
      }
      const managers = await c.query<{ user_id: string }>(`select user_id from clinic_memberships where role = 'clinic_manager' and status = 'active'`);
      for (const m of managers.rows) {
        await c.query(`insert into notifications (tenant_id, user_id, kind, channel) values ($1, $2, 'data_request', 'in_app')`, [ctx.tenantId, m.user_id]);
      }
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'privacy.deletion.request',
        resourceType: 'data_subject_request', resourceId: r.rows[0]!.id, patientId: ctx.membershipId, result: 'success', correlationId: req.id, ip: req.ip });
      return r.rows[0]!.id;
    });
    reply.code(201);
    return ok({ id, status: 'pending' });
  });
}
