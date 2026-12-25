import { DataTable } from '../components/DataTable';
import { useCallback, useEffect, useState } from 'react';
import { request } from '../lib/api';
import { fmtDateTime, fmtToman } from '../lib/format';
import { today } from '../lib/jalali';
import { methodLabel, ownerLabel, type Register } from './CashDesk';

interface Row { id: string; amountRials: number; method: string; providerRef: string | null; paidAt: string | null; duplicate: boolean; appointmentStart: string; cancelReason: string | null;
  lateCancellation: boolean; firstName: string | null; lastName: string | null; decision: 'refunded' | 'kept' | null; refundRef: string | null; decidedAt: string | null }

const why = (r: Row) => r.duplicate ? 'پرداخت تکراری' : r.cancelReason === 'payment_timeout' ? 'پرداخت پس از پایان مهلت'
  : r.lateCancellation ? 'لغو دیرهنگام توسط مراجع' : r.cancelReason === 'patient_request' ? 'لغو توسط مراجع' : 'لغو توسط کلینیک';

/** Money held for appointments that will not take place. MindOS only records the decision; the clinic returns the money itself. */
export function Refunds() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [refs, setRefs] = useState<Record<string, string>>({});
  const [registers, setRegisters] = useState<Register[]>([]);
  const [from, setFrom] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setRows(await request<Row[]>('GET', '/clinic/refunds'));
    setRegisters((await request<Register[]>('GET', `/desk/registers?from=${today()}&to=${today()}`)).filter((r) => !r.closedAt));
  }, []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const decide = async (r: Row, decision: 'refunded' | 'kept') => {
    if (!confirm(decision === 'refunded' ? `ثبت شود که ${fmtToman(r.amountRials)} به مراجع برگشته است؟ این ثبت قابل تغییر نیست.` : 'ثبت شود که این مبلغ بازگردانده نمی‌شود؟ این ثبت قابل تغییر نیست.')) return;
    setError(''); setMsg('');
    try { await request('POST', `/clinic/refunds/${r.id}`, { decision, reference: refs[r.id]?.trim() || undefined, fromRegisterId: (decision === 'refunded' && from[r.id]) || undefined }); await load(); setMsg('ثبت شد.'); }
    catch (e) { setError((e as Error).message); }
  };
  const open = rows?.filter((r) => !r.decision) ?? [], done = rows?.filter((r) => r.decision) ?? [];
  const cells = (r: Row) => <>
    <td>{[r.firstName, r.lastName].filter(Boolean).join(' ') || 'مراجع'}</td><td>{fmtToman(r.amountRials)}</td>
    <td>{why(r)}</td><td className="small">{fmtDateTime(r.appointmentStart)}</td><td dir="ltr" className="small">{r.providerRef ?? '—'}</td>
  </>;
  const head = <><th>مراجع</th><th>مبلغ</th><th>دلیل</th><th>زمان نوبت</th><th>شماره‌ی تراکنش</th></>;
  return (
    <>
      <section className="card span2">
        <h3>در انتظار تصمیم</h3>
        <p className="small muted">MindOS پولی جابه‌جا نمی‌کند. ابتدا مبلغ را از پنل درگاه یا در کلینیک برگردانید، سپس اینجا ثبت کنید.</p>
        {rows && open.length === 0 && <p className="ok small">موردی برای بازپرداخت نیست.</p>}
        {open.length > 0 && (
          <ul className="refund-list">{open.map((r) => (
            <li key={r.id}>
              <div className="row between"><b>{[r.firstName, r.lastName].filter(Boolean).join(' ') || 'مراجع'}</b><b>{fmtToman(r.amountRials)}</b></div>
              <p className="small muted">{why(r)} · {methodLabel[r.method] ?? 'آنلاین'} · نوبت {fmtDateTime(r.appointmentStart)} · تراکنش <span dir="ltr">{r.providerRef ?? '—'}</span></p>
              <div className="refund-actions">
                <label className="small">شماره‌ی پیگیری بازپرداخت (اختیاری)
                  <input dir="ltr" maxLength={80} value={refs[r.id] ?? ''} onChange={(e) => setRefs({ ...refs, [r.id]: e.target.value })} /></label>
                {registers.length > 0 && <label className="small">محل بازپرداخت
                  <select value={from[r.id] ?? ''} onChange={(e) => setFrom({ ...from, [r.id]: e.target.value })}>
                    <option value="">خارج از صندوق (کارت یا درگاه)</option>
                    {registers.map((g) => <option key={g.id} value={g.id}>نقد از صندوق {ownerLabel(g)}</option>)}
                  </select></label>}
                <button className="primary" onClick={() => decide(r, 'refunded')}>برگردانده شد</button><button className="secondary" onClick={() => decide(r, 'kept')}>بازگشت ندارد</button>
              </div>
            </li>
          ))}</ul>
        )}
        {msg && <p className="ok">{msg}</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
      {done.length > 0 && (
        <section className="card span2">
          <h3>ثبت‌شده‌ها</h3>
          <DataTable>
            <thead><tr>{head}<th>نتیجه</th></tr></thead>
            <tbody>{done.map((r) => (
              <tr key={r.id}>{cells(r)}
                <td>{r.decision === 'refunded' ? 'برگردانده شد' : 'بازگشت ندارد'}{r.refundRef && <> · <span dir="ltr">{r.refundRef}</span></>}<br /><span className="small muted">{fmtDateTime(r.decidedAt!)}</span></td>
              </tr>
            ))}</tbody>
          </DataTable>
        </section>
      )}
    </>
  );
}
