import { withTx } from '../../lib/db.ts';
import type { Deps } from '../../lib/types.ts';
import type { PushOutcome } from './webpush.ts';

/** Neutral texts only: no clinic name, no time, no person, nothing clinical (lock screens are visible to others). */
const TEXT: Record<string, string> = {
  appointment_confirmed: 'یک به‌روزرسانی نوبت دارید.',
  appointment_cancelled: 'یک به‌روزرسانی نوبت دارید.',
  appointment_reminder: 'یادآوری: نوبتی پیش رو دارید.',
  payment_required: 'یک به‌روزرسانی نوبت دارید.',
  waitlist_slot_open: 'یک نوبت خالی شد.',
  voice_session_ready: 'جلسه‌ی آنلاین شما آماده است.',
  new_message: 'یک پیام تازه دارید.',
  crisis_alert: 'یک پیام فوری دارید. لطفاً برنامه را باز کنید.',
};
const DEFAULT_TEXT = 'یک به‌روزرسانی در برنامه دارید.';
/** These would otherwise go by SMS: a delivered push replaces the SMS, a failed one leaves it to be sent. */
const SMS_REPLACEABLE = new Set(['appointment_reminder', 'appointment_confirmed', 'voice_session_ready', 'waitlist_slot_open']);

interface Claimed { notification_id: string; tenant_id: string; user_id: string; kind: string; channel: string; attempts: number;
  subscriptions: { id: string; endpoint: string; p256dh: string; auth: string }[] }

/**
 * One push pass (runs before the SMS pass in each worker tick).
 *  - in_app notifications: pushed to the user's live devices; retried up to 3 times.
 *  - SMS notifications of replaceable kinds: if a push is delivered, the SMS is not sent; otherwise the SMS goes out (fallback).
 *  - crisis alerts: pushed with high urgency AND always sent by SMS too (a safety duty never depends on one channel).
 * A patient who revoked the reminders consent gets no push, as with SMS.
 */
export async function runPushTick(deps: Deps, limit = 100): Promise<{ sent: number; fallback: number }> {
  // Push off: nothing to do. SMS never waits for users without a live subscription (claim_due_notifications).
  if (!deps.push) return { sent: 0, fallback: 0 };
  await deps.pool.query('select app.close_push_for_ended_sessions()');
  const claimed = await deps.pool.query<Claimed>(`select * from app.claim_due_pushes($1)`, [limit]);
  let sent = 0, fallback = 0;
  for (const n of claimed.rows) {
    const revoked = await withTx(deps.pool, { tenantId: n.tenant_id, userId: n.user_id }, async (c) => {
      const r = await c.query<{ decision: string }>(
        `select decision from consent_records where tenant_id = $1 and user_id = $2 and consent_type = 'reminders_notifications'
          order by created_at desc, id limit 1`, [n.tenant_id, n.user_id]);
      return r.rows[0]?.decision === 'revoked';
    });
    const subs = revoked && n.kind !== 'crisis_alert' ? [] : n.subscriptions;
    const outcomes: { id: string; o: PushOutcome }[] = [];
    for (const s of subs) {
      outcomes.push({ id: s.id, o: await deps.push.sender.send(s,
        { title: 'MindOS', body: TEXT[n.kind] ?? DEFAULT_TEXT, url: '/', tag: n.kind },
        { urgency: n.kind === 'crisis_alert' ? 'high' : 'normal', ttlSec: n.kind === 'crisis_alert' ? 3600 : 24 * 3600 }) });
    }
    const ok = outcomes.some((x) => x.o === 'sent');
    const canRetry = n.channel === 'in_app' && n.attempts < 3 && outcomes.some((x) => x.o === 'retry');
    // SMS rows are never held back for a retry: the SMS fallback goes out in the same tick.
    const status = ok ? 'sent' : canRetry ? 'pending' : 'failed';
    await deps.pool.query(`select app.push_result($1, $2, $3, $4, $5)`, [n.notification_id,
      status,
      outcomes.filter((x) => x.o === 'sent').map((x) => x.id), outcomes.filter((x) => x.o === 'gone').map((x) => x.id),
      outcomes.filter((x) => x.o === 'retry').map((x) => x.id)]);
    if (ok) sent++;
    if (n.channel === 'sms') {
      if (ok && SMS_REPLACEABLE.has(n.kind)) {
        await withTx(deps.pool, { tenantId: n.tenant_id }, (c) =>
          c.query(`update notifications set status = 'sent', sent_at = now() where id = $1 and status = 'pending'`, [n.notification_id]));
      } else fallback++;
    }
  }
  return { sent, fallback };
}

