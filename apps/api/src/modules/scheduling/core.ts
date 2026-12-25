import type pg from 'pg';
import { Errors } from '../../lib/errors.ts';
import { addDaysYmd, localYmd, weekdayOfYmd, zonedToUtc } from '../../lib/time.ts';
import { notify, userIdOfMembership } from '../notifications/service.ts';

export type Mode = 'in_person' | 'online';
export type AppointmentStatus =
  | 'pending_confirmation' | 'confirmed' | 'checked_in' | 'in_progress' | 'completed' | 'cancelled' | 'no_show';

export const ACTIVE_STATUSES = ['requested', 'pending_confirmation', 'confirmed', 'checked_in', 'in_progress'];

export interface ClinicSettings {
  timezone: string;
  cancellation_window_hours: number;
  min_booking_lead_minutes: number;
  booking_horizon_days: number;
  buffer_minutes: number;
  payment_mode: 'none' | 'before_confirmation';
  payment_hold_minutes: number;
  payments_enabled: boolean;
  payment_merchant_set: boolean;
}

export async function loadSettings(c: pg.PoolClient, tenantId: string): Promise<ClinicSettings> {
  const r = await c.query<ClinicSettings>(
    `select t.timezone, s.cancellation_window_hours, s.min_booking_lead_minutes, s.booking_horizon_days,
            s.buffer_minutes, s.payment_mode, s.payment_hold_minutes,
            coalesce(pc.is_enabled, false) as payments_enabled, pc.merchant_enc is not null as payment_merchant_set
       from tenants t join clinic_settings s on s.tenant_id = t.id
       left join payment_configurations pc on pc.tenant_id = t.id
      where t.id = $1`,
    [tenantId],
  );
  if (!r.rows[0]) throw Errors.notFound();
  return r.rows[0];
}

export interface TherapistBookingInfo {
  membership_id: string;
  session_minutes: number;
  session_fee_rials: string;
  session_modes: Mode[];
  is_visible: boolean;
  accepting_new_patients: boolean;
  membership_status: string;
}

export async function loadTherapist(c: pg.PoolClient, membershipId: string): Promise<TherapistBookingInfo | null> {
  const r = await c.query<TherapistBookingInfo>(
    `select p.membership_id, p.session_minutes, p.session_fee_rials, p.session_modes, p.is_visible,
            p.accepting_new_patients, m.status as membership_status
       from therapist_profiles p join clinic_memberships m on m.id = p.membership_id
      where p.membership_id = $1 and m.role = 'therapist'`,
    [membershipId],
  );
  return r.rows[0] ?? null;
}

/** The booking lead time protects therapists from last-minute online bookings; the desk may book the next free slot. */
export function settingsFor(role: string, s: ClinicSettings): ClinicSettings {
  return role === 'reception' || role === 'clinic_manager' ? { ...s, min_booking_lead_minutes: 0 } : s;
}

export interface Slot { start: string; end: string; mode: Mode }

/**
 * Bookable slots = weekly availability rules − time off − active appointments (with buffer),
 * starting no earlier than now + lead time and within the booking horizon.
 */
export async function computeSlots(
  c: pg.PoolClient,
  args: { therapist: TherapistBookingInfo; settings: ClinicSettings; fromYmd: string; days: number; mode?: Mode; now?: Date },
): Promise<Slot[]> {
  const { therapist, settings } = args;
  const tz = settings.timezone;
  const now = args.now ?? new Date();
  const earliest = now.getTime() + settings.min_booking_lead_minutes * 60_000;
  const horizon = now.getTime() + settings.booking_horizon_days * 86_400_000;
  const days = Math.min(Math.max(args.days, 1), 31);
  const rangeStart = zonedToUtc(args.fromYmd, '00:00', tz);
  const rangeEnd = zonedToUtc(addDaysYmd(args.fromYmd, days), '00:00', tz);

  const rules = await c.query<{ weekday: number; start_time: string; end_time: string; mode: Mode }>(
    `select weekday, start_time::text, end_time::text, mode from therapist_availability_rules
      where therapist_membership_id = $1 order by weekday, start_time`,
    [therapist.membership_id],
  );
  const bufferMs = settings.buffer_minutes * 60_000;
  const busy = await c.query<{ s: Date; e: Date }>(
    `select lower(period) as s, upper(period) as e from appointments
      where therapist_membership_id = $1 and status = any($4) and period && tstzrange($2, $3)
     union all
     select lower(period), upper(period) from therapist_time_off
      where therapist_membership_id = $1 and period && tstzrange($2, $3)`,
    [therapist.membership_id, new Date(rangeStart.getTime() - bufferMs), new Date(rangeEnd.getTime() + bufferMs), ACTIVE_STATUSES],
  );
  const busyMs = busy.rows.map((b) => [b.s.getTime() - bufferMs, b.e.getTime() + bufferMs] as const);
  const sessionMs = therapist.session_minutes * 60_000;

  const slots: Slot[] = [];
  for (let i = 0; i < days; i++) {
    const ymd = addDaysYmd(args.fromYmd, i);
    const dow = weekdayOfYmd(ymd);
    for (const rule of rules.rows) {
      if (rule.weekday !== dow) continue;
      if (args.mode && rule.mode !== args.mode) continue;
      if (!therapist.session_modes.includes(rule.mode)) continue;
      const end = zonedToUtc(ymd, rule.end_time, tz).getTime();
      for (let t = zonedToUtc(ymd, rule.start_time, tz).getTime(); t + sessionMs <= end; t += sessionMs + bufferMs) {
        if (t < earliest || t > horizon) continue;
        if (busyMs.some(([s, e]) => t < e && t + sessionMs > s)) continue;
        slots.push({ start: new Date(t).toISOString(), end: new Date(t + sessionMs).toISOString(), mode: rule.mode });
      }
    }
  }
  return slots.sort((a, b) => a.start.localeCompare(b.start));
}

