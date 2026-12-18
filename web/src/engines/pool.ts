import { Queue } from '../queue';
import type { ConvertOpts, ConvertOutput } from './types';

/** Messages every engine worker understands. */
export type WorkerRequest =
  | { id: number; type: 'init'; modules: Record<string, WebAssembly.Module>; urls?: Record<string, string> }
  | { id: number; type: 'convert'; input: ArrayBuffer; from: string; to: string; opts: ConvertOpts }
  | { id: number; type: 'combine'; inputs: ArrayBuffer[]; froms: string[] }
  /** Image workers: import the codecs' JS glue without starting them, for the offline cache. */
  | { id: number; type: 'prefetch'; codecs: string[] };

export type WorkerResponse =
  /** `parts` > 1: the output is a zip of that many files (pages). */
  | { id: number; ok: true; output?: Uint8Array; parts?: number }
  | { id: number; ok: false; error: string; fatal: boolean };

type Done = Extract<WorkerResponse, { ok: true }>;
type Pending = { resolve: (r: Done) => void; reject: (e: Error) => void };

let nextId = 1;

/** One worker with one wasm instance; it handles one job at a time. */
class Slot {
  readonly worker: Worker;
  readonly ready: Promise<unknown>;
  dead = false;
  private pending = new Map<number, Pending>();

  constructor(url: string, modules: Record<string, WebAssembly.Module>, urls: Record<string, string>) {
    this.worker = new Worker(url, { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const m = e.data;
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m);
      else {
        if (m.fatal) this.kill();
        p.reject(new Error(m.error));
      }
    };
    this.worker.onerror = (e) => {
      e.preventDefault();
      this.kill(new Error(e.message || 'the converter stopped unexpectedly'));
    };
    this.ready = this.call({ id: 0, type: 'init', modules, urls });
  }

  call(msg: WorkerRequest, transfer: Transferable[] = []): Promise<Done> {
    if (this.dead) return Promise.reject(new Error('the converter stopped unexpectedly'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id }, transfer);
    });
  }

  kill(err?: Error) {
    this.dead = true;
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(err ?? new Error('the converter stopped'));
    this.pending.clear();
  }
}

/**
 * Up to `size` workers sharing compiled wasm modules (compiled once on the
 * main thread, then handed to each worker, so nothing downloads twice).
 * A worker whose wasm crashed is thrown away and replaced on the next job.
 */
export class WorkerPool {
  private slots: Slot[] = [];
  private idle: Slot[] = [];
  private queue: Queue;

  /**
   * `modules` are compiled up front and shared; `urls` name modules a worker
   * compiles itself only if a job needs them.
   */
  constructor(
    private url: string,
    private modules: Record<string, WebAssembly.Module>,
    size: number,
    private urls: Record<string, string> = {},
  ) {
    this.queue = new Queue(size);
  }

  /** Starts the first worker now, so the worker file is fetched and cached. */
  async warm(): Promise<void> {
    const slot = this.take();
    try {
      await slot.ready;
    } finally {
      this.give(slot);
    }
  }

  convert(input: ArrayBuffer, from: string, to: string, opts: ConvertOpts): Promise<ConvertOutput> {
    return this.run({ id: 0, type: 'convert', input, from, to, opts }, [input]);
  }

  /** Several inputs into one output (merging into a PDF). */
  async combine(inputs: ArrayBuffer[], froms: string[]): Promise<Uint8Array> {
    const out = await this.run({ id: 0, type: 'combine', inputs, froms }, inputs);
    return out instanceof Uint8Array ? out : out.data;
  }

  private run(msg: WorkerRequest, transfer: Transferable[]): Promise<ConvertOutput> {
    return this.queue.add(async () => {
      const slot = this.take();
      try {
        await slot.ready;
        const { output, parts } = await slot.call(msg, transfer);
        if (!output) throw new Error('the converter returned nothing');
        return parts && parts > 1 ? { data: output, parts } : output;
      } finally {
        this.give(slot);
      }
    });
  }

  private take(): Slot {
    const s = this.idle.pop() ?? new Slot(this.url, this.modules, this.urls);
    if (!this.slots.includes(s)) this.slots.push(s);
    return s;
  }

  private give(slot: Slot) {
    if (slot.dead) this.slots = this.slots.filter((s) => s !== slot);
    else this.idle.push(slot);
  }
}

const compiled = new Map<string, Promise<WebAssembly.Module>>();

/** Fetches and compiles a wasm file, once per URL (engines share some). */
export function compileWasm(url: string): Promise<WebAssembly.Module> {
  let p = compiled.get(url);
  if (!p) {
    p = compileOnce(url);
    p.catch(() => compiled.delete(url));
    compiled.set(url, p);
  }
  return p;
}

async function compileOnce(url: string): Promise<WebAssembly.Module> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`could not download the converter (${res.status})`);
  if (WebAssembly.compileStreaming && res.headers.get('content-type')?.startsWith('application/wasm')) {
    return WebAssembly.compileStreaming(res);
  }
  return WebAssembly.compile(await res.arrayBuffer());
}

/** WebAssembly SIMD support (the same probe wasm-feature-detect uses). */
export const hasSimd = (() => {
  try {
    return WebAssembly.validate(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]),
    );
  } catch {
    return false;
  }
})();
