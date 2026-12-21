import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { audit } from '../audit/audit.ts';
import { sealer, type Ctx } from '../clinical/access.ts';
import { detectCrisis, EMERGENCY_RESOURCES } from '../clinical/crisis.ts';
import { loadSettings } from '../scheduling/core.ts';

/**
 * Patient panel completion (design brief):
 *  - clinic profile: contact, address, about, services, FAQ, cancellation note (L1) + the enforced cancellation window;
 *  - pre-session forms: intake form and GAD-7 (L3). Answers are encrypted as one JSON value per form; the patient owns them,
 *    and only a therapist the patient has chosen (pending request onwards) can read them. Every therapist read is audited.
 */

// ---- Clinic profile -------------------------------------------------------------------------
const Text = (max: number) => z.string().trim().max(max).transform((s) => s || null).nullable();
const ClinicInfoBody = z.object({
  phone: z.string().trim().regex(/^[0-9+\- ]{5,20}$/).nullable(),
  address: Text(300),
  mapUrl: z.string().trim().url().max(500).refine((u) => u.startsWith('https://'), 'https only').nullable(),
  hours: Text(200),
  about: Text(2000),
  services: z.array(z.string().trim().min(1).max(80)).max(20),
  faq: z.array(z.object({ q: z.string().trim().min(1).max(200), a: z.string().trim().min(1).max(1000) })).max(20),
  cancellationNote: Text(600),
});

// ---- Pre-session forms ----------------------------------------------------------------------
export const FORM_KINDS = ['intake', 'gad7'] as const;
type FormKind = (typeof FORM_KINDS)[number];
const KindParams = z.object({ kind: z.enum(FORM_KINDS) });
const IdParams = z.object({ id: z.string().uuid() });

const IntakeAnswers = z.object({
  reason: z.string().trim().min(1).max(2000),
  hopes: z.string().trim().max(1000).optional().default(''),
  previousTherapy: z.enum(['none', 'past', 'current']),
  medications: z.string().trim().max(500).optional().default(''),
  medicalConditions: z.string().trim().max(500).optional().default(''),
  emergencyContactName: z.string().trim().max(80).optional().default(''),
  emergencyContactPhone: z.string().trim().regex(/^$|^[0-9+\- ]{5,20}$/).optional().default(''),
}).strict();
// GAD-7: seven items scored 0–3 (public-domain screening tool). The score is derived, never trusted from the client.
const Gad7Answers = z.object({ items: z.array(z.number().int().min(0).max(3)).length(7) }).strict();

function validate(kind: FormKind, answers: unknown) {
  if (kind === 'intake') return parse(IntakeAnswers, answers);
  const a = parse(Gad7Answers, answers);
  return { ...a, score: a.items.reduce((n, v) => n + v, 0) };
}

export function gad7Band(score: number): 'minimal' | 'mild' | 'moderate' | 'severe' {
  return score >= 15 ? 'severe' : score >= 10 ? 'moderate' : score >= 5 ? 'mild' : 'minimal';
}

async function readForms(c: pg.PoolClient, s: ReturnType<typeof sealer>, patientMembershipId: string) {
  const r = await c.query<{ id: string; kind: FormKind; answers_enc: Buffer; submitted_at: Date; updated_at: Date }>(
    `select id, kind, answers_enc, submitted_at, updated_at from intake_forms where patient_membership_id = $1 order by kind`,
    [patientMembershipId],
  );
  const out = [];
  for (const f of r.rows) {
    const answers = await s.decJson<Record<string, unknown>>('intake_forms', 'answers', f.id, f.answers_enc);
    out.push({ kind: f.kind, submittedAt: f.submitted_at, updatedAt: f.updated_at, answers,
      ...(f.kind === 'gad7' && answers ? { band: gad7Band(Number(answers.score)) } : {}) });
  }
  return out;
}