/** The requested start must be exactly one of the computed slots — bookings only within availability. */
export async function assertBookable(
  c: pg.PoolClient, therapist: TherapistBookingInfo, settings: ClinicSettings, start: Date, mode: Mode,
): Promise<Slot> {
  const ymd = localYmd(start, settings.timezone);
  const slots = await computeSlots(c, { therapist, settings, fromYmd: ymd, days: 1, mode });
  const slot = slots.find((s) => new Date(s.start).getTime() === start.getTime());
  if (!slot) throw Errors.conflict('This time is not available');
  return slot;
}

const TRANSITIONS: Record<string, AppointmentStatus[]> = {
  pending_confirmation: ['confirmed', 'cancelled'],
  confirmed: ['checked_in', 'in_progress', 'cancelled', 'no_show'],
  checked_in: ['in_progress', 'completed', 'cancelled'],
  in_progress: ['completed'],
};

export interface AppointmentRow {
  id: string;
  tenant_id: string;
  patient_membership_id: string;
  therapist_membership_id: string;
  care_relationship_id: string;
  appointment_type: string;
  mode: Mode;
  start: Date;
  end: Date;
  status: AppointmentStatus;
  fee_rials: string;
  payment_status: string;
}

export async function lockAppointment(c: pg.PoolClient, id: string): Promise<AppointmentRow | null> {
  const r = await c.query<AppointmentRow>(
    `select id, tenant_id, patient_membership_id, therapist_membership_id, care_relationship_id, appointment_type, mode,
            lower(period) as start, upper(period) as "end", status, fee_rials, payment_status
       from appointments where id = $1 for update`,
    [id],
  );
  return r.rows[0] ?? null;
}

export interface Actor { userId: string | null; role: string }

