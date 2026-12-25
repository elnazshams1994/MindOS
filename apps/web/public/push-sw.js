/* Web Push handler, imported by the generated service worker (vite-plugin-pwa / workbox importScripts).
   Payloads are neutral texts from MindOS; only same-origin paths are opened. Nothing is cached here. */
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = {}; }
  const url = typeof d.url === 'string' && d.url.startsWith('/') && !d.url.startsWith('//') && d.url !== '/' ? d.url : '/app';
  event.waitUntil(self.registration.showNotification(typeof d.title === 'string' ? d.title : 'MindOS', {
    body: typeof d.body === 'string' ? d.body.slice(0, 200) : 'یک به‌روزرسانی در برنامه دارید.',
    tag: typeof d.tag === 'string' ? d.tag.slice(0, 40) : 'mindos',
    dir: 'rtl', lang: 'fa', icon: '/icon.svg', badge: '/icon.svg', data: { url },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/app';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin) { await c.focus(); c.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
