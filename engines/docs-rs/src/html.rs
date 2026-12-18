//! HTML: read any page into the document model (dropping layout and
//! scripts), and write a self-contained, readable page.

use crate::doc::{collapse_ws, tidy, Block, Doc, Inline};
use crate::tree::{parse_html, El, Node};

/* ---------- reading ---------- */

/// Elements whose content is never document text.
const SKIP: &[&str] = &[
    "head", "script", "style", "noscript", "template", "svg", "math", "iframe", "object", "canvas",
    "button", "input", "select", "textarea", "video", "audio", "map",
];

/// Containers that only group blocks.
const CONTAINERS: &[&str] = &[
    "#root", "html", "body", "div", "section", "article", "main", "header", "footer", "aside", "nav",
    "figure", "figcaption", "address", "details", "summary", "dl", "dt", "dd", "form", "fieldset",
    "center", "hgroup", "search", "caption",
];

pub fn read(src: &str) -> Doc {
    let root = parse_html(src);
    let title = root.find("title").map(|t| collapse_ws(&t.text()).trim().to_string());
    let body = root.find("body").unwrap_or(&root);
    Doc { title, blocks: blocks_of(&body.children) }
}

fn is_block(name: &str) -> bool {
    CONTAINERS.contains(&name)
        || matches!(
            name,
            "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "ul" | "ol" | "li" | "pre" | "table" | "hr"
        )
}

/// Blocks from mixed content: loose inline runs become paragraphs.
fn blocks_of(nodes: &[Node]) -> Vec<Block> {
    let mut out = Vec::new();
    let mut pending: Vec<Inline> = Vec::new();
    let flush = |pending: &mut Vec<Inline>, out: &mut Vec<Block>| {
        let inl = tidy(std::mem::take(pending));
        if !inl.is_empty() {
            out.push(Block::Para(inl));
        }
    };
    for n in nodes {
        match n {
            Node::El(e) if SKIP.contains(&e.name.as_str()) => {}
            Node::El(e) if is_block(&e.name) => {
                flush(&mut pending, &mut out);
                block_of(e, &mut out);
            }
            n => inline_of(n, &mut pending),
        }
    }
    flush(&mut pending, &mut out);
    out
}

fn block_of(e: &El, out: &mut Vec<Block>) {
    match e.name.as_str() {
        "p" => {
            let inl = inlines_of(&e.children);
            if !inl.is_empty() {
                out.push(Block::Para(inl));
            }
        }
        h @ ("h1" | "h2" | "h3" | "h4" | "h5" | "h6") => {
            let inl = inlines_of(&e.children);
            if !inl.is_empty() {
                out.push(Block::Heading(h.as_bytes()[1] - b'0', inl));
            }
        }
        "blockquote" => out.push(Block::Quote(blocks_of(&e.children))),
        "ul" | "ol" => {
            let items: Vec<Vec<Block>> = e
                .elements()
                .filter(|c| c.name == "li")
                .map(|li| blocks_of(&li.children))
                .collect();
            if !items.is_empty() {
                let start = e.attr("start").and_then(|s| s.trim().parse().ok()).unwrap_or(1);
                out.push(Block::List { ordered: e.name == "ol", start, items });
            }
        }
        "li" => out.extend(blocks_of(&e.children)), // stray <li> outside a list
        "pre" => {
            let code = e.child("code");
            let lang = code
                .and_then(|c| c.attr("class"))
                .and_then(|cls| cls.split_whitespace().find_map(|c| c.strip_prefix("language-").or(c.strip_prefix("lang-"))))
                .unwrap_or("")
                .to_string();
            let mut text = e.text();
            // A newline right after <pre> isn't content.
            if text.starts_with('\n') {
                text.remove(0);
            }
            out.push(Block::Code { lang, text: text.trim_end_matches('\n').to_string() });
        }
        "table" => {
            let mut rows = Vec::new();
            let mut header = false;
            collect_rows(e, &mut rows, &mut header);
            if !rows.is_empty() {
                out.push(Block::Table { header, rows });
            }
        }
        "hr" => out.push(Block::Rule),
        _ => out.extend(blocks_of(&e.children)), // containers
    }
}

