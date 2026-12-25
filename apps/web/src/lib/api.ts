// API client. The access token lives only in memory; the refresh token is an httpOnly cookie
// the page cannot read. Nothing personal is written to localStorage.
let accessToken: string | null = null;

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function setAccessToken(t: string | null) {
  accessToken = t;
}

/** For the voice signaling socket, which sends the token in its first message (never in the URL). */
export function getAccessToken() {
  return accessToken;
}

/** Binary upload (recording chunks, attachments), with the same refresh-on-401 behaviour as request(). */
export async function uploadBinary<T = unknown>(path: string, data: Uint8Array, extra: Record<string, string> = {}, retry = true): Promise<T> {
  const r = await fetch('/api/v1' + path, {
    method: 'POST', credentials: 'same-origin', body: data as BodyInit,
    headers: { 'content-type': 'application/octet-stream', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}), ...extra },
  });
  if (r.status === 401 && retry && (await tryRefresh())) return uploadBinary<T>(path, data, extra, false);
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, json?.error?.code ?? 'UNKNOWN', messageFor(json?.error?.code, r.status));
  return json.data as T;
}

let refreshing: Promise<boolean> | null = null;

/**
 * Refresh tokens rotate and a reused one revokes the whole session (theft detection), so two refreshes
 * must never run at once: one in flight per tab, and a Web Lock serialises tabs sharing the cookie.
 */
