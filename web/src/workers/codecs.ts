// Third-party image codecs (Emscripten builds), started from wasm modules the
// main thread already compiled, so each worker skips the download. Their JS
// glue is imported on first use: a PNG job never fetches the HEIC decoder.
import encodeWebp, { init as initWebp } from '@jsquash/webp/encode';

export interface Pixels {
  data: Uint8Array;
  width: number;
  height: number;
}

type Factory = (opts: Record<string, unknown>) => unknown;

/** Instantiates an Emscripten module synchronously from a compiled module. */
function start<T>(factory: Factory, module: WebAssembly.Module): Promise<T> {
  return new Promise((resolve, reject) => {
    let instance: unknown;
    const result = factory({
      noInitialRun: true,
      instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance) => void) {
        const inst = new WebAssembly.Instance(module, imports);
        done(inst);
        return inst.exports;
      },
      // May run before `factory` returns: hand the module over on the next tick.
      onRuntimeInitialized() {
        queueMicrotask(() => resolve((instance ?? result) as T));
      },
    });
    if (result instanceof Promise) result.then((m) => (instance = m), reject);
    else instance = result;
  });
}

/* ---------- HEIC (libheif + libde265) ---------- */

interface HeifImage {
  get_width(): number;
  get_height(): number;
  is_primary(): boolean;
  display(target: { data: Uint8ClampedArray; width: number; height: number }, done: (r: unknown) => void): void;
}
interface Libheif {
  HeifDecoder: new () => { decoder: number; decode(b: Uint8Array): HeifImage[] };
  heif_context_free(ctx: number): void;
}

let heif: Promise<Libheif> | null = null;

export async function decodeHeic(module: WebAssembly.Module, bytes: Uint8Array): Promise<Pixels> {
  heif ??= import('libheif-js/libheif-wasm/libheif.js').then((m) => start<Libheif>(m.default as unknown as Factory, module));
  const lib = await heif;
  const decoder = new lib.HeifDecoder();
  try {
    const images = decoder.decode(bytes);
    if (!images.length) throw new Error('could not read this HEIC file');
    const img = images.find((i) => i.is_primary()) ?? images[0];
    const width = img.get_width();
    const height = img.get_height();
    if (width * height > 100_000_000) throw new Error(`image is ${width}x${height}; the limit is 100 megapixels`);
    const data = new Uint8ClampedArray(width * height * 4);
    const ok = await new Promise((r) => img.display({ data, width, height }, r));
    if (!ok) throw new Error('could not decode this HEIC image');
    return { data: new Uint8Array(data.buffer), width, height };
  } finally {
    if (decoder.decoder) lib.heif_context_free(decoder.decoder);
  }
}

/* ---------- AVIF (libavif + dav1d / aom) ---------- */

interface AvifDec { decode(b: ArrayBuffer, bitDepth: number): ImageData | null }
interface AvifEnc { encode(d: Uint8Array, w: number, h: number, o: Record<string, unknown>): Uint8Array | null }

let avifDec: Promise<AvifDec> | null = null;
let avifEnc: Promise<AvifEnc> | null = null;

export async function decodeAvif(module: WebAssembly.Module, bytes: Uint8Array): Promise<Pixels> {
  avifDec ??= import('@jsquash/avif/codec/dec/avif_dec.js').then((m) => start<AvifDec>(m.default as unknown as Factory, module));
  const copy = bytes.slice().buffer;
  const img = (await avifDec).decode(copy, 8);
  if (!img) throw new Error('could not decode this AVIF image');
  return { data: new Uint8Array(img.data.buffer), width: img.width, height: img.height };
}

/** Quality 1-100; 100 is lossless. Speed 8 of 10: a fair trade in wasm. */
export async function encodeAvif(module: WebAssembly.Module, px: Pixels, quality: number): Promise<Uint8Array> {
  avifEnc ??= import('@jsquash/avif/codec/enc/avif_enc.js').then((m) => start<AvifEnc>(m.default as unknown as Factory, module));
  const { defaultOptions } = await import('@jsquash/avif/meta.js');
  const lossless = quality >= 100;
  const opts = {
    ...defaultOptions,
    quality: lossless ? 100 : quality,
    qualityAlpha: -1,
    speed: 8,
    subsample: lossless ? 3 : 1,
    lossless,
  };
  const out = (await avifEnc).encode(px.data, px.width, px.height, opts);
  if (!out) throw new Error('could not encode AVIF');
  return new Uint8Array(out);
}

/* ---------- WebP (libwebp) ---------- */

let webpReady: Promise<unknown> | null = null;

export async function encodeWebpLossy(module: WebAssembly.Module, px: Pixels, quality: number): Promise<Uint8Array> {
  webpReady ??= initWebp(module);
  await webpReady;
  const data = new Uint8ClampedArray(px.data.buffer as ArrayBuffer, px.data.byteOffset, px.data.byteLength);
  return new Uint8Array(await encodeWebp(new ImageData(data, px.width, px.height), { quality }));
}

/**
 * Imports each codec's JS glue without starting it. The glue's file names
 * exist only in this worker's build, so this is how "save for offline use"
 * gets the service worker to keep them.
 */
export async function prefetchGlue(codecs: string[]): Promise<void> {
  const glue: Record<string, () => Promise<unknown>[]> = {
    heif: () => [import('libheif-js/libheif-wasm/libheif.js')],
    avifDec: () => [import('@jsquash/avif/codec/dec/avif_dec.js')],
    avifEnc: () => [import('@jsquash/avif/codec/enc/avif_enc.js'), import('@jsquash/avif/meta.js')],
    // @jsquash/webp picks one of the two at run time.
    webp: () => [import('@jsquash/webp/codec/enc/webp_enc_simd.js'), import('@jsquash/webp/codec/enc/webp_enc.js')],
  };
  await Promise.all(codecs.flatMap((c) => glue[c]?.() ?? []));
}