fn collect_rows(e: &El, rows: &mut Vec<Vec<Vec<Inline>>>, header: &mut bool) {
    for c in e.elements() {
        match c.name.as_str() {
            "tr" => {
                let cells: Vec<&El> = c.elements().filter(|x| x.name == "td" || x.name == "th").collect();
                if rows.is_empty() && !cells.is_empty() && cells.iter().all(|x| x.name == "th") {
                    *header = true;
                }
                rows.push(cells.iter().map(|x| inlines_of(&x.children)).collect());
            }
            "thead" | "tbody" | "tfoot" => collect_rows(c, rows, header),
            _ => {}
        }
    }
}

fn inlines_of(nodes: &[Node]) -> Vec<Inline> {
    let mut v = Vec::new();
    for n in nodes {
        inline_of(n, &mut v);
    }
    tidy(v)
}

fn inline_of(n: &Node, out: &mut Vec<Inline>) {
    let e = match n {
        Node::Text(t) => {
            out.push(Inline::Text(collapse_ws(t)));
            return;
        }
        Node::El(e) => e,
    };
    let kids = || {
        let mut v = Vec::new();
        for c in &e.children {
            inline_of(c, &mut v);
        }
        v
    };
    match e.name.as_str() {
        n if SKIP.contains(&n) => {}
        "strong" | "b" => out.push(Inline::Bold(kids())),
        "em" | "i" | "cite" | "dfn" => out.push(Inline::Italic(kids())),
        "s" | "del" | "strike" => out.push(Inline::Strike(kids())),
        "code" | "kbd" | "samp" | "tt" | "var" => out.push(Inline::Code(collapse_ws(&e.text()))),
        "a" => match e.attr("href").filter(|h| !h.trim().is_empty() && !h.trim_start().starts_with("javascript:")) {
            Some(href) => out.push(Inline::Link { href: href.trim().to_string(), children: kids() }),
            None => out.extend(kids()),
        },
        "img" => {
            if let Some(src) = e.attr("src").filter(|s| !s.is_empty()) {
                out.push(Inline::Image { src: src.to_string(), alt: e.attr("alt").unwrap_or("").to_string() });
            }
        }
        "br" => out.push(Inline::Break),
        "q" => {
            out.push(Inline::Text("“".into()));
            out.extend(kids());
            out.push(Inline::Text("”".into()));
        }
        // Blocks nested in inline content: keep their text, separated.
        n if is_block(n) => {
            out.push(Inline::Text(" ".into()));
            out.extend(kids());
            out.push(Inline::Text(" ".into()));
        }
        _ => out.extend(kids()),
    }
}

/* ---------- writing ---------- */

pub fn write(doc: &Doc) -> String {
    let mut body = String::new();
    for b in &doc.blocks {
        block(b, &mut body);
    }
    page(doc.title().as_deref(), &body)
}

/// A complete, self-contained HTML page with readable default styling
/// (light and dark), so the result looks right when opened directly.
pub fn page(title: Option<&str>, body: &str) -> String {
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
<title>{}</title>\n<style>{STYLE}</style>\n</head>\n<body>\n<main>\n{body}</main>\n</body>\n</html>\n",
        esc(title.unwrap_or("Document"))
    )
}

