/// <reference lib="webworker" />
import { convert, initSync } from '../engines/data-rs/pkg/data_rs_engine.js';
import type { WorkerRequest, WorkerResponse } from '../engines/pool';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let ready = false;

scope.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      if (!ready) initSync({ module: m.modules.data });
      ready = true;
      scope.postMessage({ id: m.id, ok: true } satisfies WorkerResponse);
      return;
    }
    if (!ready) throw new Error('converter not initialised');
    if (m.type !== 'convert') throw new Error(`unsupported request: ${m.type}`);
    const output = convert(new Uint8Array(m.input), m.from, m.to, m.opts.pretty ?? true);
    scope.postMessage({ id: m.id, ok: true, output } satisfies WorkerResponse, [output.buffer]);
  } catch (err) {
    const fatal = err instanceof WebAssembly.RuntimeError;
    const message = err instanceof Error ? err.message : String(err);
    scope.postMessage({ id: m.id, ok: false, error: message, fatal } satisfies WorkerResponse);
  }
};
