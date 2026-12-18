export type Category = 'image' | 'data' | 'document' | 'audio' | 'video';

export type Fmt =
  // images
  | 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'ico' | 'qoi' | 'tga' | 'pnm' | 'avif' | 'heic' | 'svg'
  // data
  | 'json' | 'yaml' | 'toml' | 'csv' | 'tsv' | 'xml'
  // documents
  | 'md' | 'html' | 'docx' | 'pdf'
  // audio
  | 'mp3' | 'wav' | 'ogg' | 'flac' | 'm4a' | 'opus'
  // video
  | 'mp4' | 'webm' | 'mkv' | 'mov' | 'avi';

export interface FormatInfo {
  id: Fmt;
  label: string;
  category: Category;
  ext: string;
  mime: string;
  /** Other extensions that mean this format. */
  aliases: string[];
}

const f = (id: Fmt, label: string, category: Category, ext: string, mime: string, aliases: string[] = []): FormatInfo =>
  ({ id, label, category, ext, mime, aliases });

export const FORMATS: Record<Fmt, FormatInfo> = {
  png: f('png', 'PNG', 'image', 'png', 'image/png'),
  jpeg: f('jpeg', 'JPEG', 'image', 'jpg', 'image/jpeg', ['jpeg', 'jpe', 'jfif']),
  gif: f('gif', 'GIF', 'image', 'gif', 'image/gif'),
  webp: f('webp', 'WebP', 'image', 'webp', 'image/webp'),
  bmp: f('bmp', 'BMP', 'image', 'bmp', 'image/bmp', ['dib']),
  tiff: f('tiff', 'TIFF', 'image', 'tiff', 'image/tiff', ['tif']),
  ico: f('ico', 'ICO', 'image', 'ico', 'image/x-icon'),
  qoi: f('qoi', 'QOI', 'image', 'qoi', 'image/qoi'),
  tga: f('tga', 'TGA', 'image', 'tga', 'image/x-tga', ['icb', 'vda', 'vst']),
  pnm: f('pnm', 'PNM', 'image', 'ppm', 'image/x-portable-anymap', ['pnm', 'pgm', 'pbm', 'pam']),
  avif: f('avif', 'AVIF', 'image', 'avif', 'image/avif'),
  heic: f('heic', 'HEIC', 'image', 'heic', 'image/heic', ['heif', 'hif']),
  svg: f('svg', 'SVG', 'image', 'svg', 'image/svg+xml', ['svgz']),

  json: f('json', 'JSON', 'data', 'json', 'application/json'),
  yaml: f('yaml', 'YAML', 'data', 'yaml', 'application/yaml', ['yml']),
  toml: f('toml', 'TOML', 'data', 'toml', 'application/toml'),
  csv: f('csv', 'CSV', 'data', 'csv', 'text/csv'),
  tsv: f('tsv', 'TSV', 'data', 'tsv', 'text/tab-separated-values', ['tab']),
  xml: f('xml', 'XML', 'data', 'xml', 'application/xml'),

  md: f('md', 'Markdown', 'document', 'md', 'text/markdown', ['markdown', 'mdown', 'mkd']),
  html: f('html', 'HTML', 'document', 'html', 'text/html', ['htm', 'xhtml']),
  pdf: f('pdf', 'PDF', 'document', 'pdf', 'application/pdf'),
  docx: f('docx', 'Word', 'document', 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),

  mp3: f('mp3', 'MP3', 'audio', 'mp3', 'audio/mpeg'),
  wav: f('wav', 'WAV', 'audio', 'wav', 'audio/wav', ['wave']),
  ogg: f('ogg', 'OGG', 'audio', 'ogg', 'audio/ogg', ['oga']),
  flac: f('flac', 'FLAC', 'audio', 'flac', 'audio/flac'),
  m4a: f('m4a', 'M4A', 'audio', 'm4a', 'audio/mp4', ['aac', 'm4b']),
  opus: f('opus', 'Opus', 'audio', 'opus', 'audio/ogg'),

  mp4: f('mp4', 'MP4', 'video', 'mp4', 'video/mp4', ['m4v']),
  webm: f('webm', 'WebM', 'video', 'webm', 'video/webm'),
  mkv: f('mkv', 'MKV', 'video', 'mkv', 'video/x-matroska'),
  mov: f('mov', 'MOV', 'video', 'mov', 'video/quicktime', ['qt']),
  avi: f('avi', 'AVI', 'video', 'avi', 'video/x-msvideo'),
};

export const CATEGORIES: { id: Category; one: string; many: string }[] = [
  { id: 'image', one: 'image', many: 'images' },
  { id: 'data', one: 'data file', many: 'data files' },
  { id: 'document', one: 'document', many: 'documents' },
  { id: 'audio', one: 'audio file', many: 'audio files' },
  { id: 'video', one: 'video', many: 'videos' },
];

export function outputName(inputName: string, to: Fmt): string {
  const base = inputName.replace(/\.[^./\\]+$/, '') || 'converted';
  return `${base}.${FORMATS[to].ext}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
