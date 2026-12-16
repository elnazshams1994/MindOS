import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { Errors } from '../../lib/errors.ts';
import type { FieldCrypto } from '../../lib/field-crypto.ts';
import type { Role } from '../../lib/types.ts';
import { audit, securityEvent } from '../audit/audit.ts';

export interface Ctx { tenantId: string; userId: string; membershipId: string; role: Role }

export interface CaseRow {
  id: string;
  care_relationship_id: string;
  patient_membership_id: string;
  therapist_membership_id: string;
  care_status: string;
}

/**
 * Loads a therapy case for the requesting party. Not a party → audited denial and 404 (never reveals
 * that the case exists). `write` additionally requires an active care relationship.
 * The database enforces the same rule again through RLS (app.case_party).
 */
export async function loadCase(
  c: pg.PoolClient, req: FastifyRequest, ctx: Ctx, caseId: string, opts: { write?: boolean } = {},
): Promise<CaseRow> {
  const col = ctx.role === 'therapist' ? 'therapist_membership_id' : 'patient_membership_id';
  const r = await c.query<CaseRow>(
    `select tc.id, tc.care_relationship_id, tc.patient_membership_id, tc.therapist_membership_id, cr.status as care_status
       from therapy_cases tc join care_relationships cr on cr.id = tc.care_relationship_id
      where tc.id = $1 and tc.${col} = $2 and cr.status in ('active','paused','ended')`,
    [caseId, ctx.membershipId],
  );
  const row = r.rows[0];
  if (!row) {
    // A case id that exists in another clinic is a cross-tenant probe, not a stale link: raise a security event.
    const other = (await c.query<{ t: string | null }>('select app.case_tenant($1) as t', [caseId]).catch(() => ({ rows: [{ t: null }] }))).rows[0]?.t;
    if (other && other !== ctx.tenantId) {
      await securityEvent(req.server.deps.pool, { severity: 'high', eventType: 'cross_tenant_attempt', userId: ctx.userId, tenantId: ctx.tenantId,
        ip: req.ip, correlationId: req.id, details: { resource: 'therapy_case' } });
    }
    // Separate connection: the denial must survive the rollback of this transaction.
    await audit(req.server.deps.pool, {
      tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinical.case.access',
      resourceType: 'therapy_case', resourceId: caseId, result: 'denied', reason: 'NOT_A_PARTY', correlationId: req.id, ip: req.ip,
    });
    throw Errors.notFound();
  }
  if (opts.write && row.care_status !== 'active') throw Errors.conflict('The care relationship is not active');
  return row;
}

export function auditClinical(
  c: pg.PoolClient, req: FastifyRequest, ctx: Ctx, action: string, cs: CaseRow, resourceType: string, resourceId: string | null,
) {
  return audit(c, {
    tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action, resourceType, resourceId,
    patientId: cs.patient_membership_id, result: 'success', correlationId: req.id, ip: req.ip,
  });
}

/** Encryption helpers bound to a tenant; the AAD ties each value to table.column and row. */
export function sealer(fc: FieldCrypto, c: pg.PoolClient, tenantId: string) {
  return {
    enc: (table: string, column: string, rowId: string, v: string) => fc.encrypt(c, { tenantId, table, column, rowId }, v),
    encN: (table: string, column: string, rowId: string, v: string | null | undefined) =>
      fc.encryptNullable(c, { tenantId, table, column, rowId }, v),
    dec: (table: string, column: string, rowId: string, b: Buffer | null) => fc.decrypt(c, { tenantId, table, column, rowId }, b),
    async decJson<T>(table: string, column: string, rowId: string, b: Buffer | null): Promise<T | null> {
      const s = await fc.decrypt(c, { tenantId, table, column, rowId }, b);
      return s == null ? null : (JSON.parse(s) as T);
    },
  };
}
