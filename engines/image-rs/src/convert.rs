//! Decode -> (resize) -> encode. Plain Rust, so it can be tested natively.

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ColorType, DynamicImage, ImageReader, Limits, Rgb, RgbImage};

use crate::formats::Fmt;
use crate::svg;

/// 100 megapixels: about 400 MB as RGBA8, which is as much as is safe inside
/// a 32-bit wasm memory with room left for the encoder.
pub const MAX_PIXELS: u64 = 100_000_000;
const MAX_ICO_SIDE: u32 = 256;

#[derive(Clone, Copy, Debug, Default)]
pub struct Opts {
    /// 1-100. Used by JPEG and AVIF. 0 = encoder default.
    pub quality: u8,
    /// Bounding box. 0 = no bound. Raster images are only ever shrunk;
    /// SVGs are scaled to fit.
    pub max_width: u32,
    pub max_height: u32,
}

pub fn detect(bytes: &[u8]) -> Option<Fmt> {
    if looks_like_svg(bytes) {
        return Some(Fmt::Svg);
    }
    let f = image::guess_format(bytes).ok()?;
    Fmt::ALL.into_iter().find(|x| x.image_format() == Some(f))
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        return false; // svgz is accepted when "svg" is named explicitly
    }
    let head = &bytes[..bytes.len().min(1024)];
    let text = String::from_utf8_lossy(head);
    text.contains("<svg")
}

pub fn convert(bytes: &[u8], from: Option<Fmt>, to: Fmt, opts: Opts) -> Result<Vec<u8>, String> {
    let from = match from {
        Some(f) => f,
        None => detect(bytes).ok_or("could not recognise the input format")?,
    };
    if !from.can_decode() {
        return Err(format!("{} files can't be read yet", from.id()));
    }
    if !to.can_encode() {
        return Err(format!("{} files can't be written yet", to.id()));
    }

    // A JPEG goes onto a PDF page as-is, unless it has to shrink.
    if from == Fmt::Jpeg && to == Fmt::Pdf {
        if let Some((w, h, pdf)) = crate::pdf::from_jpeg(bytes) {
            let fits = (opts.max_width == 0 || w <= opts.max_width) && (opts.max_height == 0 || h <= opts.max_height);
            if fits && (w as u64 * h as u64) <= MAX_PIXELS {
                return Ok(pdf);
            }
        }
    }

    let img = decode(bytes, from, opts)?;
    let img = resize(img, from, to, opts);
    let img = prepare(img, to);
    encode(&img, to, opts.quality)
}

/// Decodes and resizes, returning straight-alpha RGBA pixels, for encoders
/// that live outside this crate (libwebp's lossy WebP).
pub fn decode_rgba(bytes: &[u8], from: Option<Fmt>, opts: Opts) -> Result<image::RgbaImage, String> {
    let from = match from {
        Some(f) => f,
        None => detect(bytes).ok_or("could not recognise the input format")?,
    };
    if !from.can_decode() {
        return Err(format!("{} files can't be read yet", from.id()));
    }
    let img = decode(bytes, from, opts)?;
    // Target only matters for ICO's size cap; PNG has none.
    Ok(resize(img, from, Fmt::Png, opts).to_rgba8())
}

/// Encodes pixels decoded elsewhere (HEIC, AVIF, SVG with text), applying
/// the same resizing and format rules as `convert`.
pub fn encode_rgba(img: image::RgbaImage, to: Fmt, opts: Opts) -> Result<Vec<u8>, String> {
    if !to.can_encode() {
        return Err(format!("{} files can't be written yet", to.id()));
    }
    if img.width() as u64 * img.height() as u64 > MAX_PIXELS {
        return Err(format!("image is {}x{}; the limit is 100 megapixels", img.width(), img.height()));
    }
    // "Png" as the source: never an SVG (already rendered), so bounds shrink only.
    let img = resize(DynamicImage::ImageRgba8(img), Fmt::Png, to, opts);
    let img = prepare(img, to);
    encode(&img, to, opts.quality)
}

