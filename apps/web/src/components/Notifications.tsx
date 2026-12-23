import { useCallback, useEffect, useRef, useState } from 'react';
import { request, toPersianDigits as fa } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { Icon } from './Icon';

interface Item { id: string; kind: string; createdAt: string; readAt: string | null; appointmentStart: string | null }

/** Neutral texts, as in push: the kind of event only, never a name or clinical content. */
const TEXT: Record<string, string> = {
  appointment_confirmed: 'نوبت شما تأیید شد', appointment_cancelled: 'یک نوبت لغو شد', appointment_reminder: 'یادآوری نوبت',
  care_request: 'درخواست درمان تازه رسید', waitlist_slot_open: 'یک نوبت خالی شد', payment_required: 'یک نوبت منتظر پرداخت است',
  crisis_alert: 'پیام فوری از یک مراجع', new_message: 'پیام تازه دارید', homework_assigned: 'تکلیف تازه دارید',
  memory_shared: 'مطلب تازه‌ای در حافظه‌ی درمان هست', voice_session_ready: 'جلسه‌ی آنلاین آماده است',
  support_access_request: 'درخواست دسترسی پشتیبانی', data_request: 'درخواست مراجع درباره‌ی داده‌هایش',
};

export function NotificationsBell() {
  const [items, setItems] = useState<Item[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const load = useCallback(() => request<Item[]>('GET', '/notifications').then((r) => { setItems(r); setError(''); }), []);
  useEffect(() => {
    load().catch(() => {});
    const timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 60_000);
    return () => clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', esc); };
  }, [open]);

  const unread = items.filter((i) => !i.readAt);
  const readAll = async () => {
    try { await Promise.all(unread.map((i) => request('POST', `/notifications/${i.id}/read`))); await load(); }
    catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="bell" ref={box}>
      <button className="bell-button" aria-expanded={open} aria-label={unread.length ? `اعلان‌ها، ${fa(unread.length)} خوانده‌نشده` : 'اعلان‌ها'}
        onClick={() => { setOpen(!open); if (!open) load().catch((e) => setError(e.message)); }}>
        <Icon name="bell" />{unread.length > 0 && <span className="bell-count" aria-hidden="true">{fa(unread.length)}</span>}
      </button>
      {open && (
        <div className="bell-panel" role="region" aria-label="اعلان‌ها">
          <div className="row between"><h3>اعلان‌ها</h3>{unread.length > 0 && <button className="link" onClick={readAll}>همه را خواندم</button>}</div>
          {error && <p className="error small" role="alert">{error}</p>}
          {items.length === 0 && !error && <p className="muted small">اعلانی ندارید.</p>}
          <ul>
            {items.map((i) => (
              <li key={i.id} className={i.readAt ? '' : 'unread'}>
                <b>{TEXT[i.kind] ?? 'یک به‌روزرسانی دارید'}</b>
                {i.appointmentStart && <span className="small">نوبت {fmtDateTime(i.appointmentStart)}</span>}
                <span className="small muted">{fmtDateTime(i.createdAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
