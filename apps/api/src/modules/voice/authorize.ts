import { createHmac } from 'node:crypto';
import type pg from 'pg';
import type { Config } from '../../lib/config.ts';
import type { Role } from '../../lib/types.ts';
import { CURRENT_POLICY_VERSIONS } from '../consent/routes.ts';

/** The room opens shortly before the appointment and closes a little after its end. */
export const JOIN_EARLY_MINUTES = 10;
export const GRACE_MINUTES = 15;

export interface VoiceCtx { tenantId: string; userId: string; membershipId: string; role: Role }

export interface VoiceAppointment {
  id: string;
  patient_membership_id: string;
  therapist_membership_id: string;
  care_relationship_id: string;
  start: Date;
  end: Date;
  status: string;
  mode: string;
  care_status: string;
  therapy_case_id: string | null;
}

export type Denial =
  | 'not_found' | 'not_online' | 'not_bookable_status' | 'care_inactive' | 'too_early' | 'too_late'
  | 'voice_consent_required' | 'session_ended';

export interface VoiceSessionRow {
  id: string; status: string; recording_state: string; first_connected_at: Date | null; recording_consent_version: string | null;
}

/**
 * Signaling authorization chain (SDS 11.39 / 6.6.1):
 * authentication → tenant → care relationship → appointment eligibility (party, online, status) → time window
 * → patient voice consent → session state. The first two are done by requirePermission/resolveToken.
 */
export async function authorizeVoice(
  c: pg.PoolClient, ctx: VoiceCtx, appointmentId: string, now = new Date(),
): Promise<{ ok: true; appt: VoiceAppointment; session: VoiceSessionRow | null } | { ok: false; reason: Denial; appt?: VoiceAppointment }> {
  if (ctx.role !== 'patient' && ctx.role !== 'therapist') return { ok: false, reason: 'not_found' };
  const col = ctx.role === 'therapist' ? 'therapist_membership_id' : 'patient_membership_id';
  const r = await c.query<VoiceAppointment>(
    `select a.id, a.patient_membership_id, a.therapist_membership_id, a.care_relationship_id,
            lower(a.period) as start, upper(a.period) as "end", a.status, a.mode, cr.status as care_status, tc.id as therapy_case_id
       from appointments a
       join care_relationships cr on cr.id = a.care_relationship_id
       left join therapy_cases tc on tc.care_relationship_id = cr.id
      where a.id = $1 and a.${col} = $2`,
    [appointmentId, ctx.membershipId],
  );
  const appt = r.rows[0];
  if (!appt) return { ok: false, reason: 'not_found' };
  if (appt.mode !== 'online') return { ok: false, reason: 'not_online', appt };
  if (!['confirmed', 'checked_in', 'in_progress'].includes(appt.status)) return { ok: false, reason: 'not_bookable_status', appt };
  if (appt.care_status !== 'active') return { ok: false, reason: 'care_inactive', appt };
  const { opensAt, closesAt } = windowOf(appt);
  if (now < opensAt) return { ok: false, reason: 'too_early', appt };
  if (now > closesAt) return { ok: false, reason: 'too_late', appt };
  if (ctx.role === 'patient' && !(await hasConsent(c, ctx, 'voice_session'))) return { ok: false, reason: 'voice_consent_required', appt };
  const s = await c.query<VoiceSessionRow>(
    `select id, status, recording_state, first_connected_at, recording_consent_version from voice_sessions where appointment_id = $1`, [appt.id]);
  const session = s.rows[0] ?? null;
  if (session?.status === 'ended') return { ok: false, reason: 'session_ended', appt };
  return { ok: true, appt, session };
}

export function windowOf(a: { start: Date; end: Date }) {
  return {
    opensAt: new Date(a.start.getTime() - JOIN_EARLY_MINUTES * 60_000),
    closesAt: new Date(a.end.getTime() + GRACE_MINUTES * 60_000),
  };
}

/** The caller's own consent (consent records are only readable by their owner under RLS). */
export async function hasConsent(c: pg.PoolClient, ctx: VoiceCtx, type: 'voice_session' | 'recording'): Promise<boolean> {
  const r = await c.query<{ decision: string; policy_version: string }>(
    `select decision, policy_version from consent_records where tenant_id = $1 and user_id = $2 and consent_type = $3
      order by created_at desc, id limit 1`,
    [ctx.tenantId, ctx.userId, type],
  );
  return r.rows[0]?.decision === 'granted' && r.rows[0].policy_version === CURRENT_POLICY_VERSIONS[type];
}

/** Short-lived TURN credentials (coturn use-auth-secret). The username carries no personal data. */
export function iceConfig(config: Config, sessionRef: string) {
  if (!config.turnUrls.length || !config.TURN_SECRET) {
    return { iceServers: [] as RTCIceServerLike[], iceTransportPolicy: 'all' as const };
  }
  const username = `${Math.floor(Date.now() / 1000) + 4 * 3600}:${sessionRef.slice(0, 8)}`;
  const credential = createHmac('sha1', config.TURN_SECRET).update(username).digest('base64');
  return {
    iceServers: [{ urls: config.turnUrls, username, credential }],
    iceTransportPolicy: config.voiceRelayOnly ? ('relay' as const) : ('all' as const),
  };
}
interface RTCIceServerLike { urls: string[]; username: string; credential: string }
