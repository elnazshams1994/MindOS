import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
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

function Totals({ r }: { r: Register }) {
  const rows: [string, number][] = [['موجودی اول', r.openingFloatRials], ['دریافت نقد', r.cashRials], ['دریافت کارت‌خوان', r.cardRials]];
  if (r.cashRefundRials) rows.push(['بازپرداخت نقد', r.cashRefundRials]);
  return (
    <dl className="totals">
      {rows.map(([l, v]) => <div key={l}><dt>{l}</dt><dd>{toman(v)}</dd></div>)}
      <div className="sum"><dt>نقد مورد انتظار در صندوق</dt><dd>{toman(r.expectedCashRials)}</dd></div>
    </dl>
  );
}

function Entries({ r, onVoid }: { r: Register; onVoid?: (id: string, reason: string) => Promise<void> }) {
  const [voiding, setVoiding] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  if (!r.entries?.length) return <p className="muted">هنوز دریافتی ثبت نشده است.</p>;
  return (
    <>
      <table>
        <thead><tr><th>ساعت</th><th>مراجع</th><th>روش</th><th>مبلغ</th><th>شماره‌ی پیگیری</th><th /></tr></thead>
        <tbody>
          {r.entries.map((e) => (
            <tr key={e.kind + e.id}>
              <td>{fmtTime(e.at)}</td><td>{nameOf(e)}</td>
              <td>{e.kind === 'refund' ? 'بازپرداخت نقد' : methodLabel[e.method]}</td>
              <td className={e.voided ? 'voided' : ''}>{e.kind === 'refund' && '− '}{toman(e.amountRials)}</td>
              <td dir="ltr">{e.reference ?? '—'}</td>
              <td>{e.voided ? <span className="small muted">باطل شد: {e.voidReason}</span>
                : onVoid && e.voidable && <button className="link" onClick={() => { setVoiding(e.id); setReason(''); }}>ابطال</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {voiding && onVoid && (
        <form className="card soft" onSubmit={(ev) => { ev.preventDefault(); onVoid(voiding, reason).then(() => setVoiding(null)); }}>
          <label htmlFor="void-reason">دلیل ابطال (این ثبت با دلیلش در صندوق می‌ماند)</label>
          <input id="void-reason" value={reason} minLength={3} maxLength={200} required autoFocus onChange={(e) => setReason(e.target.value)} />
          <div className="row"><button className="primary">باطل شود</button><button type="button" className="link" onClick={() => setVoiding(null)}>انصراف</button></div>
        </form>
      )}
    </>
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
        <>
          <section className="card span2">
            <h3>{current.isToday ? 'صندوق امروز من' : `صندوق ${longDate(current.businessDate)}`}</h3>
            {!current.isToday && <p className="note">این صندوق از روز قبل باز مانده است. اول آن را ببندید تا بتوانید دریافت جدید ثبت کنید.</p>}
            <Totals r={current} />
            <Entries r={current} onVoid={voidEntry} />
          </section>
          <section className="card span2">
            <h3>بستن صندوق</h3>
            <CloseForm key={current.id} r={current} onClosed={() => { setMsg('صندوق بسته شد.'); load().catch(fail); }} />
          </section>
        </>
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
  const list = (rows ?? []).filter((r) => manager || r.closedAt); // one's own open register is shown above
  const sum = (f: (r: Register) => number) => list.reduce((n, r) => n + f(r), 0);
  const diff = (r: Register) => (r.countedCashRials ?? 0) - r.expectedCashRials + (r.countedCardRials ?? 0) - r.cardRials;
  const balanced = (r: Register) => r.countedCashRials === r.expectedCashRials && r.countedCardRials === r.cardRials;
  return (
    <section className="card span2">
      <div className="row between">
        <h3>{manager ? 'صندوق‌های کلینیک' : 'صندوق‌های قبلی من'}</h3>
        <div className="row">
          <span className="small muted">از</span><DatePicker label="از تاریخ" value={from} max={to} onChange={setFrom} />
          <span className="small muted">تا</span><DatePicker label="تا تاریخ" value={to} min={from} max={today()} onChange={setTo} />
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {rows && list.length === 0 && <p className="muted">در این بازه صندوقی باز نشده است.</p>}
      {list.length > 0 && (
        <table>
          <thead><tr><th>روز</th>{manager && <th>مسئول</th>}<th>نقد</th><th>کارت‌خوان</th><th>وضعیت</th><th /></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td>{longDate(r.businessDate)}</td>{manager && <td>{ownerLabel(r)}</td>}
                <td>{toman(r.cashRials)}</td><td>{toman(r.cardRials)}</td>
                <td>{!r.closedAt ? <span className="badge">باز</span> : balanced(r) ? 'بدون مغایرت'
                  : <b>{diff(r) === 0 ? 'مغایرت بین نقد و کارت' : `${toman(Math.abs(diff(r)))} ${diff(r) < 0 ? 'کسری' : 'اضافه'}`}</b>}</td>
                <td><button className="link" onClick={() => show(r.id)}>جزئیات</button></td>
              </tr>
            ))}
            <tr className="sum"><td>جمع</td>{manager && <td />}<td>{toman(sum((r) => r.cashRials))}</td><td>{toman(sum((r) => r.cardRials))}</td><td /><td /></tr>
          </tbody>
        </table>
      )}
      {picked && (
        <div className="card soft register-detail">
          <div className="row between"><h4>{longDate(picked.businessDate)} · {ownerLabel(picked)}</h4><button className="link" onClick={() => setPicked(null)}>بستن جزئیات</button></div>
          <Totals r={picked} />
          {picked.closedAt && <p className="small">نقد شمرده‌شده {toman(picked.countedCashRials!)} · کارت‌خوان {toman(picked.countedCardRials!)}{picked.note && <> · {picked.note}</>}</p>}
          <Entries r={picked} />
          {manager && !picked.closedAt && !picked.mine && (
            <><h4>بستن به‌جای {picked.ownerName}</h4><CloseForm key={picked.id} r={picked} onClosed={() => { setPicked(null); onChanged().catch((e) => setError(e.message)); }} /></>
          )}
        </div>
      )}
    </section>
  );
}
