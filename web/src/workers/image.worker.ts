/// <reference lib="webworker" />
// Image pipeline: decode -> pixels -> encode. The Rust engine does both ends
// for common formats; outside codecs plug in where Rust has no decoder
// (HEIC, AVIF) or a better encoder exists (lossy WebP, AVIF).
import { convert, decodeRgba, encodeRgba, initSync, resizeRgba, type Rgba } from '../engines/image-rs/pkg/image_rs_engine.js';
import { compileWasm, type WorkerRequest, type WorkerResponse } from '../engines/pool';
import type { ConvertOpts } from '../engines/types';
import { decodeAvif, decodeHeic, encodeAvif, encodeWebpLossy, type Pixels } from './codecs';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let ready = false;

/** Compiled modules: given at start, or compiled here on first need from a URL. */
const modules: Record<string, WebAssembly.Module | Promise<WebAssembly.Module>> = {};
let urls: Record<string, string> = {};

async function need(name: string): Promise<WebAssembly.Module> {
  if (!modules[name]) {
    const url = urls[name];
    if (!url) throw new Error(`this converter can't handle that file (no ${name} codec)`);
    modules[name] = compileWasm(url);
  }
  return modules[name];
}

function reply(msg: WorkerResponse, transfer: Transferable[] = []) {
  scope.postMessage(msg, transfer);
}

const fromRust = (r: Rgba): Pixels => {
  const px = { width: r.width, height: r.height, data: r.takeData() };
  r.free();
  return px;
};

async function run(input: Uint8Array, from: string, to: string, o: ConvertOpts): Promise<Uint8Array> {
  const quality = o.quality ?? 0;
  const maxW = o.maxWidth ?? 0;
  const maxH = o.maxHeight ?? 0;
  const lossyWebp = to === 'webp' && quality > 0 && quality < 100;
  const outside = lossyWebp || to === 'avif';

  // Decode
  let px: Pixels | null = null;
  if (from === 'heic') px = await decodeHeic(await need('heif'), input);
  else if (from === 'avif') px = await decodeAvif(await need('avifDec'), input);
  else if (outside) px = fromRust(decodeRgba(input, from, maxW, maxH));
  else return convert(input, from, to, quality, maxW, maxH); // all-Rust fast path

  // Encode
  if (!outside) return encodeRgba(px.data, px.width, px.height, to, quality, maxW, maxH);
  if (from === 'heic' || from === 'avif') {
    if (maxW || maxH) px = fromRust(resizeRgba(px.data, px.width, px.height, maxW, maxH));
  }
  if (to === 'avif') return encodeAvif(await need('avifEnc'), px, quality || 60);
  return encodeWebpLossy(await need('webp'), px, quality);
}

scope.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      if (!ready) {
        Object.assign(modules, m.modules);
        urls = m.urls ?? {};
        initSync({ module: await need('image') });
      }
      ready = true;
      reply({ id: m.id, ok: true });
      return;
    }
    if (!ready) throw new Error('converter not initialised');
    const output = await run(new Uint8Array(m.input), m.from, m.to, m.opts);
    reply({ id: m.id, ok: true, output }, [output.buffer]);
  } catch (err) {
    // A RuntimeError is a wasm trap (e.g. out of memory): this instance is
    // no longer trustworthy, so the pool replaces the worker.
    const fatal = err instanceof WebAssembly.RuntimeError;
    const message = err instanceof Error ? err.message : String(err);
    reply({ id: m.id, ok: false, error: fatal ? `the converter crashed (${message})` : message, fatal });
  }
};
