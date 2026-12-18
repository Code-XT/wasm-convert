//! Word (.docx, Office Open XML). Reading keeps the structure (headings,
//! lists, tables, links, emphasis, pictures) and drops the layout. Writing
//! makes a small, valid document with real Word styles, so it can be
//! restyled in Word.

use std::collections::HashMap;
use std::io::{Cursor, Read, Write};

use crate::doc::{plain, tidy, Block, Doc, Inline};
use crate::tree::{parse_xml, El};

/// Unzipped parts above this are refused (zip bombs).
const MAX_PART: u64 = 200 * 1024 * 1024;

/* ---------- reading ---------- */

#[derive(Clone, Copy, PartialEq, Debug)]
enum StyleKind {
    Normal,
    Heading(u8),
    Title,
    Quote,
    Code,
    ListBullet,
    ListNumber,
}

struct Style {
    kind: StyleKind,
    num_id: Option<String>,
}

struct Reader {
    rels: HashMap<String, String>,
    styles: HashMap<String, Style>,
    /// numId -> per-level (ordered, start)
    numbering: HashMap<String, Vec<(bool, u64)>>,
    media: HashMap<String, Vec<u8>>,
}

fn read_part(zip: &mut zip::ZipArchive<Cursor<&[u8]>>, name: &str) -> Result<Option<Vec<u8>>, String> {
    let mut f = match zip.by_name(name) {
        Ok(f) => f,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("could not read {name}: {e}")),
    };
    if f.size() > MAX_PART {
        return Err(format!("{name} is too large"));
    }
    let mut buf = Vec::with_capacity(f.size() as usize);
    f.by_ref().take(MAX_PART).read_to_end(&mut buf).map_err(|e| format!("could not read {name}: {e}"))?;
    Ok(Some(buf))
}

fn xml_part(zip: &mut zip::ZipArchive<Cursor<&[u8]>>, name: &str) -> Result<Option<El>, String> {
    match read_part(zip, name)? {
        Some(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            Ok(Some(parse_xml(&text).map_err(|e| format!("{name}: {e}"))?))
        }
        None => Ok(None),
    }
}

/// Word's on/off properties: present means on, unless w:val says otherwise.
fn on(e: Option<&El>) -> bool {
    e.is_some_and(|e| !matches!(e.attr("w:val"), Some("0" | "false" | "off" | "none")))
}

pub fn read(bytes: &[u8]) -> Result<Doc, String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "this isn't a Word document".to_string())?;
    let document = xml_part(&mut zip, "word/document.xml")?
        .ok_or("this isn't a Word document (no word/document.xml)")?;

    let mut rels = HashMap::new();
    let mut media = HashMap::new();
    if let Some(r) = xml_part(&mut zip, "word/_rels/document.xml.rels")? {
        if let Some(root) = r.child("Relationships") {
            for rel in root.elements().filter(|e| e.name == "Relationship") {
                let (Some(id), Some(target)) = (rel.attr("Id"), rel.attr("Target")) else { continue };
                rels.insert(id.to_string(), target.to_string());
                let is_image = rel.attr("Type").is_some_and(|t| t.ends_with("/image"));
                if is_image && rel.attr("TargetMode") != Some("External") {
                    let path = resolve("word/", target);
                    if let Some(data) = read_part(&mut zip, &path)? {
                        media.insert(id.to_string(), data);
                    }
                }
            }
        }
    }

    let styles = xml_part(&mut zip, "word/styles.xml")?.map(|s| read_styles(&s)).unwrap_or_default();
    let numbering = xml_part(&mut zip, "word/numbering.xml")?.map(|n| read_numbering(&n)).unwrap_or_default();
    let title = xml_part(&mut zip, "docProps/core.xml")?
        .and_then(|c| c.find("dc:title").map(|t| t.text().trim().to_string()))
        .filter(|t| !t.is_empty());

    let r = Reader { rels, styles, numbering, media };
    let body = document.find("w:body").ok_or("this Word document has no body")?;
    let mut doc = Doc { title, blocks: r.blocks(body) };
    if doc.title.is_none() {
        doc.title = r.title_from(body);
    }
    Ok(doc)
}

