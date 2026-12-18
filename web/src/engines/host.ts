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
      void ensureCached(spec);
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
  if (await isCached(spec)) return true;
  const assetUrls = (await adapter(spec)).assetUrls();
  await Promise.all(assetUrls.map((u) => fetch(u).then((r) => r.arrayBuffer())));
  return isCached(spec);
}
