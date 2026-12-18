//! The formats this engine knows, and what it can do with each.

use image::ImageFormat;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fmt {
    Png,
    Jpeg,
    Gif,
    Webp,
    Bmp,
    Tiff,
    Ico,
    Qoi,
    Tga,
    Pnm,
    Avif,
    Svg,
    /// Output only: the image on a page.
    Pdf,
}

impl Fmt {
    pub const ALL: [Fmt; 13] = [
        Fmt::Png,
        Fmt::Jpeg,
        Fmt::Gif,
        Fmt::Webp,
        Fmt::Bmp,
        Fmt::Tiff,
        Fmt::Ico,
        Fmt::Qoi,
        Fmt::Tga,
        Fmt::Pnm,
        Fmt::Avif,
        Fmt::Svg,
        Fmt::Pdf,
    ];

    pub fn parse(s: &str) -> Option<Fmt> {
        Some(match s.to_ascii_lowercase().as_str() {
            "png" => Fmt::Png,
            "jpeg" | "jpg" => Fmt::Jpeg,
            "gif" => Fmt::Gif,
            "webp" => Fmt::Webp,
            "bmp" => Fmt::Bmp,
            "tiff" | "tif" => Fmt::Tiff,
            "ico" => Fmt::Ico,
            "qoi" => Fmt::Qoi,
            "tga" => Fmt::Tga,
            "pnm" | "ppm" | "pgm" | "pbm" | "pam" => Fmt::Pnm,
            "avif" => Fmt::Avif,
            "svg" => Fmt::Svg,
            "pdf" => Fmt::Pdf,
            _ => return None,
        })
    }

    pub fn id(self) -> &'static str {
        match self {
            Fmt::Png => "png",
            Fmt::Jpeg => "jpeg",
            Fmt::Gif => "gif",
            Fmt::Webp => "webp",
            Fmt::Bmp => "bmp",
            Fmt::Tiff => "tiff",
            Fmt::Ico => "ico",
            Fmt::Qoi => "qoi",
            Fmt::Tga => "tga",
            Fmt::Pnm => "pnm",
            Fmt::Avif => "avif",
            Fmt::Svg => "svg",
            Fmt::Pdf => "pdf",
        }
    }

    /// The `image` crate format, for everything except SVG.
    pub fn image_format(self) -> Option<ImageFormat> {
        Some(match self {
            Fmt::Png => ImageFormat::Png,
            Fmt::Jpeg => ImageFormat::Jpeg,
            Fmt::Gif => ImageFormat::Gif,
            Fmt::Webp => ImageFormat::WebP,
            Fmt::Bmp => ImageFormat::Bmp,
            Fmt::Tiff => ImageFormat::Tiff,
            Fmt::Ico => ImageFormat::Ico,
            Fmt::Qoi => ImageFormat::Qoi,
            Fmt::Tga => ImageFormat::Tga,
            Fmt::Pnm => ImageFormat::Pnm,
            Fmt::Avif => ImageFormat::Avif,
            Fmt::Svg | Fmt::Pdf => return None,
        })
    }

    pub fn can_decode(self) -> bool {
        // AVIF goes through dav1d and PDF through PDFium, in the app.
        !matches!(self, Fmt::Avif | Fmt::Pdf)
    }

    pub fn can_encode(self) -> bool {
        match self {
            Fmt::Svg => false,
            // AVIF goes through libavif in the app (rav1e is far slower in wasm).
            Fmt::Avif => false,
            _ => true,
        }
    }

    /// Whether the encoded format can store transparency.
    pub fn supports_alpha(self) -> bool {
        !matches!(self, Fmt::Jpeg | Fmt::Pnm)
    }

    /// Whether the encoder keeps more than 8 bits per channel.
    pub fn supports_16bit(self) -> bool {
        matches!(self, Fmt::Png | Fmt::Tiff)
    }
}
