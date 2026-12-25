import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { notify, userIdOfMembership } from '../notifications/service.ts';
import { auditClinical, loadCase, sealer, type CaseRow, type Ctx } from './access.ts';
import { detectCrisis, EMERGENCY_RESOURCES } from './crisis.ts';
import { listAttachments } from '../attachments/service.ts';

const Text = (max: number) => z.string().trim().min(1).max(max);
const CaseParams = z.object({ caseId: z.string().uuid() });
const CaseItem = z.object({ caseId: z.string().uuid(), itemId: z.string().uuid() });
const Measure = z.enum(['mood', 'anxiety', 'sleep', 'stress']);

const SummaryContent = z.object({
  themes: z.string().trim().max(4000).default(''),
  interventions: z.string().trim().max(4000).default(''),
  plan: z.string().trim().max(4000).default(''),
});
type SummaryContentT = z.infer<typeof SummaryContent>;

// ---------------------------------------------------------------------------------------------
// Shared readers (decrypt only what the requesting party may see; RLS filters rows again)
// ---------------------------------------------------------------------------------------------
async function readGoals(c: pg.PoolClient, s: ReturnType<typeof sealer>, caseId: string) {
  const r = await c.query<{ id: string; horizon: string; title_enc: Buffer; status: string; visible_to_patient: boolean; updated_at: Date }>(
    `select id, horizon, title_enc, status, visible_to_patient, updated_at from goals where therapy_case_id = $1
      order by status = 'active' desc, created_at`, [caseId]);
  return Promise.all(r.rows.map(async (g) => ({
    id: g.id, horizon: g.horizon, status: g.status, visibleToPatient: g.visible_to_patient, updatedAt: g.updated_at,
    title: await s.dec('goals', 'title', g.id, g.title_enc),
  })));
}

/** The patient's saved but unsent note is a private draft: the therapist gets it only after submission. */
async function readHomework(c: pg.PoolClient, s: ReturnType<typeof sealer>, caseId: string, viewer: 'patient' | 'therapist') {
  const r = await c.query<{ id: string; kind: string; title_enc: Buffer; instructions_enc: Buffer | null; checklist_enc: Buffer | null;
    progress_enc: Buffer | null; response_enc: Buffer | null; feedback_enc: Buffer | null; due_at: Date | null; status: string;
    submitted_at: Date | null; late_submission: boolean; created_at: Date }>(
    `select * from homework where therapy_case_id = $1 and status <> 'cancelled' order by created_at desc`, [caseId]);
  return Promise.all(r.rows.map(async (h) => ({
    id: h.id, kind: h.kind, status: h.status, dueAt: h.due_at, submittedAt: h.submitted_at, lateSubmission: h.late_submission,
    createdAt: h.created_at,
    title: await s.dec('homework', 'title', h.id, h.title_enc),
    instructions: await s.dec('homework', 'instructions', h.id, h.instructions_enc),
    checklist: (await s.decJson<string[]>('homework', 'checklist', h.id, h.checklist_enc)) ?? [],
    progress: (await s.decJson<boolean[]>('homework', 'progress', h.id, h.progress_enc)) ?? [],
    response: viewer === 'patient' || h.submitted_at ? await s.dec('homework', 'response', h.id, h.response_enc) : null,
    feedback: await s.dec('homework', 'feedback', h.id, h.feedback_enc),
  }))).then(async (items) => {
    const files = await listAttachments(c, s, 'homework_id', items.map((h) => h.id));
    return items.map((h) => ({ ...h, attachments: files.get(h.id) ?? [] }));
  });
}

async function readProgress(c: pg.PoolClient, s: ReturnType<typeof sealer>, caseId: string) {
  const r = await c.query<{ id: string; measure: string; score: number; recorded_by: string; note_enc: Buffer | null; recorded_at: Date }>(
    `select id, measure, score, recorded_by, note_enc, recorded_at from progress_records where therapy_case_id = $1
      order by recorded_at`, [caseId]);
  return Promise.all(r.rows.map(async (p) => ({
    id: p.id, measure: p.measure, score: p.score, recordedBy: p.recorded_by, recordedAt: p.recorded_at,
    note: await s.dec('progress_records', 'note', p.id, p.note_enc),
  })));
}

