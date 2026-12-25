import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { monthKey } from '../../lib/jalali.ts';
import { audit } from '../audit/audit.ts';

const SelectMembershipBody = z.object({ membershipId: z.string().uuid() });
const SlugParams = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,40}$/) });
const Required = (max: number) => z.string().trim().min(1).max(max);
const Optional = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
/** Patient age limits, in Jalali years (also in the web form, PatientProfile.tsx). */
const MIN_AGE = 5, MAX_AGE = 100;
/** birthYear is the Gregorian year in which the Jalali birth year starts (Jalali + 621). */
export function birthYearAllowed(birthYear: number, now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(now);
  const age = Number(monthKey(day, 'jalali').slice(0, 4)) - (birthYear - 621);
  return age >= MIN_AGE && age <= MAX_AGE;
}
/** Registration profile. The required part is the same at sign-up and on later edits, so it cannot be emptied again. */
const ProfileBody = z.object({
  firstName: Required(80),
  lastName: Required(80),
  birthYear: z.number().int().refine((y) => birthYearAllowed(y), 'out of range'),
  occupation: Required(80),
  education: z.enum(['below_diploma', 'diploma', 'associate', 'bachelor', 'master', 'doctorate', 'seminary', 'other']),
  maritalStatus: z.enum(['single', 'married', 'divorced', 'widowed']),
  gender: z.enum(['female', 'male', 'other']).nullish().transform((v) => v ?? null),
  city: Optional(80),
  address: Optional(300),
  referrer: Optional(120),
});
export const PROFILE_COLUMNS = `first_name as "firstName", last_name as "lastName", birth_year as "birthYear", occupation, education,
  marital_status as "maritalStatus", gender, city, address, referrer`;

