const TZ = 'Asia/Tehran';

export const fmtDay = (iso: string) =>
  new Intl.DateTimeFormat('fa-IR-u-ca-persian', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso));
const part = (iso: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('fa-IR-u-ca-persian', { timeZone: TZ, ...o }).format(new Date(iso));
export const fmtDayNum = (iso: string) => part(iso, { day: 'numeric' });
export const fmtMonth = (iso: string) => part(iso, { month: 'long' });
export const fmtWeekday = (iso: string) => part(iso, { weekday: 'long' });
export const fmtTime = (iso: string) =>
  new Intl.DateTimeFormat('fa-IR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
export const fmtDateTime = (iso: string) => `${fmtDay(iso)} · ساعت ${fmtTime(iso)}`;
export const dayKey = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(iso));
/** Calendar days in the clinic from today to `iso`: 0 = today, negative = past, whatever the hour. */
export const daysUntil = (iso: string) => Math.round((Date.parse(dayKey(iso)) - Date.parse(dayKey(new Date().toISOString()))) / 86_400_000);
/** "امروز", "فردا", "۴ روز دیگر" — by calendar day in Tehran, not by 24-hour blocks. */
export function fmtRelativeDay(iso: string) {
  const days = daysUntil(iso);
  if (days <= 0) return 'امروز';
  return days === 1 ? 'فردا' : `${new Intl.NumberFormat('fa-IR').format(days)} روز دیگر`;
}
/** Prices are stored in rials and shown in tomans. */
export const fmtToman = (rials: number) => rials === 0 ? 'رایگان' : `${new Intl.NumberFormat('fa-IR').format(Math.round(rials / 10))} تومان`;

export const modeLabel: Record<string, string> = { in_person: 'حضوری', online: 'آنلاین' };
export const apptStatusLabel: Record<string, string> = {
  pending_confirmation: 'در انتظار تأیید', confirmed: 'تأییدشده', checked_in: 'پذیرش‌شده', in_progress: 'در حال برگزاری',
  completed: 'برگزارشده', cancelled: 'لغوشده', no_show: 'عدم حضور',
};
export const paymentLabel: Record<string, string> = {
  not_required: '', pending: 'در انتظار پرداخت', paid: 'پرداخت‌شده', failed: 'پرداخت ناموفق', refunded: 'بازگشت وجه',
};
export const supportAreaLabel: Record<string, string> = {
  anxiety: 'اضطراب و نگرانی', depression: 'غم و بی‌انگیزگی', relationship: 'رابطه و زوج', family: 'خانواده',
  child_adolescent: 'کودک و نوجوان', stress: 'استرس و فشار کاری', grief: 'سوگ و فقدان', self_esteem: 'عزت‌نفس',
  addiction: 'اعتیاد و وابستگی', trauma: 'تجربه‌های آسیب‌زا', other: 'موضوعی دیگر',
};
export const weekdayLabel = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه'];
/** Persian week starts on Saturday (6). */
export const weekdayOrder = [6, 0, 1, 2, 3, 4, 5];

export const dayPartLabel: Record<string, string> = { morning: 'صبح (تا ۱۲)', afternoon: 'ظهر و بعدازظهر (۱۲ تا ۱۶)', evening: 'عصر (از ۱۶)' };
/** When someone on the waiting list can come; empty lists mean any time. */
export interface Preferences { weekdays: number[]; dayParts: string[]; mode: string }
export const preferenceText = (p: Preferences) =>
  [weekdayOrder.filter((d) => p.weekdays.includes(d)).map((d) => weekdayLabel[d]).join('، '),
    Object.keys(dayPartLabel).filter((k) => p.dayParts.includes(k)).map((k) => dayPartLabel[k]).join('، '), modeLabel[p.mode]]
    .filter(Boolean).join(' · ') || 'هر زمان';

export interface Appointment {
  id: string; start: string; end: string; status: string; type: string; mode: string; paymentStatus: string;
  feeRials: number; paymentDueAt: string | null; lateCancellation: boolean; cancelReason?: string | null; therapistMembershipId: string; therapistName: string | null;
  /** Desk only: settled so far. */
  paidRials?: number | null;
  patientMembershipId?: string; patientFirstName?: string | null; patientLastName?: string | null;
}
export interface Slot { start: string; end: string; mode: string }
export interface Therapist {
  membershipId: string; displayName: string | null; title: string | null; bio: string | null; supportAreas: string[];
  sessionModes: string[]; sessionFeeRials: number; sessionMinutes: number; isVisible?: boolean; acceptingNewPatients?: boolean; linkCode?: string;
}
