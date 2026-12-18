//! image-rs engine: the WebAssembly entry points.
//!
//! JS calls `convert(bytes, from, to, quality, maxWidth, maxHeight)` and gets
//! the encoded file back as a `Uint8Array`, or an `Error` with a readable message.

pub mod convert;
pub mod formats;
mod svg;

use wasm_bindgen::prelude::*;

use convert::Opts;
use formats::Fmt;

/// `from` may be "auto" to sniff the input. Numeric options use 0 for "unset".
#[wasm_bindgen]
pub fn convert(
    bytes: &[u8],
    from: &str,
    to: &str,
    quality: u8,
    max_width: u32,
    max_height: u32,
) -> Result<Vec<u8>, JsError> {
    let from = if from == "auto" {
        None
    } else {
        Some(Fmt::parse(from).ok_or_else(|| JsError::new(&format!("unknown format: {from}")))?)
    };
    let to = Fmt::parse(to).ok_or_else(|| JsError::new(&format!("unknown format: {to}")))?;
    let opts = Opts { quality, max_width, max_height };
    convert::convert(bytes, from, to, opts).map_err(|e| JsError::new(&e))
}

/// Decoded pixels handed to JS-side encoders.
#[wasm_bindgen]
pub struct Rgba {
    width: u32,
    height: u32,
    data: Vec<u8>,
}

#[wasm_bindgen]
impl Rgba {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }
    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }
    /// Moves the pixels out (a copy into JS memory; call once).
    #[wasm_bindgen(js_name = takeData)]
    pub fn take_data(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.data)
    }
}

/// Decode (and shrink to the bounds) without encoding.
#[wasm_bindgen(js_name = decodeRgba)]
pub fn decode_rgba(bytes: &[u8], from: &str, max_width: u32, max_height: u32) -> Result<Rgba, JsError> {
    let from = if from == "auto" {
        None
    } else {
        Some(Fmt::parse(from).ok_or_else(|| JsError::new(&format!("unknown format: {from}")))?)
    };
    let opts = Opts { quality: 0, max_width, max_height };
    let img = convert::decode_rgba(bytes, from, opts).map_err(|e| JsError::new(&e))?;
    Ok(Rgba { width: img.width(), height: img.height(), data: img.into_raw() })
}

/// The detected format id, or an empty string.
#[wasm_bindgen]
pub fn detect(bytes: &[u8]) -> String {
    convert::detect(bytes).map(|f| f.id().to_string()).unwrap_or_default()
}

/// Space-separated ids, so tests can compare the build against the JS manifest.
#[wasm_bindgen(js_name = decodableFormats)]
pub fn decodable_formats() -> String {
    ids(|f| f.can_decode())
}

#[wasm_bindgen(js_name = encodableFormats)]
pub fn encodable_formats() -> String {
    ids(|f| f.can_encode())
}

fn ids(pred: impl Fn(Fmt) -> bool) -> String {
    Fmt::ALL.into_iter().filter(|f| pred(*f)).map(Fmt::id).collect::<Vec<_>>().join(" ")
}