export async function intakeRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const tx = <R>(req: FastifyRequest, fn: (c: pg.PoolClient, ctx: Ctx, s: ReturnType<typeof sealer>) => Promise<R>) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, (c) => fn(c, ctx, sealer(deps.fieldCrypto, c, ctx.tenantId)));
  };

  // ---- Clinic profile ----
  app.get('/clinic/info', { preHandler: requirePermission('clinic.info.read') }, async (req) => tx(req, async (c, ctx) => {
    const p = (await c.query(
      `select t.name, cp.phone, cp.address, cp.map_url as "mapUrl", cp.hours, cp.about, cp.services, cp.faq,
              cp.cancellation_note as "cancellationNote"
         from tenants t left join clinic_profiles cp on cp.tenant_id = t.id where t.id = $1`, [ctx.tenantId])).rows[0];
    const s = await loadSettings(c, ctx.tenantId);
    return ok({ ...p, services: p?.services ?? [], faq: p?.faq ?? [], cancellationWindowHours: s.cancellation_window_hours });
  }));

  app.put('/clinic/info', { preHandler: requirePermission('clinic.settings.manage') }, async (req) => tx(req, async (c, ctx) => {
    const b = parse(ClinicInfoBody, req.body);
    await c.query(
      `insert into clinic_profiles (tenant_id, phone, address, map_url, hours, about, services, faq, cancellation_note, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
       on conflict (tenant_id) do update set phone = excluded.phone, address = excluded.address, map_url = excluded.map_url,
         hours = excluded.hours, about = excluded.about, services = excluded.services, faq = excluded.faq,
         cancellation_note = excluded.cancellation_note, updated_by = excluded.updated_by`,
      [ctx.tenantId, b.phone, b.address, b.mapUrl, b.hours, b.about, b.services, JSON.stringify(b.faq), b.cancellationNote, ctx.userId],
    );
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.info.update',
      resourceType: 'clinic_profile', result: 'success', correlationId: req.id, ip: req.ip });
    return ok(b);
  }));

  // ---- Patient: own forms ----
  const P = { preHandler: requirePermission('intake.self') };
  app.get('/me/forms', P, async (req) => tx(req, async (c, ctx, s) => ok(await readForms(c, s, ctx.membershipId))));

  app.put('/me/forms/:kind', P, async (req) => tx(req, async (c, ctx, s) => {
    const { kind } = parse(KindParams, req.params);
    const answers = validate(kind, (req.body as { answers?: unknown } | undefined)?.answers);
    const existing = (await c.query<{ id: string }>(
      `select id from intake_forms where patient_membership_id = $1 and kind = $2 for update`, [ctx.membershipId, kind])).rows[0];
    const id = existing?.id ?? randomUUID();
    const enc = await s.enc('intake_forms', 'answers', id, JSON.stringify(answers));
    if (existing) {
      await c.query(`update intake_forms set answers_enc = $2, submitted_at = now(), version = version + 1 where id = $1`, [id, enc]);
    } else {
      await c.query(`insert into intake_forms (id, tenant_id, patient_membership_id, kind, answers_enc) values ($1, $2, $3, $4, $5)`,
        [id, ctx.tenantId, ctx.membershipId, kind, enc]);
    }
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'intake.form.submit',
      resourceType: 'intake_form', resourceId: id, patientId: ctx.membershipId, result: 'success', correlationId: req.id, ip: req.ip,
      metadata: { kind } });
    // No therapy case exists yet, so there is no therapist alert queue to raise into: show the patient the
    // emergency lines right away instead (same rule-based detector as messages; nothing about it is stored).
    const text = 'reason' in answers ? [answers.reason, answers.hopes].join('\n') : '';
    const crisis = text && detectCrisis(text).length > 0 ? { resources: EMERGENCY_RESOURCES } : null;
    return ok({ kind, submitted: true, crisis });
  }));

  // ---- Therapist: forms of a patient who chose them ----
  app.get('/care-relationships/:id/forms', { preHandler: requirePermission('intake.therapist') }, async (req) => tx(req, async (c, ctx, s) => {
    const { id } = parse(IdParams, req.params);
    const cr = (await c.query<{ patient_membership_id: string }>(
      `select patient_membership_id from care_relationships
        where id = $1 and therapist_membership_id = $2 and status in ('pending','active','paused','ended')`, [id, ctx.membershipId])).rows[0];
    if (!cr) {
      // Separate connection: the denial must survive the rollback of this transaction.
      await audit(deps.pool, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'intake.form.read',
        resourceType: 'care_relationship', resourceId: id, result: 'denied', reason: 'NOT_A_PARTY', correlationId: req.id, ip: req.ip });
      throw Errors.notFound();
    }
    const forms = await readForms(c, s, cr.patient_membership_id);
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'intake.form.read',
      resourceType: 'care_relationship', resourceId: id, patientId: cr.patient_membership_id, result: 'success',
      correlationId: req.id, ip: req.ip });
    return ok(forms);
  }));
}