/// Resolves a relationship target against the part's folder.
fn resolve(base: &str, target: &str) -> String {
    if let Some(abs) = target.strip_prefix('/') {
        return abs.to_string();
    }
    let mut parts: Vec<&str> = base.trim_end_matches('/').split('/').filter(|p| !p.is_empty()).collect();
    for seg in target.split('/') {
        match seg {
            ".." => {
                parts.pop();
            }
            "." | "" => {}
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn read_styles(root: &El) -> HashMap<String, Style> {
    let mut raw: HashMap<String, (String, Option<String>, Option<String>, Option<u8>)> = HashMap::new();
    let Some(styles) = root.child("w:styles") else { return HashMap::new() };
    for s in styles.elements().filter(|e| e.name == "w:style") {
        let Some(id) = s.attr("w:styleId") else { continue };
        let name = s.child("w:name").and_then(|n| n.attr("w:val")).unwrap_or(id).to_ascii_lowercase();
        let based = s.child("w:basedOn").and_then(|b| b.attr("w:val")).map(str::to_string);
        let ppr = s.child("w:pPr");
        let num = ppr.and_then(|p| p.child("w:numPr")).and_then(|n| n.child("w:numId")).and_then(|n| n.attr("w:val")).map(str::to_string);
        let outline = ppr.and_then(|p| p.child("w:outlineLvl")).and_then(|o| o.attr("w:val")).and_then(|v| v.parse::<u8>().ok());
        raw.insert(id.to_string(), (name, based, num, outline));
    }
    let kind_of = |name: &str, outline: Option<u8>| -> Option<StyleKind> {
        if let Some(n) = name.strip_prefix("heading ").and_then(|n| n.trim().parse::<u8>().ok()) {
            return Some(StyleKind::Heading(n.clamp(1, 6)));
        }
        if name == "title" {
            return Some(StyleKind::Title);
        }
        if name.contains("quote") {
            return Some(StyleKind::Quote);
        }
        if name.contains("code") || name.contains("source") || name.contains("preformatted") || name == "plain text" {
            return Some(StyleKind::Code);
        }
        if name.starts_with("list bullet") {
            return Some(StyleKind::ListBullet);
        }
        if name.starts_with("list number") {
            return Some(StyleKind::ListNumber);
        }
        outline.filter(|o| *o < 6).map(|o| StyleKind::Heading(o + 1))
    };
    let mut out = HashMap::new();
    for (id, (name, _, num, outline)) in &raw {
        // Follow basedOn a few steps for the kind ("My Heading" based on "heading 2").
        let mut kind = kind_of(name, *outline);
        let mut cur = raw.get(id).and_then(|r| r.1.clone());
        let mut num_id = num.clone();
        for _ in 0..5 {
            if kind.is_some() && num_id.is_some() {
                break;
            }
            let Some(p) = cur.as_ref().and_then(|c| raw.get(c)) else { break };
            kind = kind.or_else(|| kind_of(&p.0, p.3));
            num_id = num_id.or_else(|| p.2.clone());
            cur = p.1.clone();
        }
        out.insert(id.clone(), Style { kind: kind.unwrap_or(StyleKind::Normal), num_id });
    }
    out
}

fn read_numbering(root: &El) -> HashMap<String, Vec<(bool, u64)>> {
    let Some(n) = root.child("w:numbering") else { return HashMap::new() };
    let mut abstracts: HashMap<String, Vec<(bool, u64)>> = HashMap::new();
    for a in n.elements().filter(|e| e.name == "w:abstractNum") {
        let Some(id) = a.attr("w:abstractNumId") else { continue };
        let mut levels = vec![(false, 1); 9];
        for lvl in a.elements().filter(|e| e.name == "w:lvl") {
            let Some(i) = lvl.attr("w:ilvl").and_then(|i| i.parse::<usize>().ok()).filter(|i| *i < 9) else { continue };
            let fmt = lvl.child("w:numFmt").and_then(|f| f.attr("w:val")).unwrap_or("decimal");
            let start = lvl.child("w:start").and_then(|s| s.attr("w:val")).and_then(|s| s.parse().ok()).unwrap_or(1);
            levels[i] = (!matches!(fmt, "bullet" | "none"), start);
        }
        abstracts.insert(id.to_string(), levels);
    }
    let mut out = HashMap::new();
    for num in n.elements().filter(|e| e.name == "w:num") {
        let Some(id) = num.attr("w:numId") else { continue };
        let Some(abs) = num.child("w:abstractNumId").and_then(|a| a.attr("w:val")) else { continue };
        let mut levels = abstracts.get(abs).cloned().unwrap_or_else(|| vec![(false, 1); 9]);
        for o in num.elements().filter(|e| e.name == "w:lvlOverride") {
            let i = o.attr("w:ilvl").and_then(|i| i.parse::<usize>().ok()).filter(|i| *i < 9);
            let s = o.child("w:startOverride").and_then(|s| s.attr("w:val")).and_then(|s| s.parse().ok());
            if let (Some(i), Some(s)) = (i, s) {
                levels[i].1 = s;
            }
        }
        out.insert(id.to_string(), levels);
    }
    out
}

/// One paragraph, classified.
enum Para {
    Rule,
    Normal(Vec<Inline>),
    Heading(u8, Vec<Inline>),
    Quote(Vec<Inline>),
    Code(String),
    Item { level: usize, ordered: bool, start: u64, num: String, inl: Vec<Inline> },
}

impl Reader {
    fn title_from(&self, body: &El) -> Option<String> {
        body.elements().filter(|e| e.name == "w:p").find_map(|p| {
            let style = p.child("w:pPr").and_then(|pp| pp.child("w:pStyle")).and_then(|s| s.attr("w:val"))?;
            (self.styles.get(style)?.kind == StyleKind::Title).then(|| plain(&self.runs(p)))
        })
    }

    fn blocks(&self, container: &El) -> Vec<Block> {
        let mut paras: Vec<Para> = Vec::new();
        let mut out = Vec::new();
        for e in container.elements() {
            match e.name.as_str() {
                "w:p" => paras.push(self.para(e)),
                "w:tbl" => {
                    flush(&mut paras, &mut out);
                    out.push(self.table(e));
                }
                "w:sdt" => {
                    if let Some(c) = e.child("w:sdtContent") {
                        flush(&mut paras, &mut out);
                        out.extend(self.blocks(c));
                    }
                }
                _ => {}
            }
        }
        flush(&mut paras, &mut out);
        out
    }

    fn para(&self, p: &El) -> Para {
        let ppr = p.child("w:pPr");
        let style = ppr.and_then(|pp| pp.child("w:pStyle")).and_then(|s| s.attr("w:val")).and_then(|s| self.styles.get(s));
        let kind = style.map(|s| s.kind).unwrap_or(StyleKind::Normal);
        let outline = ppr.and_then(|pp| pp.child("w:outlineLvl")).and_then(|o| o.attr("w:val")).and_then(|v| v.parse::<u8>().ok());

        if kind == StyleKind::Code {
            return Para::Code(self.code_text(p));
        }
        let inl = tidy(self.runs(p));
        let bottom_border = ppr.and_then(|pp| pp.child("w:pBdr")).and_then(|b| b.child("w:bottom")).is_some_and(|b| on(Some(b)));
        if inl.is_empty() && bottom_border {
            return Para::Rule;
        }

        // Numbering: on the paragraph, else from its style.
        let num_pr = ppr.and_then(|pp| pp.child("w:numPr"));
        let num = num_pr
            .and_then(|n| n.child("w:numId"))
            .and_then(|n| n.attr("w:val"))
            .map(str::to_string)
            .or_else(|| style.and_then(|s| s.num_id.clone()))
            .filter(|n| n != "0");
        let level = num_pr
            .and_then(|n| n.child("w:ilvl"))
            .and_then(|i| i.attr("w:val"))
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0)
            .min(8);
        if let Some(num) = num {
            let (ordered, start) = self.numbering.get(&num).map(|l| l[level]).unwrap_or((kind == StyleKind::ListNumber, 1));
            return Para::Item { level, ordered, start, num, inl };
        }
        match kind {
            StyleKind::ListBullet | StyleKind::ListNumber => Para::Item {
                level: 0,
                ordered: kind == StyleKind::ListNumber,
                start: 1,
                num: format!("style:{kind:?}"),
                inl,
            },
            StyleKind::Heading(n) => Para::Heading(n, inl),
            StyleKind::Title => Para::Heading(1, inl),
            StyleKind::Quote => Para::Quote(inl),
            _ => match outline.filter(|o| *o < 6) {
                Some(o) => Para::Heading(o + 1, inl),
                None => Para::Normal(inl),
            },
        }
    }

    fn code_text(&self, p: &El) -> String {
        let mut s = String::new();
        fn walk(e: &El, s: &mut String) {
            for c in e.elements() {
                match c.name.as_str() {
                    "w:t" => s.push_str(&c.text()),
                    "w:tab" => s.push('\t'),
                    "w:br" | "w:cr" => s.push('\n'),
                    "w:pPr" | "w:rPr" | "w:del" | "w:instrText" => {}
                    _ => walk(c, s),
                }
            }
        }
        walk(p, &mut s);
        s
    }

    /// The inline content of a paragraph (or hyperlink, or insertion).
    fn runs(&self, e: &El) -> Vec<Inline> {
        let mut out = Vec::new();
        for c in e.elements() {
            match c.name.as_str() {
                "w:r" => self.run(c, &mut out),
                "w:hyperlink" => {
                    let href = c
                        .attr("r:id")
                        .and_then(|id| self.rels.get(id).cloned())
                        .or_else(|| c.attr("w:anchor").map(|a| format!("#{a}")));
                    let children = self.runs(c);
                    match href {
                        Some(href) => out.push(Inline::Link { href, children }),
                        None => out.extend(children),
                    }
                }
                "w:ins" | "w:smartTag" | "w:fldSimple" | "w:customXml" | "w:sdtContent" | "w:sdt" => {
                    out.extend(self.runs(c))
                }
                _ => {}
            }
        }
        out
    }

    fn run(&self, r: &El, out: &mut Vec<Inline>) {
        let rpr = r.child("w:rPr");
        let bold = on(rpr.and_then(|p| p.child("w:b")));
        let italic = on(rpr.and_then(|p| p.child("w:i")));
        let strike = on(rpr.and_then(|p| p.child("w:strike"))) || on(rpr.and_then(|p| p.child("w:dstrike")));
        let style = rpr.and_then(|p| p.child("w:rStyle")).and_then(|s| s.attr("w:val")).unwrap_or("").to_ascii_lowercase();
        let font = rpr.and_then(|p| p.child("w:rFonts")).and_then(|f| f.attr("w:ascii")).unwrap_or("").to_ascii_lowercase();
        let code = style.contains("code") || style.contains("verbatim")
            || ["consolas", "courier", "menlo", "monaco", "mono", "source code"].iter().any(|m| font.contains(m));

        let mut pieces: Vec<Inline> = Vec::new();
        let mut text = String::new();
        let flush_text = |text: &mut String, pieces: &mut Vec<Inline>| {
            if !text.is_empty() {
                let t = std::mem::take(text);
                pieces.push(if code { Inline::Code(t) } else { Inline::Text(t) });
            }
        };
        for c in r.elements() {
            match c.name.as_str() {
                "w:t" => text.push_str(&c.text()),
                "w:tab" | "w:ptab" => text.push(' '),
                "w:noBreakHyphen" => text.push('-'),
                "w:br" | "w:cr" => {
                    if c.attr("w:type").is_none_or(|t| t == "textWrapping") {
                        flush_text(&mut text, &mut pieces);
                        pieces.push(Inline::Break);
                    }
                }
                "w:drawing" | "w:pict" => {
                    flush_text(&mut text, &mut pieces);
                    if let Some(img) = self.picture(c) {
                        pieces.push(img);
                    }
                }
                _ => {}
            }
        }
        flush_text(&mut text, &mut pieces);
        if pieces.is_empty() {
            return;
        }
        let mut v = pieces;
        if strike {
            v = vec![Inline::Strike(v)];
        }
        if italic {
            v = vec![Inline::Italic(v)];
        }
        if bold {
            v = vec![Inline::Bold(v)];
        }
        out.extend(v);
    }

    fn picture(&self, e: &El) -> Option<Inline> {
        let id = e.find("a:blip").and_then(|b| b.attr("r:embed")).or_else(|| e.find("v:imagedata").and_then(|i| i.attr("r:id")))?;
        let data = self.media.get(id)?;
        let alt = e
            .find("wp:docPr")
            .and_then(|d| d.attr("descr").filter(|s| !s.is_empty()).or(d.attr("title")))
            .unwrap_or("")
            .to_string();
        let mime = image_info(data).map(|i| i.mime).unwrap_or("application/octet-stream");
        Some(Inline::Image { src: format!("data:{mime};base64,{}", base64_encode(data)), alt })
    }

    fn table(&self, t: &El) -> Block {
        let mut rows = Vec::new();
        let mut header = false;
        for (n, tr) in t.elements().filter(|e| e.name == "w:tr").enumerate() {
            if n == 0 {
                header = tr.child("w:trPr").and_then(|p| p.child("w:tblHeader")).is_some_and(|h| on(Some(h)));
            }
            let cells = tr
                .elements()
                .filter(|e| e.name == "w:tc")
                .map(|tc| {
                    // Paragraphs in a cell join with line breaks.
                    let mut inl = Vec::new();
                    for p in tc.elements().filter(|e| e.name == "w:p") {
                        let runs = tidy(self.runs(p));
                        if runs.is_empty() {
                            continue;
                        }
                        if !inl.is_empty() {
                            inl.push(Inline::Break);
                        }
                        inl.extend(runs);
                    }
                    inl
                })
                .collect();
            rows.push(cells);
        }
        Block::Table { header, rows }
    }
}

/// Turns a run of classified paragraphs into blocks: consecutive code lines
/// make one code block, quotes one quote, list items nested lists.
fn flush(paras: &mut Vec<Para>, out: &mut Vec<Block>) {
    let mut items: Vec<(usize, bool, u64, String, Vec<Inline>)> = Vec::new();
    let mut iter = std::mem::take(paras).into_iter().peekable();
    while let Some(p) = iter.next() {
        if let Para::Item { level, ordered, start, num, inl } = p {
            items.push((level, ordered, start, num, inl));
            if !matches!(iter.peek(), Some(Para::Item { .. })) {
                let mut i = 0;
                while i < items.len() {
                    let lvl = items[i].0;
                    out.push(build_list(&items, &mut i, lvl));
                }
                items.clear();
            }
            continue;
        }
        match p {
            Para::Rule => out.push(Block::Rule),
            Para::Normal(inl) => {
                if !inl.is_empty() {
                    out.push(Block::Para(inl));
                }
            }
            Para::Heading(n, inl) => {
                if !inl.is_empty() {
                    out.push(Block::Heading(n, inl));
                }
            }
            Para::Quote(inl) => {
                if inl.is_empty() {
                    continue;
                }
                if let Some(Block::Quote(bs)) = out.last_mut() {
                    bs.push(Block::Para(inl));
                } else {
                    out.push(Block::Quote(vec![Block::Para(inl)]));
                }
            }
            Para::Code(line) => {
                if let Some(Block::Code { text, .. }) = out.last_mut() {
                    text.push('\n');
                    text.push_str(&line);
                } else {
                    out.push(Block::Code { lang: String::new(), text: line });
                }
            }
            Para::Item { .. } => unreachable!(),
        }
    }
}

fn build_list(items: &[(usize, bool, u64, String, Vec<Inline>)], i: &mut usize, level: usize) -> Block {
    let (_, ordered, start, ref num, _) = items[*i];
    let num = num.clone();
    let mut out: Vec<Vec<Block>> = Vec::new();
    while *i < items.len() {
        let (lvl, ord, _, ref n, ref inl) = items[*i];
        if lvl < level {
            break;
        }
        if lvl > level {
            let sub = build_list(items, i, lvl);
            match out.last_mut() {
                Some(last) => last.push(sub),
                None => out.push(vec![sub]),
            }
            continue;
        }
        // A different list at the same level starts a new list.
        if !out.is_empty() && (ord != ordered || *n != num) {
            break;
        }
        out.push(vec![Block::Para(inl.clone())]);
        *i += 1;
    }
    Block::List { ordered, start, items: out }
}

/* ---------- writing ---------- */

const W_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

#[derive(Default)]
struct Writer {
    body: String,
    /// (id, type, target, external)
    rels: Vec<(String, &'static str, String, bool)>,
    media: Vec<(String, Vec<u8>)>,
    /// Each list gets its own numbering instance: (abstract id, start).
    nums: Vec<(u8, u64)>,
    pictures: u32,
}

/// Text width of the page in EMU (6.27 in: A4 less 1 in margins).
const TEXT_WIDTH_EMU: u64 = 5_731_510;

pub fn write(doc: &Doc) -> Result<Vec<u8>, String> {
    let mut w = Writer::default();
    for b in &doc.blocks {
        w.block(b, 0, None);
    }
    w.finish(doc.title().unwrap_or_default())
}

impl Writer {
    fn rel(&mut self, kind: &'static str, target: String, external: bool) -> String {
        let id = format!("rId{}", self.rels.len() + 10);
        self.rels.push((id.clone(), kind, target, external));
        id
    }

    /// `quote` styles paragraphs inside block quotes; `depth` is list nesting.
    fn block(&mut self, b: &Block, depth: usize, quote: Option<&str>) {
        match b {
            Block::Heading(n, inl) => {
                let style = format!("Heading{}", (*n).clamp(1, 6));
                self.para(&style, inl, "");
            }
            Block::Para(inl) => {
                let indent = if depth > 0 { format!("<w:ind w:left=\"{}\"/>", 720 * depth) } else { String::new() };
                self.para(quote.unwrap_or("Normal"), inl, &indent)
            }
            Block::Quote(bs) => {
                for b in bs {
                    self.block(b, depth, Some("Quote"));
                }
            }
            Block::List { ordered, start, items } => {
                self.nums.push((if *ordered { 1 } else { 0 }, *start));
                let num_id = self.nums.len();
                let ilvl = depth.min(8);
                for item in items {
                    let mut first = true;
                    for b in item {
                        match (first, b) {
                            (true, Block::Para(inl)) => {
                                let ppr = format!("<w:numPr><w:ilvl w:val=\"{ilvl}\"/><w:numId w:val=\"{num_id}\"/></w:numPr>");
                                self.para("ListParagraph", inl, &ppr);
                            }
                            (_, Block::List { .. }) => self.block(b, depth + 1, quote),
                            _ => self.block(b, depth + 1, quote),
                        }
                        first = false;
                    }
                }
            }
            Block::Code { text, .. } => {
                for line in text.split('\n') {
                    self.body.push_str("<w:p><w:pPr><w:pStyle w:val=\"Code\"/></w:pPr>");
                    if !line.is_empty() {
                        self.body.push_str(&format!("<w:r><w:t xml:space=\"preserve\">{}</w:t></w:r>", esc(&line.replace('\t', "    "))));
                    }
                    self.body.push_str("</w:p>");
                }
            }
            Block::Table { header, rows } => self.table(*header, rows),
            Block::Rule => self.body.push_str(
                "<w:p><w:pPr><w:pBdr><w:bottom w:val=\"single\" w:sz=\"6\" w:space=\"1\" w:color=\"A0A0A0\"/></w:pBdr></w:pPr></w:p>",
            ),
        }
    }

    fn para(&mut self, style: &str, inl: &[Inline], extra_ppr: &str) {
        self.body.push_str(&format!("<w:p><w:pPr><w:pStyle w:val=\"{style}\"/>{extra_ppr}</w:pPr>"));
        let mut runs = String::new();
        self.inlines(inl, Fmt::default(), &mut runs);
        self.body.push_str(&runs);
        self.body.push_str("</w:p>");
    }

    fn inlines(&mut self, inl: &[Inline], f: Fmt, out: &mut String) {
        for i in inl {
            match i {
                Inline::Text(t) => out.push_str(&run(t, f)),
                Inline::Bold(c) => self.inlines(c, Fmt { bold: true, ..f }, out),
                Inline::Italic(c) => self.inlines(c, Fmt { italic: true, ..f }, out),
                Inline::Strike(c) => self.inlines(c, Fmt { strike: true, ..f }, out),
                Inline::Code(t) => out.push_str(&run(t, Fmt { code: true, ..f })),
                Inline::Break => out.push_str("<w:r><w:br/></w:r>"),
                Inline::Link { href, children } => {
                    let mut inner = String::new();
                    self.inlines(children, Fmt { link: true, ..f }, &mut inner);
                    if let Some(anchor) = href.strip_prefix('#') {
                        out.push_str(&format!("<w:hyperlink w:anchor=\"{}\">{inner}</w:hyperlink>", esc(anchor)));
                    } else {
                        let id = self.rel("hyperlink", href.clone(), true);
                        out.push_str(&format!("<w:hyperlink r:id=\"{id}\">{inner}</w:hyperlink>"));
                    }
                }
                Inline::Image { src, alt } => match self.picture(src, alt) {
                    Some(xml) => out.push_str(&xml),
                    // Not embeddable (a web address, or an unknown type): keep a link.
                    None => {
                        let label = if alt.is_empty() { "image".to_string() } else { alt.clone() };
                        self.inlines(
                            &[Inline::Link { href: src.clone(), children: vec![Inline::Text(label)] }],
                            f,
                            out,
                        );
                    }
                },
            }
        }
    }

    fn picture(&mut self, src: &str, alt: &str) -> Option<String> {
        let (meta, data) = src.strip_prefix("data:")?.split_once(',')?;
        if !meta.ends_with(";base64") {
            return None;
        }
        let bytes = base64_decode(data)?;
        let info = image_info(&bytes)?;
        self.pictures += 1;
        let n = self.pictures;
        let name = format!("image{n}.{}", info.ext);
        let id = self.rel("image", format!("media/{name}"), false);
        self.media.push((name.clone(), bytes));

        // 96 dpi, shrunk to the text width.
        let (mut cx, mut cy) = (info.width as u64 * 9525, info.height as u64 * 9525);
        if cx > TEXT_WIDTH_EMU {
            cy = cy * TEXT_WIDTH_EMU / cx;
            cx = TEXT_WIDTH_EMU;
        }
        let alt = esc_attr(alt);
        Some(format!(
            "<w:r><w:drawing><wp:inline distT=\"0\" distB=\"0\" distL=\"0\" distR=\"0\">\
<wp:extent cx=\"{cx}\" cy=\"{cy}\"/><wp:docPr id=\"{n}\" name=\"Picture {n}\" descr=\"{alt}\"/>\
<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect=\"1\"/></wp:cNvGraphicFramePr>\
<a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
<pic:pic><pic:nvPicPr><pic:cNvPr id=\"{n}\" name=\"{name}\" descr=\"{alt}\"/><pic:cNvPicPr/></pic:nvPicPr>\
<pic:blipFill><a:blip r:embed=\"{id}\"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>\
<pic:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"{cx}\" cy=\"{cy}\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></pic:spPr>\
</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
        ))
    }

    fn table(&mut self, header: bool, rows: &[Vec<Vec<Inline>>]) {
        let cols = rows.iter().map(Vec::len).max().unwrap_or(0).max(1);
        let width = 9026 / cols; // text width in twentieths of a point
        self.body.push_str(
            "<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/><w:tblW w:w=\"5000\" w:type=\"pct\"/>\
<w:tblLook w:val=\"04A0\" w:firstRow=\"1\" w:lastRow=\"0\" w:firstColumn=\"0\" w:lastColumn=\"0\" w:noHBand=\"1\" w:noVBand=\"1\"/></w:tblPr><w:tblGrid>",
        );
        for _ in 0..cols {
            self.body.push_str(&format!("<w:gridCol w:w=\"{width}\"/>"));
        }
        self.body.push_str("</w:tblGrid>");
        for (n, row) in rows.iter().enumerate() {
            let head = header && n == 0;
            self.body.push_str("<w:tr>");
            if head {
                self.body.push_str("<w:trPr><w:tblHeader/></w:trPr>");
            }
            for c in 0..cols {
                let cell = row.get(c).map(Vec::as_slice).unwrap_or(&[]);
                let mut runs = String::new();
                self.inlines(cell, Fmt::default(), &mut runs);
                self.body.push_str(&format!(
                    "<w:tc><w:tcPr><w:tcW w:w=\"{width}\" w:type=\"dxa\"/></w:tcPr><w:p><w:pPr><w:pStyle w:val=\"TableText\"/></w:pPr>{runs}</w:p></w:tc>"
                ));
            }
            self.body.push_str("</w:tr>");
        }
        self.body.push_str("</w:tbl>");
        // Word needs a paragraph between neighbouring tables, and after a final one.
        self.body.push_str("<w:p/>");
    }

    fn finish(self, title: String) -> Result<Vec<u8>, String> {
        use zip::write::SimpleFileOptions;
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let stored = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let mut put = |name: &str, data: &[u8], o: SimpleFileOptions| -> Result<(), String> {
            z.start_file(name, o).map_err(|e| e.to_string())?;
            z.write_all(data).map_err(|e| e.to_string())
        };

        let has = |ext: &str| self.media.iter().any(|(n, _)| n.ends_with(ext));
        let mut types = String::from(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>",
        );
        for (ext, mime) in [("png", "image/png"), ("jpeg", "image/jpeg"), ("gif", "image/gif"), ("bmp", "image/bmp")] {
            if has(&format!(".{ext}")) {
                types.push_str(&format!("<Default Extension=\"{ext}\" ContentType=\"{mime}\"/>"));
            }
        }
        types.push_str(
            "<Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>\
<Override PartName=\"/word/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml\"/>\
<Override PartName=\"/word/numbering.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml\"/>\
<Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>\
</Types>",
        );
        put("[Content_Types].xml", types.as_bytes(), opts)?;
        put(
            "_rels/.rels",
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
<Relationship Id=\"rId1\" Type=\"{REL}/officeDocument\" Target=\"word/document.xml\"/>\
<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/>\
</Relationships>"
            )
            .as_bytes(),
            opts,
        )?;
        put(
            "docProps/core.xml",
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>{}</dc:title></cp:coreProperties>",
                esc(&title)
            )
            .as_bytes(),
            opts,
        )?;

        let mut rels = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
<Relationship Id=\"rId1\" Type=\"{REL}/styles\" Target=\"styles.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{REL}/numbering\" Target=\"numbering.xml\"/>"
        );
        for (id, kind, target, external) in &self.rels {
            let mode = if *external { " TargetMode=\"External\"" } else { "" };
            rels.push_str(&format!("<Relationship Id=\"{id}\" Type=\"{REL}/{kind}\" Target=\"{}\"{mode}/>", esc_attr(target)));
        }
        rels.push_str("</Relationships>");
        put("word/_rels/document.xml.rels", rels.as_bytes(), opts)?;

        let document = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<w:document xmlns:w=\"{W_NS}\" xmlns:r=\"{R_NS}\" \
xmlns:wp=\"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing\" \
xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
xmlns:pic=\"http://schemas.openxmlformats.org/drawingml/2006/picture\"><w:body>{}\
<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:right=\"1440\" w:bottom=\"1440\" w:left=\"1440\" \
w:header=\"708\" w:footer=\"708\" w:gutter=\"0\"/></w:sectPr></w:body></w:document>",
            self.body
        );
        put("word/document.xml", document.as_bytes(), opts)?;
        put("word/styles.xml", STYLES.as_bytes(), opts)?;
        put("word/numbering.xml", numbering(&self.nums).as_bytes(), opts)?;
        for (name, data) in &self.media {
            // Pictures are already compressed.
            put(&format!("word/media/{name}"), data, stored)?;
        }
        let cursor = z.finish().map_err(|e| e.to_string())?;
        Ok(cursor.into_inner())
    }
}

