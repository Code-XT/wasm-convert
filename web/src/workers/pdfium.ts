// PDFium (the PDF engine in Chrome): render pages, split, and merge.
// Imported dynamically, so image jobs never download this glue.
import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';

export interface Page {
  data: Uint8Array;
  width: number;
  height: number;
}

let lib: Promise<WrappedPdfiumModule> | null = null;

/** Wasm memory as bytes. Re-read each time: it's replaced when memory grows. */
const heap = (p: WrappedPdfiumModule) => (p.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;

function start(module: WebAssembly.Module): Promise<WrappedPdfiumModule> {
  lib ??= init({
    instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
      const inst = new WebAssembly.Instance(module, imports);
      done(inst, module);
      return inst.exports;
    },
  } as never).then((p) => {
    p.PDFiumExt_Init();
    return p;
  });
  return lib;
}

const MAX_PAGES = 2000;
/** Pixels per page for rendering: big enough for print, small enough for wasm memory. */
const MAX_PAGE_PIXELS = 40_000_000;
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10; // RGBA rather than BGRA
const ERRORS: Record<number, string> = {
  2: 'this PDF file is damaged or isn’t a PDF',
  3: 'this PDF file is damaged or isn’t a PDF',
  4: 'password-protected PDFs aren’t supported',
  5: 'this PDF uses security settings that aren’t supported',
};

/** An open document; its bytes stay in wasm memory while it's open. */
class Doc {
  constructor(private p: WrappedPdfiumModule, readonly handle: number, private ptr: number) {}

  static open(p: WrappedPdfiumModule, bytes: Uint8Array): Doc {
    const ptr = p.pdfium.wasmExports.malloc(bytes.length);
    if (!ptr) throw new Error('this file is too large to convert in the browser');
    heap(p).set(bytes, ptr);
    const handle = p.FPDF_LoadMemDocument(ptr, bytes.length, '');
    if (!handle) {
      const code = p.FPDF_GetLastError();
      p.pdfium.wasmExports.free(ptr);
      throw new Error(ERRORS[code] ?? `could not open this PDF (error ${code})`);
    }
    return new Doc(p, handle, ptr);
  }

  static create(p: WrappedPdfiumModule): Doc {
    return new Doc(p, p.FPDF_CreateNewDocument(), 0);
  }

  get pages(): number {
    return this.p.FPDF_GetPageCount(this.handle);
  }

  save(): Uint8Array {
    const p = this.p;
    const writer = p.PDFiumExt_OpenFileWriter();
    try {
      if (!p.PDFiumExt_SaveAsCopy(this.handle, writer)) throw new Error('could not write the PDF');
      const size = p.PDFiumExt_GetFileWriterSize(writer);
      const ptr = p.pdfium.wasmExports.malloc(size);
      try {
        p.PDFiumExt_GetFileWriterData(writer, ptr, size);
        return heap(p).slice(ptr, ptr + size);
      } finally {
        p.pdfium.wasmExports.free(ptr);
      }
    } finally {
      p.PDFiumExt_CloseFileWriter(writer);
    }
  }

  close() {
    this.p.FPDF_CloseDocument(this.handle);
    if (this.ptr) this.p.pdfium.wasmExports.free(this.ptr);
  }
}

function checkPages(n: number) {
  if (n === 0) throw new Error('this PDF has no pages');
  if (n > MAX_PAGES) throw new Error(`this PDF has ${n} pages; the limit is ${MAX_PAGES}`);
}

/**
 * Renders each page on white, at `scale` pixels per point (2 = 144 dpi),
 * shrunk to fit the bounds if given. Pages arrive one at a time, so only one
 * bitmap is in memory.
 */
export async function renderPages(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  bounds: { maxWidth: number; maxHeight: number },
  each: (page: Page, index: number, count: number) => Promise<void>,
  scale = 2,
): Promise<number> {
  const p = await start(module);
  const doc = Doc.open(p, bytes);
  try {
    const count = doc.pages;
    checkPages(count);
    for (let i = 0; i < count; i++) {
      const page = p.FPDF_LoadPage(doc.handle, i);
      if (!page) throw new Error(`could not read page ${i + 1}`);
      let bitmap = 0;
      try {
        const wPt = p.FPDF_GetPageWidthF(page);
        const hPt = p.FPDF_GetPageHeightF(page);
        let s = scale;
        if (bounds.maxWidth) s = Math.min(s, bounds.maxWidth / wPt);
        if (bounds.maxHeight) s = Math.min(s, bounds.maxHeight / hPt);
        s = Math.min(s, Math.sqrt(MAX_PAGE_PIXELS / (wPt * hPt)));
        const width = Math.max(1, Math.round(wPt * s));
        const height = Math.max(1, Math.round(hPt * s));
        bitmap = p.FPDFBitmap_Create(width, height, 1);
        if (!bitmap) throw new Error('this page is too large to render in the browser');
        p.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
        p.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
        const stride = p.FPDFBitmap_GetStride(bitmap);
        const buf = p.FPDFBitmap_GetBuffer(bitmap);
        const mem = heap(p);
        let data: Uint8Array;
        if (stride === width * 4) {
          data = mem.slice(buf, buf + width * height * 4);
        } else {
          data = new Uint8Array(width * height * 4);
          for (let y = 0; y < height; y++) data.set(mem.subarray(buf + y * stride, buf + y * stride + width * 4), y * width * 4);
        }
        p.FPDFBitmap_Destroy(bitmap);
        bitmap = 0;
        p.FPDF_ClosePage(page);
        await each({ data, width, height }, i, count);
      } finally {
        if (bitmap) p.FPDFBitmap_Destroy(bitmap);
      }
    }
    return count;
  } finally {
    doc.close();
  }
}

/** One PDF per page. */
export async function splitPages(module: WebAssembly.Module, bytes: Uint8Array): Promise<Uint8Array[]> {
  const p = await start(module);
  const src = Doc.open(p, bytes);
  try {
    checkPages(src.pages);
    const out: Uint8Array[] = [];
    const idx = p.pdfium.wasmExports.malloc(4);
    try {
      for (let i = 0; i < src.pages; i++) {
        const dest = Doc.create(p);
        try {
          p.pdfium.setValue(idx, i, 'i32');
          if (!p.FPDF_ImportPagesByIndex(dest.handle, src.handle, idx, 1, 0)) throw new Error(`could not copy page ${i + 1}`);
          out.push(dest.save());
        } finally {
          dest.close();
        }
      }
    } finally {
      p.pdfium.wasmExports.free(idx);
    }
    return out;
  } finally {
    src.close();
  }
}

/** All pages of every input, in order, in one PDF. */
export async function mergePdfs(module: WebAssembly.Module, inputs: Uint8Array[]): Promise<Uint8Array> {
  const p = await start(module);
  const dest = Doc.create(p);
  try {
    for (const [n, bytes] of inputs.entries()) {
      const src = Doc.open(p, bytes);
      try {
        if (!p.FPDF_ImportPages(dest.handle, src.handle, null as unknown as string, dest.pages)) {
          throw new Error(`could not copy the pages of file ${n + 1}`);
        }
      } finally {
        src.close();
      }
      if (dest.pages > MAX_PAGES * 2) throw new Error('the combined PDF would be too long');
    }
    return dest.save();
  } finally {
    dest.close();
  }
}
