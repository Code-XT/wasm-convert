use serde_json::{Map, Value};

const DATETIME_KEY: &str = "$__toml_private_datetime";

pub fn parse(text: &str) -> Result<Value, String> {
    let v: Value = toml::from_str(text).map_err(|e| format!("invalid TOML: {e}"))?;
    Ok(unwrap_datetimes(v))
}

/// The toml crate hands dates over as `{"$__toml_private_datetime": "..."}`:
/// turn those back into plain strings.
fn unwrap_datetimes(v: Value) -> Value {
    match v {
        Value::Object(m) => {
            if m.len() == 1 {
                if let Some(Value::String(s)) = m.get(DATETIME_KEY) {
                    return Value::String(s.clone());
                }
            }
            Value::Object(m.into_iter().map(|(k, v)| (k, unwrap_datetimes(v))).collect())
        }
        Value::Array(a) => Value::Array(a.into_iter().map(unwrap_datetimes).collect()),
        other => other,
    }
}

pub fn write(value: &Value) -> Result<String, String> {
    // TOML documents are tables. Put a bare list or value under a key.
    let table = match value {
        Value::Object(_) => strip_nulls(value.clone())?,
        Value::Array(_) => {
            let mut m = Map::new();
            m.insert("items".into(), strip_nulls(value.clone())?);
            Value::Object(m)
        }
        other => {
            let mut m = Map::new();
            m.insert("value".into(), strip_nulls(other.clone())?);
            Value::Object(m)
        }
    };
    toml::to_string_pretty(&table).map_err(|e| format!("could not write TOML: {e}"))
}

/// TOML has no null. Empty fields are left out; an empty entry in a list
/// can't be left out without shifting the list, so that is an error.
fn strip_nulls(v: Value) -> Result<Value, String> {
    Ok(match v {
        Value::Object(m) => Value::Object(
            m.into_iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| strip_nulls(v).map(|v| (k, v)))
                .collect::<Result<_, _>>()?,
        ),
        Value::Array(a) => {
            if a.iter().any(Value::is_null) {
                return Err("TOML can't store empty (null) entries in a list".into());
            }
            Value::Array(a.into_iter().map(strip_nulls).collect::<Result<_, _>>()?)
        }
        other => other,
    })
}