#[derive(Clone, Copy, Default)]
struct Fmt {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
    link: bool,
}

fn run(text: &str, f: Fmt) -> String {
    let mut rpr = String::new();
    if f.code {
        rpr.push_str("<w:rStyle w:val=\"CodeChar\"/>");
    } else if f.link {
        rpr.push_str("<w:rStyle w:val=\"Hyperlink\"/>");
    }
    if f.bold {
        rpr.push_str("<w:b/>");
    }
    if f.italic {
        rpr.push_str("<w:i/>");
    }
    if f.strike {
        rpr.push_str("<w:strike/>");
    }
    let rpr = if rpr.is_empty() { rpr } else { format!("<w:rPr>{rpr}</w:rPr>") };
    format!("<w:r>{rpr}<w:t xml:space=\"preserve\">{}</w:t></w:r>", esc(text))
}

fn numbering(nums: &[(u8, u64)]) -> String {
    let mut s = format!("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<w:numbering xmlns:w=\"{W_NS}\">");
    // 0: bullets, 1: numbers.
    let bullets = ['•', '◦', '▪'];
    for abs in 0..2 {
        s.push_str(&format!("<w:abstractNum w:abstractNumId=\"{abs}\"><w:multiLevelType w:val=\"hybridMultilevel\"/>"));
        for lvl in 0..9 {
            let left = 720 * (lvl + 1);
            let (fmt, text) = if abs == 0 {
                ("bullet".to_string(), bullets[lvl % 3].to_string())
            } else {
                let fmt = ["decimal", "lowerLetter", "lowerRoman"][lvl % 3];
                (fmt.to_string(), format!("%{}.", lvl + 1))
            };
            s.push_str(&format!(
                "<w:lvl w:ilvl=\"{lvl}\"><w:start w:val=\"1\"/><w:numFmt w:val=\"{fmt}\"/><w:lvlText w:val=\"{text}\"/>\
<w:lvlJc w:val=\"left\"/><w:pPr><w:ind w:left=\"{left}\" w:hanging=\"360\"/></w:pPr></w:lvl>"
            ));
        }
        s.push_str("</w:abstractNum>");
    }
    for (n, (abs, start)) in nums.iter().enumerate() {
        s.push_str(&format!("<w:num w:numId=\"{}\"><w:abstractNumId w:val=\"{abs}\"/>", n + 1));
        if *abs == 1 {
            // Restart numbering for every list, at every level.
            for lvl in 0..9 {
                let st = if lvl == 0 { *start } else { 1 };
                s.push_str(&format!("<w:lvlOverride w:ilvl=\"{lvl}\"><w:startOverride w:val=\"{st}\"/></w:lvlOverride>"));
            }
        }
        s.push_str("</w:num>");
    }
    s.push_str("</w:numbering>");
    s
}

