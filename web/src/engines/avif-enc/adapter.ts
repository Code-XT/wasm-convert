import { imagePipeline } from '../image-pipeline';

// AVIF encoding is slow and memory-hungry: two workers. HEIC/AVIF input decoders on demand.
const adapter = imagePipeline(['image', 'avifEnc'], ['heif', 'avifDec'], 2);
export const { assetUrls, saveExtras, load } = adapter;
