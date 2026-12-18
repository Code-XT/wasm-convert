import type { Fmt } from '../formats';
import type { EngineSpec } from './types';

const IMAGES_IN: Fmt[] = ['png', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'ico', 'qoi', 'tga', 'pnm', 'svg'];
const PHOTOS: Fmt[] = ['heic', 'avif'];
const IMAGES_OUT: Fmt[] = ['png', 'jpeg', 'webp', 'gif', 'bmp', 'tiff', 'ico', 'qoi', 'tga', 'pnm', 'pdf'];
const DATA: Fmt[] = ['json', 'yaml', 'toml', 'csv', 'tsv', 'xml'];
const AUDIO: Fmt[] = ['mp3', 'm4a', 'ogg', 'opus', 'flac', 'wav'];
const VIDEO: Fmt[] = ['mp4', 'webm', 'mkv', 'mov', 'avi'];

/**
 * Every engine the app can use. This file is part of the first page load, so
 * it holds only descriptions. Each `adapter` import is a separate chunk.
 */
export const ENGINES: readonly EngineSpec[] = [
  {
    id: 'image-rs',
    label: 'Images',
    approxBytes: 960_000,
    conversions: [{ from: IMAGES_IN, to: IMAGES_OUT }],
    qualityFor: ['jpeg', 'webp'],
    adapter: () => import('./image-rs/adapter'),
  },
  {
    id: 'svg-text',
    label: 'SVG text (fonts)',
    approxBytes: 2_160_000,
    conversions: [{ from: ['svg'], to: [...IMAGES_OUT, 'avif'], needs: 'text' }],
    qualityFor: ['jpeg', 'webp', 'avif'],
    preload: false,
    adapter: () => import('./svg-text/adapter'),
  },
  {
    id: 'heif',
    label: 'HEIC and AVIF photos',
    approxBytes: 830_000,
    conversions: [{ from: PHOTOS, to: IMAGES_OUT }],
    qualityFor: ['jpeg', 'webp'],
    uses: 'image-rs',
    adapter: () => import('./heif/adapter'),
  },
  {
    id: 'avif-enc',
    label: 'AVIF encoder',
    approxBytes: 1_120_000,
    conversions: [{ from: [...IMAGES_IN, ...PHOTOS], to: ['avif'] }],
    qualityFor: ['avif'],
    uses: 'image-rs',
    adapter: () => import('./avif-enc/adapter'),
  },
  {
    id: 'pdfium',
    label: 'PDF',
    approxBytes: 2_190_000,
    // PDF to PDF splits it into one file per page.
    conversions: [{ from: ['pdf'], to: [...IMAGES_OUT, 'avif'] }],
    qualityFor: ['jpeg', 'webp', 'avif'],
    combines: { from: [...IMAGES_IN, ...PHOTOS, 'pdf'], to: 'pdf' },
    uses: 'image-rs',
    adapter: () => import('./pdfium/adapter'),
  },
  {
    id: 'data-rs',
    label: 'Data',
    approxBytes: 303_000,
    conversions: [
      { from: DATA, to: DATA },
    ],
    qualityFor: [],
    adapter: () => import('./data-rs/adapter'),
  },
  {
    id: 'docs-rs',
    label: 'Documents',
    approxBytes: 286_000,
    conversions: [
      { from: ['md'], to: ['html', 'docx'] },
      { from: ['html'], to: ['md', 'docx'] },
      { from: ['docx'], to: ['md', 'html'] },
    ],
    qualityFor: [],
    adapter: () => import('./docs-rs/adapter'),
  },
  {
    id: 'ffmpeg',
    label: 'Audio and video',
    approxBytes: 10_300_000,
    conversions: [
      { from: VIDEO, to: [...VIDEO, 'gif', 'webp', ...AUDIO] },
      { from: AUDIO, to: AUDIO },
      { from: ['gif'], to: ['mp4', 'webm', 'webp', 'gif'], needs: 'animated' },
    ],
    qualityFor: ['mp4', 'webm', 'mov', 'avi', 'webp', 'mp3', 'm4a', 'ogg', 'opus'],
    cancellable: true,
    progress: true,
    adapter: () => import('./ffmpeg/adapter'),
  },
];