export function tryRefresh(): Promise<boolean> {
  if (!refreshing) {
    const run = () => doRefresh();
    const p = typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request('mindos-refresh', run) : run();
    refreshing = p.finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function doRefresh(): Promise<boolean> {
  const r = await fetch('/api/v1/auth/refresh', { method: 'POST', headers: { 'x-mindos-csrf': '1' }, credentials: 'same-origin' });
  if (!r.ok) {
    accessToken = null;
    return false;
  }
  accessToken = (await r.json()).data.accessToken;
  return true;
}

function newKey() {
  return crypto.randomUUID();
}

export async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { idempotent?: boolean; retry?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (opts.idempotent) headers['idempotency-key'] = newKey();
  const r = await fetch('/api/v1' + path, {
    method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401 && opts.retry !== false && accessToken !== null && (await tryRefresh())) {
    return request<T>(method, path, body, { ...opts, retry: false });
  }
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, json?.error?.code ?? 'UNKNOWN', messageFor(json?.error?.code, r.status));
  return json.data as T;
}

/** Authenticated binary response (audio playback, attachments). The bytes stay in memory: never in the service-worker cache. */
export async function fetchBinary(path: string, signal?: AbortSignal): Promise<Response> {
  const go = () => fetch('/api/v1' + path, { signal, headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {}, credentials: 'same-origin', cache: 'no-store' });
  let r = await go();
  if (r.status === 401 && accessToken !== null && (await tryRefresh())) r = await go();
  if (!r.ok) {
    const json = await r.json().catch(() => ({}));
    throw new ApiError(r.status, json?.error?.code ?? 'UNKNOWN', messageFor(json?.error?.code, r.status));
  }
  return r;
}

export const fetchBlob = async (path: string): Promise<Blob> => (await fetchBinary(path)).blob();

/** Authenticated file download (XLSX report, personal data export). The file never touches storage on the server. */
export async function download(path: string, fallbackName: string): Promise<void> {
  const go = () => fetch('/api/v1' + path, { headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {}, credentials: 'same-origin' });
  let r = await go();
  if (r.status === 401 && accessToken !== null && (await tryRefresh())) r = await go();
  if (!r.ok) {
    const json = await r.json().catch(() => ({}));
    throw new ApiError(r.status, json?.error?.code ?? 'UNKNOWN', messageFor(json?.error?.code, r.status));
  }
  const name = r.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** User-facing messages in Persian; server messages are not shown verbatim. */
function messageFor(code: string | undefined, status: number): string {
  switch (code) {
    case 'INVALID_OTP': return 'کد واردشده درست نیست یا منقضی شده است.';
    case 'RATE_LIMITED': return 'تعداد درخواست‌ها زیاد بود. چند دقیقه بعد دوباره امتحان کنید.';
    case 'UNPROCESSABLE': return 'اطلاعات واردشده معتبر نیست.';
    case 'FORBIDDEN': return 'به این بخش دسترسی ندارید.';
    case 'CONSENT_REQUIRED': return 'رضایت لازم ثبت نشده است.';
    case 'PROFILE_REQUIRED': return 'ابتدا اطلاعات ثبت‌نام را کامل کنید.';
    case 'NO_ACTIVE_GRANT': return 'مجوز دسترسی پشتیبانی تأییدشده و معتبری برای این بخش وجود ندارد.';
    case 'FEATURE_DISABLED': return 'این قابلیت برای کلینیک فعال نیست.';
    case 'ENGINE_UNAVAILABLE': return 'سرور پردازش داخلی در دسترس نیست. کار شما بدون آن ادامه پیدا می‌کند.';
    case 'GATEWAY_UNAVAILABLE': return 'درگاه پرداخت الان پاسخ نمی‌دهد. مبلغی کسر نشده است؛ چند دقیقه بعد دوباره امتحان کنید.';
    case 'INVALID_MFA': return 'کد درست نیست یا قبلاً استفاده شده است. کد بعدی را وارد کنید.';
    case 'MFA_REQUIRED': return 'ورود دومرحله‌ای منقضی شده است. صفحه را دوباره باز کنید و کد را وارد کنید.';
    case 'REGISTER_NOT_OPEN': return 'صندوق امروز باز نیست. اول از بخش «صندوق» آن را باز کنید.';
    case 'REGISTER_OLD': return 'صندوق روز قبل هنوز باز است. اول از بخش «صندوق» آن را ببندید.';
    case 'REGISTER_NOTE_REQUIRED': return 'مبلغ شمرده‌شده با صندوق نمی‌خواند. دلیل مغایرت را بنویسید.';
    case 'AMOUNT_TOO_HIGH': return 'مبلغ از مانده‌ی این نوبت بیشتر است.';
    case 'FULL_AMOUNT_REQUIRED': return 'این نوبت منتظر پرداخت کامل است؛ کل مانده را یک‌جا ثبت کنید.';
    case 'GONE': return 'این لینک دیگر معتبر نیست.';
    case 'CONFLICT': return 'این عملیات قبلاً انجام شده است.';
    case 'NOT_FOUND': return 'موردی پیدا نشد.';
    case 'UNSUPPORTED_FILE_TYPE': return 'این نوع فایل پذیرفته نمی‌شود. فقط PDF، عکس (PNG، JPEG، WebP) و متن ساده.';
    case 'MALWARE_DETECTED': return 'این فایل در بررسی امنیتی رد شد و ارسال نشد.';
    case 'SCANNER_UNAVAILABLE': return 'بررسی امنیتی فایل‌ها الان در دسترس نیست. کمی بعد دوباره امتحان کنید.';
    default: if (status === 413) return 'حجم فایل بیشتر از ۱۰ مگابایت است.';
      return status >= 500 ? 'خطای غیرمنتظره‌ای رخ داد. لطفاً دوباره تلاش کنید.' : 'درخواست انجام نشد.';
  }
}

export interface Me {
  user: { id: string; phone: string; displayName: string | null };
  activeMembership: { id: string; role: Role; status: 'active' | 'pending_consent'; profilePending: boolean } | null;
  memberships: { id: string; role: Role; status: string; clinicSlug: string; clinicName: string }[];
  platformRole: 'platform_owner' | 'platform_support' | null;
}
export type Role = 'patient' | 'therapist' | 'reception' | 'clinic_manager';

export const roleLabel: Record<Role, string> = {
  patient: 'مراجع',
  therapist: 'درمانگر',
  reception: 'پذیرش',
  clinic_manager: 'مدیر کلینیک',
};

export function toPersianDigits(s: string | number) {
  return String(s).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]!);
}

export function displayPhone(e164: string) {
  return toPersianDigits(e164.replace(/^\+98/, '0'));
}
