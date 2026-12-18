import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { defineConfig, type Plugin } from 'vite';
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

/**
 * ffmpeg starts its threads from this file as classic scripts. The dev server
 * would serve it as a module and prepend an `import`, which is a syntax error
 * there: every thread dies and the engine never finishes loading. Serve it
 * as it is on disk. (The production build already copies it unchanged.)
 */
function rawFfmpegThreadWorker(): Plugin {
  // The ESM copy, as the app imports it (require.resolve would give the UMD one).
  const umd = createRequire(import.meta.url).resolve('@ffmpeg/core-mt/worker');
  const file = umd.replace(/[\\/]umd[\\/]/, '/esm/');
  return {
    name: 'raw-ffmpeg-thread-worker',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const [path, query = ''] = (req.url ?? '').split('?');
        // `?url` is the app importing the file's address: leave that to Vite.
        if (!path.endsWith('/@ffmpeg/core-mt/dist/esm/ffmpeg-core.worker.js') || /(^|&)(url|import)\b/.test(query)) {
          return next();
        }
        res.setHeader('Content-Type', 'text/javascript');
        for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
        res.end(readFileSync(file));
      });
    },
  };
}

// Vite refuses unknown host names (DNS rebinding protection). These are the
// HTTPS tunnels that put the app on a phone with a trusted certificate.
const tunnels = ['.ts.net', '.trycloudflare.com', '.ngrok-free.app', '.ngrok.app'];

export default defineConfig({
  base: './',
  server: { headers: isolation, allowedHosts: tunnels },
  preview: { headers: isolation, allowedHosts: tunnels },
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
    rawFfmpegThreadWorker(),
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
              // Room for every engine's files (about 30) plus a build's worth
              // of old ones until they age out.
              expiration: { maxEntries: 80 },
              cacheableResponse: { statuses: [200] },
              // Servers often send Vary (Origin, Accept-Encoding). A module
              // import sends Origin and fetch() doesn't, so without this a
              // file saved by one is never found for the other.
              matchOptions: { ignoreVary: true },
            },
          },
        ],
      },
    }),
  ],
});
