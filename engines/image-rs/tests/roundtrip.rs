use std::io::Cursor;

use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use image_rs_engine::convert::{convert, detect, Opts};
use image_rs_engine::formats::Fmt;

const W: u32 = 64;
const H: u32 = 48;

fn source(alpha: bool) -> Vec<u8> {
    let img = RgbaImage::from_fn(W, H, |x, y| {
        let a = if alpha { (x * 4) as u8 } else { 255 };
        Rgba([(x * 4) as u8, (y * 5) as u8, 128, a])
    });
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(img).write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}

fn decode(bytes: &[u8], fmt: Fmt) -> DynamicImage {
    image::load_from_memory_with_format(bytes, fmt.image_format().unwrap())
        .unwrap_or_else(|e| panic!("output {} does not decode: {e}", fmt.id()))
}

fn raster_inputs() -> impl Iterator<Item = Fmt> {
    Fmt::ALL.into_iter().filter(|f| f.can_decode() && f.can_encode() && *f != Fmt::Svg)
}

fn targets() -> impl Iterator<Item = Fmt> {
    Fmt::ALL.into_iter().filter(|f| f.can_encode())
}

#[test]
fn every_pair_round_trips() {
    for alpha in [false, true] {
        let png = source(alpha);
        for from in raster_inputs() {
            let input = convert(&png, Some(Fmt::Png), from, Opts::default())
                .unwrap_or_else(|e| panic!("png -> {} (alpha={alpha}): {e}", from.id()));
            // TGA has no leading signature: the app identifies it by extension.
            if from != Fmt::Tga {
                assert_eq!(detect(&input), Some(from), "detect {}", from.id());
            }

            for to in targets() {
                let out = convert(&input, Some(from), to, Opts::default())
                    .unwrap_or_else(|e| panic!("{} -> {} (alpha={alpha}): {e}", from.id(), to.id()));
                if to == Fmt::Pdf {
                    // No PDF reader here: the app's PDFium tests read these back.
                    assert!(out.starts_with(b"%PDF-1.4") && out.ends_with(b"%%EOF\n"), "{} -> pdf", from.id());
                    continue;
                }
                let img = decode(&out, to);
                assert_eq!(img.dimensions(), (W, H), "{} -> {}", from.id(), to.id());
            }
        }
    }
}

#[test]
fn auto_detects_input() {
    let out = convert(&source(false), None, Fmt::Jpeg, Opts::default()).unwrap();
    assert_eq!(detect(&out), Some(Fmt::Jpeg));
}

#[test]
fn shrinks_to_bounds_keeping_aspect() {
    let opts = Opts { max_width: 32, ..Opts::default() };
    let out = convert(&source(false), Some(Fmt::Png), Fmt::Png, opts).unwrap();
    assert_eq!(decode(&out, Fmt::Png).dimensions(), (32, 24));
}

#[test]
fn never_enlarges_raster() {
    let opts = Opts { max_width: 1000, max_height: 1000, ..Opts::default() };
    let out = convert(&source(false), Some(Fmt::Png), Fmt::Png, opts).unwrap();
    assert_eq!(decode(&out, Fmt::Png).dimensions(), (W, H));
}

#[test]
fn ico_is_capped_at_256() {
    let big = RgbaImage::from_pixel(600, 300, Rgba([1, 2, 3, 255]));
    let mut png = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(big).write_to(&mut png, ImageFormat::Png).unwrap();
    let out = convert(png.get_ref(), Some(Fmt::Png), Fmt::Ico, Opts::default()).unwrap();
    assert_eq!(decode(&out, Fmt::Ico).dimensions(), (256, 128));
}

#[test]
fn transparency_becomes_white_in_jpeg() {
    let clear = RgbaImage::from_pixel(8, 8, Rgba([0, 0, 0, 0]));
    let mut png = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(clear).write_to(&mut png, ImageFormat::Png).unwrap();
    let out = convert(png.get_ref(), Some(Fmt::Png), Fmt::Jpeg, Opts::default()).unwrap();
    let px = decode(&out, Fmt::Jpeg).to_rgb8().get_pixel(4, 4).0;
    assert!(px.iter().all(|&c| c > 245), "expected white, got {px:?}");
}

#[test]
fn jpeg_quality_changes_size() {
    let png = source(false);
    let lo = convert(&png, Some(Fmt::Png), Fmt::Jpeg, Opts { quality: 10, ..Opts::default() }).unwrap();
    let hi = convert(&png, Some(Fmt::Png), Fmt::Jpeg, Opts { quality: 95, ..Opts::default() }).unwrap();
    assert!(lo.len() < hi.len());
}

#[test]
fn decode_rgba_shrinks_and_keeps_alpha() {
    let opts = Opts { max_width: 16, ..Opts::default() };
    let img = image_rs_engine::convert::decode_rgba(&source(true), None, opts).unwrap();
    assert_eq!(img.dimensions(), (16, 12));
    assert!(img.get_pixel(0, 0).0[3] < 32, "alpha kept, not flattened");
}

