//! SVG -> RGBA rasterisation through resvg.

use image::RgbaImage;
use resvg::{tiny_skia, usvg};

use crate::convert::MAX_PIXELS;

/// Renders an SVG. With a size bound the drawing is scaled (up or down) to
/// fit inside it, since a vector image has no "real" pixel size.
pub fn render(bytes: &[u8], max_w: u32, max_h: u32) -> Result<RgbaImage, String> {
    #[cfg(feature = "text")]
    let fonts = crate::fonts::Resolver::new();
    let resolvers = usvg::Resolvers {
        #[cfg(feature = "text")]
        font: &fonts,
        ..usvg::Resolvers::default()
    };
    let tree = usvg::Tree::from_data(bytes, &usvg::Options::default(), &resolvers)
        .map_err(|e| format!("invalid SVG: {e}"))?;

    let size = tree.size();
    let (sw, sh) = (size.width().max(1.0), size.height().max(1.0));
    let scale = match (max_w, max_h) {
        (0, 0) => 1.0,
        (w, 0) => w as f32 / sw,
        (0, h) => h as f32 / sh,
        (w, h) => (w as f32 / sw).min(h as f32 / sh),
    };
    let w = (sw * scale).round().max(1.0) as u32;
    let h = (sh * scale).round().max(1.0) as u32;
    if w as u64 * h as u64 > MAX_PIXELS {
        return Err(format!("SVG output of {w}x{h} is too large"));
    }

    let mut pixmap =
        tiny_skia::Pixmap::new(w, h).ok_or_else(|| "could not allocate canvas".to_string())?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(w as f32 / sw, h as f32 / sh),
        &mut pixmap.as_mut(),
    );

    // tiny-skia stores premultiplied alpha; image wants straight alpha.
    let mut raw = Vec::with_capacity((w * h * 4) as usize);
    for p in pixmap.pixels() {
        let c = p.demultiply();
        raw.extend_from_slice(&[c.red(), c.green(), c.blue(), c.alpha()]);
    }
    RgbaImage::from_raw(w, h, raw).ok_or_else(|| "bad SVG buffer size".to_string())
}
