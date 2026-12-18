// Every image engine runs the same pipeline worker; they differ in which
// codecs they compile up front (their download) and which they may need.
import imageUrl from './image-rs/pkg/image_rs_engine_bg.wasm?url';
import webpSimdUrl from '@jsquash/webp/codec/enc/webp_enc_simd.wasm?url';
import webpPlainUrl from '@jsquash/webp/codec/enc/webp_enc.wasm?url';
import heifUrl from 'libheif-js/libheif-wasm/libheif.wasm?url';
import avifDecUrl from '@jsquash/avif/codec/dec/avif_dec.wasm?url';
import avifEncUrl from '@jsquash/avif/codec/enc/avif_enc.wasm?url';
import pdfiumUrl from '@embedpdf/pdfium/pdfium.wasm?url';
import workerUrl from '../workers/image.worker.ts?worker&url';
import textWorkerUrl from '../workers/svg-text.worker.ts?worker&url';
import imageTextUrl from './image-rs/pkg-text/image_rs_text_bg.wasm?url';
import sansUrl from './svg-text/fonts/NotoSans-Regular.ttf?url';
import sansBoldUrl from './svg-text/fonts/NotoSans-Bold.ttf?url';
import serifUrl from './svg-text/fonts/NotoSerif-Regular.ttf?url';
import monoUrl from './svg-text/fonts/NotoSansMono-Regular.ttf?url';

import { defaultConcurrency } from '../queue';
import { compileWasm, hasSimd, WorkerPool } from './pool';
import type { Engine, EngineAdapter } from './types';

const CODECS = {
  image: imageUrl,
  webp: hasSimd ? webpSimdUrl : webpPlainUrl,
  heif: heifUrl,
  avifDec: avifDecUrl,
  avifEnc: avifEncUrl,
  pdfium: pdfiumUrl,
};
export type Codec = keyof typeof CODECS;

const FONTS = { 'font:sans': sansUrl, 'font:sans-bold': sansBoldUrl, 'font:serif': serifUrl, 'font:mono': monoUrl };

/**
 * `text`: run the Rust build that draws SVG text, and load the fonts.
 */
export function imagePipeline(upfront: Codec[], onDemand: Codec[], workers = defaultConcurrency(), text = false): EngineAdapter {
  const url = (c: Codec) => (text && c === 'image' ? imageTextUrl : CODECS[c]);
  const worker = text ? textWorkerUrl : workerUrl;
  const fonts: Record<string, string> = text ? FONTS : {};
  return {
    assetUrls: () => [worker, ...upfront.map(url), ...Object.values(fonts)],
    saveExtras: () =>
      new Promise<void>((resolve, reject) => {
        // A throwaway worker: importing glue starts nothing, and no wasm loads.
        const w = new Worker(worker, { type: 'module' });
        const done = (fn: () => void) => {
          w.terminate();
          fn();
        };
        w.onmessage = (e: MessageEvent<{ ok: boolean; error?: string }>) =>
          done(() => (e.data.ok ? resolve() : reject(new Error(e.data.error))));
        w.onerror = () => done(() => reject(new Error('could not save the converter for offline use')));
        w.postMessage({ id: 1, type: 'prefetch', codecs: [...upfront, ...onDemand] });
      }),
    async load(): Promise<Engine> {
      const compiled = await Promise.all(upfront.map((c) => compileWasm(url(c))));
      const modules = Object.fromEntries(upfront.map((c, i) => [c, compiled[i]]));
      const urls = { ...Object.fromEntries(onDemand.map((c) => [c, CODECS[c]])), ...fonts };
      const pool = new WorkerPool(worker, modules, workers, urls);
      await pool.warm();
      return {
        async convert({ file, from, to, opts }) {
          return pool.convert(await file.arrayBuffer(), from, to, opts);
        },
        async combine(files) {
          const inputs = await Promise.all(files.map((f) => f.file.arrayBuffer()));
          return pool.combine(inputs, files.map((f) => f.from));
        },
      };
    },
  };
}
