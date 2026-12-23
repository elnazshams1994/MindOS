import { useState, type ReactNode } from 'react';
import { AuthCard } from '../components/AuthCard';
import { Icon, type IconName } from '../components/Icon';
import { toPersianDigits } from '../lib/api';
import { isIos, useInstallPrompt } from '../lib/install';
import { navigate } from '../lib/router';
import '../start.css';

type Step = { icon: IconName; text: ReactNode };
const En = ({ children }: { children: string }) => <bdi dir="ltr" className="start-label">{children}</bdi>;

const steps: Record<'ios' | 'android', Step[]> = {
  ios: [
    { icon: 'share', text: <>همین صفحه را در <b>Safari</b> باز کنید و دکمه‌ی اشتراک‌گذاری <En>Share</En> را بزنید. اگر آن را نمی‌بینید، اول دکمه‌ی سه‌نقطه را بزنید.</> },
    { icon: 'plusSquare', text: <>فهرست را بالا بکشید و <En>Add to Home Screen</En> را انتخاب کنید.</> },
    { icon: 'check', text: <>گوشه‌ی بالا <En>Add</En> را بزنید. نماد MindOS کنار برنامه‌های گوشی می‌آید.</> },
  ],
  android: [
    { icon: 'dots', text: <>همین صفحه را در <b>Chrome</b> باز کنید و منوی سه‌نقطه‌ی بالا را بزنید.</> },
    { icon: 'plusSquare', text: <>«افزودن به صفحه اصلی» یا <En>Add to Home screen</En> را انتخاب کنید.</> },
    { icon: 'check', text: <>«نصب» یا <En>Install</En> را بزنید. نماد MindOS کنار برنامه‌های گوشی می‌آید.</> },
  ],
};

/** How to add the app to a phone's home screen. Android browsers may offer a one-tap install; iPhones never do. */
export function InstallGuide() {
  const [os, setOs] = useState<'ios' | 'android'>(isIos() ? 'ios' : 'android');
  const { install, installed } = useInstallPrompt();

  return (
    <AuthCard title="نصب روی گوشی" lead="MindOS را به صفحه‌ی اصلی گوشی اضافه کنید تا مثل یک برنامه باز شود.">
      {installed ? <p className="note" role="status">نصب شد. از این به بعد MindOS را از صفحه‌ی اصلی گوشی باز کنید.</p> : <>
        <div className="segmented start-os" role="group" aria-label="نوع گوشی">
          <button className={os === 'ios' ? 'on' : ''} aria-pressed={os === 'ios'} onClick={() => setOs('ios')}>آیفون</button>
          <button className={os === 'android' ? 'on' : ''} aria-pressed={os === 'android'} onClick={() => setOs('android')}>اندروید</button>
        </div>
        {os === 'android' && install && <button className="primary" onClick={() => void install()}>نصب با یک لمس</button>}
        <ol className="start-steps">
          {steps[os].map((s, i) => (
            <li key={i}>
              <span className="start-icon"><Icon name={s.icon} size={24} /></span>
              <p><span className="start-n">{toPersianDigits(i + 1)}.</span> {s.text}</p>
            </li>
          ))}
        </ol>
        <p className="muted small">بار اول که برنامه‌ی نصب‌شده را باز می‌کنید، ممکن است دوباره شماره‌تان را بخواهد.</p>
      </>}
      <button className="link" onClick={() => navigate('/')}>بازگشت</button>
    </AuthCard>
  );
}
