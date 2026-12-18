// Builds ffmpeg command lines. Pure functions: no ffmpeg needed to test them.
import type { Fmt } from '../../formats';
import type { ConvertOpts } from '../types';

export interface Probe {
  video?: string;
  audio?: string;
  /** Seconds, when known. */
  duration?: number;
  width?: number;
  height?: number;
}

/** Reads the stream summary ffmpeg prints for `ffmpeg -i input`. */
export function parseProbe(log: string): Probe {
  const p: Probe = {};
  const dur = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (dur) p.duration = +dur[1] * 3600 + +dur[2] * 60 + +dur[3];
  const v = log.match(/Stream #\d+:\d+[^:]*: Video: (\w+)[^\n]*?(?:, (\d{2,5})x(\d{2,5}))/);
  if (v) {
    p.video = v[1];
    p.width = +v[2];
    p.height = +v[3];
  } else {
    const v2 = log.match(/Stream #\d+:\d+[^:]*: Video: (\w+)/);
    if (v2) p.video = v2[1];
  }
  // Cover art in audio files shows up as a still "video" stream.
  if (p.video && /Video: (mjpeg|png)[^\n]*\(attached pic\)/.test(log)) {
    delete p.video;
    delete p.width;
    delete p.height;
  }
  const a = log.match(/Stream #\d+:\d+[^:]*: Audio: (\w+)/);
  if (a) p.audio = a[1];
  return p;
}

const AUDIO_OUT: Partial<Record<Fmt, { codec: string; same: string[] }>> = {
  mp3: { codec: 'libmp3lame', same: ['mp3'] },
  m4a: { codec: 'aac', same: ['aac'] },
  ogg: { codec: 'libvorbis', same: ['vorbis'] },
  opus: { codec: 'libopus', same: ['opus'] },
  flac: { codec: 'flac', same: ['flac'] },
  wav: { codec: 'pcm_s16le', same: ['pcm_s16le'] },
};

const q = (o: ConvertOpts) => Math.min(100, Math.max(1, o.quality ?? 75));

/** Quality 1-100 to an audio bitrate. */
export function audioBitrate(quality: number): string {
  if (quality >= 95) return '320k';
  if (quality >= 80) return '192k';
  if (quality >= 60) return '160k';
  if (quality >= 35) return '128k';
  return '96k';
}

function audioArgs(to: Fmt, o: ConvertOpts, probe: Probe): string[] {
  const out = AUDIO_OUT[to]!;
  if (probe.audio && out.same.includes(probe.audio)) return ['-c:a', 'copy'];
  const args = ['-c:a', out.codec];
  if (to === 'ogg') args.push('-q:a', String(Math.round(q(o) / 10)));
  else if (to === 'mp3' || to === 'm4a' || to === 'opus') args.push('-b:a', audioBitrate(q(o)));
  return args;
}

/** A scale filter that fits inside the box, never enlarges, and keeps sizes even. */
export function fitFilter(o: ConvertOpts, defaultMaxWidth = 0): string | null {
  const w = o.maxWidth || defaultMaxWidth;
  const h = o.maxHeight || 0;
  if (!w && !h) return null;
  const W = w || 100000;
  const H = h || 100000;
  return `scale='min(${W},iw)':'min(${H},ih)':force_original_aspect_ratio=decrease`;
}

const EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';

function vf(filters: (string | null)[]): string[] {
  const list = filters.filter(Boolean);
  return list.length ? ['-vf', list.join(',')] : [];
}

/**
 * The full argument list (after `-i input`, before the output path).
 * Streams are copied untouched when the target container accepts them and
 * nothing needs resizing: that is near-instant even for large files.
 */
/**
 * Thread caps for the multithreaded build. Its 32 threads are made up front
 * and can't grow mid-job; left to itself ffmpeg sizes decoder, filter and
 * encoder threads by core count each, and on a 12-core machine that already
 * exceeds 32 and the job deadlocks. x264 also fans out internally and hangs
 * from 6 threads up (measured), so: half the cores, at most 4, for decoding
 * and encoding, and one thread for filters.
 */
export function threadArgs(cores: number): { input: string[]; output: string[] } {
  const t = String(Math.max(1, Math.min(4, Math.floor(cores / 2))));
  return {
    input: ['-threads', t],
    output: ['-threads', t, '-filter_threads', '1', '-filter_complex_threads', '1'],
  };
}

const gifFrames = (o: ConvertOpts) => ['fps=12', fitFilter(o)].filter(Boolean).join(',');

/**
 * GIF pass 1: the palette, written as a small image. Done in one pass with
 * split, every frame waits in memory until the palette is known: gigabytes
 * at 1080p and up, past what the browser gives ffmpeg.
 */
export function gifPaletteArgs(o: ConvertOpts): string[] {
  return ['-an', '-vf', `${gifFrames(o)},palettegen=stats_mode=diff`];
}

export function buildArgs(from: Fmt, to: Fmt, o: ConvertOpts, probe: Probe): string[] {
  const fit = fitFilter(o);
  const hasAudio = !!probe.audio;

  if (AUDIO_OUT[to]) {
    return ['-vn', ...audioArgs(to, o, probe)];
  }

  if (to === 'gif') {
    // Pass 2: input 1 is the palette from gifPaletteArgs.
    return ['-an', '-filter_complex', `[0:v]${gifFrames(o)}[x];[x][1:v]paletteuse=dither=bayer`, '-loop', '0'];
  }

  if (to === 'webp') {
    // Animated WebP
    const size = fitFilter(o, from === 'gif' ? 0 : 640);
    return ['-an', '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(q(o)), '-loop', '0',
      ...vf([from === 'gif' ? null : 'fps=15', size])];
  }

  const crf264 = String(Math.round(18 + (100 - q(o)) * 0.3));
  const x264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf264, '-pix_fmt', 'yuv420p', ...vf([fit, EVEN])];

  switch (to) {
    case 'mp4':
    case 'mov': {
      const faststart = to === 'mp4' ? ['-movflags', '+faststart'] : [];
      const videoOk = probe.video === 'h264' && !fit;
      const audioOk = !hasAudio || probe.audio === 'aac' || probe.audio === 'mp3';
      if (videoOk && audioOk) return ['-c', 'copy', ...faststart];
      const video = videoOk ? ['-c:v', 'copy'] : x264;
      const audio = !hasAudio ? ['-an'] : audioOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', audioBitrate(q(o))];
      return [...video, ...audio, ...faststart];
    }
    case 'mkv': {
      // Matroska holds nearly any codec.
      if (!fit && from !== 'gif') return ['-c', 'copy'];
      return [...x264, ...(hasAudio ? ['-c:a', 'copy'] : [])];
    }
    case 'webm': {
      const videoOk = (probe.video === 'vp8' || probe.video === 'vp9' || probe.video === 'av1') && !fit;
      const audioOk = !hasAudio || probe.audio === 'opus' || probe.audio === 'vorbis';
      if (videoOk && audioOk) return ['-c', 'copy'];
      // VP8 in realtime mode: VP9 is several times slower in wasm.
      const crf = String(Math.round(10 + (100 - q(o)) * 0.4));
      const video = videoOk ? ['-c:v', 'copy']
        : ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-crf', crf, '-b:v', '4M', ...vf([fit])];
      const audio = !hasAudio ? ['-an'] : audioOk ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', audioBitrate(q(o))];
      return [...video, ...audio];
    }
    case 'avi': {
      const qv = String(Math.round(2 + (100 - q(o)) * 0.2));
      return ['-c:v', 'mpeg4', '-q:v', qv, ...vf([fit, EVEN]),
        ...(hasAudio ? ['-c:a', 'libmp3lame', '-b:a', audioBitrate(q(o))] : ['-an'])];
    }
    default:
      throw new Error(`can't convert to ${to}`);
  }
}

/** The last meaningful error line from ffmpeg's log, for the user. */
export function lastError(log: string[]): string {
  const lines = log.map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => /Aborted\(OOM\)|out of memory|Cannot enlarge memory/i.test(l))) {
    return 'ffmpeg ran out of memory: the result is too large to make in the browser. Try a lower resolution';
  }
  const err = [...lines].reverse().find((l) =>
    /error|invalid|not supported|unsupported|could not|no such|failed|unknown/i.test(l) && !/^\s*(built with|configuration)/.test(l));
  return err ?? 'ffmpeg could not convert this file';
}