/** State machine with history; invalid transitions are a 409. */
export async function transition(
  c: pg.PoolClient, a: AppointmentRow, to: AppointmentStatus, actor: Actor,
  extra: { reason?: string; lateCancellation?: boolean } = {},
) {
  if (!TRANSITIONS[a.status]?.includes(to)) throw Errors.conflict(`Cannot change appointment from ${a.status} to ${to}`);
  await c.query(
    `update appointments set status = $2, updated_by = $3,
            cancel_reason = case when $2 = 'cancelled' then $4 else cancel_reason end,
            cancelled_by_role = case when $2 = 'cancelled' then $5 else cancelled_by_role end,
            late_cancellation = coalesce($6, late_cancellation)
      where id = $1`,
    [a.id, to, actor.userId, extra.reason ?? null, actor.role, extra.lateCancellation ?? null],
  );
  await c.query(
    `insert into appointment_events (tenant_id, appointment_id, from_status, to_status, actor_user_id, actor_role, reason)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [a.tenant_id, a.id, a.status, to, actor.userId, actor.role, extra.reason ?? null],
  );
  if (to === 'cancelled') await onCancelled(c, a);
  a.status = to;
}

/** Confirms when the care relationship is active and payment (if required) is settled. */
export async function maybeConfirm(c: pg.PoolClient, a: AppointmentRow, actor: Actor): Promise<boolean> {
  if (a.status !== 'pending_confirmation') return false;
  if (!['not_required', 'paid'].includes(a.payment_status)) return false;
  const cr = await c.query<{ status: string }>(`select status from care_relationships where id = $1`, [a.care_relationship_id]);
  if (cr.rows[0]?.status !== 'active') return false;
  await transition(c, a, 'confirmed', actor);
  const patientUser = await userIdOfMembership(c, a.patient_membership_id);
  await notify(c, { tenantId: a.tenant_id, userId: patientUser, kind: 'appointment_confirmed', appointmentId: a.id, channel: 'in_app' });
  await notify(c, { tenantId: a.tenant_id, userId: patientUser, kind: 'appointment_confirmed', appointmentId: a.id, channel: 'sms' });
  for (const hoursBefore of [24, 2]) {
    const at = new Date(a.start.getTime() - hoursBefore * 3_600_000);
    if (at.getTime() > Date.now()) {
      await notify(c, { tenantId: a.tenant_id, userId: patientUser, kind: 'appointment_reminder', appointmentId: a.id, channel: 'sms', sendAfter: at });
    }
  }
  return true;
}

async function onCancelled(c: pg.PoolClient, a: AppointmentRow) {
  // Pending reminders for a cancelled appointment are dropped.
  await c.query(`update notifications set status = 'skipped' where appointment_id = $1 and status = 'pending'`, [a.id]);
  const patientUser = await userIdOfMembership(c, a.patient_membership_id);
  await notify(c, { tenantId: a.tenant_id, userId: patientUser, kind: 'appointment_cancelled', appointmentId: a.id, channel: 'in_app' });
  // A slot opened: tell patients waiting for this therapist (in-app + SMS subject to consent).
  const waiting = await c.query<{ id: string; user_id: string }>(
    `update waitlist_entries w set status = 'notified'
       from clinic_memberships m
      where w.patient_membership_id = m.id and w.therapist_membership_id = $1 and w.status = 'waiting'
        and w.patient_membership_id <> $2
      returning w.id, m.user_id`,
    [a.therapist_membership_id, a.patient_membership_id],
  );
  for (const w of waiting.rows) {
    await notify(c, { tenantId: a.tenant_id, userId: w.user_id, kind: 'waitlist_slot_open', channel: 'in_app' });
    await notify(c, { tenantId: a.tenant_id, userId: w.user_id, kind: 'waitlist_slot_open', channel: 'sms' });
  }
}

/** Creates an appointment; the exclusion constraints turn a race into a clean 409. */
export async function insertAppointment(
  c: pg.PoolClient,
  v: {
    tenantId: string; patientMembershipId: string; therapistMembershipId: string; careRelationshipId: string;
    type: 'initial_consultation' | 'follow_up'; mode: Mode; slot: Slot; feeRials: number;
    paymentStatus: 'not_required' | 'pending' | 'paid'; paymentDueAt: Date | null; createdBy: string; actorRole: string;
    rescheduledFromId?: string | null;
  },
): Promise<AppointmentRow> {
  try {
    await c.query('savepoint ins_appt');
    const r = await c.query<{ id: string }>(
      `insert into appointments (tenant_id, patient_membership_id, therapist_membership_id, care_relationship_id,
         appointment_type, mode, period, status, fee_rials, payment_status, payment_due_at, created_by, rescheduled_from_id)
       values ($1,$2,$3,$4,$5,$6, tstzrange($7, $8, '[)'), 'pending_confirmation', $9, $10, $11, $12, $13)
       returning id`,
      [v.tenantId, v.patientMembershipId, v.therapistMembershipId, v.careRelationshipId, v.type, v.mode,
       v.slot.start, v.slot.end, v.feeRials, v.paymentStatus, v.paymentDueAt, v.createdBy, v.rescheduledFromId ?? null],
    );
    await c.query('release savepoint ins_appt');
    const id = r.rows[0]!.id;
    await c.query(
      `insert into appointment_events (tenant_id, appointment_id, from_status, to_status, actor_user_id, actor_role)
       values ($1, $2, null, 'pending_confirmation', $3, $4)`,
      [v.tenantId, id, v.createdBy, v.actorRole],
    );
    // Whoever books (patient, first request or desk), the wait for this therapist is over.
    await c.query(
      `update waitlist_entries set status = 'booked'
        where patient_membership_id = $1 and therapist_membership_id = $2 and status in ('waiting','notified')`,
      [v.patientMembershipId, v.therapistMembershipId],
    );
    return (await lockAppointment(c, id))!;
  } catch (e) {
    if ((e as { code?: string }).code === '23P01') {
      await c.query('rollback to savepoint ins_appt');
      throw Errors.conflict('This time was just booked by someone else');
    }
    throw e;
  }
}

export function paymentTerms(settings: ClinicSettings, feeRials: number) {
  const required = settings.payment_mode === 'before_confirmation' && settings.payments_enabled && feeRials > 0;
  return {
    paymentStatus: (required ? 'pending' : 'not_required') as 'pending' | 'not_required',
    paymentDueAt: required ? new Date(Date.now() + settings.payment_hold_minutes * 60_000) : null,
  };
}