async function readMemory(c: pg.PoolClient, s: ReturnType<typeof sealer>, caseId: string) {
  const r = await c.query<{ id: string; kind: string; content_enc: Buffer; visible_to_patient: boolean; created_at: Date; start: Date }>(
    `select m.id, m.kind, m.content_enc, m.visible_to_patient, m.created_at, lower(a.period) as start
       from therapy_memory_items m join appointments a on a.id = m.appointment_id
      where m.therapy_case_id = $1 order by a.period desc, m.kind`, [caseId]);
  return Promise.all(r.rows.map(async (m) => {
    const raw = await s.dec('therapy_memory_items', 'content', m.id, m.content_enc);
    return {
      id: m.id, kind: m.kind, visibleToPatient: m.visible_to_patient, createdAt: m.created_at, sessionStart: m.start,
      content: m.kind === 'clinical_summary' ? JSON.parse(raw!) as SummaryContentT : raw,
    };
  }));
}

async function readMessages(c: pg.PoolClient, s: ReturnType<typeof sealer>, cs: CaseRow, myRole: 'patient' | 'therapist') {
  // Reading marks the other party's messages as read.
  await c.query(`update messages set read_at = now() where therapy_case_id = $1 and sender_role <> $2 and read_at is null`, [cs.id, myRole]);
  const r = await c.query<{ id: string; sender_role: string; body_enc: Buffer; crisis_flag: boolean; read_at: Date | null; created_at: Date; purged_at: Date | null }>(
    `select id, sender_role, body_enc, crisis_flag, read_at, created_at, purged_at from messages where therapy_case_id = $1
      order by created_at desc limit 200`, [cs.id]);
  const rows = await Promise.all(r.rows.map(async (m) => ({
    id: m.id, senderRole: m.sender_role, readAt: m.read_at, createdAt: m.created_at,
    // The crisis flag is clinical triage information for the therapist only.
    ...(myRole === 'therapist' ? { crisisFlag: m.crisis_flag } : {}),
    // Removed by the clinic's retention policy: the thread keeps its shape, the text is gone.
    purged: !!m.purged_at,
    body: m.purged_at ? null : await s.dec('messages', 'body', m.id, m.body_enc),
  })));
  const files = await listAttachments(c, s, 'message_id', rows.map((m) => m.id));
  return rows.map((m) => ({ ...m, attachments: files.get(m.id) ?? [] })).reverse();
}