fn decode(bytes: &[u8], from: Fmt, opts: Opts) -> Result<DynamicImage, String> {
    if from == Fmt::Svg {
        return svg::render(bytes, opts.max_width, opts.max_height).map(DynamicImage::ImageRgba8);
    }
    let fmt = from.image_format().expect("raster format");
    let mut reader = ImageReader::with_format(Cursor::new(bytes), fmt);
    let mut limits = Limits::default();
    limits.max_alloc = Some(1 << 30);
    reader.limits(limits.clone());

    let (w, h) = reader
        .into_dimensions()
        .map_err(|e| format!("could not read {} header: {e}", from.id()))?;
    if w as u64 * h as u64 > MAX_PIXELS {
        return Err(format!("image is {w}x{h}; the limit is 100 megapixels"));
    }

    let mut reader = ImageReader::with_format(Cursor::new(bytes), fmt);
    reader.limits(limits);
    reader
        .decode()
        .map_err(|e| format!("could not decode {}: {e}", from.id()))
}

fn resize(img: DynamicImage, from: Fmt, to: Fmt, opts: Opts) -> DynamicImage {
    // SVGs were already rendered at the requested size.
    let (mut bw, mut bh) = if from == Fmt::Svg {
        (0, 0)
    } else {
        (opts.max_width, opts.max_height)
    };
    if to == Fmt::Ico {
        bw = if bw == 0 { MAX_ICO_SIDE } else { bw.min(MAX_ICO_SIDE) };
        bh = if bh == 0 { MAX_ICO_SIDE } else { bh.min(MAX_ICO_SIDE) };
    }
    let bw = if bw == 0 { u32::MAX } else { bw };
    let bh = if bh == 0 { u32::MAX } else { bh };
    if img.width() <= bw && img.height() <= bh {
        return img;
    }
    img.resize(bw, bh, FilterType::Lanczos3)
}

/// Converts pixels to a layout the target encoder accepts.
fn prepare(img: DynamicImage, to: Fmt) -> DynamicImage {
    let alpha = img.color().has_alpha();
    let deep = matches!(
        img.color(),
        ColorType::L16
            | ColorType::La16
            | ColorType::Rgb16
            | ColorType::Rgba16
            | ColorType::Rgb32F
            | ColorType::Rgba32F
    );
    let gray = matches!(img.color(), ColorType::L8 | ColorType::L16);

    if to.supports_16bit() && deep {
        return if alpha {
            DynamicImage::ImageRgba16(img.to_rgba16())
        } else if gray && to == Fmt::Png {
            DynamicImage::ImageLuma16(img.to_luma16())
        } else {
            DynamicImage::ImageRgb16(img.to_rgb16())
        };
    }
    // ICO embeds PNGs, and ICO readers require those to be RGBA.
    if to == Fmt::Ico || (alpha && to.supports_alpha()) {
        return DynamicImage::ImageRgba8(img.to_rgba8());
    }
    if alpha {
        return DynamicImage::ImageRgb8(flatten_on_white(&img));
    }
    if gray && matches!(to, Fmt::Png | Fmt::Jpeg | Fmt::Tiff | Fmt::Bmp | Fmt::Pnm) {
        return DynamicImage::ImageLuma8(img.to_luma8());
    }
    DynamicImage::ImageRgb8(img.to_rgb8())
}

fn flatten_on_white(img: &DynamicImage) -> RgbImage {
    let rgba = img.to_rgba8();
    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let p = rgba.get_pixel(x, y).0;
        let a = p[3] as u32;
        let mix = |c: u8| ((c as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
        Rgb([mix(p[0]), mix(p[1]), mix(p[2])])
    })
}

fn encode(img: &DynamicImage, to: Fmt, quality: u8) -> Result<Vec<u8>, String> {
    let q = if quality == 0 { 85 } else { quality.clamp(1, 100) };
    let mut out = Cursor::new(Vec::new());
    let res = match to {
        Fmt::Jpeg => img.write_with_encoder(JpegEncoder::new_with_quality(&mut out, q)),
        Fmt::Pdf => return Ok(crate::pdf::from_image(img)),
        _ => img.write_to(&mut out, to.image_format().expect("raster format")),
    };
    res.map_err(|e| format!("could not encode {}: {e}", to.id()))?;
    Ok(out.into_inner())
}
