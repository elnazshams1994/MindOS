import { useEffect, useState } from 'react';
import { request } from '../lib/api';

type State = 'loading' | 'unsupported' | 'ios-install' | 'server-off' | 'denied' | 'off' | 'on';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The service worker exists only in the production build (or `vite preview`). */
async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!supported()) return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

/** On sign-out: drop this browser's subscription (best effort; the server stops pushes to ended sessions anyway). */
export async function unsubscribeThisDevice(): Promise<void> {
  try {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (!sub) return;
    await request('POST', '/push/subscriptions/remove', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
  } catch { /* ignore */ }
}

/**
 * Device opt-in for notifications. Texts are always neutral («یک پیام تازه دارید») — never names, times or clinical content.
 * Where push is not possible (iPhone outside the home-screen app, blocked permission, older browsers), reminders arrive by SMS.
 */
export function PushSettings() {
  const [state, setState] = useState<State>('loading');
  const [key, setKey] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      if (isIos() && !standalone()) return setState('ios-install');
      if (!supported()) return setState('unsupported');
      const cfg = await request<{ enabled: boolean; publicKey: string | null }>('GET', '/push/config');
      if (!cfg.enabled || !cfg.publicKey) return setState('server-off');
      setKey(cfg.publicKey);
      if (Notification.permission === 'denied') return setState('denied');
      const reg = await registration();
      if (!reg) return setState('unsupported');
      setState((await reg.pushManager.getSubscription()) ? 'on' : 'off');
    })().catch(() => setState('unsupported'));
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(''); setMsg('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const enable = () => run(async () => {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { setState(perm === 'denied' ? 'denied' : 'off'); return; }
    const reg = await registration();
    if (!reg || !key) throw new Error('سرویس اعلان مرورگر در دسترس نیست.');
    const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    try {
      await request('POST', '/push/subscriptions', sub.toJSON());
    } catch (e) { await sub.unsubscribe().catch(() => {}); throw e; }
    setState('on');
    setMsg('اعلان‌ها روی این دستگاه فعال شد.');
  });
  const disable = () => run(async () => {
    await unsubscribeThisDevice();
    setState('off');
    setMsg('اعلان‌ها روی این دستگاه خاموش شد. یادآوری‌های مهم با پیامک می‌آیند.');
  });
  const test = () => run(async () => {
    const r = await request<{ sent: number }>('POST', '/push/test');
    setMsg(r.sent ? 'یک اعلان آزمایشی فرستاده شد.' : 'اعلان آزمایشی نرسید. اتصال اینترنت یا تنظیمات مرورگر را بررسی کنید.');
  });

  return (
    <div className="card">
      <h3>اعلان روی این دستگاه</h3>
      <p className="small muted">متن اعلان‌ها همیشه کلی است (مثلاً «یک پیام تازه دارید») و هیچ نام، زمان یا محتوای درمانی در آن نمی‌آید.</p>
      {state === 'ios-install' && <p className="small">در آیفون، اعلان فقط وقتی کار می‌کند که برنامه را به صفحه‌ی اصلی اضافه کرده باشید (دکمه‌ی اشتراک‌گذاری ← «افزودن به صفحه‌ی اصلی»). تا آن زمان یادآوری‌ها با پیامک می‌آیند.</p>}
      {state === 'unsupported' && <p className="small">این مرورگر اعلان را پشتیبانی نمی‌کند. یادآوری‌های مهم با پیامک می‌آیند.</p>}
      {state === 'server-off' && <p className="small">اعلان برای این کلینیک هنوز فعال نشده است. یادآوری‌های مهم با پیامک می‌آیند.</p>}
      {state === 'denied' && <p className="small">اجازه‌ی اعلان در تنظیمات مرورگر بسته است. برای فعال کردن، از تنظیمات سایت در مرورگر اجازه دهید.</p>}
      {state === 'off' && <button className="secondary" disabled={busy} onClick={enable}>فعال کردن اعلان</button>}
      {state === 'on' && (
        <div className="row">
          <button className="secondary" disabled={busy} onClick={test}>ارسال اعلان آزمایشی</button>
          <button className="link" disabled={busy} onClick={disable}>خاموش کردن</button>
        </div>
      )}
      {msg && <p className="ok small">{msg}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
    </div>
  );
}
