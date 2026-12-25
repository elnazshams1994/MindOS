import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { DatePicker } from '../components/DatePicker';
import { ApiError, request, toPersianDigits } from '../lib/api';
import { fmtDateTime, fmtTime, type Appointment } from '../lib/format';
import { addDays, longDate, today } from '../lib/jalali';

// Reception desk: receipts in cash or by card terminal, and one register per person per day (L2 only).
export interface Entry {
  id: string; kind: 'receipt' | 'refund'; method: string; amountRials: number; reference: string | null; at: string; voided: boolean;
  voidReason: string | null; voidable: boolean; firstName: string | null; lastName: string | null; appointmentStart: string;
}
export interface Register {
  id: string; businessDate: string; isToday: boolean; openedAt: string; closedAt: string | null; openingFloatRials: number; ownerName: string; ownerPhoneEnd: string;
  mine: boolean; cashRials: number; cardRials: number; receipts: number; cashRefundRials: number; expectedCashRials: number;
  countedCashRials: number | null; countedCardRials: number | null; note: string | null; entries?: Entry[];
}
/** Unlike fmtToman, zero is a real amount here, not "free". */
export const toman = (rials: number) => `${new Intl.NumberFormat('fa-IR').format(Math.round(rials / 10))} تومان`;
/** Bare amount for the ledger, whose header already says "toman". */
const amount = (rials: number) => `${rials < 0 ? '−' : ''}${new Intl.NumberFormat('fa-IR').format(Math.abs(Math.round(rials / 10)))}`;
/** Card-terminal numbers in Persian digits; a gateway code with letters stays as issued, so it can be searched. */
export const refText = (ref: string) => /^\d+$/.test(ref) ? toPersianDigits(ref) : ref;
export const methodLabel: Record<string, string> = { cash: 'نقد', card_terminal: 'کارت‌خوان' };
export const ownerLabel = (r: Register) => `${r.ownerName} (${toPersianDigits(r.ownerPhoneEnd)})`;
const nameOf = (e: { firstName: string | null; lastName: string | null }) => [e.firstName, e.lastName].filter(Boolean).join(' ') || 'مراجع';

/** Amount in tomans; accepts Persian digits and shows thousands separators. Value is in rials, null while empty. */
export function MoneyInput({ id, value, onChange, required }: { id: string; value: number | null; onChange: (rials: number | null) => void; required?: boolean }) {
  return (
    <input id={id} inputMode="numeric" dir="ltr" autoComplete="off" required={required}
      value={value === null ? '' : new Intl.NumberFormat('fa-IR').format(value / 10)}
      onChange={(e) => {
        const digits = e.target.value.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g, '').slice(0, 10);
        onChange(digits ? Number(digits) * 10 : null);
      }} />
  );
}

/** Desk: what is still due for an appointment. */
export const remainingRials = (a: Appointment) =>
  a.status === 'cancelled' || a.paymentStatus === 'refunded' ? 0 : Math.max(0, a.feeRials - (a.paidRials ?? 0));

