import { imagePipeline } from '../image-pipeline';

// PDFium renders, splits and merges; the Rust engine encodes pages and turns
// images into pages. Other codecs only if a job needs them.
const adapter = imagePipeline(['image', 'pdfium'], ['webp', 'avifEnc', 'heif', 'avifDec'], 2);
export const { assetUrls, saveExtras, load } = adapter;