fn block(b: &Block, out: &mut String) {
    match b {
        Block::Heading(n, inl) => {
            let n = (*n).clamp(1, 6);
            out.push_str(&format!("<h{n}>{}</h{n}>\n", inlines(inl)));
        }
        Block::Para(inl) => out.push_str(&format!("<p>{}</p>\n", inlines(inl))),
        Block::Quote(bs) => {
            out.push_str("<blockquote>\n");
            for b in bs {
                block(b, out);
            }
            out.push_str("</blockquote>\n");
        }
        Block::List { ordered, start, items } => {
            let tag = if *ordered { "ol" } else { "ul" };
            if *ordered && *start != 1 {
                out.push_str(&format!("<ol start=\"{start}\">\n"));
            } else {
                out.push_str(&format!("<{tag}>\n"));
            }
            for item in items {
                out.push_str("<li>");
                // A lone paragraph stays inline, as Markdown's tight lists do.
                match item.as_slice() {
                    [Block::Para(inl)] => out.push_str(&inlines(inl)),
                    [Block::Para(inl), rest @ ..] if rest.iter().all(|b| matches!(b, Block::List { .. })) => {
                        out.push_str(&inlines(inl));
                        out.push('\n');
                        for b in rest {
                            block(b, out);
                        }
                    }
                    bs => {
                        out.push('\n');
                        for b in bs {
                            block(b, out);
                        }
                    }
                }
                out.push_str("</li>\n");
            }
            out.push_str(&format!("</{tag}>\n"));
        }
        Block::Code { lang, text } => {
            let class = if lang.is_empty() { String::new() } else { format!(" class=\"language-{}\"", esc(lang)) };
            out.push_str(&format!("<pre><code{class}>{}</code></pre>\n", esc(text)));
        }
        Block::Table { header, rows } => {
            out.push_str("<table>\n");
            for (n, row) in rows.iter().enumerate() {
                let tag = if *header && n == 0 { "th" } else { "td" };
                out.push_str("<tr>");
                for cell in row {
                    out.push_str(&format!("<{tag}>{}</{tag}>", inlines(cell)));
                }
                out.push_str("</tr>\n");
            }
            out.push_str("</table>\n");
        }
        Block::Rule => out.push_str("<hr>\n"),
    }
}

fn inlines(inl: &[Inline]) -> String {
    let mut s = String::new();
    for i in inl {
        match i {
            Inline::Text(t) => s.push_str(&esc(t)),
            Inline::Bold(c) => s.push_str(&format!("<strong>{}</strong>", inlines(c))),
            Inline::Italic(c) => s.push_str(&format!("<em>{}</em>", inlines(c))),
            Inline::Strike(c) => s.push_str(&format!("<del>{}</del>", inlines(c))),
            Inline::Code(t) => s.push_str(&format!("<code>{}</code>", esc(t))),
            Inline::Link { href, children } => {
                s.push_str(&format!("<a href=\"{}\">{}</a>", esc_attr(href), inlines(children)))
            }
            Inline::Image { src, alt } => {
                s.push_str(&format!("<img src=\"{}\" alt=\"{}\">", esc_attr(src), esc_attr(alt)))
            }
            Inline::Break => s.push_str("<br>\n"),
        }
    }
    s
}

pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn esc_attr(s: &str) -> String {
    esc(s).replace('"', "&quot;")
}

const STYLE: &str = "
:root{color-scheme:light dark;--fg:light-dark(#1f2328,#e6e9ee);--muted:light-dark(#59636e,#9aa4af);--line:light-dark(#d8dee4,#30363d);--code:light-dark(#f3f5f7,#1c2128)}
body{margin:0;background:light-dark(#fff,#0f1318);color:var(--fg);font:17px/1.65 Georgia,'Iowan Old Style',serif}
main{max-width:42rem;margin:0 auto;padding:3rem 1.25rem}
h1,h2,h3,h4{font-family:system-ui,sans-serif;line-height:1.25;margin:2em 0 .6em}
h1{font-size:2rem;margin-top:0}
a{color:light-dark(#2f5bea,#7b96ff)}
code,pre{font:.88em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);border-radius:4px}
code{padding:.1em .3em}pre{padding:1em;overflow:auto}pre code{padding:0;background:none}
blockquote{margin:1em 0;padding-left:1em;border-left:3px solid var(--line);color:var(--muted)}
table{border-collapse:collapse;display:block;overflow:auto}th,td{border:1px solid var(--line);padding:.4em .7em}
img{max-width:100%}hr{border:0;border-top:1px solid var(--line)}
";
