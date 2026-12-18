use std::io::{Cursor, Read, Write};

use docs_rs_engine::convert::convert;
use docs_rs_engine::doc::{Block, Doc, Inline};
use docs_rs_engine::tree::parse_xml;
use docs_rs_engine::{docx, html, md};

fn s(b: Vec<u8>) -> String {
    String::from_utf8(b).unwrap()
}

fn unzip(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut z = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    (0..z.len())
        .map(|i| {
            let mut f = z.by_index(i).unwrap();
            let mut v = Vec::new();
            f.read_to_end(&mut v).unwrap();
            (f.name().unwrap().to_string(), v)
        })
        .collect()
}

const SAMPLE_MD: &str = r#"# Field notes

Some **bold**, *italic*, ~~gone~~ and `code` text, with a [link](https://example.com/a?b=1).
A second line in the same paragraph.

## Lists

- apples
- pears
  - green
  - red
- plums

3. third
4. fourth

> Quoted words
> over two lines.

```rust
fn main() {
    println!("hi");
}
```

| Name | Qty |
| --- | --- |
| nuts | 2 |
| bolts | 10 |

---

Done.
"#;

#[test]
fn markdown_survives_a_trip_through_word() {
    let original = md::read(SAMPLE_MD);
    let docx = convert(SAMPLE_MD.as_bytes(), "md", "docx").unwrap();
    let back = docx::read(&docx).unwrap();
    let original: Vec<Block> = original.blocks.into_iter().map(no_lang).collect();
    assert_eq!(back.blocks, original, "md -> docx -> model keeps every block");
    assert_eq!(back.title.as_deref(), Some("Field notes"));

    // And to Markdown text that reads the same again.
    let md2 = s(convert(&docx, "docx", "md").unwrap());
    assert_eq!(md::read(&md2).blocks, original, "{md2}");
    assert!(md2.contains("- pears\n  - green"), "{md2}");
    assert!(md2.contains("3. third\n4. fourth"), "{md2}");
    assert!(md2.contains("```\nfn main() {"), "{md2}");
    assert!(md2.contains("| nuts | 2 |"), "{md2}");
}

#[test]
fn markdown_writer_round_trips_tricky_text() {
    let text = r"Stars * and _under_scores_, snake_case, [brackets], [not](a link), [ref][x], `ticks`, <tags>, a\back, 1. not a list";
    let doc = Doc {
        title: None,
        blocks: vec![
            Block::Para(vec![Inline::Text(text.into())]),
            Block::Para(vec![Inline::Text("# not a heading".into())]),
            Block::Para(vec![Inline::Text("2. not a list either".into())]),
            Block::Para(vec![Inline::Code("a ` tick".into())]),
            Block::Para(vec![Inline::Bold(vec![Inline::Text(" spaced ".into())])]),
        ],
    };
    let out = md::write(&doc);
    assert!(out.contains("snake_case"), "intraword underscores stay readable: {out}");
    let back = md::read(&out);
    assert_eq!(back.blocks[0], doc.blocks[0], "{out}");
    assert_eq!(back.blocks[1], doc.blocks[1], "{out}");
    assert_eq!(back.blocks[2], doc.blocks[2], "{out}");
    assert_eq!(back.blocks[3], doc.blocks[3], "{out}");
    assert_eq!(back.blocks[4], Block::Para(vec![Inline::Bold(vec![Inline::Text("spaced".into())])]), "{out}");
}

#[test]
fn html_pages_become_clean_markdown() {
    let page = r#"<!doctype html><html><head><title>Trip report</title>
<style>p{color:red}</style><script>alert("x")</script></head>
<body><nav><a href="/">Home</a></nav>
<article>
  <h1>Trip   report</h1>
  <p>We went <b>north</b> &amp; then <em>east</em>.<br>Next line.
  <p>Unclosed paragraph with <a href="https://x.test/y">a link</a>
  <ul><li>one<li>two <ul><li>two-a</ul></ul>
  <ol start="5"><li>five</li><li>six</li></ol>
  <pre><code class="language-sh">ls -la
echo "done"</code></pre>
  <blockquote><p>Said someone.</p></blockquote>
  <table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>x | y</td></tr></tbody></table>
  <div>Loose text in a div</div>
  <img src="pic.png" alt="A picture">
</article></body></html>"#;
    let out = s(convert(page.as_bytes(), "html", "md").unwrap());
    let expect = [
        "[Home](/)",
        "# Trip report",
        "We went **north** & then *east*.\\\nNext line.",
        "Unclosed paragraph with [a link](https://x.test/y)",
        "- one\n- two\n  - two-a",
        "5. five\n6. six",
        "```sh\nls -la\necho \"done\"\n```",
        "> Said someone.",
        "| A | B |\n| --- | --- |\n| 1 | x \\| y |",
        "Loose text in a div",
        "![A picture](pic.png)",
    ];
    for e in expect {
        assert!(out.contains(e), "missing {e:?} in:\n{out}");
    }
    assert!(!out.contains("alert") && !out.contains("color:red"), "{out}");
    assert_eq!(html::read(page).title.as_deref(), Some("Trip report"));
}

#[test]
fn markdown_and_word_become_full_html_pages() {
    let page = s(convert(SAMPLE_MD.as_bytes(), "md", "html").unwrap());
    assert!(page.starts_with("<!DOCTYPE html>") && page.contains("<title>Field notes</title>"));
    assert!(page.contains("<table>") && page.contains("<del>gone</del>"));

    let docx = convert(SAMPLE_MD.as_bytes(), "md", "docx").unwrap();
    let page = s(convert(&docx, "docx", "html").unwrap());
    for e in [
        "<title>Field notes</title>",
        "<h1>Field notes</h1>",
        "<strong>bold</strong>",
        "<a href=\"https://example.com/a?b=1\">link</a>",
        "<ol start=\"3\">",
        "<pre><code>fn main() {",
        "<th>Name</th>",
        "<blockquote>",
    ] {
        assert!(page.contains(e), "missing {e:?} in:\n{page}");
    }
    // Round trip back: html -> model matches the original model.
    assert_eq!(html::read(&page).blocks, md::read(SAMPLE_MD).blocks.iter().cloned().map(no_lang).collect::<Vec<_>>());
}

/// Word has no code language; drop it for comparisons through Word.
fn no_lang(b: Block) -> Block {
    match b {
        Block::Code { text, .. } => Block::Code { lang: String::new(), text },
        b => b,
    }
}

#[test]
fn written_word_files_are_well_formed() {
    let png = {
        // 3x2 PNG header is enough for sizing; Word gets the bytes as-is.
        let mut v = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        v.extend(3u32.to_be_bytes());
        v.extend(2u32.to_be_bytes());
        v.extend([8, 6, 0, 0, 0, 0, 0, 0, 0]);
        v
    };
    let md = format!("A picture: ![tiny]({})\n\nA web one: ![far](https://x.test/p.png)\n\n| a |\n|---|\n| b |", data_uri("image/png", &png));
    let docx = convert(md.as_bytes(), "md", "docx").unwrap();
    let parts = unzip(&docx);
    let names: Vec<&str> = parts.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names[0], "[Content_Types].xml", "content types come first");
    for required in ["_rels/.rels", "word/document.xml", "word/styles.xml", "word/numbering.xml", "word/_rels/document.xml.rels", "word/media/image1.png"] {
        assert!(names.contains(&required), "{required} in {names:?}");
    }
    let mut rel_ids = Vec::new();
    for (name, data) in &parts {
        if name.ends_with(".xml") || name.ends_with(".rels") {
            let tree = parse_xml(std::str::from_utf8(data).unwrap()).unwrap_or_else(|e| panic!("{name}: {e}"));
            if name == "word/_rels/document.xml.rels" {
                for r in tree.child("Relationships").unwrap().elements() {
                    rel_ids.push(r.attr("Id").unwrap().to_string());
                }
            }
        }
    }
    let document = s(parts.iter().find(|(n, _)| n == "word/document.xml").unwrap().1.clone());
    for id in ["r:embed=\"", "r:id=\""].iter().flat_map(|p| document.match_indices(p).map(move |(i, _)| (i, p.len()))) {
        let rest = &document[id.0 + id.1..];
        let rid = &rest[..rest.find('"').unwrap()];
        assert!(rel_ids.iter().any(|r| r == rid), "{rid} has a relationship");
    }
    assert!(document.contains("<pic:pic>") && document.contains("cx=\"28575\""), "3 px = 28575 EMU");
    assert!(document.trim_end().ends_with("</w:sectPr></w:body></w:document>"));
    // The web picture became a link (offline: nothing to fetch).
    let back = s(convert(&docx, "docx", "md").unwrap());
    assert!(back.contains("[far](https://x.test/p.png)"), "{back}");
    assert!(back.contains("![tiny](data:image/png;base64,"), "{back}");
}

