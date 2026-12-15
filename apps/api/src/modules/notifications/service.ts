import type pg from 'pg';

type Kind = 'appointment_confirmed' | 'appointment_cancelled' | 'appointment_reminder' | 'care_request' | 'waitlist_slot_open' | 'payment_required'
  | 'crisis_alert' | 'new_message' | 'homework_assigned' | 'memory_shared' | 'voice_session_ready'
  | 'support_access_request' | 'data_request';

/** Queues a notification. Payload is ids only — texts are rendered at send time and never contain clinical content. */
export async function notify(
  c: pg.PoolClient,
  n: { tenantId: string; userId: string; kind: Kind; appointmentId?: string | null; channel: 'in_app' | 'sms'; sendAfter?: Date },
) {
  await c.query(
    `insert into notifications (tenant_id, user_id, kind, appointment_id, channel, send_after)
     values ($1, $2, $3, $4, $5, coalesce($6, now()))`,
    [n.tenantId, n.userId, n.kind, n.appointmentId ?? null, n.channel, n.sendAfter ?? null],
  );
}

export async function userIdOfMembership(c: pg.PoolClient, membershipId: string): Promise<string> {
  const r = await c.query<{ user_id: string }>(`select user_id from clinic_memberships where id = $1`, [membershipId]);
  return r.rows[0]!.user_id;
}
