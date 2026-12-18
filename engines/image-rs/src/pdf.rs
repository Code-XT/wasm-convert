//! Single-page PDFs holding one image, page sized to the image at 96 dpi.

use image::{DynamicImage, GenericImageView};

/// PDF viewers cap pages at 200 inches.
const MAX_PT: f64 = 14_400.0;

/// From decoded pixels: lossless (Flate), with a soft mask for transparency.
pub fn from_image(img: &DynamicImage) -> Vec<u8> {
    let (w, h) = img.dimensions();
    let (color, alpha): (Vec<u8>, Option<Vec<u8>>) = match img {
        DynamicImage::ImageLuma8(g) => (g.as_raw().clone(), None),
        DynamicImage::ImageLumaA8(ga) => {
            let (g, a) = ga.as_raw().chunks_exact(2).map(|p| (p[0], p[1])).unzip();
            (g, Some(a))
        }
        img if img.color().has_alpha() => {
            let rgba = img.to_rgba8();
            let mut rgb = Vec::with_capacity(rgba.len() / 4 * 3);
            let mut a = Vec::with_capacity(rgba.len() / 4);
            for p in rgba.as_raw().chunks_exact(4) {
                rgb.extend_from_slice(&p[..3]);
                a.push(p[3]);
            }
            (rgb, Some(a))
        }
        img => (img.to_rgb8().into_raw(), None),
    };
    let gray = color.len() == (w * h) as usize;
    // A fully opaque mask is wasted bytes.
    let alpha = alpha.filter(|a| a.iter().any(|&v| v != 255));
    let space = if gray { "/DeviceGray" } else { "/DeviceRGB" };
    let image = format!("/Width {w} /Height {h} /ColorSpace {space} /BitsPerComponent 8 /Filter /FlateDecode");
    let mask = alpha.map(|a| deflate(&a));
    write(w, h, &image, &deflate(&color), mask.as_deref())
}

/// From a baseline/progressive JPEG as-is (no re-compression). Returns None
/// for CMYK and other layouts that need extra PDF colour handling.
pub fn from_jpeg(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let (w, h, components) = jpeg_sof(bytes)?;
    let space = match components {
        1 => "/DeviceGray",
        3 => "/DeviceRGB",
        _ => return None,
    };
    let image = format!("/Width {w} /Height {h} /ColorSpace {space} /BitsPerComponent 8 /Filter /DCTDecode");
    Some((w, h, write(w, h, &image, bytes, None)))
}

fn deflate(data: &[u8]) -> Vec<u8> {
    miniz_oxide::deflate::compress_to_vec_zlib(data, 6)
}

fn write(w: u32, h: u32, image_dict: &str, image: &[u8], mask: Option<&[u8]>) -> Vec<u8> {
    let mut pw = w as f64 * 0.75;
    let mut ph = h as f64 * 0.75;
    let scale = (MAX_PT / pw.max(ph)).min(1.0);
    pw *= scale;
    ph *= scale;
    let (pw, ph) = (fmt_num(pw), fmt_num(ph));

    let mut out: Vec<u8> = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n".to_vec();
    let mut offsets = Vec::new();
    let mut obj = |out: &mut Vec<u8>, body: &[u8]| {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", offsets.len()).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    };
    let stream = |dict: &str, data: &[u8]| {
        let mut v = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
        v.extend_from_slice(data);
        v.extend_from_slice(b"\nendstream");
        v
    };
    let content = format!("q {pw} 0 0 {ph} 0 0 cm /Im0 Do Q");
    let smask = if mask.is_some() { " /SMask 6 0 R" } else { "" };

    obj(&mut out, b"<< /Type /Catalog /Pages 2 0 R >>");
    obj(&mut out, b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    obj(
        &mut out,
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {pw} {ph}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>")
            .as_bytes(),
    );
    obj(&mut out, &stream(&format!("/Type /XObject /Subtype /Image {image_dict}{smask}"), image));
    obj(&mut out, &stream("", content.as_bytes()));
    if let Some(m) = mask {
        obj(
            &mut out,
            &stream(&format!("/Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode"), m),
        );
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len() + 1).as_bytes());
    for o in &offsets {
        out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", offsets.len() + 1).as_bytes());
    out
}

fn fmt_num(v: f64) -> String {
    let s = format!("{v:.2}");
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Width, height and component count from a JPEG's frame header.
fn jpeg_sof(b: &[u8]) -> Option<(u32, u32, u8)> {
    if !b.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut i = 2;
    while i + 9 < b.len() {
        if b[i] != 0xff {
            i += 1;
            continue;
        }
        let m = b[i + 1];
        if m == 0xff || m == 0x01 || (0xd0..=0xd8).contains(&m) {
            i += if m == 0xff { 1 } else { 2 };
            continue;
        }
        let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        if (0xc0..=0xcf).contains(&m) && ![0xc4, 0xc8, 0xcc].contains(&m) {
            let h = u16::from_be_bytes([b[i + 5], b[i + 6]]) as u32;
            let w = u16::from_be_bytes([b[i + 7], b[i + 8]]) as u32;
            return Some((w, h, b[i + 9]));
        }
        i += 2 + len;
    }
    None
}
