// Runs the real compiled engines in Node, to catch drift between the wasm
// builds and the manifest the UI is built from.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

import * as data from '../../src/engines/data-rs/pkg/data_rs_engine.js';
import * as docs from '../../src/engines/docs-rs/pkg/docs_rs_engine.js';
import * as image from '../../src/engines/image-rs/pkg/image_rs_engine.js';
import { ENGINES } from '../../src/engines/manifest';
import { sniff } from '../../src/detect';

const spec = (id: string) => ENGINES.find((e) => e.id === id)!;
const wasm = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)));

beforeAll(() => {
  image.initSync({ module: wasm('../../src/engines/image-rs/pkg/image_rs_engine_bg.wasm') });
  data.initSync({ module: wasm('../../src/engines/data-rs/pkg/data_rs_engine_bg.wasm') });
  docs.initSync({ module: wasm('../../src/engines/docs-rs/pkg/docs_rs_engine_bg.wasm') });
});

const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="#2f5bea"/></svg>',
);

describe('image-rs wasm build', () => {
  const [group] = spec('image-rs').conversions;

  it('matches the manifest', () => {
    expect(image.decodableFormats().split(' ').sort()).toEqual([...group.from].sort());
    expect(image.encodableFormats().split(' ').sort()).toEqual([...group.to].sort());
  });

  it('converts through every target, and the JS sniffer agrees on the output', () => {
    const png = image.convert(SVG, 'svg', 'png', 0, 0, 0);
    for (const to of group.to) {
      const out = image.convert(png, 'png', to, 80, 0, 0);
      expect(out.length).toBeGreaterThan(0);
      if (to !== 'tga') expect(sniff(out.subarray(0, 1024)), to).toBe(to);
    }
  });

  it('decodes to raw pixels for libwebp', () => {
    const rgba = image.decodeRgba(SVG, 'svg', 15, 0);
    expect([rgba.width, rgba.height]).toEqual([15, 10]);
    const px = rgba.takeData();
    expect(px.length).toBe(15 * 10 * 4);
    expect([...px.subarray(0, 4)]).toEqual([0x2f, 0x5b, 0xea, 255]);
    rgba.free();
  });

  it('throws readable errors', () => {
    expect(() => image.convert(new Uint8Array([1, 2, 3]), 'auto', 'png', 0, 0, 0)).toThrow(/recognise/);
    expect(() => image.convert(SVG, 'svg', 'bogus', 0, 0, 0)).toThrow(/unknown format/);
  });
});

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const tableOf = (t: string) => t.split(';').map((g) => g.split('>').map((side) => side.split(',')));

describe('docs-rs wasm build', () => {
  it('matches the manifest', () => {
    expect(tableOf(docs.conversionTable())).toEqual(spec('docs-rs').conversions.map((g) => [[...g.from], [...g.to]]));
  });

  it('makes Word files the JS sniffer recognises, and reads them back', () => {
    const docx = docs.convert(enc('# Hi\n\n- a\n- b'), 'md', 'docx');
    expect(sniff(docx.subarray(0, 4096))).toBe('docx');
    expect(dec(docs.convert(docx, 'docx', 'md'))).toBe('# Hi\n\n- a\n- b\n');
    expect(dec(docs.convert(enc('# Hi'), 'md', 'html'))).toContain('<h1>Hi</h1>');
  });

  it('throws readable errors', () => {
    expect(() => docs.convert(enc('nope'), 'docx', 'md')).toThrow(/isn't a Word document/);
  });
});

describe('data-rs wasm build', () => {
  it('matches the manifest', () => {
    expect(tableOf(data.conversionTable())).toEqual(spec('data-rs').conversions.map((g) => [[...g.from], [...g.to]]));
  });

  it('converts and honours the layout option', () => {
    const yaml = dec(data.convert(enc('{"a":[1,2],"b":"x"}'), 'json', 'yaml', true));
    expect(yaml).toContain('a:');
    expect(dec(data.convert(enc(yaml), 'yaml', 'json', false))).toBe('{"a":[1,2],"b":"x"}\n');
  });

  it('throws readable errors', () => {
    expect(() => data.convert(enc('{'), 'json', 'yaml', true)).toThrow(/invalid JSON/);
  });
});
