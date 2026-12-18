/// <reference lib="webworker" />
import * as rust from '../engines/image-rs/pkg/image_rs_engine.js';
import { startPipeline } from './pipeline';

startPipeline(rust);
