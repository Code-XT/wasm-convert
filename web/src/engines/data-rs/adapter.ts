import wasmUrl from './pkg/data_rs_engine_bg.wasm?url';
import workerUrl from '../../workers/data.worker.ts?worker&url';

import { compileWasm, WorkerPool } from '../pool';
import type { Engine } from '../types';

export const assetUrls = () => [workerUrl, wasmUrl];

export async function load(): Promise<Engine> {
  const data = await compileWasm(wasmUrl);
  // Text conversions are fast: two workers are plenty.
  const pool = new WorkerPool(workerUrl, { data }, 2);
  await pool.warm();
  return {
    async convert({ file, from, to, opts }) {
      return pool.convert(await file.arrayBuffer(), from, to, opts);
    },
  };
}
