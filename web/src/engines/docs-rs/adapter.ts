import wasmUrl from './pkg/docs_rs_engine_bg.wasm?url';
import workerUrl from '../../workers/docs.worker.ts?worker&url';

import { compileWasm, WorkerPool } from '../pool';
import type { Engine } from '../types';

export const assetUrls = () => [workerUrl, wasmUrl];

export async function load(): Promise<Engine> {
  const docs = await compileWasm(wasmUrl);
  const pool = new WorkerPool(workerUrl, { docs }, 2);
  await pool.warm();
  return {
    async convert({ file, from, to, opts }) {
      return pool.convert(await file.arrayBuffer(), from, to, opts);
    },
  };
}
