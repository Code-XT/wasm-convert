use serde_json::{Map, Number, Value};

/// Reads a table with a header row into a list of objects. Numbers and
/// true/false become real numbers and booleans. With no delimiter given,
/// it is guessed from the first line (comma, semicolon or tab).
pub fn parse(text: &str, delimiter: Option<u8>) -> Result<Value, String> {
    let delimiter = delimiter.unwrap_or_else(|| sniff_delimiter(text));
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .flexible(true)
        .from_reader(text.as_bytes());

    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| format!("invalid CSV: {e}"))?
        .iter()
        .enumerate()
        .map(|(i, h)| if h.trim().is_empty() { format!("column{}", i + 1) } else { h.to_string() })
        .collect();

    let mut rows = Vec::new();
    for rec in rdr.records() {
        let rec = rec.map_err(|e| format!("invalid CSV: {e}"))?;
        let mut obj = Map::new();
        for (i, field) in rec.iter().enumerate() {
            let key = headers.get(i).cloned().unwrap_or_else(|| format!("column{}", i + 1));
            obj.insert(key, infer(field));
        }
        rows.push(Value::Object(obj));
    }
    Ok(Value::Array(rows))
}

fn sniff_delimiter(text: &str) -> u8 {
    let first = text.lines().next().unwrap_or("");
    let mut best = (b',', 0);
    for d in [b',', b';', b'\t', b'|'] {
        let mut in_quotes = false;
        let n = first
            .bytes()
            .filter(|&c| {
                if c == b'"' {
                    in_quotes = !in_quotes;
                }
                !in_quotes && c == d
            })
            .count();
        if n > best.1 {
            best = (d, n);
        }
    }
    best.0
}

fn infer(field: &str) -> Value {
    let t = field.trim();
    match t {
        "true" | "TRUE" | "True" => return Value::Bool(true),
        "false" | "FALSE" | "False" => return Value::Bool(false),
        _ => {}
    }
    // Keep codes like "007", "+33" or "1e5" as text: they are rarely numbers.
    let digits = t.strip_prefix('-').unwrap_or(t);
    let leading_zero = digits.len() > 1 && digits.starts_with('0') && !digits.starts_with("0.");
    let plain = !t.is_empty()
        && !leading_zero
        && digits.chars().all(|c| c.is_ascii_digit() || c == '.')
        && digits.chars().filter(|&c| c == '.').count() <= 1
        && !digits.starts_with('.')
        && !digits.ends_with('.');
    if plain {
        if let Ok(i) = t.parse::<i64>() {
            return Value::Number(i.into());
        }
        if let Some(n) = t.parse::<f64>().ok().and_then(Number::from_f64) {
            return Value::Number(n);
        }
    }
    Value::String(field.to_string())
}

/// Writes a list of objects as a table. Nested objects become dotted columns
/// ("address.city"); lists inside a row are written as JSON text.
pub fn write(value: &Value, delimiter: u8) -> Result<String, String> {
    let rows = rows_of(value)?;
    let mut wtr = csv::WriterBuilder::new().delimiter(delimiter).from_writer(Vec::new());

    if rows.iter().all(Value::is_array) {
        for row in &rows {
            let cells: Vec<String> = row.as_array().unwrap().iter().map(cell).collect();
            wtr.write_record(&cells).map_err(|e| e.to_string())?;
        }
    } else {
        let flat: Vec<Map<String, Value>> = rows
            .iter()
            .map(|r| {
                let mut m = Map::new();
                match r {
                    Value::Object(_) => flatten("", r, &mut m),
                    other => {
                        m.insert("value".into(), other.clone());
                    }
                }
                m
            })
            .collect();
        let mut headers: Vec<String> = Vec::new();
        for m in &flat {
            for k in m.keys() {
                if !headers.contains(k) {
                    headers.push(k.clone());
                }
            }
        }
        wtr.write_record(&headers).map_err(|e| e.to_string())?;
        for m in &flat {
            let cells: Vec<String> =
                headers.iter().map(|h| m.get(h).map(cell).unwrap_or_default()).collect();
            wtr.write_record(&cells).map_err(|e| e.to_string())?;
        }
    }
    let bytes = wtr.into_inner().map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

/// Finds the list to write: the value itself, or the only list inside an
/// object (e.g. `{"items": [...]}`, or an XML root holding repeated rows).
fn rows_of(value: &Value) -> Result<Vec<Value>, String> {
    match value {
        Value::Array(a) => Ok(a.clone()),
        Value::Object(m) => {
            let lists: Vec<&Value> = m.values().filter(|v| v.is_array()).collect();
            if m.len() == 1 {
                if let Some(inner) = m.values().next() {
                    if inner.is_object() || inner.is_array() {
                        return rows_of(inner);
                    }
                }
            }
            if lists.len() == 1 && m.values().all(|v| v.is_array() || !v.is_object()) {
                return Ok(lists[0].as_array().unwrap().clone());
            }
            Ok(vec![value.clone()])
        }
        _ => Err("a table needs a list of rows, but this data is a single value".into()),
    }
}

fn flatten(prefix: &str, v: &Value, out: &mut Map<String, Value>) {
    match v {
        Value::Object(m) if !m.is_empty() => {
            for (k, v) in m {
                let key = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                flatten(&key, v, out);
            }
        }
        other => {
            out.insert(prefix.to_string(), other.clone());
        }
    }
}

fn cell(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}
