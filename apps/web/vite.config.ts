import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Dev/preview proxy target; MINDOS_API_PORT lets a second checkout run its API on another port.
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const apiTarget = `http://127.0.0.1:${env.MINDOS_API_PORT ?? 4000}`;

// Same rule as nginx: `/` is the landing page and the app starts at `/app`.
const landingAtRoot = (req: { url?: string }, _res: unknown, next: () => void) => {
  if (req.url === '/' || req.url?.startsWith('/?')) req.url = '/landing.html';
  next();
};
const landing: Plugin = {
  name: 'landing-at-root',
  configureServer: (s) => { s.middlewares.use(landingAtRoot); },
  configurePreviewServer: (s) => { s.middlewares.use(landingAtRoot); },
};

export default defineConfig({
  plugins: [
    landing,
    react(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'MindOS',
        short_name: 'MindOS',
        description: 'پلتفرم امن مدیریت درمان کلینیک‌های روان‌شناسی',
        lang: 'fa',
        dir: 'rtl',
        id: '/',
        start_url: '/app',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#3b506d',
        icons: [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      workbox: {
        // Only the app shell and static assets are cached. API responses (which may contain
        // personal or clinical data) are never cached by the service worker.
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        // `/` belongs to the public landing page (or, on app.<domain>, to the server's choice): never answered from the app's cache.
        globIgnores: ['landing.html', 'assets/landing-*'],
        directoryIndex: null,
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/(\?|$)/, /^\/landing\.html/],
        runtimeCaching: [{ urlPattern: /\/api\//, handler: 'NetworkOnly' }],
        // Web Push: show neutral notifications and open the app (public/push-sw.js).
        importScripts: ['/push-sw.js'],
      },
    }),
  ],
  // Two pages: the app (index.html) and the public landing page (landing.html).
  build: { rolldownOptions: { input: ['index.html', 'landing.html'] } },
  server: {
    port: 5173,
    proxy: { '/api': { target: apiTarget, changeOrigin: false, ws: true } },
  },
  // `vite preview` serves the production build with its service worker (needed to try push locally).
  preview: {
    port: 4173,
    proxy: { '/api': { target: apiTarget, changeOrigin: false, ws: true } },
  },
});
