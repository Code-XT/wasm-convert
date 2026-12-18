import { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';
import stCoreUrl from '@ffmpeg/core?url';
import stWasmUrl from '@ffmpeg/core/wasm?url';
import mtCoreUrl from '@ffmpeg/core-mt?url';
import mtWasmUrl from '@ffmpeg/core-mt/wasm?url';
import mtWorkerUrl from '@ffmpeg/core-mt/worker?url&no-inline';

import { FORMATS } from '../../formats';
import { Queue } from '../../queue';
import type { Engine } from '../types';
import { buildArgs, gifPaletteArgs, lastError, parseProbe, threadArgs } from './args';

/**
 * Threads need SharedArrayBuffer, which browsers only allow on a
 * cross-origin isolated page (served with COOP and COEP headers; see the
 * README). Elsewhere the single-threaded build is used: same codecs, slower.
 */
export const threaded = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;

const core = threaded
  ? { coreURL: mtCoreUrl, wasmURL: mtWasmUrl, workerURL: mtWorkerUrl }
  : { coreURL: stCoreUrl, wasmURL: stWasmUrl };

export const assetUrls = () => Object.values(core);

/** ffmpeg.wasm addresses at most 2 GB, and needs room to work. */
const MAX_INPUT = 1.5 * 1024 ** 3;

let instance: Promise<FFmpeg> | null = null;
let log: string[] = [];

function get(): Promise<FFmpeg> {
  instance ??= (async () => {
    const ff = new FFmpeg();
    ff.on('log', ({ message }) => {
      log.push(message);
      if (log.length > 400) log.splice(0, 200);
    });
    await ff.load(core);
    return ff;
  })();
  instance.catch(() => (instance = null));
  return instance;
}

/** Stops everything: the only way to interrupt a running ffmpeg. */
async function reset() {
  const old = instance;
  instance = null;
  if (old) (await old.catch(() => null))?.terminate();
}

let jobs = 0;

export async function load(): Promise<Engine> {
  await get();
  // One ffmpeg instance does one job at a time.
  const queue = new Queue(1);

  return {
    convert({ file, from, to, opts, onProgress, signal }) {
      return queue.add(async () => {
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (file.size > MAX_INPUT) throw new Error('this file is too large to convert in the browser (limit 1.5 GB)');

        const ff = await get();
        const dir = `/job${++jobs}`;
        // A neutral name: ffmpeg reads "a:b.mp4" as a protocol prefix.
        const input = `${dir}/input.${FORMATS[from].ext}`;
        const output = `/out${jobs}.${FORMATS[to].ext}`;
        const palette = `/palette${jobs}.png`;

        let aborted = false;
        const onAbort = () => {
          aborted = true;
          void reset();
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        // Where the running pass sits in the job's overall progress.
        let span = [0, 1];
        const progress = ({ progress }: { progress: number }) => {
          if (progress >= 0 && progress <= 1) onProgress?.(span[0] + progress * (span[1] - span[0]));
        };
        try {
          // WORKERFS reads the file in place: no copy into wasm memory.
          await ff.createDir(dir);
          await ff.mount(FFFSType.WORKERFS, { blobs: [{ name: `input.${FORMATS[from].ext}`, data: file }] }, dir);

          log = [];
          await ff.exec(['-hide_banner', '-i', input]);
          const probe = parseProbe(log.join('\n'));
          if (!probe.video && !probe.audio) throw new Error('no audio or video found in this file');
          if (FORMATS[to].category === 'audio' && !probe.audio) throw new Error('this video has no sound to extract');

          const t = threaded ? threadArgs(navigator.hardwareConcurrency || 4) : { input: [], output: [] };
          const run = async (args: string[], start: number, end: number) => {
            span = [start, end];
            log = [];
            const code = await ff.exec(['-hide_banner', '-y', ...t.input, '-i', input, ...args, ...t.output]);
            if (aborted) throw new DOMException('Cancelled', 'AbortError');
            if (code !== 0) throw new Error(lastError(log));
          };
          ff.on('progress', progress);
          if (to === 'gif') {
            // Two passes keep memory flat: the palette first, then the frames.
            await run([...gifPaletteArgs(opts), palette], 0, 0.4);
            await run(['-i', palette, ...buildArgs(from, to, opts, probe), output], 0.4, 1);
          } else {
            await run([...buildArgs(from, to, opts, probe), output], 0, 1);
          }
          ff.off('progress', progress);

          const data = await ff.readFile(output);
          if (typeof data === 'string') throw new Error('unexpected text output');
          onProgress?.(1);
          return data;
        } catch (err) {
          if (aborted) throw new DOMException('Cancelled', 'AbortError');
          throw err;
        } finally {
          signal?.removeEventListener('abort', onAbort);
          if (!aborted) {
            ff.off('progress', progress);
            await ff.unmount(dir).catch(() => {});
            await ff.deleteDir(dir).catch(() => {});
            await ff.deleteFile(output).catch(() => {});
            await ff.deleteFile(palette).catch(() => {});
          }
        }
      });
    },
  };
}
