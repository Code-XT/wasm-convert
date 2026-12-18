import { describe, expect, it } from 'vitest';
import { detect, fromExtension, isAnimatedGif, sniff, svgHasText } from '../../src/detect';

const b = (...xs: number[]) => new Uint8Array(xs);
const s = (str: string) => new TextEncoder().encode(str);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const ftyp = (brand: string, ...compatible: string[]) => {
  const body = cat(s(`ftyp${brand}`), new Uint8Array(4), ...compatible.map(s));
  return cat(b(0, 0, 0, 4 + body.length), body, new Uint8Array(8));
};
const bmp = cat(s('BM'), new Uint8Array(12), b(40, 0, 0, 0), new Uint8Array(20));

describe('sniff', () => {
  it.each([
    ['png', b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0)],
    ['jpeg', b(0xff, 0xd8, 0xff, 0xe0)],
    ['gif', s('GIF89a....')],
    ['webp', cat(s('RIFF'), b(0, 0, 0, 0), s('WEBPVP8 '))],
    ['bmp', bmp],
    ['tiff', b(0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0)],
    ['tiff', b(0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8)],
    ['ico', b(0, 0, 1, 0, 1, 0)],
    ['qoi', s('qoif\0\0\0\x10')],
    ['pnm', s('P6\n64 48\n255\n')],
    ['avif', ftyp('avif')],
    ['heic', ftyp('heic')],
    ['heic', ftyp('mif1', 'heic')],
    ['avif', ftyp('mif1', 'miaf', 'avif')],
    ['svg', s('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['svg', s('<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg>\n<svg width="1">')],
    ['mp4', ftyp('isom')],
    ['mp4', ftyp('mp42')],
    ['mov', ftyp('qt  ')],
    ['m4a', ftyp('M4A ')],
    ['webm', cat(b(0x1a, 0x45, 0xdf, 0xa3), s('\x9f\x42\x86\x81\x01B\x82\x84webm'))],
    ['mkv', cat(b(0x1a, 0x45, 0xdf, 0xa3), s('\x9f\x42\x86\x81\x01B\x82\x88matroska'))],
    ['avi', cat(s('RIFF'), b(0, 0, 0, 0), s('AVI LIST'))],
    ['wav', cat(s('RIFF'), b(0, 0, 0, 0), s('WAVEfmt '))],
    ['ogg', cat(s('OggS'), new Uint8Array(24), s('\x01vorbis'))],
    ['opus', cat(s('OggS'), new Uint8Array(24), s('OpusHead'))],
    ['flac', s('fLaC\0\0\0\x22')],
    ['mp3', s('ID3\x04\0\0')],
    ['mp3', b(0xff, 0xfb, 0x90, 0x64)],
  ])('recognises %s', (fmt, head) => {
    expect(sniff(head)).toBe(fmt);
  });

  it('does not mistake other bytes', () => {
    expect(sniff(s('<?xml version="1.0"?><html><svg></svg></html>'))).toBeNull();
    expect(sniff(s('hello'))).toBeNull();
    expect(sniff(cat(s('BM'), new Uint8Array(30)))).toBeNull(); // "BM" text, not a bitmap
    expect(sniff(b(0xff, 0xf1, 0x50, 0x80))).toBeNull(); // AAC ADTS, not MP3
  });
});

describe('detect', () => {
  it('prefers content over a wrong extension', () => {
    expect(detect(b(0xff, 0xd8, 0xff, 0xe0), 'photo.png')).toEqual({ format: 'jpeg', by: 'content' });
  });

  it('uses the extension for formats without a signature', () => {
    expect(detect(b(0, 0, 2, 0), 'sprite.TGA').format).toBe('tga');
    expect(detect(b(0x1f, 0x8b, 8), 'logo.svgz').format).toBe('svg');
    expect(detect(s('a: 1\n'), 'config.yml').format).toBe('yaml');
    expect(detect(s('id,name\n1,a\n'), 'table.csv').format).toBe('csv');
    expect(detect(s('# Title'), 'README.md').format).toBe('md');
    // An .xml extension beats the text guess, and the guess works without one.
    expect(detect(s('<root/>'), 'data.xml')).toMatchObject({ format: 'xml', by: 'extension' });
    expect(detect(s('  {"a": 1}'), 'download')).toMatchObject({ format: 'json', by: 'content' });
    expect(detect(s('<?xml version="1.0"?><feed/>'), 'feed')).toMatchObject({ format: 'xml', by: 'content' });
    expect(detect(s('<!-- saved -->\n<!DOCTYPE html><p>hi'), 'page')).toMatchObject({ format: 'html', by: 'content' });
    expect(detect(s('<html lang="en">'), 'page')).toMatchObject({ format: 'html', by: 'content' });
  });

  it('finds PDFs, even after leading junk', () => {
    expect(sniff(s('%PDF-1.7\n'))).toBe('pdf');
    expect(sniff(s('\n\n  %PDF-1.4'))).toBe('pdf');
  });

  it('tells Word files from other zips', () => {
    const zip = (first: string) => cat(b(0x50, 0x4b, 0x03, 0x04), new Uint8Array(26), s(first));
    expect(sniff(zip('[Content_Types].xml....word/document.xml'))).toBe('docx');
    expect(sniff(zip('photos/1.jpg'))).toBeNull();
    expect(detect(zip('photos/1.jpg'), 'Report.DOCX').format).toBe('docx');
  });

  it('flags animated GIFs', () => {
    const anim = cat(s('GIF89a'), new Uint8Array(20), s('!\xff\x0bNETSCAPE2.0'));
    expect(detect(anim, 'a.gif')).toEqual({ format: 'gif', by: 'content', animated: true });
    expect(detect(s('GIF89a....'), 'b.gif').animated).toBe(false);
    expect(isAnimatedGif(s('GIF89a'))).toBe(false);
  });

  it('reads HEIC, and explains unknown files', () => {
    expect(detect(ftyp('heic'), 'IMG_1.HEIC').format).toBe('heic');
    expect(fromExtension('IMG_2.heif')).toBe('heic');
    expect(detect(s('just text'), 'notes.txt')).toEqual({ format: null, unsupported: 'unknown', by: 'none' });
  });

  it('spots text in SVG markup', () => {
    expect(svgHasText('<svg><text x="1">Hi</text></svg>')).toBe(true);
    expect(svgHasText('<svg><svg:tspan>a</svg:tspan></svg>')).toBe(true);
    expect(svgHasText('<svg><textPath href="#p"/></svg>')).toBe(true);
    expect(svgHasText('<svg><rect class="text-box"/><!-- no text --></svg>')).toBe(false);
  });
});

describe('fromExtension', () => {
  it('handles aliases and case', () => {
    expect(fromExtension('a.JPG')).toBe('jpeg');
    expect(fromExtension('a.jfif')).toBe('jpeg');
    expect(fromExtension('a.tif')).toBe('tiff');
    expect(fromExtension('a.pgm')).toBe('pnm');
    expect(fromExtension('a.yml')).toBe('yaml');
    expect(fromExtension('a.markdown')).toBe('md');
    expect(fromExtension('a.m4v')).toBe('mp4');
    expect(fromExtension('noext')).toBeNull();
  });
});