fn data_uri(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", docx::base64_encode(bytes))
}

/// A document shaped like Word's own output: custom style ids, numbering
/// definitions, tracked changes, field codes, and run properties switched off.
fn word_made_docx() -> Vec<u8> {
    let document = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>
<w:p><w:pPr><w:pStyle w:val="Titel"/></w:pPr><w:r><w:t>Quarterly plan</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="berschrift1"/></w:pPr><w:r><w:t xml:space="preserve">Goals </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Ship</w:t></w:r><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t xml:space="preserve"> the </w:t></w:r><w:del><w:r><w:delText>old</w:delText></w:r></w:del><w:ins><w:r><w:t>new</w:t></w:r></w:ins><w:r><w:t xml:space="preserve"> app, see </w:t></w:r><w:hyperlink r:id="rId7"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>the brief</w:t></w:r></w:hyperlink><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t>.</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr></w:pPr><w:r><w:t>Design</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="4"/></w:numPr></w:pPr><w:r><w:t>Sketches</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr></w:pPr><w:r><w:t>Build</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>Risk</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/></w:rPr><w:t>npm test</w:t></w:r></w:p>
<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Who</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>What</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>Ana</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Line one</w:t></w:r></w:p><w:p><w:r><w:t>Line two</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p/>
<w:sectPr/></w:body></w:document>"#;
    let styles = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Titel"><w:name w:val="Title"/></w:style>
<w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style>
</w:styles>"#;
    let numbering = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
<w:num w:numId="4"><w:abstractNumId w:val="1"/></w:num>
<w:num w:numId="5"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>"#;
    let rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/brief" TargetMode="External"/>
</Relationships>"#;
    let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let o = zip::write::SimpleFileOptions::default();
    for (name, body) in [
        ("word/document.xml", document),
        ("word/styles.xml", styles),
        ("word/numbering.xml", numbering),
        ("word/_rels/document.xml.rels", rels),
    ] {
        z.start_file(name, o).unwrap();
        z.write_all(body.as_bytes()).unwrap();
    }
    z.finish().unwrap().into_inner()
}