export async function identityRoutes(app: FastifyInstance) {
  const deps = app.deps;

  // Current identity + its memberships (own memberships are visible across clinics via RLS user policy).
  app.get('/me', { preHandler: requireAuth() }, async (req) => {
    const a = req.auth!;
    return withTx(deps.pool, { userId: a.userId }, async (c) => {
      const u = await c.query<{ id: string; phone_e164: string; display_name: string | null }>(
        `select id, phone_e164, display_name from users where id = $1`,
        [a.userId],
      );
      const m = await c.query(
        `select m.id, m.role, m.status, t.slug as "clinicSlug", t.name as "clinicName"
           from clinic_memberships m join tenants t on t.id = m.tenant_id
          where m.user_id = $1 and m.status in ('active','pending_consent')
            and t.status in ('trial','active')
          order by t.name, m.role`,
        [a.userId],
      );
      const user = u.rows[0]!;
      const p = await c.query<{ owner: boolean; any: boolean }>(`select app.is_platform('platform_owner') as owner, app.is_platform(null) as any`);
      const platformRole = p.rows[0]!.owner ? 'platform_owner' : p.rows[0]!.any ? 'platform_support' : null;
      return ok({
        user: { id: user.id, phone: user.phone_e164, displayName: user.display_name },
        platformRole,
        activeMembership: a.membership
          ? { id: a.membership.id, role: a.membership.role, status: a.membership.status, profilePending: a.membership.profilePending }
          : null,
        memberships: m.rows,
      });
    });
  });

  // Bind one of the caller's own memberships to the session. Tenant and role then come from here only.
  app.post('/me/active-membership', { preHandler: requireAuth() }, async (req) => {
    const a = req.auth!;
    const { membershipId } = parse(SelectMembershipBody, req.body);
    const result = await withTx(deps.pool, { userId: a.userId }, async (c) => {
      const m = await c.query<{ tenant_id: string; role: string; status: string; tenant_status: string }>(
        `select m.tenant_id, m.role, m.status, t.status as tenant_status
           from clinic_memberships m join tenants t on t.id = m.tenant_id
          where m.id = $1 and m.user_id = $2`,
        [membershipId, a.userId],
      );
      const row = m.rows[0];
      if (!row || !['active', 'pending_consent'].includes(row.status) || !['trial', 'active'].includes(row.tenant_status)) {
        return null;
      }
      await c.query(`update auth_sessions set active_membership_id = $1 where id = $2`, [membershipId, a.sessionId]);
      await audit(c, {
        tenantId: row.tenant_id, actorUserId: a.userId, actorRole: row.role, action: 'session.select_clinic',
        resourceType: 'clinic_membership', resourceId: membershipId, result: 'success', correlationId: req.id, ip: req.ip,
      });
      return { role: row.role, status: row.status };
    });
    if (!result) {
      await audit(deps.pool, {
        actorUserId: a.userId, action: 'session.select_clinic', resourceType: 'clinic_membership',
        resourceId: membershipId, result: 'denied', correlationId: req.id, ip: req.ip,
      });
      throw Errors.forbidden();
    }
    return ok({ membershipId, ...result });
  });

  // Public clinic info for the sign-up page (no internal data).
  app.get('/clinics/:slug/public', async (req) => {
    const { slug } = parse(SlugParams, req.params);
    const r = await deps.pool.query(
      `select slug, name, allow_patient_self_registration as "allowPatientSelfRegistration"
         from tenants where slug = $1 and status in ('trial','active')`,
      [slug],
    );
    if (!r.rows[0]) throw Errors.notFound();
    return ok(r.rows[0]);
  });

  // Patient self-registration (staff can only join by invitation). Starts in pending_consent.
  app.post('/clinics/:slug/patient-registrations', { preHandler: requireAuth() }, async (req, reply) => {
    const a = req.auth!;
    const { slug } = parse(SlugParams, req.params);
    const t = await deps.pool.query<{ id: string; allow: boolean }>(
      `select id, allow_patient_self_registration as allow from tenants where slug = $1 and status in ('trial','active')`,
      [slug],
    );
    const tenant = t.rows[0];
    if (!tenant) throw Errors.notFound();
    if (!tenant.allow) throw Errors.forbidden();

    const result = await withTx(deps.pool, { tenantId: tenant.id, userId: a.userId }, async (c) => {
      const ins = await c.query<{ id: string }>(
        `insert into clinic_memberships (tenant_id, user_id, role, status, joined_via, created_by, profile_pending)
         values ($1, $2, 'patient', 'pending_consent', 'self_registration', $2, true)
         on conflict (tenant_id, user_id, role) do nothing returning id`,
        [tenant.id, a.userId],
      );
      const m = await c.query<{ id: string; status: string }>(
        `select id, status from clinic_memberships where tenant_id = $1 and user_id = $2 and role = 'patient'`,
        [tenant.id, a.userId],
      );
      const membership = m.rows[0]!;
      if (!['active', 'pending_consent'].includes(membership.status)) return null;
      if (ins.rowCount === 1) {
        await c.query(
          `insert into patient_profiles (tenant_id, membership_id, user_id, created_by) values ($1, $2, $3, $3)`,
          [tenant.id, membership.id, a.userId],
        );
        await audit(c, {
          tenantId: tenant.id, actorUserId: a.userId, actorRole: 'patient', action: 'patient.self_register',
          resourceType: 'clinic_membership', resourceId: membership.id, result: 'success', correlationId: req.id, ip: req.ip,
        });
      }
      await c.query(`update auth_sessions set active_membership_id = $1 where id = $2`, [membership.id, a.sessionId]);
      return { membershipId: membership.id, status: membership.status, created: ins.rowCount === 1 };
    });
    if (!result) throw Errors.forbidden();
    reply.code(result.created ? 201 : 200);
    return ok(result);
  });

  // Patient's own basic profile (L1). Scoped by RLS tenant + own membership.
  app.get('/patient/profile', { preHandler: requirePermission('patient.profile.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select ${PROFILE_COLUMNS}
           from patient_profiles where membership_id = $1 and deleted_at is null`,
        [ctx.membershipId],
      ),
    );
    if (!r.rows[0]) throw Errors.notFound();
    return ok(r.rows[0]);
  });

  app.put('/patient/profile', { preHandler: requirePermission('patient.profile.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const body = parse(ProfileBody, req.body);
    const r = await withTx(deps.pool, ctx, async (c) => {
      const u = await c.query(
        `update patient_profiles set first_name = $2, last_name = $3, birth_year = $4, occupation = $5, education = $6,
                marital_status = $7, gender = $8, city = $9, address = $10, referrer = $11, updated_by = $12
          where membership_id = $1 and deleted_at is null
          returning ${PROFILE_COLUMNS}`,
        [ctx.membershipId, body.firstName, body.lastName, body.birthYear, body.occupation, body.education,
          body.maritalStatus, body.gender, body.city, body.address, body.referrer, ctx.userId],
      );
      if (u.rowCount === 1) {
        await c.query(`update clinic_memberships set profile_pending = false, updated_by = $2 where id = $1 and profile_pending`,
          [ctx.membershipId, ctx.userId]);
        await audit(c, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'patient.profile.update',
          resourceType: 'patient_profile', result: 'success', correlationId: req.id, ip: req.ip,
        });
      }
      return u;
    });
    if (!r.rows[0]) throw Errors.notFound();
    return ok(r.rows[0]);
  });
}
