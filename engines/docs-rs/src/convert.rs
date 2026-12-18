use crate::{docx, html, md};

/// Every reader pairs with every other writer.
pub const TABLE: &str = "md>html,docx;html>md,docx;docx>md,html";

pub fn convert(bytes: &[u8], from: &str, to: &str) -> Result<Vec<u8>, String> {
    let supported = TABLE.split(';').any(|g| {
        let (f, t) = g.split_once('>').unwrap();
        f.split(',').any(|x| x == from) && t.split(',').any(|x| x == to)
    });
    if !supported {
        return Err(format!("can't convert {from} to {to}"));
    }
    if from == "md" && to == "html" {
        return Ok(md::to_html(&text(bytes)?).into_bytes());
    }
    let doc = match from {
        "md" => md::read(&text(bytes)?),
        "html" => html::read(&text(bytes)?),
        "docx" => docx::read(bytes)?,
        _ => unreachable!(),
    };
    Ok(match to {
        "md" => md::write(&doc).into_bytes(),
        "html" => html::write(&doc).into_bytes(),
        "docx" => docx::write(&doc)?,
        _ => unreachable!(),
    })
}

/// UTF-8 text, without a byte-order mark. HTML in other encodings is read
/// leniently rather than refused.
fn text(bytes: &[u8]) -> Result<String, String> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    if bytes.starts_with(b"\xff\xfe") || bytes.starts_with(b"\xfe\xff") {
        return Err("UTF-16 text isn't supported; save it as UTF-8".into());
    }
    Ok(String::from_utf8_lossy(bytes).into_owned())
}
