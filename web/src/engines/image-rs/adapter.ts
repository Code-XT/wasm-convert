import wasmUrl from './pkg/image_rs_engine_bg.wasm?url';
import webpSimdUrl from '@jsquash/webp/codec/enc/webp_enc_simd.wasm?url';
import webpUrl from '@jsquash/webp/codec/enc/webp_enc.wasm?url';
import workerUrl from '../../workers/image.worker.ts?worker&url';

import { defaultConcurrency } from '../../queue';
import { compileWasm, hasSimd, WorkerPool } from '../pool';
import type { Engine } from '../types';

const webpWasm = hasSimd ? webpSimdUrl : webpUrl;

export const assetUrls = () => [workerUrl, wasmUrl, webpWasm];

export async function load(): Promise<Engine> {
  const [image, webp] = await Promise.all([compileWasm(wasmUrl), compileWasm(webpWasm)]);
  const pool = new WorkerPool(workerUrl, { image, webp }, defaultConcurrency());
  await pool.warm();

  return {
    async convert({ file, from, to, opts }) {
      return pool.convert(await file.arrayBuffer(), from, to, opts);
    },
  };
}
