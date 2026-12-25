import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { audit } from '../modules/audit/audit.ts';
import { Errors } from './errors.ts';
import type { AuthContext, Role } from './types.ts';

/**
 * Permission matrix (Phase 1). Deny by default: a permission not listed here does not exist.
 * Clinical (L3) permissions are added in Phase 3 and additionally require an active Care Relationship.
 */
export const PERMISSIONS = {
  'consent.self.read': ['patient', 'therapist', 'reception', 'clinic_manager'],
  'consent.self.write': ['patient', 'therapist', 'reception', 'clinic_manager'],
  'patient.profile.self': ['patient'],
  'clinic.members.read': ['clinic_manager'],
  'clinic.members.manage': ['clinic_manager'],
  'clinic.invitations.manage': ['clinic_manager'],
  'clinic.settings.read': ['therapist', 'reception', 'clinic_manager'],
  'clinic.settings.manage': ['clinic_manager'],
  // Clinic profile for patients and staff (L1): contact, about, services, FAQ, cancellation note.
  'clinic.info.read': ['patient', 'therapist', 'reception', 'clinic_manager'],
  'clinic.payments.configure': ['clinic_manager'],
  'therapists.directory': ['patient', 'therapist', 'reception', 'clinic_manager'],
  'therapist.profile.self': ['therapist'],
  'therapist.availability.self': ['therapist'],
  'therapists.manage': ['clinic_manager'],
  // Dashboard, reports, support-access decisions, data requests, retention: aggregates and decisions only (L1/L2).
  'clinic.admin': ['clinic_manager'],
  'therapy_request.self': ['patient'],
  'care.therapist': ['therapist'],
  'care.patient': ['patient'],
  'appointments.patient': ['patient'],
  'appointments.therapist': ['therapist'],
  'appointments.desk': ['reception', 'clinic_manager'],
  'patients.directory': ['reception', 'clinic_manager'],
  'patients.register': ['reception', 'clinic_manager'],
  'desk.cash': ['reception', 'clinic_manager'],
  'waitlist.patient': ['patient'],
  'waitlist.desk': ['reception', 'clinic_manager'],
  'payments.patient': ['patient'],
  'notifications.self': ['patient', 'therapist', 'reception', 'clinic_manager'],
  // Clinical (L3): additionally limited to the parties of an active care relationship (API + RLS).
  'clinical.therapist': ['therapist'],
  'clinical.patient': ['patient'],
  'clinical.party': ['patient', 'therapist'],
  'private_notes.self': ['patient'],
  // Pre-session forms (L3): the patient's own, and the therapist the patient chose (checked per relationship).
  'intake.self': ['patient'],
  'intake.therapist': ['therapist'],
  // Online voice sessions: parties of the appointment only (checked per session in voice/authorize.ts).
  'voice.join': ['patient', 'therapist'],
  'voice.record': ['therapist'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

/** Allowed while a patient has not yet given the required consents (onboarding). */
const ALLOWED_WHILE_PENDING_CONSENT = new Set<Permission>(['consent.self.read', 'consent.self.write']);
/** Allowed after the consents but before the registration profile is complete (own profile, own data, clinic contact). */
const ALLOWED_WHILE_PROFILE_PENDING = new Set<Permission>(['consent.self.read', 'consent.self.write', 'patient.profile.self', 'clinic.info.read']);

export function requireAuth(): preHandlerAsyncHookHandler {
  return async function (req: FastifyRequest) {
    if (!req.auth) throw Errors.unauthenticated();
  };
}

export function requirePermission(permission: Permission): preHandlerAsyncHookHandler {
  return async function (this: unknown, req: FastifyRequest, _reply: FastifyReply) {
    const auth = req.auth;
    if (!auth) throw Errors.unauthenticated();
    const denial = evaluate(auth, permission);
    if (denial) {
      await audit(req.server.deps.pool, {
        tenantId: auth.membership?.tenantId ?? null,
        actorUserId: auth.userId,
        actorRole: auth.membership?.role ?? null,
        action: permission,
        result: 'denied',
        reason: denial.code,
        correlationId: req.id,
        ip: req.ip,
        metadata: { route: req.routeOptions.url ?? null, method: req.method },
      });
      throw denial;
    }
  };
}

function evaluate(auth: AuthContext, permission: Permission) {
  const m = auth.membership;
  if (!m) return Errors.noActiveClinic();
  if (m.tenantStatus !== 'active' && m.tenantStatus !== 'trial') return Errors.forbidden();
  if (m.status === 'pending_consent') {
    if (!ALLOWED_WHILE_PENDING_CONSENT.has(permission)) return Errors.consentRequired();
  } else if (m.status !== 'active') {
    return Errors.forbidden();
  } else if (m.profilePending && !ALLOWED_WHILE_PROFILE_PENDING.has(permission)) {
    return Errors.profileRequired();
  }
  const allowed: readonly Role[] = PERMISSIONS[permission];
  if (!allowed.includes(m.role)) return Errors.forbidden();
  return null;
}

/** Context for RLS-bound queries; throws if no clinic is active. */
export function tenantCtx(req: FastifyRequest): { tenantId: string; userId: string; membershipId: string; role: Role } {
  const a = req.auth;
  if (!a) throw Errors.unauthenticated();
  if (!a.membership) throw Errors.noActiveClinic();
  return { tenantId: a.membership.tenantId, userId: a.userId, membershipId: a.membership.id, role: a.membership.role };
}
