import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export interface NavItem { key: string; label: string; icon: IconName }

const DESKTOP = '(min-width: 1000px)';

/**
 * Shared frame for clinic staff and the platform panel (design-system/MASTER.md §11).
 * Desktop: a quiet sidebar. Below 1000px the same sidebar slides in from the menu button, so every section is one tap away.
 */
export function StaffFrame({ context, items, current, onSelect, onLogout, onSwitch, children, notice, tools }: {
  context: string; items: NavItem[]; current: string; onSelect: (key: string) => void; onLogout: () => void; onSwitch?: () => void;
  children: ReactNode; notice?: ReactNode; tools?: ReactNode;
}) {
  const active = items.find((i) => i.key === current);
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const shut = () => setOpen(false);
  useEffect(() => {
    if (!open) return;
    close.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') shut(); };
    const wide = matchMedia(DESKTOP);
    const grown = () => { if (wide.matches) setOpen(false); };
    document.addEventListener('keydown', key);
    wide.addEventListener('change', grown);
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', key); wide.removeEventListener('change', grown); document.body.style.overflow = ''; menu.current?.focus({ preventScroll: true }); };
  }, [open]);
  return (
    <div className="staff">
      <aside className={'staff-side' + (open ? ' open' : '')}>
        <div className="staff-brand" inert={open}>
          <button ref={menu} className="staff-menu" aria-expanded={open} aria-controls="staff-drawer" onClick={() => setOpen(true)}><Icon name="menu" size={24} /><span>منو</span></button>
          <span className="p-mark" aria-hidden="true"><Icon name="leaf" size={24} /></span>
          <div><b>MindOS</b><span>{context}</span></div>
        </div>
        {open && <div className="staff-scrim" onClick={shut} />}
        <div id="staff-drawer" className="staff-drawer">
          <div className="drawer-head"><span>{context}</span><button ref={close} aria-label="بستن منو" onClick={shut}><Icon name="x" size={24} /></button></div>
          <nav aria-label="بخش‌ها">
            <ul>
              {items.map((t) => (
                <li key={t.key}>
                  <button className={t.key === current ? 'on' : ''} aria-current={t.key === current ? 'page' : undefined} onClick={() => { onSelect(t.key); setOpen(false); window.scrollTo(0, 0); }}>
                    <Icon name={t.icon} size={20} /><span>{t.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
          <div className="staff-foot">
            {onSwitch && <button onClick={onSwitch}><Icon name="switch" size={20} /><span>تعویض نقش یا کلینیک</span></button>}
            <button onClick={onLogout}><Icon name="logout" size={20} /><span>خروج</span></button>
          </div>
        </div>
      </aside>
      <main className="staff-main" inert={open}>
        {active && <header className="page-head"><h1>{active.label}</h1>{tools}</header>}
        {notice}
        {children}
      </main>
    </div>
  );
}