export async function sendMessage(
  c: pg.PoolClient, req: FastifyRequest, ctx: Ctx, s: ReturnType<typeof sealer>, cs: CaseRow, body: string,
) {
  const role = ctx.role as 'patient' | 'therapist';
  const id = randomUUID();
  const categories = role === 'patient' ? detectCrisis(body) : [];
  await c.query(
    `insert into messages (id, tenant_id, therapy_case_id, sender_role, sender_membership_id, body_enc, crisis_flag)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [id, ctx.tenantId, cs.id, role, ctx.membershipId, await s.enc('messages', 'body', id, body), categories.length > 0],
  );
  const otherMembership = role === 'patient' ? cs.therapist_membership_id : cs.patient_membership_id;
  const otherUser = await userIdOfMembership(c, otherMembership);
  if (categories.length) {
    // Separate from the normal queue: an alert row, an in-app alert and an SMS without any content.
    // Inserted as the patient: crisis_alerts is therapist-only under RLS, so use the definer function.
    await c.query(`select app.raise_crisis_alert($1, $2, $3)`, [cs.id, id, categories]);
    await notify(c, { tenantId: ctx.tenantId, userId: otherUser, kind: 'crisis_alert', channel: 'in_app' });
    await notify(c, { tenantId: ctx.tenantId, userId: otherUser, kind: 'crisis_alert', channel: 'sms' });
  } else {
    await notify(c, { tenantId: ctx.tenantId, userId: otherUser, kind: 'new_message', channel: 'in_app' });
  }
  await auditClinical(c, req, ctx, 'clinical.message.send', cs, 'message', id);
  return { id, crisis: categories.length ? { resources: EMERGENCY_RESOURCES } : null };
}

// ---------------------------------------------------------------------------------------------
export async function clinicalRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const T = { preHandler: requirePermission('clinical.therapist') };
  const P = { preHandler: requirePermission('clinical.patient') };
  const tx = <R>(req: FastifyRequest, fn: (c: pg.PoolClient, ctx: Ctx, s: ReturnType<typeof sealer>) => Promise<R>) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, (c) => fn(c, ctx, sealer(deps.fieldCrypto, c, ctx.tenantId)));
  };

  // =========================== Therapist ===========================
  app.get('/therapist/dashboard', T, async (req) => tx(req, async (c, ctx) => {
    const [today, crisis, cases, toSummarize] = await Promise.all([
      c.query(
        `select a.id, lower(a.period) as start, upper(a.period) as "end", a.status, a.mode, a.appointment_type as type,
                tc.id as "caseId", pp.first_name as "patientFirstName", pp.last_name as "patientLastName"
           from appointments a
           join tenants t on t.id = a.tenant_id
           left join therapy_cases tc on tc.care_relationship_id = a.care_relationship_id
           left join patient_profiles pp on pp.membership_id = a.patient_membership_id
          where a.therapist_membership_id = $1 and a.status not in ('cancelled')
            and (lower(a.period) at time zone t.timezone)::date = (now() at time zone t.timezone)::date
          order by a.period`, [ctx.membershipId]),
      c.query(
        `select ca.id, ca.therapy_case_id as "caseId", ca.categories, ca.status, ca.created_at as "createdAt",
                pp.first_name as "patientFirstName", pp.last_name as "patientLastName"
           from crisis_alerts ca join therapy_cases tc on tc.id = ca.therapy_case_id
           left join patient_profiles pp on pp.membership_id = tc.patient_membership_id
          where ca.status <> 'resolved' order by ca.created_at desc`),
      c.query(
        `select tc.id as "caseId",
                (select count(*)::int from messages m where m.therapy_case_id = tc.id and m.sender_role = 'patient' and m.read_at is null) as unread,
                (select count(*)::int from homework h where h.therapy_case_id = tc.id and h.status = 'submitted') as "homeworkToReview"
           from therapy_cases tc where tc.therapist_membership_id = $1`, [ctx.membershipId]),
      c.query<{ n: number }>(
        `select count(*)::int as n from appointments a join therapy_cases tc on tc.care_relationship_id = a.care_relationship_id
          where a.therapist_membership_id = $1 and a.status = 'completed'
            and not exists (select 1 from session_summaries s where s.appointment_id = a.id and s.status = 'approved')`,
        [ctx.membershipId]),
    ]);
    return ok({
      today: today.rows, crisisAlerts: crisis.rows,
      unreadMessages: cases.rows.reduce((n, r) => n + r.unread, 0),
      homeworkToReview: cases.rows.reduce((n, r) => n + r.homeworkToReview, 0),
      summariesPending: toSummarize.rows[0]!.n,
    });
  }));

  app.get('/cases', T, async (req) => tx(req, async (c, ctx) => {
    const r = await c.query(
      `select tc.id, tc.status, cr.status as "careStatus", tc.opened_at as "openedAt",
              pp.first_name as "patientFirstName", pp.last_name as "patientLastName",
              (select min(lower(a.period)) from appointments a where a.care_relationship_id = cr.id
                  and a.status in ('confirmed','pending_confirmation') and lower(a.period) > now()) as "nextAppointment",
              (select count(*)::int from messages m where m.therapy_case_id = tc.id and m.sender_role = 'patient' and m.read_at is null) as unread,
              (select count(*)::int from crisis_alerts ca where ca.therapy_case_id = tc.id and ca.status <> 'resolved') as "openAlerts"
         from therapy_cases tc join care_relationships cr on cr.id = tc.care_relationship_id
         left join patient_profiles pp on pp.membership_id = tc.patient_membership_id
        where tc.therapist_membership_id = $1 and cr.status in ('active','paused','ended')
        order by cr.status = 'active' desc, pp.last_name nulls last`, [ctx.membershipId]);
    return ok(r.rows);
  }));

  app.get('/cases/:caseId', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    const patient = await c.query(
      `select first_name as "firstName", last_name as "lastName", birth_year as "birthYear",
              occupation, education, marital_status as "maritalStatus", gender from patient_profiles where membership_id = $1`,
      [cs.patient_membership_id]);
    const notes = await c.query<{ id: string; appointment_id: string | null; current_version: number; created_at: Date; updated_at: Date; body_enc: Buffer }>(
      `select n.id, n.appointment_id, n.current_version, n.created_at, n.updated_at, v.body_enc
         from clinical_notes n join clinical_note_versions v on v.note_id = n.id and v.version = n.current_version
        where n.therapy_case_id = $1 order by n.created_at desc`, [caseId]);
    const sessions = await c.query<{ id: string; start: Date; status: string; mode: string; type: string;
      summary_id: string | null; summary_status: string | null; summary_version: number | null; content_enc: Buffer | null; patient_note_enc: Buffer | null }>(
      `select a.id, lower(a.period) as start, a.status, a.mode, a.appointment_type as type,
              s.id as summary_id, s.status as summary_status, s.current_version as summary_version, v.content_enc, v.patient_note_enc
         from appointments a
         left join session_summaries s on s.appointment_id = a.id
         left join session_summary_versions v on v.summary_id = s.id and v.version = s.current_version
        where a.care_relationship_id = $1 and a.status not in ('cancelled')
        order by a.period desc`, [cs.care_relationship_id]);
    await auditClinical(c, req, ctx, 'clinical.case.read', cs, 'therapy_case', caseId);
    return ok({
      id: cs.id, careStatus: cs.care_status, patient: patient.rows[0] ?? null,
      notes: await Promise.all(notes.rows.map(async (n) => ({
        id: n.id, appointmentId: n.appointment_id, version: n.current_version, createdAt: n.created_at, updatedAt: n.updated_at,
        body: await s.dec('clinical_note_versions', 'body', `${n.id}:${n.current_version}`, n.body_enc),
      }))),
      sessions: await Promise.all(sessions.rows.map(async (a) => ({
        id: a.id, start: a.start, status: a.status, mode: a.mode, type: a.type,
        summary: a.summary_id ? {
          id: a.summary_id, status: a.summary_status, version: a.summary_version,
          content: await s.decJson<SummaryContentT>('session_summary_versions', 'content', `${a.summary_id}:${a.summary_version}`, a.content_enc),
          patientNote: await s.dec('session_summary_versions', 'patient_note', `${a.summary_id}:${a.summary_version}`, a.patient_note_enc),
        } : null,
      }))),
      goals: await readGoals(c, s, caseId),
      homework: await readHomework(c, s, caseId, 'therapist'),
      progress: await readProgress(c, s, caseId),
      memory: await readMemory(c, s, caseId),
    });
  }));

  // ---- Clinical notes (therapist only, versioned) ----
  app.post('/cases/:caseId/notes', T, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({ body: Text(20_000), appointmentId: z.string().uuid().nullable().default(null) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    if (b.appointmentId) {
      const a = await c.query(`select 1 from appointments where id = $1 and care_relationship_id = $2`, [b.appointmentId, cs.care_relationship_id]);
      if (!a.rowCount) throw Errors.unprocessable('Appointment does not belong to this case');
    }
    const id = randomUUID();
    await c.query(`insert into clinical_notes (id, tenant_id, therapy_case_id, appointment_id, therapist_membership_id) values ($1,$2,$3,$4,$5)`,
      [id, ctx.tenantId, caseId, b.appointmentId, ctx.membershipId]);
    await c.query(`insert into clinical_note_versions (note_id, tenant_id, therapy_case_id, version, body_enc, created_by) values ($1,$2,$3,1,$4,$5)`,
      [id, ctx.tenantId, caseId, await s.enc('clinical_note_versions', 'body', `${id}:1`, b.body), ctx.userId]);
    await auditClinical(c, req, ctx, 'clinical.note.create', cs, 'clinical_note', id);
    reply.code(201);
    return ok({ id, version: 1 });
  }));

  app.put('/cases/:caseId/notes/:itemId', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const b = parse(z.object({ body: Text(20_000), expectedVersion: z.number().int().min(1) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const n = await c.query<{ current_version: number }>(
      `select current_version from clinical_notes where id = $1 and therapy_case_id = $2 for update`, [itemId, caseId]);
    if (!n.rows[0]) throw Errors.notFound();
    if (n.rows[0].current_version !== b.expectedVersion) throw Errors.conflict('The note was changed elsewhere; reload it');
    const v = b.expectedVersion + 1;
    await c.query(`insert into clinical_note_versions (note_id, tenant_id, therapy_case_id, version, body_enc, created_by) values ($1,$2,$3,$4,$5,$6)`,
      [itemId, ctx.tenantId, caseId, v, await s.enc('clinical_note_versions', 'body', `${itemId}:${v}`, b.body), ctx.userId]);
    await c.query(`update clinical_notes set current_version = $2 where id = $1`, [itemId, v]);
    await auditClinical(c, req, ctx, 'clinical.note.update', cs, 'clinical_note', itemId);
    return ok({ id: itemId, version: v });
  }));

  app.get('/cases/:caseId/notes/:itemId/versions', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    const r = await c.query<{ version: number; body_enc: Buffer; created_at: Date }>(
      `select version, body_enc, created_at from clinical_note_versions where note_id = $1 and therapy_case_id = $2 order by version desc`,
      [itemId, caseId]);
    if (!r.rowCount) throw Errors.notFound();
    await auditClinical(c, req, ctx, 'clinical.note.history', cs, 'clinical_note', itemId);
    return ok(await Promise.all(r.rows.map(async (v) => ({
      version: v.version, createdAt: v.created_at, body: await s.dec('clinical_note_versions', 'body', `${itemId}:${v.version}`, v.body_enc),
    }))));
  }));

  // ---- Session summaries: draft → under_review → approved / rejected ----
  app.put('/cases/:caseId/sessions/:itemId/summary', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, itemId: appointmentId } = parse(CaseItem, req.params);
    const b = parse(z.object({ content: SummaryContent, patientNote: z.string().trim().max(4000).nullable().default(null) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const a = await c.query(`select 1 from appointments where id = $1 and care_relationship_id = $2 and status = 'completed'`,
      [appointmentId, cs.care_relationship_id]);
    if (!a.rowCount) throw Errors.conflict('A summary can only be written for a completed session');
    const ex = await c.query<{ id: string; status: string; current_version: number }>(
      `select id, status, current_version from session_summaries where appointment_id = $1 for update`, [appointmentId]);
    let id: string, v: number;
    if (!ex.rows[0]) {
      id = randomUUID(); v = 1;
      await c.query(`insert into session_summaries (id, tenant_id, therapy_case_id, appointment_id, therapist_membership_id) values ($1,$2,$3,$4,$5)`,
        [id, ctx.tenantId, caseId, appointmentId, ctx.membershipId]);
    } else {
      if (ex.rows[0].status === 'approved') throw Errors.conflict('An approved summary cannot be changed');
      id = ex.rows[0].id; v = ex.rows[0].current_version + 1;
      await c.query(`update session_summaries set current_version = $2, status = 'draft' where id = $1`, [id, v]);
    }
    await c.query(
      `insert into session_summary_versions (summary_id, tenant_id, therapy_case_id, version, content_enc, patient_note_enc, created_by)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, ctx.tenantId, caseId, v, await s.enc('session_summary_versions', 'content', `${id}:${v}`, JSON.stringify(b.content)),
       await s.encN('session_summary_versions', 'patient_note', `${id}:${v}`, b.patientNote), ctx.userId]);
    await auditClinical(c, req, ctx, 'clinical.summary.save', cs, 'session_summary', id);
    return ok({ id, status: 'draft', version: v });
  }));

  const SUMMARY_FLOW: Record<string, { from: string[]; to: string }> = {
    submit: { from: ['draft'], to: 'under_review' },
    approve: { from: ['under_review'], to: 'approved' },
    reject: { from: ['under_review'], to: 'rejected' },
  };
  for (const [action, flow] of Object.entries(SUMMARY_FLOW)) {
    app.post(`/cases/:caseId/summaries/:itemId/${action}`, T, async (req) => tx(req, async (c, ctx, s) => {
      const { caseId, itemId } = parse(CaseItem, req.params);
      const b = parse(z.object({ shareWithPatient: z.boolean().default(true) }).default({ shareWithPatient: true }), req.body ?? {});
      const cs = await loadCase(c, req, ctx, caseId, { write: true });
      const r = await c.query<{ status: string; current_version: number; appointment_id: string }>(
        `select status, current_version, appointment_id from session_summaries where id = $1 and therapy_case_id = $2 for update`, [itemId, caseId]);
      const sm = r.rows[0];
      if (!sm) throw Errors.notFound();
      if (!flow.from.includes(sm.status)) throw Errors.conflict();
      await c.query(
        `update session_summaries set status = $2, approved_at = case when $2 = 'approved' then now() end,
                approved_by = case when $2 = 'approved' then $3::uuid end where id = $1`, [itemId, flow.to, ctx.userId]);
      if (flow.to === 'approved') {
        // Therapy memory is built only from approved summaries.
        const ver = await c.query<{ content_enc: Buffer; patient_note_enc: Buffer | null }>(
          `select content_enc, patient_note_enc from session_summary_versions where summary_id = $1 and version = $2`, [itemId, sm.current_version]);
        const vid = `${itemId}:${sm.current_version}`;
        const content = (await s.dec('session_summary_versions', 'content', vid, ver.rows[0]!.content_enc))!;
        const patientNote = await s.dec('session_summary_versions', 'patient_note', vid, ver.rows[0]!.patient_note_enc);
        const mid = randomUUID();
        await c.query(
          `insert into therapy_memory_items (id, tenant_id, therapy_case_id, summary_id, appointment_id, kind, content_enc, visible_to_patient)
           values ($1,$2,$3,$4,$5,'clinical_summary',$6,false)`,
          [mid, ctx.tenantId, caseId, itemId, sm.appointment_id, await s.enc('therapy_memory_items', 'content', mid, content)]);
        if (patientNote) {
          const tid = randomUUID();
          await c.query(
            `insert into therapy_memory_items (id, tenant_id, therapy_case_id, summary_id, appointment_id, kind, content_enc, visible_to_patient)
             values ($1,$2,$3,$4,$5,'session_takeaway',$6,$7)`,
            [tid, ctx.tenantId, caseId, itemId, sm.appointment_id, await s.enc('therapy_memory_items', 'content', tid, patientNote), b.shareWithPatient]);
          if (b.shareWithPatient) {
            await notify(c, { tenantId: ctx.tenantId, userId: await userIdOfMembership(c, cs.patient_membership_id), kind: 'memory_shared', channel: 'in_app' });
          }
        }
      }
      await auditClinical(c, req, ctx, `clinical.summary.${action}`, cs, 'session_summary', itemId);
      return ok({ id: itemId, status: flow.to });
    }));
  }

  app.put('/cases/:caseId/memory/:itemId', T, async (req) => tx(req, async (c, ctx) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const b = parse(z.object({ visibleToPatient: z.boolean() }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const r = await c.query(`update therapy_memory_items set visible_to_patient = $3 where id = $1 and therapy_case_id = $2 and kind = 'session_takeaway'`,
      [itemId, caseId, b.visibleToPatient]);
    if (!r.rowCount) throw Errors.notFound();
    await auditClinical(c, req, ctx, 'clinical.memory.visibility', cs, 'therapy_memory_item', itemId);
    return ok({ id: itemId, visibleToPatient: b.visibleToPatient });
  }));

  // ---- Goals ----
  app.post('/cases/:caseId/goals', T, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({ horizon: z.enum(['short', 'medium', 'long']), title: Text(500), visibleToPatient: z.boolean().default(true) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const id = randomUUID();
    await c.query(`insert into goals (id, tenant_id, therapy_case_id, horizon, title_enc, visible_to_patient) values ($1,$2,$3,$4,$5,$6)`,
      [id, ctx.tenantId, caseId, b.horizon, await s.enc('goals', 'title', id, b.title), b.visibleToPatient]);
    await auditClinical(c, req, ctx, 'clinical.goal.create', cs, 'goal', id);
    reply.code(201);
    return ok({ id });
  }));

  app.put('/cases/:caseId/goals/:itemId', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const b = parse(z.object({
      title: Text(500).optional(), status: z.enum(['active', 'achieved', 'paused', 'dropped']).optional(), visibleToPatient: z.boolean().optional(),
    }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const r = await c.query(
      `update goals set title_enc = coalesce($3, title_enc), status = coalesce($4, status), visible_to_patient = coalesce($5, visible_to_patient)
        where id = $1 and therapy_case_id = $2`,
      [itemId, caseId, b.title ? await s.enc('goals', 'title', itemId, b.title) : null, b.status ?? null, b.visibleToPatient ?? null]);
    if (!r.rowCount) throw Errors.notFound();
    await auditClinical(c, req, ctx, 'clinical.goal.update', cs, 'goal', itemId);
    return ok({ id: itemId });
  }));

  // ---- Homework ----
  app.post('/cases/:caseId/homework', T, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({
      kind: z.enum(['text', 'checklist']), title: Text(300), instructions: z.string().trim().max(4000).nullable().default(null),
      checklist: z.array(Text(300)).max(20).default([]), dueAt: z.string().datetime({ offset: true }).nullable().default(null),
    }).refine((x) => x.kind === 'text' || x.checklist.length > 0, { message: 'Checklist needs items', path: ['checklist'] }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const id = randomUUID();
    await c.query(
      `insert into homework (id, tenant_id, therapy_case_id, kind, title_enc, instructions_enc, checklist_enc, due_at) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, ctx.tenantId, caseId, b.kind, await s.enc('homework', 'title', id, b.title),
       await s.encN('homework', 'instructions', id, b.instructions),
       b.kind === 'checklist' ? await s.enc('homework', 'checklist', id, JSON.stringify(b.checklist)) : null, b.dueAt]);
    await notify(c, { tenantId: ctx.tenantId, userId: await userIdOfMembership(c, cs.patient_membership_id), kind: 'homework_assigned', channel: 'in_app' });
    await auditClinical(c, req, ctx, 'clinical.homework.assign', cs, 'homework', id);
    reply.code(201);
    return ok({ id });
  }));

  app.post('/cases/:caseId/homework/:itemId/review', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const b = parse(z.object({ feedback: z.string().trim().max(4000).nullable().default(null) }), req.body ?? {});
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const r = await c.query(`update homework set status = 'reviewed', feedback_enc = $3 where id = $1 and therapy_case_id = $2 and status = 'submitted'`,
      [itemId, caseId, await s.encN('homework', 'feedback', itemId, b.feedback)]);
    if (!r.rowCount) throw Errors.conflict();
    await auditClinical(c, req, ctx, 'clinical.homework.review', cs, 'homework', itemId);
    return ok({ id: itemId, status: 'reviewed' });
  }));

  app.post('/cases/:caseId/homework/:itemId/cancel', T, async (req) => tx(req, async (c, ctx) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const r = await c.query(`update homework set status = 'cancelled' where id = $1 and therapy_case_id = $2 and status <> 'cancelled'`, [itemId, caseId]);
    if (!r.rowCount) throw Errors.notFound();
    await auditClinical(c, req, ctx, 'clinical.homework.cancel', cs, 'homework', itemId);
    return ok({ id: itemId, status: 'cancelled' });
  }));

  // ---- Progress, messages, crisis alerts (therapist) ----
  app.post('/cases/:caseId/progress', T, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({ measure: Measure, score: z.number().int().min(0).max(10), note: z.string().trim().max(1000).nullable().default(null) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const id = randomUUID();
    await c.query(`insert into progress_records (id, tenant_id, therapy_case_id, measure, score, recorded_by, note_enc) values ($1,$2,$3,$4,$5,'therapist',$6)`,
      [id, ctx.tenantId, caseId, b.measure, b.score, await s.encN('progress_records', 'note', id, b.note)]);
    await auditClinical(c, req, ctx, 'clinical.progress.record', cs, 'progress_record', id);
    reply.code(201);
    return ok({ id });
  }));

  app.get('/cases/:caseId/messages', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    const rows = await readMessages(c, s, cs, 'therapist');
    await auditClinical(c, req, ctx, 'clinical.message.read', cs, 'therapy_case', caseId);
    return ok(rows);
  }));

  app.post('/cases/:caseId/messages', T, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({ body: Text(4000) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const r = await sendMessage(c, req, ctx, s, cs, b.body);
    reply.code(201);
    return ok({ id: r.id });
  }));

  for (const [action, to] of [['acknowledge', 'acknowledged'], ['resolve', 'resolved']] as const) {
    app.post(`/crisis-alerts/:id/${action}`, T, async (req) => tx(req, async (c, ctx) => {
      const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
      // RLS limits crisis_alerts to the therapist of the case.
      const r = await c.query<{ therapy_case_id: string; patient: string }>(
        `update crisis_alerts ca set status = $2, acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, $3)
           from therapy_cases tc where ca.id = $1 and tc.id = ca.therapy_case_id and ca.status <> 'resolved'
         returning ca.therapy_case_id, tc.patient_membership_id as patient`, [id, to, ctx.userId]);
      if (!r.rows[0]) throw Errors.notFound();
      await c.query(`insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, patient_id, result, correlation_id, ip)
                     values ($1,$2,$3,$4,'crisis_alert',$5,$6,'success',$7,$8)`,
        [ctx.tenantId, ctx.userId, ctx.role, `clinical.crisis.${action}`, id, r.rows[0].patient, req.id, req.ip]);
      return ok({ id, status: to });
    }));
  }

  // =========================== Patient ===========================
  app.get('/my-care', P, async (req) => tx(req, async (c, ctx) => {
    const r = await c.query(
      `select tc.id, cr.status as "careStatus", p.display_name as "therapistName",
              (select count(*)::int from messages m where m.therapy_case_id = tc.id and m.sender_role = 'therapist' and m.read_at is null) as unread,
              (select count(*)::int from homework h where h.therapy_case_id = tc.id and h.status in ('assigned','in_progress')) as "openHomework"
         from therapy_cases tc join care_relationships cr on cr.id = tc.care_relationship_id
         join therapist_profiles p on p.membership_id = tc.therapist_membership_id
        where tc.patient_membership_id = $1 and cr.status in ('active','paused','ended')
        order by cr.status = 'active' desc, tc.opened_at desc`, [ctx.membershipId]);
    return ok(r.rows);
  }));

  app.get('/my-care/:caseId', P, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    // RLS returns only patient-visible goals and memory items; the filter below is a second guard.
    const memory = (await readMemory(c, s, caseId)).filter((m) => m.visibleToPatient && m.kind === 'session_takeaway');
    const goals = (await readGoals(c, s, caseId)).filter((g) => g.visibleToPatient)
      .map(({ visibleToPatient: _v, ...g }) => g);
    const out = {
      id: cs.id, careStatus: cs.care_status, memory: memory.map(({ visibleToPatient: _v, ...m }) => m), goals,
      homework: await readHomework(c, s, caseId, 'patient'), progress: await readProgress(c, s, caseId),
    };
    await auditClinical(c, req, ctx, 'clinical.my_care.read', cs, 'therapy_case', caseId);
    return ok(out);
  }));

  app.put('/my-care/:caseId/homework/:itemId', P, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const b = parse(z.object({
      progress: z.array(z.boolean()).max(20).optional(), response: z.string().trim().max(4000).nullable().optional(), submit: z.boolean().default(false),
    }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const h = await c.query<{ status: string; due_at: Date | null }>(
      `select status, due_at from homework where id = $1 and therapy_case_id = $2 for update`, [itemId, caseId]);
    if (!h.rows[0]) throw Errors.notFound();
    if (!['assigned', 'in_progress'].includes(h.rows[0].status)) throw Errors.conflict('This homework can no longer be changed');
    const late = b.submit && h.rows[0].due_at !== null && h.rows[0].due_at < new Date();
    await c.query(
      `update homework set
          progress_enc = coalesce($3, progress_enc),
          response_enc = case when $4 then $5 else response_enc end,
          status = case when $6 then 'submitted' else 'in_progress' end,
          submitted_at = case when $6 then now() else submitted_at end,
          late_submission = $7
        where id = $1 and therapy_case_id = $2`,
      [itemId, caseId, b.progress ? await s.enc('homework', 'progress', itemId, JSON.stringify(b.progress)) : null,
       b.response !== undefined, await s.encN('homework', 'response', itemId, b.response ?? null), b.submit, late]);
    await auditClinical(c, req, ctx, b.submit ? 'clinical.homework.submit' : 'clinical.homework.update', cs, 'homework', itemId);
    return ok({ id: itemId, status: b.submit ? 'submitted' : 'in_progress', lateSubmission: late });
  }));

  app.post('/my-care/:caseId/progress', P, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({ measure: Measure, score: z.number().int().min(0).max(10), note: z.string().trim().max(1000).nullable().default(null) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    const id = randomUUID();
    await c.query(`insert into progress_records (id, tenant_id, therapy_case_id, measure, score, recorded_by, note_enc) values ($1,$2,$3,$4,$5,'patient',$6)`,
      [id, ctx.tenantId, caseId, b.measure, b.score, await s.encN('progress_records', 'note', id, b.note)]);
    await auditClinical(c, req, ctx, 'clinical.progress.record', cs, 'progress_record', id);
    reply.code(201);
    return ok({ id });
  }));

  app.get('/my-care/:caseId/messages', P, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    return ok(await readMessages(c, s, cs, 'patient'), { emergencyResources: EMERGENCY_RESOURCES });
  }));

  app.post('/my-care/:caseId/messages', P, async (req, reply) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(CaseParams, req.params);
    const b = parse(z.object({ body: Text(4000) }), req.body);
    const cs = await loadCase(c, req, ctx, caseId, { write: true });
    reply.code(201);
    return ok(await sendMessage(c, req, ctx, s, cs, b.body));
  }));

  // ---- Patient private notes: "only I can see this" ----
  const PN = { preHandler: requirePermission('private_notes.self') };
  app.get('/private-notes', PN, async (req) => tx(req, async (c, ctx, s) => {
    const r = await c.query<{ id: string; body_enc: Buffer; created_at: Date; updated_at: Date }>(
      `select id, body_enc, created_at, updated_at from patient_private_notes where patient_membership_id = $1 order by updated_at desc`,
      [ctx.membershipId]);
    return ok(await Promise.all(r.rows.map(async (n) => ({
      id: n.id, createdAt: n.created_at, updatedAt: n.updated_at, body: await s.dec('patient_private_notes', 'body', n.id, n.body_enc),
    }))));
  }));
  app.post('/private-notes', PN, async (req, reply) => tx(req, async (c, ctx, s) => {
    const b = parse(z.object({ body: Text(10_000) }), req.body);
    const id = randomUUID();
    await c.query(`insert into patient_private_notes (id, tenant_id, patient_membership_id, body_enc) values ($1,$2,$3,$4)`,
      [id, ctx.tenantId, ctx.membershipId, await s.enc('patient_private_notes', 'body', id, b.body)]);
    reply.code(201);
    return ok({ id });
  }));
  app.put('/private-notes/:id', PN, async (req) => tx(req, async (c, ctx, s) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ body: Text(10_000) }), req.body);
    const r = await c.query(`update patient_private_notes set body_enc = $3 where id = $1 and patient_membership_id = $2`,
      [id, ctx.membershipId, await s.enc('patient_private_notes', 'body', id, b.body)]);
    if (!r.rowCount) throw Errors.notFound();
    return ok({ id });
  }));
  app.delete('/private-notes/:id', PN, async (req) => tx(req, async (c, ctx) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const r = await c.query(`delete from patient_private_notes where id = $1 and patient_membership_id = $2`, [id, ctx.membershipId]);
    if (!r.rowCount) throw Errors.notFound();
    return ok({ id });
  }));
}