#[test]
fn encode_rgba_applies_bounds_and_alpha_rules() {
    let px = RgbaImage::from_pixel(40, 20, Rgba([10, 20, 30, 0]));
    let opts = Opts { max_width: 20, ..Opts::default() };
    let out = image_rs_engine::convert::encode_rgba(px.clone(), Fmt::Jpeg, opts).unwrap();
    let img = decode(&out, Fmt::Jpeg);
    assert_eq!(img.dimensions(), (20, 10));
    assert!(img.to_rgb8().get_pixel(5, 5).0.iter().all(|&c| c > 245), "flattened on white");
    assert!(image_rs_engine::convert::encode_rgba(px, Fmt::Svg, Opts::default()).is_err());
}

#[test]
fn pdf_pages_hold_the_image() {
    // JPEG goes in untouched.
    let jpg = convert(&source(false), Some(Fmt::Png), Fmt::Jpeg, Opts::default()).unwrap();
    let pdf = convert(&jpg, Some(Fmt::Jpeg), Fmt::Pdf, Opts::default()).unwrap();
    assert!(pdf.windows(jpg.len()).any(|w| w == jpg.as_slice()), "JPEG bytes embedded as-is");
    assert!(String::from_utf8_lossy(&pdf).contains("/DCTDecode"));
    // Transparency becomes a soft mask; page is the image at 96 dpi.
    let bytes = convert(&source(true), Some(Fmt::Png), Fmt::Pdf, Opts::default()).unwrap();
    let pdf = String::from_utf8_lossy(&bytes).into_owned();
    assert!(pdf.contains("/SMask 6 0 R") && pdf.contains("/FlateDecode"));
    assert!(pdf.contains(&format!("/MediaBox [0 0 {} {}]", W as f64 * 0.75, H as f64 * 0.75)), "{}", &pdf[..300]);
    // The xref offset (in bytes) points at the table, and each entry at its object.
    let xref_at: usize = pdf.rsplit("startxref\n").next().unwrap().lines().next().unwrap().parse().unwrap();
    assert!(bytes[xref_at..].starts_with(b"xref"));
    let table = String::from_utf8_lossy(&bytes[xref_at..]).into_owned();
    for (n, line) in table.lines().skip(3).take_while(|l| l.ends_with(" n ")).enumerate() {
        let at: usize = line[..10].parse().unwrap();
        assert!(bytes[at..].starts_with(format!("{} 0 obj", n + 1).as_bytes()), "object {}", n + 1);
    }
}

const SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">
  <rect width="40" height="20" fill="#ff0000"/></svg>"##;

#[test]
fn svg_renders_at_natural_size() {
    assert_eq!(detect(SVG.as_bytes()), Some(Fmt::Svg));
    let out = convert(SVG.as_bytes(), None, Fmt::Png, Opts::default()).unwrap();
    let img = decode(&out, Fmt::Png);
    assert_eq!(img.dimensions(), (40, 20));
    assert_eq!(img.to_rgba8().get_pixel(10, 10).0, [255, 0, 0, 255]);
}

#[test]
fn svg_scales_up_to_bounds() {
    let opts = Opts { max_width: 400, ..Opts::default() };
    let out = convert(SVG.as_bytes(), Some(Fmt::Svg), Fmt::Webp, opts).unwrap();
    assert_eq!(decode(&out, Fmt::Webp).dimensions(), (400, 200));
}

#[test]
fn rejects_garbage_and_unsupported() {
    assert!(convert(b"not an image", None, Fmt::Png, Opts::default()).is_err());
    assert!(convert(&source(false), Some(Fmt::Png), Fmt::Svg, Opts::default()).is_err());
    assert!(convert(&source(false), Some(Fmt::Avif), Fmt::Png, Opts::default()).is_err());
}

#[test]
fn rejects_huge_dimensions_before_decoding() {
    // A valid 20000x20000 PNG header (400 MP) on a tiny file.
    let enc = png_header(20_000, 20_000);
    let err = convert(&enc, Some(Fmt::Png), Fmt::Jpeg, Opts::default()).unwrap_err();
    assert!(err.contains("100 megapixels"), "{err}");
}

fn png_header(w: u32, h: u32) -> Vec<u8> {
    let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut ihdr = b"IHDR".to_vec();
    ihdr.extend_from_slice(&w.to_be_bytes());
    ihdr.extend_from_slice(&h.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    v.extend_from_slice(&13u32.to_be_bytes());
    v.extend_from_slice(&ihdr);
    v.extend_from_slice(&crc32(&ihdr).to_be_bytes());
    for name in [b"IDAT", b"IEND"] {
        v.extend_from_slice(&0u32.to_be_bytes());
        v.extend_from_slice(name);
        v.extend_from_slice(&crc32(name).to_be_bytes());
    }
    v
}

fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c ^= b as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
        }
    }
    !c
}
