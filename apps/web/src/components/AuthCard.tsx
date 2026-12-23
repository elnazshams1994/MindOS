import type { ReactNode } from 'react';
import { Icon } from './Icon';
import { PathLine } from './PathLine';
import { Symbol } from './Symbol';

/** Sign-in and onboarding steps (login, clinic choice, consent, invitation): the form, beside a quiet brand panel. */
export function AuthCard({ title, lead, children, footer }: { title: string; lead?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="auth">
      <aside className="auth-side">
        <div className="brand">
          <span className="p-mark" aria-hidden="true"><Icon name="leaf" size={24} /></span>
          <div><b>MindOS</b><span>فضای امن درمان</span></div>
        </div>
        <Symbol name="mind" />
        <div className="auth-pitch">
          <p className="auth-line">مسیر درمان،<br />جلسه به جلسه.</p>
          <PathLine label="مسیر درمان" steps={[
            { key: 'a', label: 'آشنایی', state: 'done' }, { key: 'b', label: 'جلسه‌ها', state: 'now' }, { key: 'c', label: 'تمرین‌ها', state: 'next' },
          ]} />
        </div>
      </aside>
      <main className="auth-main">
        <div className="auth-form">
          <h1 className="auth-title">{title}</h1>
          {lead && <p className="muted">{lead}</p>}
          {children}
          {footer && <div className="auth-foot">{footer}</div>}
        </div>
      </main>
    </div>
  );
}
