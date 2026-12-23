import { useEffect, useState } from 'react';
import { AuthCard } from '../components/AuthCard';
import { request } from '../lib/api';
import { useSession } from '../lib/session';

export interface ConsentState {
  consentType: string;
  granted: boolean;
  required: boolean;
  currentPolicyVersion: string;
}

export const consentText: Record<string, { title: string; body: string }> = {
  privacy_policy: { title: 'سیاست حریم خصوصی', body: 'اطلاعات شما فقط برای ارائه خدمات درمانی استفاده می‌شود و محتوای جلسات فقط در دسترس درمانگر مسئول شماست.' },
  terms_of_service: { title: 'شرایط استفاده', body: 'استفاده از MindOS جایگزین خدمات اورژانسی نیست. در شرایط بحرانی با اورژانس اجتماعی (۱۲۳) تماس بگیرید.' },
  reminders_notifications: { title: 'یادآوری نوبت‌ها', body: 'یادآوری‌ها فقط شامل زمان نوبت هستند و هیچ محتوای درمانی ندارند.' },
  long_term_retention: { title: 'نگهداری بلندمدت سابقه درمان', body: 'سابقه درمان پس از پایان دوره درمان نیز نگهداری شود.' },
  therapist_sharing: { title: 'اشتراک با درمانگر بعدی', body: 'در صورت تغییر درمانگر، خلاصه‌های تأییدشده با درمانگر جدید به اشتراک گذاشته شود.' },
  voice_session: { title: 'جلسه صوتی آنلاین', body: 'برگزاری جلسه به‌صورت تماس صوتی امن داخل برنامه.' },
  recording: { title: 'ضبط جلسه', body: 'ضبط صدای جلسه. پیش‌فرض خاموش است و هر زمان قابل لغو است.' },
  speech_to_text: { title: 'تبدیل گفتار به متن', body: 'تبدیل صدای ضبط‌شده به متن روی سرورهای خود MindOS.' },
  ai_processing: { title: 'پیش‌نویس هوش مصنوعی', body: 'تهیه پیش‌نویس خلاصه جلسه توسط هوش مصنوعی داخلی؛ همیشه با تأیید درمانگر. داده به سرویس خارجی ارسال نمی‌شود.' },
  model_training: { title: 'استفاده برای بهبود مدل', body: 'استفاده از داده‌های ناشناس‌شده برای بهبود مدل. پیش‌فرض خاموش است.' },
};

export async function decide(c: ConsentState, granted: boolean) {
  return request<{ membershipStatus: string }>('POST', '/consents', {
    consentType: c.consentType, decision: granted ? 'granted' : 'revoked', policyVersion: c.currentPolicyVersion,
  }, { idempotent: true });
}

/** Onboarding step: only the required consents, one screen, clear language. */
export function ConsentGate() {
  const { reload, logout, setChoosing } = useSession();
  const [items, setItems] = useState<ConsentState[]>([]);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    request<ConsentState[]>('GET', '/consents/me').then((all) => setItems(all.filter((c) => c.required))).catch((e) => setError(e.message));
  }, []);

  async function submit() {
    setBusy(true); setError('');
    try {
      for (const c of items) if (!c.granted) await decide(c, true);
      await reload();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  const all = items.length > 0 && items.every((c) => c.granted || checked[c.consentType]);
  return (
    <AuthCard title="پیش از شروع" lead="برای استفاده از MindOS لطفاً موارد زیر را مطالعه و تأیید کنید.">
        {items.map((c) => (
          <label key={c.consentType} className="consent">
            <input type="checkbox" checked={c.granted || !!checked[c.consentType]} disabled={c.granted}
              onChange={(e) => setChecked({ ...checked, [c.consentType]: e.target.checked })} />
            <span><strong>{consentText[c.consentType]?.title}</strong><br /><span className="small muted">{consentText[c.consentType]?.body}</span></span>
          </label>
        ))}
        <button className="primary" disabled={!all || busy} onClick={submit}>تأیید و ادامه</button>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row between">
          <button className="link" onClick={() => setChoosing(true)}>تعویض نقش یا کلینیک</button>
          <button className="link" onClick={logout}>خروج</button>
        </div>
    </AuthCard>
  );
}
