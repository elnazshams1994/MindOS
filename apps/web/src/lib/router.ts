import { useEffect, useState } from 'react';

/** The app's home. `/` on the main address is the public landing page, so inside the app `/` always means this. */
export const HOME = '/app';
const current = () => (location.pathname.replace(/\/$/, '') === HOME ? '/' : location.pathname);

export function navigate(path: string) {
  history.pushState(null, '', path === '/' ? HOME : path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function usePath() {
  const [path, setPath] = useState(current);
  useEffect(() => {
    const on = () => setPath(current());
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  return path;
}
