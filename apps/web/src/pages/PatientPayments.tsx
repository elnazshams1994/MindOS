import { useEffect, useState } from 'react';
import { navigate } from '../lib/router';
import { request } from '../lib/api';
import { dayKey, fmtDateTime, fmtDay, modeLabel } from '../lib/format';
import { fullDate } from '../lib/jalali';
import { methodLabel, refText, toman } from './CashDesk';

export interface Bill {
  appointmentId: string; start: string; end: string; status: string; mode: string; feeRials: number; dueRials: number;
  payableOnline: boolean; therapistName: string | null;
  payments: { id: string; amountRials: number; method: string; reference: string | null; paidAt: string; refunded: boolean; duplicate: boolean; decision: 'refunded' | 'kept' | null }[];
}
export const loadBills = () => request<Bill[]>('GET', '/payments/mine');

const num = (n: number) => new Intl.NumberFormat('fa-IR').format(n);
const amount = (rials: number) => num(Math.round(rials / 10));
export const totalDue = (bills: Bill[]) => bills.reduce((n, b) => n + b.dueRials, 0);

/** Starts an online payment and leaves for the gateway. */
export async function payOnline(appointmentId: string) {
  const r = await request<{ redirectUrl: string }>('POST', `/appointments/${appointmentId}/payments`, undefined, { idempotent: true });
  location.assign(r.redirectUrl);
}

/** What became of money paid for a session that did not take place, or paid twice. */
function outcome(b: Bill, p: Bill['payments'][number]) {
  if (p.refunded) return 'به شما برگردانده شد';
  if (p.decision === 'kept') return 'طبق شرایط لغو، بازگشت ندارد';
  if (p.duplicate) return 'پرداخت تکراری؛ کلینیک بازگشت آن را بررسی می‌کند';
  return b.status === 'cancelled' ? 'جلسه لغو شده؛ کلینیک بازگشت وجه را بررسی می‌کند' : null;
}

/** The patient's own account with the clinic: sessions still to be paid, and a receipt line for every payment. */
export function PatientPayments() {
  const [bills, setBills] = useState<Bill[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { loadBills().then(setBills).catch((e) => setError(e.message)); }, []);
  const pay = (b: Bill) => {
    setBusy(true); setError('');
    payOnline(b.appointmentId).catch((e) => { setError((e as Error).message); setBusy(false); });
  };
  const unpaid = (bills ?? []).filter((b) => b.dueRials > 0).sort((a, b) => a.start.localeCompare(b.start));
  const isPast = (b: Bill) => new Date(b.end) < new Date();
  const past = unpaid.filter(isPast), ahead = unpaid.filter((b) => !isPast(b));
  const paid = (bills ?? []).flatMap((b) => b.payments.map((p) => ({ b, p }))).sort((x, y) => y.p.paidAt.localeCompare(x.p.paidAt));
  const kept = paid.filter(({ p }) => !p.refunded).reduce((n, { p }) => n + p.amountRials, 0);
  return (
    <section>
      <h2>پرداخت‌ها</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {bills && (
        <>
          {unpaid.length === 0 ? <p className="bill-sum">جلسه‌ی پرداخت‌نشده‌ای ندارید.</p> : (
            <>
              <p className="bill-sum"><b>{toman(totalDue(unpaid))}</b> برای {num(unpaid.length)} جلسه پرداخت نشده است.</p>
              {([['جلسه‌های گذشته', 'پرداخت این جلسه‌ها در کلینیک کامل ثبت نشده است.', past], ['جلسه‌های پیش رو', ahead.every((b) => b.payableOnline) ? '' : ahead.some((b) => b.payableOnline) ? 'جلسه‌هایی که دکمه‌ی پرداخت ندارند، روز جلسه در پذیرش پرداخت می‌شوند.' : 'روز جلسه، در پذیرش کلینیک پرداخت می‌شوند.', ahead]] as const).map(([title, note, list]) => list.length > 0 && (
                <div key={title} className="bill-group">
                  <h3>{title}</h3>{note && <p className="small muted">{note}</p>}
                  <ul className="bill-list">
                    {list.map((b) => (
                      <li key={b.appointmentId}>
                        <div><b>{fmtDateTime(b.start)}</b><span>{b.therapistName} · {modeLabel[b.mode]}</span></div>
                        <strong>{toman(b.dueRials)}</strong>
                        {b.dueRials < b.feeRials && <p>{toman(b.feeRials - b.dueRials)} از {toman(b.feeRials)} پرداخت شده است.</p>}
                        {b.payableOnline && <><p>نوبت با پرداخت قطعی می‌شود.</p><button className="primary" disabled={busy} onClick={() => pay(b)}>پرداخت آنلاین</button></>}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {past.length > 0 && <p className="small muted">اگر جلسه‌ای را پرداخت کرده‌اید و هنوز اینجاست، <button className="link inline" onClick={() => navigate('/contact')}>به کلینیک خبر دهید</button>.</p>}
            </>
          )}
          <h3 className="mt">پرداخت‌شده</h3>
          {paid.length === 0 ? <p className="muted">هنوز پرداختی ثبت نشده است.</p> : (
            <table className="cashbook days bills">
              <thead><tr><th scope="col">جلسه</th><th scope="col">مبلغ <small>تومان</small></th><th scope="col">تاریخ پرداخت</th></tr></thead>
              <tbody>
                {paid.map(({ b, p }) => {
                  const note = outcome(b, p);
                  return (
                    <tr key={p.id}>
                      <td><b>{fmtDay(b.start)}</b><small>{b.therapistName} · {methodLabel[p.method] ?? 'پرداخت آنلاین'}{p.reference && <> · پیگیری <bdi dir="ltr">{refText(p.reference)}</bdi></>}</small>{note && <small className="bill-note">{note}</small>}</td>
                      <td className={p.refunded ? 'voided' : ''}>{amount(p.amountRials)}</td>
                      <td>{fullDate(dayKey(p.paidAt))}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot><tr><th scope="row">جمع پرداخت‌ها</th><td>{amount(kept)}</td><td /></tr></tfoot>
            </table>
          )}
        </>
      )}
    </section>
  );
}
