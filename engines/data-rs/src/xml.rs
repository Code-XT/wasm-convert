//! XML <-> value, using the common convention: attributes become "@name"
//! keys, mixed text becomes "#text", repeated child elements become lists,
//! and an element holding only text becomes a string.

use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use serde_json::{Map, Value};

struct Frame {
    name: String,
    map: Map<String, Value>,
    text: String,
}

pub fn parse(text: &str) -> Result<Value, String> {
    // No trim_text: it would also eat the spaces around entities ("a &amp; b").
    // Whitespace is trimmed per element when it closes.
    let mut reader = Reader::from_str(text);

    let mut stack: Vec<Frame> = Vec::new();
    let mut root: Option<(String, Value)> = None;

    loop {
        let ev = reader
            .read_event()
            .map_err(|e| format!("invalid XML at byte {}: {e}", reader.error_position()))?;
        match ev {
            Event::Start(e) => stack.push(open(&e)?),
            Event::Empty(e) => {
                let f = open(&e)?;
                close(f, &mut stack, &mut root)?;
            }
            Event::End(_) => {
                let f = stack.pop().ok_or("invalid XML: unexpected closing tag")?;
                close(f, &mut stack, &mut root)?;
            }
            Event::Text(t) => push_text(&mut stack, t.as_ref()),
            Event::CData(t) => push_text(&mut stack, t.as_ref()),
            Event::GeneralRef(r) => {
                let s = if r.is_char_ref() {
                    r.resolve_char_ref()
                        .map_err(|e| format!("invalid XML: {e}"))?
                        .map(String::from)
                        .unwrap_or_default()
                } else {
                    let name: &str = r.as_ref();
                    resolve_predefined_entity(name)
                        .map(String::from)
                        .unwrap_or_else(|| format!("&{name};"))
                };
                push_text(&mut stack, &s);
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !stack.is_empty() {
        return Err(format!("invalid XML: <{}> is never closed", stack.last().unwrap().name));
    }
    let (name, value) = root.ok_or("the file has no XML elements")?;
    let mut m = Map::new();
    m.insert(name, value);
    Ok(Value::Object(m))
}

fn open(e: &BytesStart) -> Result<Frame, String> {
    let name = e.name().as_ref().to_string();
    let mut map = Map::new();
    for a in e.attributes() {
        let a = a.map_err(|e| format!("invalid XML attribute: {e}"))?;
        let key: &str = a.key.as_ref();
        let val = a.normalized_value(XmlVersion::Implicit1_0).map_err(|e| format!("invalid XML attribute: {e}"))?;
        map.insert(format!("@{key}"), Value::String(val.into_owned()));
    }
    Ok(Frame { name, map, text: String::new() })
}

fn push_text(stack: &mut [Frame], s: &str) {
    if let Some(f) = stack.last_mut() {
        f.text.push_str(s);
    }
}

fn close(f: Frame, stack: &mut [Frame], root: &mut Option<(String, Value)>) -> Result<(), String> {
    let text = f.text.trim().to_string();
    let value = if f.map.is_empty() {
        Value::String(text)
    } else {
        let mut m = f.map;
        if !text.is_empty() {
            m.insert("#text".into(), Value::String(text));
        }
        Value::Object(m)
    };
    match stack.last_mut() {
        Some(parent) => {
            match parent.map.get_mut(&f.name) {
                // A repeated element: the first repeat turned the entry into a list.
                Some(Value::Array(list)) => list.push(value),
                Some(existing) => {
                    let prev = existing.take();
                    *existing = Value::Array(vec![prev, value]);
                }
                None => {
                    parent.map.insert(f.name, value);
                }
            }
            Ok(())
        }
        None => {
            if root.is_some() {
                return Err("invalid XML: more than one root element".into());
            }
            *root = Some((f.name, value));
            Ok(())
        }
    }
}

pub fn write(value: &Value, pretty: bool) -> String {
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>");
    if pretty {
        out.push('\n');
    }
    match value {
        Value::Object(m) if m.len() == 1 && !m.values().next().unwrap().is_array() => {
            let (k, v) = m.iter().next().unwrap();
            element(&mut out, &tag_name(k), v, 0, pretty);
        }
        other => element(&mut out, "root", other, 0, pretty),
    }
    out
}

fn element(out: &mut String, name: &str, v: &Value, depth: usize, pretty: bool) {
    let pad = |out: &mut String, d: usize| {
        if pretty {
            out.push_str(&"  ".repeat(d));
        }
    };
    let nl = |out: &mut String| {
        if pretty {
            out.push('\n');
        }
    };
    match v {
        Value::Array(items) => {
            // A list at the top, or a list of lists, needs wrapper elements.
            if depth == 0 {
                pad(out, depth);
                out.push_str(&format!("<{name}>"));
                nl(out);
                for item in items {
                    element(out, "item", item, depth + 1, pretty);
                }
                pad(out, depth);
                out.push_str(&format!("</{name}>"));
                nl(out);
            } else {
                for item in items {
                    if item.is_array() {
                        element(out, name, &wrap_items(item), depth, pretty);
                    } else {
                        element(out, name, item, depth, pretty);
                    }
                }
            }
        }
        Value::Object(m) => {
            pad(out, depth);
            out.push('<');
            out.push_str(name);
            for (k, v) in m {
                if let Some(attr) = k.strip_prefix('@') {
                    out.push_str(&format!(" {}=\"{}\"", tag_name(attr), escape(&scalar(v), true)));
                }
            }
            let children: Vec<_> = m.iter().filter(|(k, _)| !k.starts_with('@')).collect();
            if children.is_empty() {
                out.push_str("/>");
                nl(out);
                return;
            }
            out.push('>');
            let only_text = children.len() == 1 && children[0].0 == "#text";
            if only_text {
                out.push_str(&escape(&scalar(children[0].1), false));
            } else {
                nl(out);
                for (k, v) in children {
                    if k == "#text" {
                        pad(out, depth + 1);
                        out.push_str(&escape(&scalar(v), false));
                        nl(out);
                    } else {
                        element(out, &tag_name(k), v, depth + 1, pretty);
                    }
                }
                pad(out, depth);
            }
            out.push_str(&format!("</{name}>"));
            nl(out);
        }
        Value::Null => {
            pad(out, depth);
            out.push_str(&format!("<{name}/>"));
            nl(out);
        }
        scalar_value => {
            pad(out, depth);
            out.push_str(&format!("<{name}>{}</{name}>", escape(&scalar(scalar_value), false)));
            nl(out);
        }
    }
}

fn wrap_items(v: &Value) -> Value {
    let mut m = Map::new();
    m.insert("item".into(), v.clone());
    Value::Object(m)
}

fn scalar(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Makes any key a valid XML name.
fn tag_name(k: &str) -> String {
    let mut s: String = k
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | ':') { c } else { '_' })
        .collect();
    if s.is_empty() || !s.chars().next().unwrap().is_alphabetic() && !s.starts_with('_') {
        s.insert(0, '_');
    }
    s
}

fn escape(s: &str, attr: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' if attr => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}
