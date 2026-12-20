import { withTx } from '../../lib/db.ts';
import { faDateTime } from '../../lib/time.ts';
import type { Deps } from '../../lib/types.ts';
import { lockAppointment, transition } from '../scheduling/core.ts';
import { GRACE_MINUTES } from '../voice/authorize.ts';
import { runAiTick } from '../ai/pipeline.ts';
import { runRetentionTick } from '../retention/engine.ts';
import { runPushTick } from '../push/deliver.ts';

/**
 * Background work (in-process for the MVP; moves to a queue with the AI/STT jobs in Phase 5):
 *  - expire unpaid appointment holds
 *  - send due SMS notifications, only with the patient's reminders consent, never with clinical content
 */
export async function runWorkerTick(deps: Deps): Promise<{ expired: number; sent: number; skipped: number }> {
  let expired = 0, sent = 0, skipped = 0;

  const due = await deps.pool.query<{ id: string; tenant_id: string }>(`select * from app.expire_unpaid_appointments()`);
  for (const d of due.rows) {
    await withTx(deps.pool, { tenantId: d.tenant_id }, async (c) => {
      const a = await lockAppointment(c, d.id);
      if (!a || a.status !== 'pending_confirmation' || a.payment_status !== 'pending') return;
      await c.query(`update appointments set payment_status = 'failed' where id = $1`, [a.id]);
      await transition(c, a, 'cancelled', { userId: null, role: 'system' }, { reason: 'payment_timeout' });
      expired++;
    });
  }

  // Security alert rules (Ch12.62). Counts and ids only; the platform panel shows them.
  const alerts = await deps.pool.query<{ n: number }>('select app.detect_security_alerts() as n');
  if (alerts.rows[0]!.n > 0) console.warn(JSON.stringify({ level: 'warn', msg: 'security alert rules matched', matches: alerts.rows[0]!.n }));

  // Voice sessions past their window end; unfinished recordings become 'incomplete'.
  await deps.pool.query(`select app.end_overdue_voice_sessions($1)`, [GRACE_MINUTES]);

  // Push first: a delivered push replaces some SMS; otherwise the SMS below is the fallback.
  await runPushTick(deps);

  const claimed = await deps.pool.query<{ id: string; tenant_id: string; user_id: string }>(`select * from app.claim_due_notifications(50)`);
  for (const n of claimed.rows) {
    // User context is required: consent records are only visible to RLS for their own user.
    const msg = await withTx(deps.pool, { tenantId: n.tenant_id, userId: n.user_id }, async (c) => {
      const r = await c.query<{ kind: string; user_id: string; phone: string; clinic: string; tz: string; status: string | null; start: Date | null; consent: string | null; version: string | null }>(
        `select n.kind, n.user_id, u.phone_e164 as phone, t.name as clinic, t.timezone as tz, a.status, lower(a.period) as start,
                (select decision from consent_records cr where cr.tenant_id = n.tenant_id and cr.user_id = n.user_id
                   and cr.consent_type = 'reminders_notifications' order by created_at desc, id limit 1) as consent,
                (select policy_version from consent_records cr where cr.tenant_id = n.tenant_id and cr.user_id = n.user_id
                   and cr.consent_type = 'reminders_notifications' order by created_at desc, id limit 1) as version
           from notifications n join users u on u.id = n.user_id join tenants t on t.id = n.tenant_id
           left join appointments a on a.id = n.appointment_id
          where n.id = $1 and n.status = 'pending'`,
        [n.id],
      );
      const row = r.rows[0];
      if (!row) return null;
      const stale = row.kind === 'appointment_reminder' && row.status !== 'confirmed';
      // A crisis alert to the therapist is a safety duty, not a reminder: it does not depend on the
      // reminders consent and contains no clinical content or patient name.
      const crisis = row.kind === 'crisis_alert';
      if ((!crisis && row.consent !== 'granted') || stale) {
        await c.query(`update notifications set status = 'skipped' where id = $1`, [n.id]);
        return null;
      }
      const when = row.start ? faDateTime(row.start, row.tz) : '';
      const text =
        row.kind === 'appointment_reminder' ? `MindOS\nیادآوری نوبت شما در ${row.clinic}:\n${when}`
        : row.kind === 'appointment_confirmed' ? `MindOS\nنوبت شما در ${row.clinic} تأیید شد:\n${when}`
        : crisis ? `MindOS\nیک پیام فوری از یکی از مراجعان شما در ${row.clinic} رسیده است. لطفاً هرچه زودتر برنامه را بررسی کنید.`
        : row.kind === 'voice_session_ready' ? `MindOS\nدرمانگر شما وارد جلسه‌ی آنلاین ${row.clinic} شده است. برای ورود، برنامه را باز کنید.`
        : row.kind === 'waitlist_slot_open' ? `MindOS\nدر ${row.clinic} یک نوبت خالی شد. برای رزرو وارد برنامه شوید.`
        : null;
      if (!text) {
        await c.query(`update notifications set status = 'skipped' where id = $1`, [n.id]);
        return null;
      }
      return { phone: row.phone, text };
    });
    if (!msg) { skipped++; continue; }
    try {
      await deps.sms.send(msg.phone, msg.text);
      await withTx(deps.pool, { tenantId: n.tenant_id }, (c) => c.query(`update notifications set status = 'sent', sent_at = now() where id = $1`, [n.id]));
      sent++;
    } catch {
      await withTx(deps.pool, { tenantId: n.tenant_id }, (c) =>
        c.query(`update notifications set status = case when attempts >= 5 then 'failed' else 'pending' end,
                        send_after = now() + interval '2 minutes' where id = $1`, [n.id]));
    }
  }
  return { expired, sent, skipped };
}

export function startWorker(deps: Deps, intervalMs = 15_000, log: (e: unknown) => void = console.error) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await runWorkerTick(deps); } catch (e) { log(e); } finally { running = false; }
  }, intervalMs);
  // STT/AI jobs can take minutes: a separate loop so reminders and SMS are never held up behind them.
  let aiRunning = false;
  const aiTimer = setInterval(async () => {
    if (aiRunning) return;
    aiRunning = true;
    try { await runAiTick(deps); } catch (e) { log(e); } finally { aiRunning = false; }
  }, intervalMs);
  // Retention: hourly, and once shortly after start.
  const retention = async () => { try { await runRetentionTick(deps); } catch (e) { log(e); } };
  const retentionStart = setTimeout(retention, 60_000);
  const retentionTimer = setInterval(retention, 60 * 60_000);
  return () => { clearInterval(timer); clearInterval(aiTimer); clearTimeout(retentionStart); clearInterval(retentionTimer); };
}
