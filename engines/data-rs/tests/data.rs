use data_rs_engine::convert::{convert, parse, table, Opts, DATA};
use serde_json::{json, Value};

fn conv(input: &str, from: &str, to: &str) -> String {
    let out = convert(input.as_bytes(), from, to, Opts::default())
        .unwrap_or_else(|e| panic!("{from} -> {to}: {e}"));
    String::from_utf8(out).unwrap()
}

fn sample() -> Value {
    json!({
        "name": "Ada",
        "age": 36,
        "active": true,
        "score": 9.5,
        "tags": ["math", "engines"],
        "address": { "city": "London", "zip": "N1" }
    })
}

#[test]
fn json_yaml_toml_xml_round_trip_keep_values_and_order() {
    let src = serde_json::to_string(&sample()).unwrap();
    for mid in ["yaml", "toml", "json"] {
        let there = conv(&src, "json", mid);
        let back = conv(&there, mid, "json");
        let v: Value = serde_json::from_str(&back).unwrap();
        assert_eq!(v, sample(), "via {mid}:\n{there}");
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["name", "age", "active", "score", "tags", "address"], "order via {mid}");
    }
}

#[test]
fn xml_round_trip_uses_strings_and_lists() {
    let xml = conv(&serde_json::to_string(&json!({"person": sample()})).unwrap(), "json", "xml");
    assert!(xml.contains("<tags>math</tags>\n  <tags>engines</tags>"), "{xml}");
    let back: Value = serde_json::from_str(&conv(&xml, "xml", "json")).unwrap();
    // XML has no types: everything comes back as text.
    assert_eq!(back["person"]["age"], "36");
    assert_eq!(back["person"]["tags"], json!(["math", "engines"]));
    assert_eq!(back["person"]["address"]["city"], "London");
}