const STYLES: &str = r##"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:sz w:val="56"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="60"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:i/><w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="5"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="C8CDD3"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:i/><w:color w:val="555B63"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F3F5F7"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="144" w:right="144"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:contextualSpacing/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="TableText"><w:name w:val="Table Text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/></w:pPr></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>
<w:style w:type="character" w:styleId="CodeChar"><w:name w:val="Code Char"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F3F5F7"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="2F5BEA"/><w:u w:val="single"/></w:rPr></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="BFC5CC"/><w:left w:val="single" w:sz="4" w:space="0" w:color="BFC5CC"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="BFC5CC"/><w:right w:val="single" w:sz="4" w:space="0" w:color="BFC5CC"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="BFC5CC"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="BFC5CC"/></w:tblBorders><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F3F5F7"/></w:tcPr></w:tblStylePr></w:style>
</w:styles>"##;

/* ---------- helpers ---------- */

fn esc(s: &str) -> String {
    // XML 1.0 can't hold most control characters; drop them.
    s.chars()
        .filter(|&c| c == '\t' || c == '\n' || c == '\r' || c >= ' ')
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn esc_attr(s: &str) -> String {
    esc(s).replace('"', "&quot;")
}

pub struct ImageInfo {
    pub width: u32,
    pub height: u32,
    pub mime: &'static str,
    pub ext: &'static str,
}

/// Pixel size and type of the picture formats Word displays.
pub fn image_info(b: &[u8]) -> Option<ImageInfo> {
    let be16 = |i: usize| -> Option<u32> { Some(u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?]) as u32) };
    let be32 = |i: usize| -> Option<u32> { Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?)) };
    let le16 = |i: usize| -> Option<u32> { Some(u16::from_le_bytes([*b.get(i)?, *b.get(i + 1)?]) as u32) };
    let le32 = |i: usize| -> Option<u32> { Some(i32::from_le_bytes(b.get(i..i + 4)?.try_into().ok()?).unsigned_abs()) };
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(ImageInfo { width: be32(16)?, height: be32(20)?, mime: "image/png", ext: "png" });
    }
    if b.starts_with(b"GIF8") {
        return Some(ImageInfo { width: le16(6)?, height: le16(8)?, mime: "image/gif", ext: "gif" });
    }
    if b.starts_with(b"BM") {
        return Some(ImageInfo { width: le32(18)?, height: le32(22)?, mime: "image/bmp", ext: "bmp" });
    }
    if b.starts_with(&[0xff, 0xd8]) {
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xff {
                i += 1;
                continue;
            }
            let marker = b[i + 1];
            if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) || marker == 0xff {
                i += if marker == 0xff { 1 } else { 2 };
                continue;
            }
            let len = be16(i + 2)? as usize;
            // SOF markers, except DHT (c4), JPG (c8) and DAC (cc).
            if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
                return Some(ImageInfo { width: be16(i + 7)?, height: be16(i + 5)?, mime: "image/jpeg", ext: "jpeg" });
            }
            i += 2 + len;
        }
    }
    None
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        s.push(B64[(n >> 18) as usize & 63] as char);
        s.push(B64[(n >> 12) as usize & 63] as char);
        s.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    s
}

pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            c if c.is_ascii_whitespace() => continue,
            _ => return None,
        };
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}