#[test]
fn reads_word_style_documents() {
    let out = s(convert(&word_made_docx(), "docx", "md").unwrap());
    let expect = "# Quarterly plan\n\n# Goals\n\n**Ship** the new app, see [the brief](https://example.com/brief).\n\n\
1. Design\n   - Sketches\n2. Build\n\n- Risk\n\n`npm test`\n\n| Who | What |\n| --- | --- |\n| Ana | Line one<br>Line two |\n";
    assert_eq!(out, expect);
    let page = s(convert(&word_made_docx(), "docx", "html").unwrap());
    assert!(page.contains("<title>Quarterly plan</title>"), "{page}");
}

#[test]
fn markdown_page_keeps_github_extras() {
    let md = "# Notes & ideas\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\n~~old~~ \"quoted\"\n";
    let html = s(convert(md.as_bytes(), "md", "html").unwrap());
    assert!(html.contains("<title>Notes &amp; ideas</title>"));
    assert!(html.contains("<table>") && html.contains("<del>old</del>"));
    assert!(html.contains("checkbox") && html.contains("“quoted”"));
}

#[test]
fn explains_bad_input() {
    assert!(convert(b"plain text", "docx", "md").unwrap_err().contains("isn't a Word document"));
    let empty_zip = zip::ZipWriter::new(Cursor::new(Vec::new())).finish().unwrap().into_inner();
    assert!(convert(&empty_zip, "docx", "md").unwrap_err().contains("no word/document.xml"));
    assert!(convert(b"# hi", "md", "md").unwrap_err().contains("can't convert"));
    assert!(convert(b"\xff\xfeh\0i\0", "html", "md").unwrap_err().contains("UTF-16"));
}

#[test]
fn image_sizes_from_headers() {
    let gif = b"GIF89a\x10\x00\x20\x00".to_vec();
    let info = docx::image_info(&gif).unwrap();
    assert_eq!((info.width, info.height, info.ext), (16, 32, "gif"));
    // Minimal JPEG: SOI, APP0 (skipped), SOF0 with 40x30.
    let mut jpg = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00];
    jpg.extend([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 30, 0x00, 40, 0x03]);
    jpg.extend([0u8; 12]);
    let info = docx::image_info(&jpg).unwrap();
    assert_eq!((info.width, info.height), (40, 30));
    assert_eq!(docx::base64_decode(&docx::base64_encode(b"hello!?")).unwrap(), b"hello!?");
}
