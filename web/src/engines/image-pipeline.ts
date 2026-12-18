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

export function imagePipeline(upfront: Codec[], onDemand: Codec[], workers = defaultConcurrency()): EngineAdapter {
  return {
    assetUrls: () => [workerUrl, ...upfront.map((c) => CODECS[c])],
    async load(): Promise<Engine> {
      const compiled = await Promise.all(upfront.map((c) => compileWasm(CODECS[c])));
      const modules = Object.fromEntries(upfront.map((c, i) => [c, compiled[i]]));
      const urls = Object.fromEntries(onDemand.map((c) => [c, CODECS[c]]));
      const pool = new WorkerPool(workerUrl, modules, workers, urls);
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
