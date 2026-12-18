import type { Fmt } from '../formats';

export interface ConvertOpts {
  /** 1-100, for lossy targets. */
  quality?: number;
  /** Bounding box in pixels. Images and videos are shrunk to fit (SVGs are scaled to fit). */
  maxWidth?: number;
  maxHeight?: number;
  /** JSON and XML: indented (true) or compact (false). */
  pretty?: boolean;
  /** SVG: draw text with the bundled fonts. */
  svgText?: boolean;
}

export interface ConvertJob {
  file: File;
  from: Fmt;
  to: Fmt;
  opts: ConvertOpts;
  /** 0-1, for engines that can report it. */
  onProgress?: (fraction: number) => void;
  /** Only honoured by engines with `cancellable`. */
  signal?: AbortSignal;
}

/** A loaded engine, ready to convert. */
/** One file, or a zip of `parts` files (each page of a PDF, say). */
export type ConvertOutput = Uint8Array | { data: Uint8Array; parts: number };

export interface Engine {
  convert(job: ConvertJob): Promise<ConvertOutput>;
  /** Several files into one (only engines that list `combines`). */
  combine?(files: { file: File; from: Fmt }[]): Promise<Uint8Array>;
}

/** A set of inputs that can each become any of a set of outputs. */
export interface ConversionGroup {
  from: readonly Fmt[];
  to: readonly Fmt[];
  /**
   * Applies only to input with this trait (animated GIFs, SVGs with text).
   * Preferred over general groups when it applies.
   */
  needs?: 'animated' | 'text';
}

/**
 * What the UI knows about an engine without downloading it. Every engine,
 * our own Rust ones or a third-party port, is described the same way.
 */
export interface EngineSpec {
  id: string;
  /** What the user calls it: "Images", "Audio and video". */
  label: string;
  /** Approximate download size (gzipped), shown before downloading. */
  approxBytes: number;
  conversions: readonly ConversionGroup[];
  /** Targets where the quality setting has an effect. */
  qualityFor: readonly Fmt[];
  /** Long-running jobs that can be stopped part-way. */
  cancellable?: boolean;
  /** Reports progress while converting. */
  progress?: boolean;
  /** Formats it can merge into one file of `to`, e.g. images and PDFs into a PDF. */
  combines?: { from: readonly Fmt[]; to: Fmt };
  /** False: don't fetch it when a file arrives, only when converting (big opt-in extras). */
  preload?: boolean;
  /** Another engine whose files this one reuses (counted in its own size). */
  uses?: string;
  /** Imports the adapter module. Nothing heavy downloads until `load` runs. */
  adapter(): Promise<EngineAdapter>;
}

export interface EngineAdapter {
  /** URLs of the files the engine needs, for offline caching checks. */
  assetUrls(): string[];
  /**
   * Fetches what the engine loads only on demand and whose addresses only its
   * worker knows (codec glue), so the service worker keeps it for offline use.
   */
  saveExtras?(): Promise<void>;
  load(): Promise<Engine>;
}
