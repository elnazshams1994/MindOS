import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { localYmd } from '../../lib/time.ts';
import { audit } from '../audit/audit.ts';
import { loadMerchantId, saveMerchantId } from '../payments/settle.ts';
import { computeSlots, settingsFor, loadSettings, loadTherapist } from '../scheduling/core.ts';

export const SUPPORT_AREAS = ['anxiety', 'depression', 'relationship', 'family', 'child_adolescent',
  'stress', 'grief', 'self_esteem', 'addiction', 'trauma', 'other'] as const;
const ModeEnum = z.enum(['in_person', 'online']);

const ProfileSelfBody = z.object({
  displayName: z.string().trim().min(2).max(120),
  title: z.string().trim().max(120).nullable(),
  bio: z.string().trim().max(1500).nullable(),
  supportAreas: z.array(z.enum(SUPPORT_AREAS)).max(11),
  sessionModes: z.array(ModeEnum).min(1).max(2),
});
const ProfileAdminBody = z.object({
  isVisible: z.boolean(),
  acceptingNewPatients: z.boolean(),
  sessionFeeRials: z.number().int().min(0).max(1_000_000_000),
  sessionMinutes: z.number().int().min(20).max(180),
});
const Hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const AvailabilityBody = z.object({
  rules: z.array(z.object({ weekday: z.number().int().min(0).max(6), start: Hhmm, end: Hhmm, mode: ModeEnum }))
    .max(50)
    .refine((rs) => rs.every((r) => r.end > r.start), 'end must be after start'),
});
const TimeOffBody = z.object({ start: z.string().datetime({ offset: true }), end: z.string().datetime({ offset: true }) });
const SlotsQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  days: z.coerce.number().int().min(1).max(31).default(7),
  mode: ModeEnum.optional(),
});
const MemberParams = z.object({ membershipId: z.string().uuid() });
const IdParams = z.object({ id: z.string().uuid() });
const SettingsBody = z.object({
  cancellationWindowHours: z.number().int().min(0).max(168),
  minBookingLeadMinutes: z.number().int().min(0).max(10080),
  bookingHorizonDays: z.number().int().min(1).max(180),
  bufferMinutes: z.number().int().min(0).max(120),
  paymentMode: z.enum(['none', 'before_confirmation']),
  paymentHoldMinutes: z.number().int().min(5).max(240),
});
// merchantId: the clinic's own gateway code. Write-only; omitted = keep the stored one.
const PaymentConfigBody = z.object({ provider: z.enum(['mock', 'zarinpal']).optional(), isEnabled: z.boolean(), merchantId: z.string().trim().uuid().optional() });

const PROFILE_COLUMNS = `p.membership_id as "membershipId", p.display_name as "displayName", p.title, p.bio,
  p.support_areas as "supportAreas", p.session_modes as "sessionModes", p.session_minutes as "sessionMinutes",
  p.session_fee_rials::bigint::float8 as "sessionFeeRials", p.is_visible as "isVisible",
  p.accepting_new_patients as "acceptingNewPatients", p.link_code as "linkCode"`;

