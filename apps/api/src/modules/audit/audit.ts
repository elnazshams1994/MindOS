import type { Queryable } from '../../lib/db.ts';

export interface AuditEntry {
  tenantId?: string | null;
  actorUserId?: string | null;
  actorRole?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  patientId?: string | null;
  result: 'success' | 'denied' | 'failed';
  reason?: string | null;
  correlationId?: string | null;
  ip?: string | null;
  /** Metadata only. Never put clinical content, OTPs, tokens or free text from users here. */
  metadata?: Record<string, string | number | boolean | null>;
}

export async function audit(q: Queryable, e: AuditEntry): Promise<void> {
  await q.query(
    `insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id,
       patient_id, result, reason, correlation_id, ip, metadata)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      e.tenantId ?? null, e.actorUserId ?? null, e.actorRole ?? null, e.action, e.resourceType ?? null,
      e.resourceId ?? null, e.patientId ?? null, e.result, e.reason ?? null, e.correlationId ?? null,
      e.ip ?? null, JSON.stringify(e.metadata ?? {}),
    ],
  );
}

export interface SecurityEventEntry {
  severity: 'low' | 'medium' | 'high' | 'critical';
  eventType: string;
  userId?: string | null;
  tenantId?: string | null;
  sessionId?: string | null;
  ip?: string | null;
  correlationId?: string | null;
  details?: Record<string, string | number | boolean | null>;
}

export async function securityEvent(q: Queryable, e: SecurityEventEntry): Promise<void> {
  await q.query(
    `insert into security_events (severity, event_type, user_id, tenant_id, session_id, ip, correlation_id, details)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.severity, e.eventType, e.userId ?? null, e.tenantId ?? null, e.sessionId ?? null, e.ip ?? null,
     e.correlationId ?? null, JSON.stringify(e.details ?? {})],
  );
}
