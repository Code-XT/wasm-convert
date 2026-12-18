import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The dev server serves files differently from the production build; this
// checks the parts the browser tests (which run the build) can't see.
describe('dev server', () => {
  let server: ViteDevServer;
  let base: string;
  beforeAll(async () => {
    server = await createServer({
      root: fileURLToPath(new URL('../..', import.meta.url)),
      server: { port: 0, host: '127.0.0.1' },
      logLevel: 'silent',
    });
    await server.listen();
    const addr = server.httpServer!.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  }, 30_000);
  afterAll(() => server?.close());

  it('serves the ffmpeg thread worker untouched, as a classic script', async () => {
    // What `@ffmpeg/core-mt/worker?url&no-inline` resolves to in dev.
    const path = '/node_modules/@ffmpeg/core-mt/dist/esm/ffmpeg-core.worker.js';
    const res = await fetch(`${base}${path}?no-inline`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
    const disk = readFileSync(fileURLToPath(new URL(`../../node_modules${path.slice('/node_modules'.length)}`, import.meta.url)), 'utf8');
    expect(await res.text()).toBe(disk);
  });

  it('still answers the app importing the worker address', async () => {
    const path = '/node_modules/@ffmpeg/core-mt/dist/esm/ffmpeg-core.worker.js';
    const res = await fetch(`${base}${path}?url&no-inline`);
    expect(await res.text()).toMatch(/export default "[^"]*ffmpeg-core\.worker\.js\?no-inline"/);
  });
});
