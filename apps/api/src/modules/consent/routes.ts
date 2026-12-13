import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { idempotent } from '../../lib/idempotency.ts';
import { audit } from '../audit/audit.ts';

export const CONSENT_TYPES = [
  'privacy_policy', 'terms_of_service', 'reminders_notifications', 'long_term_retention',
  'therapist_sharing', 'voice_session', 'recording', 'speech_to_text', 'ai_processing', 'model_training',
] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

/** Required before a patient membership becomes active. Their revocation goes through account closure, not this API. */
export const REQUIRED_CONSENTS: readonly ConsentType[] = ['privacy_policy', 'terms_of_service'];

/** Versions of the texts the user agrees to. Texts are pending legal review (open decision #5). */
export const CURRENT_POLICY_VERSIONS: Record<ConsentType, string> = {
  privacy_policy: '2026-12-draft-1',
  terms_of_service: '2026-12-draft-1',
  reminders_notifications: '2026-12-draft-1',
  long_term_retention: '2026-12-draft-1',
  therapist_sharing: '2026-12-draft-1',
  voice_session: '2026-12-draft-1',
  recording: '2026-12-draft-1',
  speech_to_text: '2026-12-draft-1',
  ai_processing: '2026-12-draft-1',
  model_training: '2026-12-draft-1',
};

const DecisionBody = z.object({
  consentType: z.enum(CONSENT_TYPES),
  decision: z.enum(['granted', 'revoked']),
  policyVersion: z.string().min(1).max(40),
});

async function currentState(c: import('pg').PoolClient, tenantId: string, userId: string) {
  const r = await c.query<{ consent_type: ConsentType; decision: string; policy_version: string; created_at: Date }>(
    `select distinct on (consent_type) consent_type, decision, policy_version, created_at
       from consent_records where tenant_id = $1 and user_id = $2
      order by consent_type, created_at desc, id`,
    [tenantId, userId],
  );
  const latest = new Map(r.rows.map((x) => [x.consent_type, x]));
  return CONSENT_TYPES.map((type) => {
    const l = latest.get(type);
    // Absence of a decision = NOT granted. Recording, STT, AI and model training are OFF by default.
    const granted = l?.decision === 'granted' && l.policy_version === CURRENT_POLICY_VERSIONS[type];
    return {
      consentType: type,
      granted,
      required: REQUIRED_CONSENTS.includes(type),
      currentPolicyVersion: CURRENT_POLICY_VERSIONS[type],
      decidedPolicyVersion: l?.policy_version ?? null,
      decidedAt: l?.created_at ?? null,
    };
  });
}

export async function consentRoutes(app: FastifyInstance) {
  const deps = app.deps;

  app.get('/consents/me', { preHandler: requirePermission('consent.self.read') }, async (req) => {
    const ctx = tenantCtx(req);
    const state = await withTx(deps.pool, ctx, (c) => currentState(c, ctx.tenantId, ctx.userId));
    return ok(state);
  });

  app.post('/consents', { preHandler: requirePermission('consent.self.write') }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const body = parse(DecisionBody, req.body);
    if (body.decision === 'granted' && body.policyVersion !== CURRENT_POLICY_VERSIONS[body.consentType]) {
      throw Errors.unprocessable('Consent must be given to the current policy version');
    }
    if (body.decision === 'revoked' && REQUIRED_CONSENTS.includes(body.consentType)) {
      throw Errors.unprocessable('Required consents are withdrawn through the account closure process');
    }

    return idempotent(req, reply, 'POST /consents', async () => {
      const result = await withTx(deps.pool, ctx, async (c) => {
        await c.query(
          `insert into consent_records (tenant_id, user_id, membership_id, consent_type, decision, policy_version, ip)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [ctx.tenantId, ctx.userId, ctx.membershipId, body.consentType, body.decision, body.policyVersion, req.ip],
        );
        const state = await currentState(c, ctx.tenantId, ctx.userId);
        let membershipStatus = req.auth!.membership!.status as string;
        const allRequired = state.filter((s) => s.required).every((s) => s.granted);
        if (membershipStatus === 'pending_consent' && allRequired) {
          await c.query(`update clinic_memberships set status = 'active', updated_by = $2 where id = $1 and status = 'pending_consent'`,
            [ctx.membershipId, ctx.userId]);
          membershipStatus = 'active';
        }
        await audit(c, {
          tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `consent.${body.decision}`,
          resourceType: 'consent_record', result: 'success', correlationId: req.id, ip: req.ip,
          metadata: { consentType: body.consentType, policyVersion: body.policyVersion },
        });
        return { consents: state, membershipStatus };
      });
      return { status: 201, body: ok(result) };
    });
  });
}