#[test]
fn xml_attributes_text_entities_and_cdata() {
    let xml = r#"<?xml version="1.0"?>
<!-- catalogue -->
<books lang="en">
  <book id="1" kind="novel">Dune &amp; more &#169;</book>
  <book id="2"><title><![CDATA[<Emma>]]></title></book>
  <empty/>
</books>"#;
    let v = parse(xml, "xml").unwrap();
    assert_eq!(
        v,
        json!({"books": {
            "@lang": "en",
            "book": [
                {"@id": "1", "@kind": "novel", "#text": "Dune & more ©"},
                {"@id": "2", "title": "<Emma>"}
            ],
            "empty": ""
        }})
    );
    // ...and back: attributes stay attributes, text is escaped.
    let out = conv(xml, "xml", "xml");
    assert!(out.contains(r#"<book id="1" kind="novel">Dune &amp; more ©</book>"#), "{out}");
    assert!(out.contains("<title>&lt;Emma&gt;</title>"), "{out}");
}

#[test]
fn xml_errors_are_readable() {
    let e = convert(b"<a><b></a>", "xml", "json", Opts::default()).unwrap_err();
    assert!(e.contains("invalid XML"), "{e}");
    let e = convert(b"just text", "xml", "json", Opts::default()).unwrap_err();
    assert!(e.contains("no XML elements"), "{e}");
}

#[test]
fn csv_infers_types_and_sniffs_semicolons() {
    let csv = "id;name;price;code;ok\n1;Pen;1.5;007;true\n2;\"Ink; blue\";20;;false\n";
    let v = parse(csv, "csv").unwrap();
    assert_eq!(
        v,
        json!([
            {"id": 1, "name": "Pen", "price": 1.5, "code": "007", "ok": true},
            {"id": 2, "name": "Ink; blue", "price": 20, "code": "", "ok": false}
        ])
    );
}

#[test]
fn json_to_csv_flattens_and_unions_columns() {
    let src = r#"[{"a":1,"b":{"c":"x"}},{"a":2,"d":[1,2],"e":null}]"#;
    let out = conv(src, "json", "csv");
    assert_eq!(out, "a,b.c,d,e\n1,x,,\n2,,\"[1,2]\",\n");
    let tsv = conv(src, "json", "tsv");
    assert!(tsv.starts_with("a\tb.c\td\te\n"));
}

#[test]
fn csv_finds_the_list_inside_a_wrapper() {
    // e.g. TOML's [[items]] or an XML root with repeated rows
    let toml = "[[items]]\nsku = \"A\"\nqty = 2\n\n[[items]]\nsku = \"B\"\nqty = 5\n";
    assert_eq!(conv(toml, "toml", "csv"), "sku,qty\nA,2\nB,5\n");
    let xml = "<rows><row><n>1</n></row><row><n>2</n></row></rows>";
    assert_eq!(conv(xml, "xml", "csv"), "n\n1\n2\n");
}

#[test]
fn toml_handles_dates_lists_and_nulls() {
    let toml = "title = \"x\"\nwhen = 1979-05-27T07:32:00Z\n";
    let v: Value = serde_json::from_str(&conv(toml, "toml", "json")).unwrap();
    assert_eq!(v["when"], "1979-05-27T07:32:00Z");

    let out = conv(r#"[{"a":1},{"a":2}]"#, "json", "toml");
    assert!(out.contains("[[items]]"), "{out}");
    let out = conv(r#"{"a":1,"b":null}"#, "json", "toml");
    assert_eq!(out.trim(), "a = 1");
    let e = convert(br#"{"a":[1,null]}"#, "json", "toml", Opts::default()).unwrap_err();
    assert!(e.contains("null"), "{e}");
}

#[test]
fn yaml_multi_document_becomes_a_list() {
    let v = parse("a: 1\n---\nb: 2\n", "yaml").unwrap();
    assert_eq!(v, json!([{"a": 1}, {"b": 2}]));
}

#[test]
fn json_compact_and_pretty() {
    let compact = convert(br#"{ "a" : [1, 2] }"#, "json", "json", Opts { pretty: false }).unwrap();
    assert_eq!(compact, b"{\"a\":[1,2]}\n");
    let pretty = conv(r#"{"a":[1,2]}"#, "json", "json");
    assert!(pretty.contains("\n  \"a\": [\n    1,"));
}

#[test]
fn parse_errors_name_the_format_and_position() {
    let e = convert(b"{\"a\": }", "json", "yaml", Opts::default()).unwrap_err();
    assert!(e.starts_with("invalid JSON") && e.contains("line 1"), "{e}");
    let e = convert(b"a = ", "toml", "json", Opts::default()).unwrap_err();
    assert!(e.starts_with("invalid TOML"), "{e}");
    let e = convert(b"a: [1, 2", "yaml", "json", Opts::default()).unwrap_err();
    assert!(e.starts_with("invalid YAML"), "{e}");
    let e = convert(&[0xff, 0xfe, 0x00], "json", "yaml", Opts::default()).unwrap_err();
    assert!(e.contains("UTF-8"), "{e}");
}

#[test]
fn bom_is_ignored() {
    let v: Value = serde_json::from_str(&conv("\u{feff}{\"a\":1}", "json", "json")).unwrap();
    assert_eq!(v, json!({"a": 1}));
}

#[test]
fn every_data_pair_works_on_a_table() {
    let rows = r#"[{"id":1,"name":"a"},{"id":2,"name":"b"}]"#;
    for from in DATA {
        let input = conv(rows, "json", from);
        for to in DATA {
            let out = conv(&input, from, to);
            assert!(!out.trim().is_empty(), "{from} -> {to}");
        }
    }
}

#[test]
fn markdown_becomes_a_full_page() {
    let md = "# Notes & ideas\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\n~~old~~ \"quoted\"\n";
    let html = conv(md, "md", "html");
    assert!(html.starts_with("<!DOCTYPE html>"));
    assert!(html.contains("<title>Notes &amp; ideas</title>"));
    assert!(html.contains("<table>") && html.contains("<del>old</del>"));
    assert!(html.contains("checkbox") && html.contains("“quoted”"));
    assert!(convert(b"# x", "md", "json", Opts::default()).is_err());
}

#[test]
fn table_lists_every_pair() {
    assert_eq!(table(), "json,yaml,toml,csv,tsv,xml>json,yaml,toml,csv,tsv,xml;md>html");
}
