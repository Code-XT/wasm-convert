use serde_json::Value;

use crate::{csvfmt, markdown, tomlfmt, xml};

#[derive(Clone, Copy, Debug)]
pub struct Opts {
    pub pretty: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Opts { pretty: true }
    }
}

/// Formats that go through the shared value model.
pub const DATA: [&str; 6] = ["json", "yaml", "toml", "csv", "tsv", "xml"];

/// "from>to,to;from>to" for drift checks against the JS manifest.
pub fn table() -> String {
    let d = DATA.join(",");
    format!("{d}>{d};md>html")
}

pub fn convert(bytes: &[u8], from: &str, to: &str, opts: Opts) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "the file isn't valid UTF-8 text".to_string())?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);

    if from == "md" {
        return match to {
            "html" => Ok(markdown::to_html(text).into_bytes()),
            _ => Err(format!("Markdown can't be converted to {to}")),
        };
    }
    if !DATA.contains(&from) {
        return Err(format!("unknown input format: {from}"));
    }
    if !DATA.contains(&to) {
        return Err(format!("{from} can't be converted to {to}"));
    }

    let value = parse(text, from)?;
    let out = write(&value, to, opts)?;
    Ok(out.into_bytes())
}

pub fn parse(text: &str, from: &str) -> Result<Value, String> {
    match from {
        "json" => serde_json::from_str(text).map_err(|e| format!("invalid JSON: {e}")),
        "yaml" => parse_yaml(text),
        "toml" => tomlfmt::parse(text),
        "csv" => csvfmt::parse(text, None),
        "tsv" => csvfmt::parse(text, Some(b'\t')),
        "xml" => xml::parse(text),
        _ => Err(format!("unknown input format: {from}")),
    }
}

pub fn write(value: &Value, to: &str, opts: Opts) -> Result<String, String> {
    match to {
        "json" => {
            let mut s = if opts.pretty {
                serde_json::to_string_pretty(value)
            } else {
                serde_json::to_string(value)
            }
            .map_err(|e| e.to_string())?;
            s.push('\n');
            Ok(s)
        }
        "yaml" => serde_saphyr::to_string(value).map_err(|e| format!("could not write YAML: {e}")),
        "toml" => tomlfmt::write(value),
        "csv" => csvfmt::write(value, b','),
        "tsv" => csvfmt::write(value, b'\t'),
        "xml" => Ok(xml::write(value, opts.pretty)),
        _ => Err(format!("unknown output format: {to}")),
    }
}

/// A YAML file with several `---` documents becomes a list of them.
fn parse_yaml(text: &str) -> Result<Value, String> {
    match serde_saphyr::from_str::<Value>(text) {
        Ok(v) => Ok(v),
        Err(first) => match serde_saphyr::from_multiple::<Value>(text) {
            Ok(docs) if docs.len() > 1 => Ok(Value::Array(docs)),
            _ => Err(format!("invalid YAML: {first}")),
        },
    }
}