export function ReceivePayment({ appointment: a, name, onDone, onCancel }: { appointment: Appointment; name: string; onDone: () => void; onCancel: () => void }) {
  const due = remainingRials(a);
  const box = useRef<HTMLFormElement>(null);
  // The form opens above the list; bring it into view when a lower row was pressed.
  useEffect(() => { box.current?.scrollIntoView({ block: 'center' }); }, []);
  const [method, setMethod] = useState<'cash' | 'card_terminal'>('card_terminal');
  const [amount, setAmount] = useState<number | null>(due);
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      await request('POST', `/desk/appointments/${a.id}/payments`, { method, amountRials: amount, reference: reference.trim() || undefined }, { idempotent: true });
      onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <form ref={box} className="card soft pay-form" onSubmit={submit}>
      <h4>دریافت وجه از {name}</h4>
      <p className="small muted">{fmtDateTime(a.start)} · مانده {toman(due)}</p>
      <div className="segmented" role="group" aria-label="روش پرداخت">
        {(['card_terminal', 'cash'] as const).map((m) => <button type="button" key={m} className={method === m ? 'on' : ''} aria-pressed={method === m} onClick={() => setMethod(m)}>{methodLabel[m]}</button>)}
      </div>
      <div className="form-cols">
        <label htmlFor="pay-amount">مبلغ (تومان)<MoneyInput id="pay-amount" value={amount} onChange={setAmount} required /></label>
        {method === 'card_terminal' && <label htmlFor="pay-ref">شماره‌ی پیگیری (اختیاری)<input id="pay-ref" dir="ltr" maxLength={40} value={reference} onChange={(e) => setReference(e.target.value)} /></label>}
      </div>
      <div className="row"><button className="primary" disabled={busy || !amount}>{busy ? 'در حال ثبت…' : 'ثبت دریافت'}</button><button type="button" className="link" onClick={onCancel}>انصراف</button></div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/**
 * The register as one page of a cash book: opening balance, every entry in its own column, then the balance under a
 * double rule. The cash column adds up to the cash that must be in the drawer; voided entries stay, struck out.
 */
function CashBook({ r, onVoid }: { r: Register; onVoid?: (id: string, reason: string) => Promise<void> }) {
  const [voiding, setVoiding] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const entries = [...(r.entries ?? [])].reverse(); // the API sends the newest first; a cash book reads downwards
  return (
    <table className="cashbook">
      <thead><tr><th scope="col">ساعت</th><th scope="col">شرح</th><th scope="col">نقد <small>تومان</small></th><th scope="col">کارت‌خوان <small>تومان</small></th></tr></thead>
      <tbody>
        <tr className="opening"><td>{fmtTime(r.openedAt)}</td><td>موجودی اول</td><td>{amount(r.openingFloatRials)}</td><td /></tr>
        {entries.length === 0 && <tr><td /><td colSpan={3} className="muted">هنوز دریافتی ثبت نشده است.</td></tr>}
        {entries.map((e) => {
          const cash = e.kind === 'refund' || e.method === 'cash';
          const value = <td className={e.voided ? 'voided' : ''}>{amount(e.kind === 'refund' ? -e.amountRials : e.amountRials)}</td>;
          return (
            <Fragment key={e.kind + e.id}>
              <tr>
                <td>{fmtTime(e.at)}</td>
                <td>
                  <div className="entry">
                    <span>{e.kind === 'refund' && 'بازپرداخت به '}{nameOf(e)}
                      {e.reference && <small>پیگیری <bdi dir="ltr">{refText(e.reference)}</bdi></small>}
                      {e.voided && <small>باطل شد: {e.voidReason}</small>}</span>
                    {onVoid && e.voidable && !e.voided && voiding !== e.id && <button className="link" aria-label={`ابطال دریافت از ${nameOf(e)}`} onClick={() => { setVoiding(e.id); setReason(''); }}>ابطال</button>}
                  </div>
                </td>
                {cash ? <>{value}<td /></> : <><td />{value}</>}
              </tr>
              {voiding === e.id && onVoid && (
                <tr className="wide"><td colSpan={4}>
                  <form onSubmit={(ev) => { ev.preventDefault(); onVoid(e.id, reason).then(() => setVoiding(null)); }}>
                    <label htmlFor="void-reason">دلیل ابطال (این ثبت با دلیلش در صندوق می‌ماند)</label>
                    <input id="void-reason" value={reason} minLength={3} maxLength={200} required autoFocus onChange={(ev) => setReason(ev.target.value)} />
                    <div className="row"><button className="primary">باطل شود</button><button type="button" className="link" onClick={() => setVoiding(null)}>انصراف</button></div>
                  </form>
                </td></tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
      <tfoot><tr><th scope="row" colSpan={2}>جمع <small>نقد با موجودی اول</small></th><td>{amount(r.expectedCashRials)}</td><td>{amount(r.cardRials)}</td></tr></tfoot>
    </table>
  );
}

function CloseForm({ r, onClosed }: { r: Register; onClosed: () => void }) {
  const [cash, setCash] = useState<number | null>(null);
  const [card, setCard] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const diff = cash === null || card === null ? null : { cash: cash - r.expectedCashRials, card: card - r.cardRials };
  const off = !!diff && (diff.cash !== 0 || diff.card !== 0);
  const say = (v: number) => v === 0 ? 'بدون مغایرت' : `${toman(Math.abs(v))} ${v < 0 ? 'کسری' : 'اضافه'}`;
  async function submit(e: FormEvent) {
    e.preventDefault(); setError('');
    if (!confirm('صندوق بسته شود؟ صندوق بسته‌شده دیگر تغییر نمی‌کند.')) return;
    try { await request('POST', `/desk/registers/${r.id}/close`, { countedCashRials: cash, countedCardRials: card, note: note.trim() || undefined }); onClosed(); }
    catch (err) { setError((err as Error).message); }
  }
  return (
    <form onSubmit={submit}>
      <div className="form-cols">
        <label htmlFor="cl-cash">نقد شمرده‌شده (تومان)<MoneyInput id="cl-cash" value={cash} onChange={setCash} required /></label>
        <label htmlFor="cl-card">جمع رسید کارت‌خوان (تومان)<MoneyInput id="cl-card" value={card} onChange={setCard} required /></label>
      </div>
      {diff && <p className="small" role="status">نقد: <b>{say(diff.cash)}</b> · کارت‌خوان: <b>{say(diff.card)}</b></p>}
      <label htmlFor="cl-note">توضیح {off ? '(برای مغایرت لازم است)' : '(اختیاری)'}</label>
      <input id="cl-note" maxLength={300} required={off} value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="row"><button className="primary">بستن صندوق</button></div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

export function CashDesk({ manager }: { manager: boolean }) {
  const [current, setCurrent] = useState<Register | null | undefined>(undefined);
  const [float, setFloat] = useState<number | null>(0);
  const [version, setVersion] = useState(0);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => { setCurrent(await request<Register | null>('GET', '/desk/registers/current')); setVersion((v) => v + 1); }, []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const fail = (e: unknown) => setError((e as ApiError).message);

  async function open(e: FormEvent) {
    e.preventDefault(); setError(''); setMsg('');
    try { await request('POST', '/desk/registers', { openingFloatRials: float ?? 0 }); await load(); } catch (err) { fail(err); }
  }
  async function voidEntry(id: string, reason: string) {
    setError('');
    try { await request('POST', `/desk/payments/${id}/void`, { reason }); await load(); } catch (err) { fail(err); }
  }
  return (
    <>
      {error && <p className="error span2" role="alert">{error}</p>}
      {msg && <p className="ok span2" role="status">{msg}</p>}
      {current === null && (
        <section className="card span2">
          <h3>صندوق امروز من</h3>
          <p className="muted">برای ثبت دریافت نقد یا کارت‌خوان، اول صندوق امروز را باز کنید.</p>
          <form className="narrow-form" onSubmit={open}>
            <label htmlFor="float">پول نقد موجود در صندوق (تومان)</label>
            <MoneyInput id="float" value={float} onChange={setFloat} />
            <div className="row"><button className="primary">باز کردن صندوق</button></div>
          </form>
        </section>
      )}
      {current && (
        <div className="desk-day span2">
          <section>
            <div className="book-head"><h3>{current.isToday ? 'صندوق امروز من' : 'صندوق باز من'}</h3><span>{longDate(current.businessDate)}</span></div>
            {!current.isToday && <p className="note">این صندوق از روز قبل باز مانده است. اول آن را ببندید تا بتوانید دریافت جدید ثبت کنید.</p>}
            <CashBook r={current} onVoid={voidEntry} />
          </section>
          <section className="desk-close">
            <h3>بستن صندوق</h3>
            <CloseForm key={current.id} r={current} onClosed={() => { setMsg('صندوق بسته شد.'); load().catch(fail); }} />
          </section>
        </div>
      )}
      <RegisterHistory manager={manager} version={version} onChanged={load} />
    </>
  );
}

function RegisterHistory({ manager, version, onChanged }: { manager: boolean; version: number; onChanged: () => Promise<void> }) {
  const [from, setFrom] = useState(addDays(today(), manager ? 0 : -6));
  const [to, setTo] = useState(today());
  const [rows, setRows] = useState<Register[] | null>(null);
  const [picked, setPicked] = useState<Register | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    request<Register[]>('GET', `/desk/registers?from=${from}&to=${to}`).then(setRows)
      .catch((e: ApiError) => setError(e.code === 'UNPROCESSABLE' ? 'بازه حداکثر سه ماه است.' : e.message));
  }, [from, to, version]);
  const show = (id: string) => request<Register>('GET', `/desk/registers/${id}`).then(setPicked).catch((e) => setError(e.message));
  const toggle = (id: string) => (picked?.id === id ? setPicked(null) : show(id));
  const list = (rows ?? []).filter((r) => manager || r.closedAt); // one's own open register is shown above
  const sum = (f: (r: Register) => number) => list.reduce((n, r) => n + f(r), 0);
  const diff = (r: Register) => (r.countedCashRials ?? 0) - r.expectedCashRials + (r.countedCardRials ?? 0) - r.cardRials;
  const balanced = (r: Register) => r.countedCashRials === r.expectedCashRials && r.countedCardRials === r.cardRials;
  return (
    <section className="span2">
      <div className="book-head">
        <h3>{manager ? 'صندوق‌های کلینیک' : 'صندوق‌های قبلی من'}</h3>
        <div className="row">
          <span className="small muted">از</span><DatePicker label="از تاریخ" value={from} max={to} onChange={setFrom} />
          <span className="small muted">تا</span><DatePicker label="تا تاریخ" value={to} min={from} max={today()} onChange={setTo} />
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {rows && list.length === 0 && <p className="muted">در این بازه صندوقی باز نشده است.</p>}
      {list.length > 0 && (
        <table className="cashbook days">
          <thead><tr><th scope="col">روز</th><th scope="col">نقد <small>تومان</small></th><th scope="col">کارت‌خوان <small>تومان</small></th><th scope="col">شمارش</th></tr></thead>
          <tbody>
            {list.map((r) => (
              <Fragment key={r.id}>
                <tr>
                  <td><button className="day" aria-expanded={picked?.id === r.id} onClick={() => toggle(r.id)}><b>{longDate(r.businessDate)}</b>{manager && <small>{ownerLabel(r)}</small>}</button></td>
                  <td>{amount(r.cashRials)}</td><td>{amount(r.cardRials)}</td>
                  <td>{!r.closedAt ? <mark>هنوز باز است</mark> : balanced(r) ? 'بدون مغایرت'
                    : <strong>{diff(r) === 0 ? 'مغایرت بین نقد و کارت' : `${amount(Math.abs(diff(r)))} ${diff(r) < 0 ? 'کسری' : 'اضافه'}`}</strong>}</td>
                </tr>
                {picked?.id === r.id && (
                  <tr className="wide"><td colSpan={4}>
                    <CashBook r={picked} />
                    {picked.closedAt && <p className="small counted">شمرده‌شده: نقد {toman(picked.countedCashRials!)} · کارت‌خوان {toman(picked.countedCardRials!)}{picked.note && <> · {picked.note}</>}</p>}
                    {manager && !picked.closedAt && !picked.mine && (
                      <div className="desk-close"><h4>بستن به‌جای {picked.ownerName}</h4><CloseForm key={picked.id} r={picked} onClosed={() => { setPicked(null); onChanged().catch((e) => setError(e.message)); }} /></div>
                    )}
                  </td></tr>
                )}
              </Fragment>
            ))}
          </tbody>
          <tfoot><tr><th scope="row">جمع دریافت‌ها</th><td>{amount(sum((r) => r.cashRials))}</td><td>{amount(sum((r) => r.cardRials))}</td><td /></tr></tfoot>
        </table>
      )}
    </section>
  );
}
