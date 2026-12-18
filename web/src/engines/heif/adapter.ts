import { imagePipeline } from '../image-pipeline';

// HEIC and AVIF photos: phone-sized, so fewer workers. libwebp only for lossy WebP.
const adapter = imagePipeline(['image', 'heif', 'avifDec'], ['webp'], 2);
export const { assetUrls, saveExtras, load } = adapter;
