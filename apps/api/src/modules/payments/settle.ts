import type pg from 'pg';
import { withTx } from '../../lib/db.ts';
import type { Deps } from '../../lib/types.ts';
import { audit, securityEvent } from '../audit/audit.ts';
import { lockAppointment, maybeConfirm } from '../scheduling/core.ts';

const merchantRef = (tenantId: string) => ({ tenantId, table: 'payment_configurations', column: 'merchant_enc', rowId: tenantId });

/** The clinic's merchant id, encrypted at rest with the tenant's key. */
export async function saveMerchantId(deps: Deps, c: pg.PoolClient, tenantId: string, merchantId: string): Promise<void> {
  await c.query(`update payment_configurations set merchant_enc = $2 where tenant_id = $1`,
    [tenantId, await deps.fieldCrypto.encrypt(c, merchantRef(tenantId), merchantId)]);
}
export async function loadMerchantId(deps: Deps, c: pg.PoolClient, tenantId: string): Promise<string | null> {
  const r = await c.query<{ merchant_enc: Buffer | null }>(`select merchant_enc from payment_configurations where tenant_id = $1`, [tenantId]);
  return deps.fieldCrypto.decrypt(c, merchantRef(tenantId), r.rows[0]?.merchant_enc ?? null);
}

export type Outcome = 'ok' | 'failed' | 'pending';

/**
 * Decides one payment by server-to-server verification against the stored amount. Idempotent: used by the gateway
 * callback and by the job that picks up lost callbacks. An earlier "failed" is not final, because the payer can still
 * finish at the gateway. "pending" = the gateway did not answer; the job tries again.
 */
export async function settlePayment(deps: Deps, p: { id: string; tenantId: string }, meta: { correlationId?: string; ip?: string } = {}): Promise<Outcome> {
  const ctx = { tenantId: p.tenantId };
  const before = await withTx(deps.pool, ctx, async (c) => {
    const r = await c.query<{ status: string; amount_rials: string; authority: string; provider: string }>(
      `select status, amount_rials, authority, provider from payments where id = $1`, [p.id]);
    return { pay: r.rows[0]!, merchantId: await loadMerchantId(deps, c, p.tenantId) };
  });
  if (['paid', 'refunded'].includes(before.pay.status)) return 'ok';
  if (before.pay.provider !== deps.gateway.name) return 'failed';

  // Outside any transaction: no row lock is held while the gateway answers.
  let v: { ok: boolean; providerRef?: string };
  try {
    v = await deps.gateway.verify({ authority: before.pay.authority, amountRials: Number(before.pay.amount_rials), merchantId: before.merchantId });
  } catch { return 'pending'; }

  return withTx(deps.pool, ctx, async (c): Promise<Outcome> => {
    // Lock order: appointment, then payment (as in rescheduling). An unpaid payment never moves to another appointment.
    const ap = await c.query<{ appointment_id: string }>(`select appointment_id from payments where id = $1`, [p.id]);
    const appointmentId = ap.rows[0]!.appointment_id;
    const a = await lockAppointment(c, appointmentId);
    const status = (await c.query<{ status: string }>(`select status from payments where id = $1 for update`, [p.id])).rows[0]!.status;
    if (['paid', 'refunded'].includes(status)) return 'ok';
    const log = (result: 'success' | 'failed') => audit(c, { tenantId: p.tenantId, action: 'payment.verify', resourceType: 'appointment',
      resourceId: appointmentId, result, correlationId: meta.correlationId, ip: meta.ip });
    if (!v.ok) {
      if (status === 'initiated') {
        await c.query(`update payments set status = 'failed', verified_at = now() where id = $1`, [p.id]);
        await log('failed');
      }
      return 'failed';
    }
    const other = await c.query(`select 1 from payments where appointment_id = $1 and status = 'paid' and not duplicate`, [appointmentId]);
    const duplicate = !!other.rowCount;
    await c.query(`update payments set status = 'paid', provider_ref = $2, verified_at = now(), duplicate = $3 where id = $1`,
      [p.id, v.providerRef ?? null, duplicate]);
    if (!duplicate && a && a.payment_status === 'pending' && a.status === 'pending_confirmation') {
      await c.query(`update appointments set payment_status = 'paid', payment_due_at = null where id = $1`, [a.id]);
      a.payment_status = 'paid';
      await maybeConfirm(c, a, { userId: null, role: 'system' });
    } else {
      // Paid twice, or after the hold expired: the clinic decides on the refund (manager panel).
      await securityEvent(c, { severity: 'low', eventType: 'payment_for_inactive_appointment', tenantId: p.tenantId, correlationId: meta.correlationId });
    }
    await log('success');
    return 'ok';
  });
}

/** Picks up payments whose callback never arrived or could not be verified at the time. */
export async function runSettlementTick(deps: Deps): Promise<{ checked: number; paid: number }> {
  const due = await deps.pool.query<{ id: string; tenant_id: string }>(`select * from app.claim_unsettled_payments($1, 10)`, [deps.gateway.name]);
  let paid = 0;
  for (const d of due.rows) if ((await settlePayment(deps, { id: d.id, tenantId: d.tenant_id })) === 'ok') paid++;
  return { checked: due.rows.length, paid };
}
