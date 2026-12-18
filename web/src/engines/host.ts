import { ENGINE_CACHE } from './cache';
import type { Engine, EngineAdapter, EngineSpec } from './types';

const loads = new Map<string, Promise<Engine>>();
const adapters = new Map<string, Promise<EngineAdapter>>();

function adapter(spec: EngineSpec): Promise<EngineAdapter> {
  let a = adapters.get(spec.id);
  if (!a) {
    a = spec.adapter();
    adapters.set(spec.id, a);
  }
  return a;
}

/**
 * Loads an engine once. Called as soon as a file needs it (before the user
 * clicks Convert), so the download overlaps with picking a format.
 */
export function getEngine(spec: EngineSpec): Promise<Engine> {
  let p = loads.get(spec.id);
  if (!p) {
    p = adapter(spec).then(async (a) => {
      const engine = await a.load();
      ensureCached(spec).catch(() => {}); // best effort; the footer shows the state
      return engine;
    });
    // A failed download can be retried later.
    p.catch(() => loads.delete(spec.id));
    loads.set(spec.id, p);
  }
  return p;
}

export function isLoaded(spec: EngineSpec): boolean {
  return loads.has(spec.id);
}

/** Whether every file of the engine is in the offline cache. */
export async function isCached(spec: EngineSpec): Promise<boolean> {
  if (!('caches' in self)) return false;
  const assetUrls = (await adapter(spec)).assetUrls();
  const cache = await caches.open(ENGINE_CACHE);
  const hits = await Promise.all(assetUrls.map((u) => cache.match(new URL(u, location.href).href)));
  return hits.every(Boolean);
}

/**
 * On the very first visit the engine may download before the service worker
 * takes control, so it bypasses the cache. Fetch it again through the
 * service worker to store it.
 */
export async function ensureCached(spec: EngineSpec): Promise<boolean> {
  if (!navigator.serviceWorker?.controller) return false;
  const assetUrls = (await adapter(spec)).assetUrls();
  const cache = await caches.open(ENGINE_CACHE);
  const has = (u: string) => cache.match(new URL(u, location.href).href).then(Boolean);
  await Promise.all(
    assetUrls.map(async (u) => {
      // The engine's own download may still be going into the cache (a big
      // file takes a moment); fetching it again then can abort both writes.
      // An engine that isn't loading has nothing in flight to wait for.
      if (loads.has(spec.id)) for (let i = 0; i < 10 && !(await has(u)); i++) await sleep(500);
      if (await has(u)) return;
      try {
        await (await fetch(u)).arrayBuffer();
      } catch {
        await sleep(1000);
        if (!(await has(u))) await (await fetch(u)).arrayBuffer();
      }
    }),
  );
  if (!extrasSaved.has(spec.id)) {
    await (await adapter(spec)).saveExtras?.();
    extrasSaved.add(spec.id);
  }
  return isCached(spec);
}

const extrasSaved = new Set<string>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
