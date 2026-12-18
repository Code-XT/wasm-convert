import { describe, expect, it } from 'vitest';
import { audioBitrate, buildArgs, fitFilter, gifPaletteArgs, lastError, parseProbe, threadArgs } from '../../src/engines/ffmpeg/args';

const H264_AAC = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '/job1/input.mp4':
  Duration: 00:01:02.50, start: 0.000000, bitrate: 1205 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 1072 kb/s, 30 fps
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s`;

const MP3_WITH_COVER = `Input #0, mp3, from 'input.mp3':
  Duration: 00:03:12.00, start: 0.025057, bitrate: 320 kb/s
  Stream #0:0: Audio: mp3 (mp3float), 44100 Hz, stereo, fltp, 320 kb/s
  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc), 500x500, 90k tbr (attached pic)`;

describe('parseProbe', () => {
  it('reads codecs, size and duration', () => {
    expect(parseProbe(H264_AAC)).toEqual({ video: 'h264', audio: 'aac', duration: 62.5, width: 1920, height: 1080 });
  });

  it('ignores cover art in audio files', () => {
    expect(parseProbe(MP3_WITH_COVER)).toEqual({ audio: 'mp3', duration: 192 });
  });
});

const probe = parseProbe(H264_AAC);

describe('buildArgs', () => {
  it('copies streams when the container change needs nothing else', () => {
    expect(buildArgs('mkv', 'mp4', {}, probe)).toEqual(['-c', 'copy', '-movflags', '+faststart']);
    expect(buildArgs('mp4', 'mkv', {}, probe)).toEqual(['-c', 'copy']);
    expect(buildArgs('mp4', 'mov', {}, probe)).toEqual(['-c', 'copy']);
  });

  it('re-encodes when resizing, and keeps sizes even for H.264', () => {
    const args = buildArgs('mp4', 'mp4', { maxHeight: 720, quality: 75 }, probe);
    expect(args).toContain('libx264');
    expect(args.join(' ')).toContain("scale='min(100000,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2");
    expect(args).toEqual(expect.arrayContaining(['-c:a', 'copy']));
  });

  it('maps quality to CRF', () => {
    const crf = (quality: number) => {
      const a = buildArgs('webm', 'mp4', { quality }, { video: 'vp9', audio: 'opus' });
      return Number(a[a.indexOf('-crf') + 1]);
    };
    expect(crf(100)).toBe(18);
    expect(crf(75)).toBe(26);
    expect(crf(1)).toBeGreaterThan(40);
  });

  it('converts audio to AAC when MP4 cannot hold it', () => {
    const args = buildArgs('webm', 'mp4', { quality: 80 }, { video: 'vp9', audio: 'opus' });
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-c:a', 'aac', '-b:a', '192k']));
  });

  it('uses VP8 realtime for WebM, or copies VP9/Opus', () => {
    expect(buildArgs('mp4', 'webm', {}, probe)).toEqual(expect.arrayContaining(['libvpx', '-deadline', 'realtime', 'libopus']));
    expect(buildArgs('mkv', 'webm', {}, { video: 'vp9', audio: 'opus' })).toEqual(['-c', 'copy']);
  });

  it('extracts audio, copying when the codec already matches', () => {
    expect(buildArgs('mp4', 'm4a', {}, probe)).toEqual(['-vn', '-c:a', 'copy']);
    expect(buildArgs('mp4', 'mp3', { quality: 40 }, probe)).toEqual(['-vn', '-c:a', 'libmp3lame', '-b:a', '128k']);
    expect(buildArgs('flac', 'ogg', { quality: 60 }, { audio: 'flac' })).toEqual(['-vn', '-c:a', 'libvorbis', '-q:a', '6']);
    expect(buildArgs('mp3', 'wav', {}, { audio: 'mp3' })).toEqual(['-vn', '-c:a', 'pcm_s16le']);
  });

  it('makes GIFs in two passes, at the size asked for and no other', () => {
    // Pass 1 writes a palette; pass 2 reads it as input 1. One pass would
    // hold every frame in memory until the palette is known.
    const palette = gifPaletteArgs({});
    const pv = palette[palette.indexOf('-vf') + 1];
    expect(pv).toBe('fps=12,palettegen=stats_mode=diff');
    expect(palette).toContain('-an');

    const args = buildArgs('mp4', 'gif', {}, probe);
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toBe('[0:v]fps=12[x];[x][1:v]paletteuse=dither=bayer');
    expect(graph).not.toContain('palettegen');
    expect(args).toEqual(expect.arrayContaining(['-an', '-loop', '0']));

    // The 480p default lives in the UI, where the Resolution menu shows it.
    const fit = "scale='min(100000,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease";
    expect(gifPaletteArgs({ maxHeight: 1080 })).toContain(`fps=12,${fit},palettegen=stats_mode=diff`);
    const sized = buildArgs('mp4', 'gif', { maxHeight: 1080 }, probe);
    expect(sized[sized.indexOf('-filter_complex') + 1]).toBe(`[0:v]fps=12,${fit}[x];[x][1:v]paletteuse=dither=bayer`);
  });

  it('keeps animated GIF size when going to video', () => {
    const args = buildArgs('gif', 'mp4', {}, { video: 'gif' });
    expect(args.join(' ')).not.toContain('min(');
    expect(args).toContain('yuv420p');
  });

  it('handles video without sound', () => {
    expect(buildArgs('mp4', 'webm', {}, { video: 'h264' })).toContain('-an');
    expect(buildArgs('mov', 'mp4', {}, { video: 'h264' })).toEqual(['-c', 'copy', '-movflags', '+faststart']);
  });
});

describe('helpers', () => {
  it('fitFilter', () => {
    expect(fitFilter({})).toBeNull();
    expect(fitFilter({}, 480)).toBe("scale='min(480,iw)':'min(100000,ih)':force_original_aspect_ratio=decrease");
  });

  it('audioBitrate', () => {
    expect([10, 40, 70, 85, 100].map(audioBitrate)).toEqual(['96k', '128k', '160k', '192k', '320k']);
  });

  it('lastError finds the useful line', () => {
    expect(lastError(['frame=1', '[libx264] Error: width not divisible by 2', 'Conversion failed!'])).toBe('Conversion failed!');
    expect(lastError(['all good'])).toBe('ffmpeg could not convert this file');
  });
});

describe('threadArgs', () => {
  it('keeps decoder + encoder + filter threads well inside the 32-thread pool', () => {
    for (const cores of [1, 2, 4, 12, 64]) {
      const { input, output } = threadArgs(cores);
      const t = Number(input[1]);
      expect(t).toBeGreaterThanOrEqual(1);
      expect(t * 2 + 2).toBeLessThanOrEqual(16);
      expect(output).toEqual(['-threads', String(t), '-filter_threads', '1', '-filter_complex_threads', '1']);
    }
    // x264 deadlocks in the threaded build from 6 threads up.
    expect(threadArgs(12).input).toEqual(['-threads', '4']);
    expect(threadArgs(64).output[1]).toBe('4');
  });
});

describe('lastError', () => {
  it('explains running out of memory', () => {
    expect(lastError(['Stream mapping:', 'Aborted(OOM)'])).toMatch(/ran out of memory.*lower resolution/i);
  });
});
