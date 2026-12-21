import type { ReactNode } from 'react';
import { Icon } from './Icon';

/** Centred card for sign-in and onboarding steps (login, clinic choice, consent, invitation). */
export function AuthCard({ title, lead, children, footer }: { title: string; lead?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="center-page auth">
      <div className="card narrow">
        <div className="brand">
          <span className="p-mark" aria-hidden="true"><Icon name="leaf" size={26} /></span>
          <div><b>MindOS</b><span>فضای امن درمان</span></div>
        </div>
        <h1 className="auth-title">{title}</h1>
        {lead && <p className="muted">{lead}</p>}
        {children}
      </div>
      {footer && <div className="auth-foot">{footer}</div>}
    </main>
  );
}
