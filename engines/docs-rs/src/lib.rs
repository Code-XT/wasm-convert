//! Document conversion: Markdown, HTML and Word (.docx), through one small
//! document model (see `doc`).

pub mod convert;
pub mod doc;
pub mod docx;
pub mod html;
pub mod md;
pub mod tree;

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn convert(bytes: &[u8], from: &str, to: &str) -> Result<Vec<u8>, JsError> {
    convert::convert(bytes, from, to).map_err(|e| JsError::new(&e))
}

/// Conversions this build supports, as `from,...>to,...;...`.
#[wasm_bindgen(js_name = conversionTable)]
pub fn conversion_table() -> String {
    convert::TABLE.to_string()
}