async function replaceRules(c: pg.PoolClient, tenantId: string, membershipId: string, userId: string, rules: z.infer<typeof AvailabilityBody>['rules']) {
  await c.query(`delete from therapist_availability_rules where therapist_membership_id = $1`, [membershipId]);
  for (const r of rules) {
    await c.query(
      `insert into therapist_availability_rules (tenant_id, therapist_membership_id, weekday, start_time, end_time, mode, created_by)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, membershipId, r.weekday, r.start, r.end, r.mode, userId],
    );
  }
}

async function listRules(c: pg.PoolClient, membershipId: string) {
  const r = await c.query(
    `select weekday, to_char(start_time, 'HH24:MI') as start, to_char(end_time, 'HH24:MI') as "end", mode
       from therapist_availability_rules where therapist_membership_id = $1 order by weekday, start_time`,
    [membershipId],
  );
  return r.rows;
}

export async function therapistRoutes(app: FastifyInstance) {
  const deps = app.deps;

  // Directory: patients see only visible therapists; staff see everyone in the clinic.
  app.get('/therapists', { preHandler: requirePermission('therapists.directory') }, async (req) => {
    const ctx = tenantCtx(req);
    const patient = ctx.role === 'patient';
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select ${PROFILE_COLUMNS}, m.status as "membershipStatus"
           from therapist_profiles p join clinic_memberships m on m.id = p.membership_id
          where m.status = 'active' and ($1::boolean = false or p.is_visible)
          order by p.display_name nulls last`,
        [patient],
      ),
    );
    return ok(r.rows);
  });

  app.get('/therapists/:membershipId/slots', { preHandler: requirePermission('therapists.directory') }, async (req) => {
    const ctx = tenantCtx(req);
    const { membershipId } = parse(MemberParams, req.params);
    const q = parse(SlotsQuery, req.query);
    return withTx(deps.pool, ctx, async (c) => {
      const therapist = await loadTherapist(c, membershipId);
      if (!therapist || therapist.membership_status !== 'active') throw Errors.notFound();
      if (ctx.role === 'patient' && !therapist.is_visible) throw Errors.notFound();
      const settings = await loadSettings(c, ctx.tenantId);
      const slots = await computeSlots(c, {
        therapist, settings: settingsFor(ctx.role, settings), fromYmd: q.from ?? localYmd(new Date(), settings.timezone), days: q.days, mode: q.mode,
      });
      return ok(slots, { timezone: settings.timezone, sessionMinutes: therapist.session_minutes });
    });
  });

  // ---- Therapist self-service ---------------------------------------------------------------
  app.get('/therapist/profile', { preHandler: requirePermission('therapist.profile.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(`select ${PROFILE_COLUMNS} from therapist_profiles p where p.membership_id = $1`, [ctx.membershipId]));
    if (!r.rows[0]) throw Errors.notFound();
    return ok(r.rows[0]);
  });

  app.put('/therapist/profile', { preHandler: requirePermission('therapist.profile.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const b = parse(ProfileSelfBody, req.body);
    await withTx(deps.pool, ctx, async (c) => {
      await c.query(
        `update therapist_profiles set display_name = $2, title = $3, bio = $4, support_areas = $5, session_modes = $6, updated_by = $7
          where membership_id = $1`,
        [ctx.membershipId, b.displayName, b.title, b.bio, b.supportAreas, b.sessionModes, ctx.userId],
      );
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'therapist.profile.update',
        resourceType: 'therapist_profile', resourceId: ctx.membershipId, result: 'success', correlationId: req.id, ip: req.ip });
    });
    return ok({ updated: true });
  });

  app.get('/therapist/availability', { preHandler: requirePermission('therapist.availability.self') }, async (req) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, async (c) => {
      const timeOff = await c.query(
        `select id, lower(period) as start, upper(period) as "end" from therapist_time_off
          where therapist_membership_id = $1 and upper(period) > now() order by lower(period)`,
        [ctx.membershipId],
      );
      return ok({ rules: await listRules(c, ctx.membershipId), timeOff: timeOff.rows });
    });
  });

  app.put('/therapist/availability', { preHandler: requirePermission('therapist.availability.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const b = parse(AvailabilityBody, req.body);
    await withTx(deps.pool, ctx, async (c) => {
      await replaceRules(c, ctx.tenantId, ctx.membershipId, ctx.userId, b.rules);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'therapist.availability.update',
        resourceType: 'therapist_profile', resourceId: ctx.membershipId, result: 'success', correlationId: req.id, ip: req.ip,
        metadata: { rules: b.rules.length } });
    });
    return ok({ rules: b.rules });
  });

  app.post('/therapist/time-off', { preHandler: requirePermission('therapist.availability.self') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const b = parse(TimeOffBody, req.body);
    if (new Date(b.end) <= new Date(b.start)) throw Errors.unprocessable('end must be after start');
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query<{ id: string }>(
        `insert into therapist_time_off (tenant_id, therapist_membership_id, period, created_by)
         values ($1, $2, tstzrange($3, $4, '[)'), $5) returning id`,
        [ctx.tenantId, ctx.membershipId, b.start, b.end, ctx.userId],
      ));
    reply.code(201);
    return ok({ id: r.rows[0]!.id });
  });

  app.delete('/therapist/time-off/:id', { preHandler: requirePermission('therapist.availability.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(`delete from therapist_time_off where id = $1 and therapist_membership_id = $2`, [id, ctx.membershipId]));
    if (!r.rowCount) throw Errors.notFound();
    return ok({ deleted: true });
  });

  // ---- Clinic manager: therapist visibility/fee and availability -----------------------------
  app.put('/clinic/therapists/:membershipId', { preHandler: requirePermission('therapists.manage') }, async (req) => {
    const ctx = tenantCtx(req);
    const { membershipId } = parse(MemberParams, req.params);
    const b = parse(ProfileAdminBody, req.body);
    const n = await withTx(deps.pool, ctx, async (c) => {
      const u = await c.query(
        `update therapist_profiles set is_visible = $2, accepting_new_patients = $3, session_fee_rials = $4,
                session_minutes = $5, updated_by = $6
          where membership_id = $1 and tenant_id = $7`,
        [membershipId, b.isVisible, b.acceptingNewPatients, b.sessionFeeRials, b.sessionMinutes, ctx.userId, ctx.tenantId],
      );
      if (u.rowCount) {
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.therapist.update',
          resourceType: 'therapist_profile', resourceId: membershipId, result: 'success', correlationId: req.id, ip: req.ip,
          metadata: { isVisible: b.isVisible } });
      }
      return u.rowCount;
    });
    if (!n) throw Errors.notFound();
    return ok({ membershipId, ...b });
  });

  app.get('/clinic/therapists/:membershipId/availability', { preHandler: requirePermission('therapists.manage') }, async (req) => {
    const ctx = tenantCtx(req);
    const { membershipId } = parse(MemberParams, req.params);
    return withTx(deps.pool, ctx, async (c) => {
      if (!(await loadTherapist(c, membershipId))) throw Errors.notFound();
      return ok({ rules: await listRules(c, membershipId) });
    });
  });

  app.put('/clinic/therapists/:membershipId/availability', { preHandler: requirePermission('therapists.manage') }, async (req) => {
    const ctx = tenantCtx(req);
    const { membershipId } = parse(MemberParams, req.params);
    const b = parse(AvailabilityBody, req.body);
    await withTx(deps.pool, ctx, async (c) => {
      if (!(await loadTherapist(c, membershipId))) throw Errors.notFound();
      await replaceRules(c, ctx.tenantId, membershipId, ctx.userId, b.rules);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.therapist.availability.update',
        resourceType: 'therapist_profile', resourceId: membershipId, result: 'success', correlationId: req.id, ip: req.ip });
    });
    return ok({ rules: b.rules });
  });

  // ---- Clinic settings & payment configuration ------------------------------------------------
  app.get('/clinic/settings', { preHandler: requirePermission('clinic.settings.read') }, async (req) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, async (c) => {
      const s = await loadSettings(c, ctx.tenantId);
      return ok({
        timezone: s.timezone, cancellationWindowHours: s.cancellation_window_hours,
        minBookingLeadMinutes: s.min_booking_lead_minutes, bookingHorizonDays: s.booking_horizon_days,
        bufferMinutes: s.buffer_minutes, paymentMode: s.payment_mode, paymentHoldMinutes: s.payment_hold_minutes,
        paymentsEnabled: s.payments_enabled, paymentProvider: deps.gateway.name, paymentNeedsMerchant: deps.gateway.needsMerchant,
        paymentMerchantSet: s.payment_merchant_set,
      });
    });
  });

  app.put('/clinic/settings', { preHandler: requirePermission('clinic.settings.manage') }, async (req) => {
    const ctx = tenantCtx(req);
    const b = parse(SettingsBody, req.body);
    await withTx(deps.pool, ctx, async (c) => {
      await c.query(
        `update clinic_settings set cancellation_window_hours = $2, min_booking_lead_minutes = $3, booking_horizon_days = $4,
                buffer_minutes = $5, payment_mode = $6, payment_hold_minutes = $7, updated_by = $8
          where tenant_id = $1`,
        [ctx.tenantId, b.cancellationWindowHours, b.minBookingLeadMinutes, b.bookingHorizonDays, b.bufferMinutes,
         b.paymentMode, b.paymentHoldMinutes, ctx.userId],
      );
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.settings.update',
        resourceType: 'clinic_settings', result: 'success', correlationId: req.id, ip: req.ip });
    });
    return ok(b);
  });

  app.put('/clinic/payment-config', { preHandler: requirePermission('clinic.payments.configure') }, async (req) => {
    const ctx = tenantCtx(req);
    const b = parse(PaymentConfigBody, req.body);
    const provider = deps.gateway.name;
    if (b.provider && b.provider !== provider) throw Errors.unprocessable('This gateway is not available on this server');
    await withTx(deps.pool, ctx, async (c) => {
      await c.query(
        `insert into payment_configurations (tenant_id, provider, is_enabled, updated_by) values ($1, $2, $3, $4)
         on conflict (tenant_id) do update set provider = excluded.provider, is_enabled = excluded.is_enabled, updated_by = excluded.updated_by`,
        [ctx.tenantId, provider, b.isEnabled, ctx.userId],
      );
      if (b.merchantId) await saveMerchantId(deps, c, ctx.tenantId, b.merchantId);
      if (b.isEnabled && deps.gateway.needsMerchant && !(await loadMerchantId(deps, c, ctx.tenantId))) {
        throw Errors.unprocessable('The merchant id of the gateway is required');
      }
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.payment_config.update',
        resourceType: 'payment_configuration', result: 'success', correlationId: req.id, ip: req.ip,
        metadata: { provider, enabled: b.isEnabled, merchantChanged: !!b.merchantId } });
    });
    return ok({ provider, isEnabled: b.isEnabled });
  });
}
