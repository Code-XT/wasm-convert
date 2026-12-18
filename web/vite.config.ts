import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

import { ENGINE_CACHE } from './src/engines/cache.ts';

// Engines (worker chunks + .wasm) are NOT precached: they download the first
// time a conversion needs them, and the service worker keeps them from then on.

// Cross-origin isolation, so video can use the multithreaded ffmpeg build.
// Production servers must send the same headers (see the README).
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  base: './',
  server: { headers: isolation },
  preview: { headers: isolation },
  worker: {
    format: 'es',
    // Code split inside a worker (codec glue loaded on demand) is engine code
    // too: name it like a worker file so it's runtime-cached, not precached.
    rolldownOptions: { output: { chunkFileNames: 'assets/[name].worker-[hash].js' } },
  },
  // ffmpeg.wasm starts its own worker; pre-bundling breaks that.
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'] },
  build: { target: 'es2022' },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      manifest: {
        name: 'Convert: offline file converter',
        short_name: 'Convert',
        description: 'Convert images, data, documents, audio and video in your browser. Files never leave your device.',
        theme_color: '#2F5BEA',
        background_color: '#F5F8FA',
        display: 'standalone',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        globIgnores: ['**/*.wasm', '**/*.ttf', '**/*.worker-*.js', '**/ffmpeg-core-*.js'],
        navigateFallback: 'index.html',
        // Take control on the first visit, so the first engine download is cached.
        clientsClaim: true,
        skipWaiting: true,
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              /\.(wasm|ttf)$/.test(url.pathname) ||
              /\.worker-[\w-]+\.js$/.test(url.pathname) ||
              /\/ffmpeg-core-[\w-]+\.js$/.test(url.pathname),
            handler: 'CacheFirst',
            options: {
              cacheName: ENGINE_CACHE,
              // File names carry a content hash, so a new build fetches new
              // files; old ones age out of the cache.
              expiration: { maxEntries: 30 },
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
    }),
  ],
});
