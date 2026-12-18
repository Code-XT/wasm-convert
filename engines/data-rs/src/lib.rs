//! data-rs engine: structured data (JSON, YAML, TOML, CSV, TSV, XML) through a
//! common JSON value, plus Markdown -> HTML.

pub mod convert;
mod csvfmt;
mod markdown;
mod tomlfmt;
mod xml;

use wasm_bindgen::prelude::*;

/// `pretty` affects JSON and XML; the other formats are always readable.
#[wasm_bindgen]
pub fn convert(bytes: &[u8], from: &str, to: &str, pretty: bool) -> Result<Vec<u8>, JsError> {
    convert::convert(bytes, from, to, convert::Opts { pretty }).map_err(|e| JsError::new(&e))
}

#[wasm_bindgen(js_name = conversionTable)]
pub fn conversion_table() -> String {
    convert::table()
}
