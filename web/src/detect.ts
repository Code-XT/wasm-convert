import { FORMATS, type Fmt } from './formats';

/** Files no engine handles. */
export type Unsupported = 'unknown';

export interface Detection {
  format: Fmt | null;
  /** Set when `format` is null. */
  unsupported?: Unsupported;
  /** How it was found: by content, or only from the file name. */
  by: 'content' | 'extension' | 'none';
  /** A GIF with more than one frame. */
  animated?: boolean;
  /** An SVG that draws text (needs fonts to render it). */
  text?: boolean;
}

/** Bytes read from the start of a file for sniffing. */
export const HEAD_BYTES = 4096;

const ascii = (b: Uint8Array, at: number, s: string) =>
  b.length >= at + s.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

const bytes = (b: Uint8Array, at: number, sig: number[]) =>
  b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);

const contains = (b: Uint8Array, s: string, within: number) => {
  const end = Math.min(b.length, within) - s.length;
  for (let i = 0; i <= end; i++) if (ascii(b, i, s)) return true;
  return false;
};

const MP4_BRANDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'dash', 'mmp4', 'MSNV', '3gp4', '3gp5', '3g2a', 'f4v '];
const HEIF_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'];

/** Recognises a format from its first bytes, when it has a signature. */
export function sniff(head: Uint8Array): Fmt | null {
  if (bytes(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (bytes(head, 0, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(head, 0, 'GIF87a') || ascii(head, 0, 'GIF89a')) return 'gif';
  if (ascii(head, 0, 'RIFF')) {
    if (ascii(head, 8, 'WEBP')) return 'webp';
    if (ascii(head, 8, 'WAVE')) return 'wav';
    if (ascii(head, 8, 'AVI ')) return 'avi';
  }
  if (ascii(head, 0, 'BM') && head.length >= 14 && head[14] !== undefined && [12, 40, 52, 56, 64, 108, 124].includes(head[14])) return 'bmp';
  if (bytes(head, 0, [0x49, 0x49, 0x2a, 0x00]) || bytes(head, 0, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  if (bytes(head, 0, [0x00, 0x00, 0x01, 0x00]) && head[4] !== 0) return 'ico';
  if (ascii(head, 0, 'qoif')) return 'qoi';
  // PDF allows junk before the header; readers look in the first 1 KB.
  if (decode(head).slice(0, 1024).includes('%PDF-')) return 'pdf';
  // A zip whose first entries name Word's folder. Other zips fall back to the extension.
  if (bytes(head, 0, [0x50, 0x4b, 0x03, 0x04]) && decode(head, HEAD_BYTES).includes('word/')) return 'docx';
  if (head[0] === 0x50 && head[1] >= 0x31 && head[1] <= 0x37 && isSpace(head[2])) return 'pnm';
  if (ascii(head, 4, 'ftyp')) {
    const brands = ftypBrands(head);
    if (brands.some((b) => b === 'avif' || b === 'avis')) return 'avif';
    if (brands.some((b) => HEIF_BRANDS.includes(b))) return 'heic';
    const major = brands[0];
    if (major === 'M4A ' || major === 'M4B ') return 'm4a';
    if (major === 'qt  ') return 'mov';
    if (MP4_BRANDS.includes(major)) return 'mp4';
  }
  if (bytes(head, 0, [0x1a, 0x45, 0xdf, 0xa3])) return contains(head, 'webm', 64) ? 'webm' : 'mkv';
  if (ascii(head, 0, 'OggS')) return contains(head, 'OpusHead', 128) ? 'opus' : 'ogg';
  if (ascii(head, 0, 'fLaC')) return 'flac';
  if (ascii(head, 0, 'ID3')) return 'mp3';
  // MPEG audio frame sync, layer III
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0 && (head[1] & 0x06) === 0x02) return 'mp3';
  if (looksLikeSvg(head)) return 'svg';
  return null;
}

/** Weak guesses for text formats, used only when the extension says nothing. */
function sniffText(head: Uint8Array): Fmt | null {
  const text = decode(head).trimStart();
  if (/^(<!--[\s\S]*?-->\s*)*(<!doctype html|<html[\s>])/i.test(text)) return 'html';
  if (/^<\?xml|^<[A-Za-z_]/.test(text)) return 'xml';
  if (/^[{[]/.test(text)) return 'json';
  return null;
}

/** The major brand, then the compatible brands, of an ISO-BMFF `ftyp` box. */
function ftypBrands(head: Uint8Array): string[] {
  const size = Math.min(((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0, head.length, 256);
  const brands = [String.fromCharCode(...head.subarray(8, 12))];
  for (let at = 16; at + 4 <= size; at += 4) brands.push(String.fromCharCode(...head.subarray(at, at + 4)));
  return brands;
}

function isSpace(c: number | undefined) {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
}

function decode(head: Uint8Array, max = 1024) {
  return new TextDecoder('utf-8', { fatal: false }).decode(head.subarray(0, max));
}

function looksLikeSvg(head: Uint8Array): boolean {
  return /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i.test(decode(head));
}

/**
 * Animated GIFs carry a looping extension near the start. A GIF without it
 * plays once; those are rare and treated as still images.
 */
export function isAnimatedGif(head: Uint8Array): boolean {
  return contains(head, 'NETSCAPE2.0', head.length) || contains(head, 'ANIMEXTS1.0', head.length);
}

export function fromExtension(name: string): Fmt | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (!ext) return null;
  for (const info of Object.values(FORMATS)) {
    if (info.ext === ext || info.id === ext || info.aliases.includes(ext)) return info.id;
  }
  return null;
}

export function detect(head: Uint8Array, name: string): Detection {
  const s = sniff(head);
  if (s === 'gif') return { format: 'gif', by: 'content', animated: isAnimatedGif(head) };
  if (s) return { format: s, by: 'content' };
  // No signature: TGA, gzipped SVG, and all the text formats.
  const e = fromExtension(name);
  if (e) return { format: e, by: 'extension' };
  const t = sniffText(head);
  if (t) return { format: t, by: 'content' };
  return { format: null, unsupported: 'unknown', by: 'none' };
}

/** Whether SVG markup draws text: <text>, <tspan> or <textPath>. */
export function svgHasText(markup: string): boolean {
  return /<(?:\w+:)?(?:text|tspan|textPath)[\s>/]/.test(markup);
}

/** SVGs above this are scanned only in part; text that late is rare. */
const SVG_SCAN_LIMIT = 8 * 1024 * 1024;

async function readSvgText(file: File): Promise<string> {
  const part = file.slice(0, SVG_SCAN_LIMIT);
  const head = new Uint8Array(await part.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b && 'DecompressionStream' in self) {
    const stream = part.stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text().catch(() => '');
  }
  return part.text();
}

export async function detectFile(file: File): Promise<Detection> {
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  const d = detect(head, file.name);
  if (d.format === 'svg') d.text = svgHasText(await readSvgText(file));
  return d;
}
