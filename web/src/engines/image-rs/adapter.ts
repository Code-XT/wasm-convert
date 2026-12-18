import { imagePipeline } from '../image-pipeline';

// libwebp comes along: WebP is the default image target.
const adapter = imagePipeline(['image', 'webp'], []);
export const { assetUrls, saveExtras, load } = adapter;
