/// <reference lib="webworker" />
// Image pipeline: decode -> pixels -> encode. The Rust engine does both ends
// for common formats; outside codecs plug in where Rust has no decoder
// (HEIC, AVIF, PDF) or a better encoder exists (lossy WebP, AVIF).
// Two workers run it: with the plain Rust build, and with the one that
// draws SVG text (see image.worker.ts and svg-text.worker.ts).
import { zipSync } from 'fflate';

import type { Rgba } from '../engines/image-rs/pkg/image_rs_engine.js';
import { compileWasm, type WorkerRequest, type WorkerResponse } from '../engines/pool';
import type { ConvertOpts } from '../engines/types';
import { FORMATS, type Fmt } from '../formats';
import { decodeAvif, decodeHeic, encodeAvif, encodeWebpLossy, type Pixels, prefetchGlue } from './codecs';

/** The Rust engine's exports, the same in both builds. */
export interface Rust {
  initSync(o: { module: WebAssembly.Module }): unknown;
  convert(b: Uint8Array, from: string, to: string, q: number, w: number, h: number): Uint8Array;
  decodeRgba(b: Uint8Array, from: string, w: number, h: number): Rgba;
  encodeRgba(d: Uint8Array, w: number, h: number, to: string, q: number, mw: number, mh: number): Uint8Array;
  resizeRgba(d: Uint8Array, w: number, h: number, mw: number, mh: number): Rgba;
  addFont?(data: Uint8Array): number;
}

const scope = self as unknown as DedicatedWorkerGlobalScope;
let ready = false;
let rust: Rust;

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

interface Result {
  output: Uint8Array;
  parts?: number;
}

/** Pixels (already sized) to the target format. */
async function encodePixels(px: Pixels, to: string, quality: number): Promise<Uint8Array> {
  if (to === 'avif') return encodeAvif(await need('avifEnc'), px, quality || 60);
  if (to === 'webp' && quality > 0 && quality < 100) return encodeWebpLossy(await need('webp'), px, quality);
  return rust.encodeRgba(px.data, px.width, px.height, to, quality, 0, 0);
}

/** Several files as one zip; one file as itself. */
function bundle(files: [string, Uint8Array][]): Result {
  if (files.length === 1) return { output: files[0][1] };
  // Pictures and PDFs are already compressed.
  return { output: zipSync(Object.fromEntries(files), { level: 0 }), parts: files.length };
}

const pageName = (i: number, count: number, ext: string) => `page-${String(i + 1).padStart(String(count).length, '0')}.${ext}`;

async function run(input: Uint8Array, from: string, to: string, o: ConvertOpts): Promise<Result> {
  const quality = o.quality ?? 0;
  const maxW = o.maxWidth ?? 0;
  const maxH = o.maxHeight ?? 0;

  if (from === 'pdf') {
    const pdfium = await import('./pdfium');
    const mod = await need('pdfium');
    if (to === 'pdf') {
      const pages = await pdfium.splitPages(mod, input);
      return bundle(pages.map((p, i) => [pageName(i, pages.length, 'pdf'), p]));
    }
    const files: [string, Uint8Array][] = [];
    await pdfium.renderPages(mod, input, { maxWidth: maxW, maxHeight: maxH }, async (page, i, count) => {
      files.push([pageName(i, count, FORMATS[to as Fmt].ext), await encodePixels(page, to, quality)]);
    });
    return bundle(files);
  }

  const lossyWebp = to === 'webp' && quality > 0 && quality < 100;
  const outside = lossyWebp || to === 'avif';

  // Decode
  let px: Pixels;
  if (from === 'heic') px = await decodeHeic(await need('heif'), input);
  else if (from === 'avif') px = await decodeAvif(await need('avifDec'), input);
  else if (outside) px = fromRust(rust.decodeRgba(input, from, maxW, maxH));
  else return { output: rust.convert(input, from, to, quality, maxW, maxH) }; // all-Rust fast path

  // Encode
  if (!outside) return { output: rust.encodeRgba(px.data, px.width, px.height, to, quality, maxW, maxH) };
  if ((from === 'heic' || from === 'avif') && (maxW || maxH)) {
    px = fromRust(rust.resizeRgba(px.data, px.width, px.height, maxW, maxH));
  }
  return { output: await encodePixels(px, to, quality) };
}

/** Images and PDFs, in order, as one PDF. */
async function combine(inputs: Uint8Array[], froms: string[]): Promise<Result> {
  const pdfs: Uint8Array[] = [];
  for (const [i, input] of inputs.entries()) {
    const from = froms[i];
    if (from === 'pdf') pdfs.push(input);
    else if (from === 'heic' || from === 'avif') {
      const px = from === 'heic' ? await decodeHeic(await need('heif'), input) : await decodeAvif(await need('avifDec'), input);
      pdfs.push(rust.encodeRgba(px.data, px.width, px.height, 'pdf', 0, 0, 0));
    } else pdfs.push(rust.convert(input, from, 'pdf', 0, 0, 0));
  }
  const pdfium = await import('./pdfium');
  return { output: await pdfium.mergePdfs(await need('pdfium'), pdfs) };
}

/** Starts the worker with one Rust build. Font files (`urls` named `font:…`) are loaded at start. */
export function startPipeline(build: Rust) {
  rust = build;
  scope.onmessage = onMessage;
}

async function onMessage(e: MessageEvent<WorkerRequest>) {
  const m = e.data;
  try {
    if (m.type === 'prefetch') {
      await Promise.all([prefetchGlue(m.codecs), m.codecs.includes('pdfium') && import('./pdfium')]);
      reply({ id: m.id, ok: true });
      return;
    }
    if (m.type === 'init') {
      if (!ready) {
        Object.assign(modules, m.modules);
        urls = m.urls ?? {};
        rust.initSync({ module: await need('image') });
        const fonts = Object.entries(urls).filter(([k]) => k.startsWith('font:'));
        await Promise.all(
          fonts.map(async ([, url]) => {
            const res = await fetch(url);
            if (!res.ok) throw new Error('could not download the fonts for SVG text');
            rust.addFont?.(new Uint8Array(await res.arrayBuffer()));
          }),
        );
      }
      ready = true;
      reply({ id: m.id, ok: true });
      return;
    }
    if (!ready) throw new Error('converter not initialised');
    const r =
      m.type === 'combine'
        ? await combine(m.inputs.map((b) => new Uint8Array(b)), m.froms)
        : await run(new Uint8Array(m.input), m.from, m.to, m.opts);
    reply({ id: m.id, ok: true, output: r.output, parts: r.parts }, [r.output.buffer]);
  } catch (err) {
    // A RuntimeError is a wasm trap (e.g. out of memory): this instance is
    // no longer trustworthy, so the pool replaces the worker.
    const fatal = err instanceof WebAssembly.RuntimeError;
    const message = err instanceof Error ? err.message : String(err);
    reply({ id: m.id, ok: false, error: fatal ? `the converter crashed (${message})` : message, fatal });
  }
}
