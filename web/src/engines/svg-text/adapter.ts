import { imagePipeline } from '../image-pipeline';

// SVGs with text: the Rust build with text shaping, plus four Noto fonts
// (sans, sans bold, serif, mono). Lossy WebP and AVIF encoders on demand.
const adapter = imagePipeline(['image'], ['webp', 'avifEnc'], 2, true);
export const { assetUrls, saveExtras, load } = adapter;
