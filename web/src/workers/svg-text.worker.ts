/// <reference lib="webworker" />
// The pipeline with the Rust build that draws SVG text.
import * as rust from '../engines/image-rs/pkg-text/image_rs_text.js';
import { startPipeline } from './pipeline';

startPipeline(rust);
