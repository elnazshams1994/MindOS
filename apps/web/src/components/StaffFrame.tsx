import { useEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export interface NavItem { key: string; label: string; icon: IconName }

/**
 * Shared frame for clinic staff and the platform panel (design-system/MASTER.md §11).
 * Desktop: a quiet sidebar with icon + label items. Mobile: a sticky top bar with a scrolling section row.
 */
export function StaffFrame({ context, items, current, onSelect, onLogout, onSwitch, children, notice, tools }: {
  context: string; items: NavItem[]; current: string; onSelect: (key: string) => void; onLogout: () => void; onSwitch?: () => void;
  children: ReactNode; notice?: ReactNode; tools?: ReactNode;
}) {
  const active = items.find((i) => i.key === current);
  const navRef = useRef<HTMLElement>(null);
  // On narrow screens the section row scrolls sideways: keep the current section visible.
  useEffect(() => {
    const ul = navRef.current?.querySelector('ul');
    const el = ul?.querySelector('[aria-current="page"]');
    if (!ul || !el || ul.scrollWidth <= ul.clientWidth) return;
    // Works the same in RTL and LTR: shift by how far the item sits outside the visible row.
    const box = ul.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.left < box.left) ul.scrollLeft -= box.left - r.left + 16;
    else if (r.right > box.right) ul.scrollLeft += r.right - box.right + 16;
  }, [current]);
  return (
    <div className="staff">
      <aside className="staff-side">
        <div className="staff-brand">
          <span className="p-mark" aria-hidden="true"><Icon name="leaf" size={24} /></span>
          <div><b>MindOS</b><span>{context}</span></div>
          {onSwitch && (
            <button className="staff-logout staff-switch" onClick={onSwitch} aria-label="تعویض نقش یا کلینیک">
              <Icon name="switch" size={20} /><span>تعویض نقش</span>
            </button>
          )}
          <button className="staff-logout" onClick={onLogout} aria-label="خروج از حساب">
            <Icon name="logout" size={20} /><span>خروج</span>
          </button>
        </div>
        <nav ref={navRef} aria-label="بخش‌ها">
          <ul>
            {items.map((t) => (
              <li key={t.key}>
                <button className={t.key === current ? 'on' : ''} aria-current={t.key === current ? 'page' : undefined} onClick={() => onSelect(t.key)}>
                  <Icon name={t.icon} size={20} /><span>{t.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </aside>
      <main className="staff-main">
        {active && <header className="page-head"><h1>{active.label}</h1>{tools}</header>}
        {notice}
        {children}
      </main>
    </div>
  );
}
