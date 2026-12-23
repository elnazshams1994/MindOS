import { useEffect, useState } from 'react';

/** Chromium's install event; not in the DOM typings. Safari has no equivalent. */
interface InstallPromptEvent extends Event { prompt(): Promise<{ outcome: 'accepted' | 'dismissed' }> }

let pending: InstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

// Registered at load: the browser may fire the event before the guide is opened.
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); pending = e as InstallPromptEvent; changed(); });
window.addEventListener('appinstalled', () => { pending = null; installed = true; changed(); });

export function isStandalone(): boolean {
  return matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

export function isIos(): boolean {
  // iPads report themselves as Macs, but Macs have no touch screen.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

export function useInstallPrompt(): { install: (() => Promise<void>) | null; installed: boolean } {
  const [, render] = useState(0);
  useEffect(() => {
    const l = () => render((n) => n + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  const event = pending;
  return {
    installed,
    install: event ? async () => { pending = null; changed(); await event.prompt(); } : null, // an event can be used once
  };
}
