import { ENGINES } from './engines/manifest';
import type { ConversionGroup, EngineSpec } from './engines/types';
import { FORMATS, type Fmt } from './formats';

const ORDER = Object.keys(FORMATS) as Fmt[];

/** What the registry needs to know about an input file. */
export interface Source {
  format: Fmt;
  animated?: boolean;
  /** An SVG with text that should be drawn. */
  text?: boolean;
}

const src = (s: Fmt | Source): Source => (typeof s === 'string' ? { format: s } : s);

function applies(g: ConversionGroup, s: Source): boolean {
  return g.from.includes(s.format) && (!g.needs || !!s[g.needs]);
}

/**
 * The engine for a conversion. A group made for a trait of the input wins
 * (an animated GIF stays animated, SVG text gets drawn).
 */
export function engineFor(from: Fmt | Source, to: Fmt, engines = ENGINES): EngineSpec | null {
  const s = src(from);
  let fallback: EngineSpec | null = null;
  for (const e of engines) {
    for (const g of e.conversions) {
      if (!applies(g, s) || !g.to.includes(to)) continue;
      if (g.needs) return e;
      fallback ??= e;
    }
  }
  return fallback;
}

/** Engines able to read the input: the ones worth preloading when it arrives. */
export function readersOf(from: Fmt | Source, engines = ENGINES): EngineSpec[] {
  const s = src(from);
  return engines.filter((e) => e.conversions.some((g) => applies(g, s)));
}

/** Every format the input can become, in a stable order. */
export function targetsFor(from: Fmt | Source, engines = ENGINES): Fmt[] {
  const s = src(from);
  const set = new Set(engines.flatMap((e) => e.conversions.filter((g) => applies(g, s)).flatMap((g) => g.to)));
  return ORDER.filter((f) => set.has(f));
}

/** Formats any engine reads (trait-only groups included). */
export function allReadable(engines = ENGINES): Fmt[] {
  const set = new Set(engines.flatMap((e) => e.conversions.flatMap((g) => g.from)));
  return ORDER.filter((f) => set.has(f));
}

export function usesQuality(from: Fmt | Source, to: Fmt, engines = ENGINES): boolean {
  return engineFor(from, to, engines)?.qualityFor.includes(to) ?? false;
}
