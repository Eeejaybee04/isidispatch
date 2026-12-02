import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { port: 5173, allowedHosts: true },
  preview: { port: 4173, allowedHosts: true },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'IsiFleets — IsiDispatch',
        short_name: 'IsiFleets',
        description: 'Book an IsiFleets ride in Port Moresby and Wewak. Your Ride. Made Easy.',
        theme_color: '#103C2E',
        background_color: '#F5F7F6',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          { src: '/icon-maskable.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
        ],
      },
      workbox: {
        navigateFallback: '/index.html',
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        // Never cache Supabase API calls — booking data must always be live.
        runtimeCaching: [],
      },
    }),
  ],
  build: { target: 'es2019', sourcemap: false, chunkSizeWarningLimit: 700 },
  test: { environment: 'node', include: ['src/**/*.test.ts', 'supabase/functions/_shared/*.test.ts'] },
} as any);
