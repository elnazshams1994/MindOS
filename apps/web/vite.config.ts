import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Dev/preview proxy target; MINDOS_API_PORT lets a second checkout run its API on another port.
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const apiTarget = `http://127.0.0.1:${env.MINDOS_API_PORT ?? 4000}`;

export default defineConfig({
  plugins: [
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
        start_url: '/',
        display: 'standalone',
        background_color: '#f6f8f7',
        theme_color: '#3f7d74',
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
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//],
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
