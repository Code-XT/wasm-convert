import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { ENGINES } from '../../src/engines/manifest';
import type { ConversionGroup, EngineSpec } from '../../src/engines/types';
import { FORMATS, outputName } from '../../src/formats';
import { Queue } from '../../src/queue';
import { allReadable, engineFor, readersOf, targetsFor, usesQuality } from '../../src/registry';
import { uniqueName, zipFiles } from '../../src/zip';

const fake = (id: string, conversions: ConversionGroup[]): EngineSpec => ({
  id, label: id, approxBytes: 1, conversions, qualityFor: ['jpeg', 'mp4'],
  adapter: () => Promise.reject(new Error('not in tests')),
});
const engines = [
  fake('img', [{ from: ['png', 'gif'], to: ['png', 'jpeg', 'webp', 'gif'] }]),
  fake('text', [{ from: ['json', 'yaml'], to: ['json', 'yaml'] }, { from: ['md'], to: ['html'] }]),
  fake('av', [{ from: ['gif'], to: ['mp4', 'webp', 'gif'], needs: 'animated' }]),
  fake('fonts', [{ from: ['svg'], to: ['png'], needs: 'text' }]),
  fake('svg', [{ from: ['svg'], to: ['png'] }]),
];

describe('registry', () => {
  it('sends SVGs with text to the font engine only when text should be drawn', () => {
    expect(engineFor({ format: 'svg', text: true }, 'png', engines)?.id).toBe('fonts');
    expect(engineFor({ format: 'svg' }, 'png', engines)?.id).toBe('svg');
  });

  it('lists targets per conversion group, not as a cross product', () => {
    expect(targetsFor('json', engines)).toEqual(['json', 'yaml']);
    expect(targetsFor('md', engines)).toEqual(['html']);
    expect(targetsFor('png', engines)).toEqual(['png', 'jpeg', 'gif', 'webp']);
  });

  it('adds animation-only targets for animated input', () => {
    expect(targetsFor({ format: 'gif' }, engines)).not.toContain('mp4');
    expect(targetsFor({ format: 'gif', animated: true }, engines)).toContain('mp4');
  });

  it('prefers the animation engine when both can do it', () => {
    expect(engineFor({ format: 'gif' }, 'webp', engines)?.id).toBe('img');
    expect(engineFor({ format: 'gif', animated: true }, 'webp', engines)?.id).toBe('av');
    expect(engineFor({ format: 'gif', animated: true }, 'png', engines)?.id).toBe('img');
    expect(engineFor('md', 'json', engines)).toBeNull();
  });

  it('finds readers and readable formats', () => {
    expect(readersOf('yaml', engines).map((e) => e.id)).toEqual(['text']);
    expect(readersOf({ format: 'gif', animated: true }, engines).map((e) => e.id)).toEqual(['img', 'av']);
    expect(allReadable(engines)).toEqual(['png', 'gif', 'svg', 'json', 'yaml', 'md']);
  });

  it('knows when quality applies', () => {
    expect(usesQuality('png', 'jpeg', engines)).toBe(true);
    expect(usesQuality('png', 'webp', engines)).toBe(false);
    expect(usesQuality({ format: 'gif', animated: true }, 'mp4', engines)).toBe(true);
  });

  it('the real manifest only uses known formats, and categories line up', () => {
    for (const e of ENGINES) {
      for (const g of e.conversions) for (const f of [...g.from, ...g.to]) expect(FORMATS[f], `${e.id}: ${f}`).toBeDefined();
      for (const f of e.qualityFor) expect(FORMATS[f]).toBeDefined();
    }
    expect(targetsFor('mkv')).toEqual(expect.arrayContaining(['mp4', 'gif', 'mp3']));
    expect(targetsFor('flac')).not.toContain('mp4');
  });
});

describe('Queue', () => {
  it('never runs more than the limit at once, and keeps order', async () => {
    const q = new Queue(2);
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const tasks = [0, 1, 2, 3, 4].map((i) =>
      q.add(async () => {
        started.push(i);
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return i * 10;
      }),
    );
    expect(await Promise.all(tasks)).toEqual([0, 10, 20, 30, 40]);
    expect(peak).toBe(2);
    expect(started).toEqual([0, 1, 2, 3, 4]);
  });

  it('keeps going after a task fails', async () => {
    const q = new Queue(1);
    const bad = q.add(() => Promise.reject(new Error('boom')));
    const good = q.add(async () => 'ok');
    await expect(bad).rejects.toThrow('boom');
    expect(await good).toBe('ok');
    expect(q.active).toBe(0);
  });
});

describe('names and zip', () => {
  it('builds output names', () => {
    expect(outputName('holiday.photo.PNG', 'jpeg')).toBe('holiday.photo.jpg');
    expect(outputName('noext', 'webp')).toBe('noext.webp');
    expect(outputName('clip.mov', 'mkv')).toBe('clip.mkv');
  });

  it('never repeats a name inside the zip', async () => {
    const used = new Set<string>();
    expect(['a.png', 'a.png', 'a.png'].map((n) => uniqueName(n, used))).toEqual(['a.png', 'a (2).png', 'a (3).png']);

    const blob = await zipFiles([
      { name: 'x.webp', blob: new Blob([new Uint8Array([1, 2])]) },
      { name: 'x.webp', blob: new Blob([new Uint8Array([3])]) },
    ]);
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(['x (2).webp', 'x.webp']);
    expect([...files['x (2).webp']]).toEqual([3]);
  });
});
