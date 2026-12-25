import { useLayoutEffect, useRef, type ReactNode } from 'react';

const roles: Record<string, string> = { TABLE: 'table', THEAD: 'rowgroup', TBODY: 'rowgroup', TR: 'row', TH: 'columnheader', TD: 'cell' };

/**
 * Table for lists of records. On a phone every row becomes a short block, first cell as its title and the rest as
 * "column: value" (design-system/MASTER.md §11), so nothing scrolls sideways. The column names come from the header row.
 */
export function DataTable({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLTableElement>(null);
  useLayoutEffect(() => {
    const table = ref.current!;
    const names = [...table.querySelectorAll('thead th')].map((th) => th.textContent ?? '');
    table.querySelectorAll('tbody tr').forEach((tr) => [...tr.children].forEach((td, i) => { if (names[i]) td.setAttribute('data-label', names[i]); }));
    // Changing `display` on a phone drops the table semantics in some browsers; explicit roles keep them.
    [table, ...table.querySelectorAll('thead, tbody, tr, th, td')].forEach((el) => el.setAttribute('role', roles[el.tagName]!));
  });
  return <table ref={ref} className={`data ${className}`.trim()}>{children}</table>;
}
