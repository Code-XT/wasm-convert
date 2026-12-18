/// <reference lib="webworker" />
import { convert, decodeRgba, initSync } from '../engines/image-rs/pkg/image_rs_engine.js';
import encodeWebp, { init as initWebp } from '@jsquash/webp/encode';
import type { WorkerRequest, WorkerResponse } from '../engines/pool';
import type { ConvertOpts } from '../engines/types';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let ready = false;

function reply(msg: WorkerResponse, transfer: Transferable[] = []) {
  scope.postMessage(msg, transfer);
}

/**
 * Lossy WebP goes through libwebp: Rust decodes and resizes, libwebp encodes.
 * Quality 100 means lossless, which the Rust encoder handles.
 */
async function run(input: Uint8Array, from: string, to: string, o: ConvertOpts): Promise<Uint8Array> {
  const quality = o.quality ?? 0;
  const maxW = o.maxWidth ?? 0;
  const maxH = o.maxHeight ?? 0;
  if (to === 'webp' && quality > 0 && quality < 100) {
    const rgba = decodeRgba(input, from, maxW, maxH);
    const { width, height } = rgba;
    const data = new Uint8ClampedArray(rgba.takeData().buffer as ArrayBuffer);
    rgba.free();
    const out = await encodeWebp(new ImageData(data, width, height), { quality });
    return new Uint8Array(out);
  }
  return convert(input, from, to, quality, maxW, maxH);
}

scope.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      if (!ready) {
        initSync({ module: m.modules.image });
        await initWebp(m.modules.webp);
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
