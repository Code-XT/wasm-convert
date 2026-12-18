//! Markdown: CommonMark + GitHub tables, strikethrough and task lists.

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

use crate::doc::{plain, tidy, Block, Doc, Inline};
use crate::html;

fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_HEADING_ATTRIBUTES
}

/// Markdown straight to a full HTML page, by pulldown-cmark's own renderer
/// (it knows footnotes and the rest, which the document model doesn't).
pub fn to_html(md: &str) -> String {
    let opts = options() | Options::ENABLE_SMART_PUNCTUATION;
    let mut body = String::new();
    pulldown_cmark::html::push_html(&mut body, Parser::new_ext(md, opts));
    let title = read(md).title();
    html::page(title.as_deref(), &body)
}

/* ---------- reading ---------- */

enum Frame {
    /// The document, a block quote or a list item.
    Blocks(Vec<Block>),
    List { ordered: bool, start: u64, items: Vec<Vec<Block>> },
    Inlines(Kind, Vec<Inline>),
    Code { lang: String, text: String },
    Table { header: bool, rows: Vec<Vec<Vec<Inline>>> },
    Row(Vec<Vec<Inline>>),
}

enum Kind {
    Para,
    /// Text directly in a tight list item.
    Implicit,
    Heading(u8),
    Bold,
    Italic,
    Strike,
    Link(String),
    Image(String),
    Cell,
    Quote,
    Item,
}

struct Builder {
    stack: Vec<Frame>,
}

impl Builder {
    fn close_implicit(&mut self) {
        if matches!(self.stack.last(), Some(Frame::Inlines(Kind::Implicit, _))) {
            let Some(Frame::Inlines(_, v)) = self.stack.pop() else { unreachable!() };
            self.block(Block::Para(tidy(v)));
        }
    }

    fn block(&mut self, b: Block) {
        self.close_implicit();
        if let Some(Frame::Blocks(v)) = self.stack.last_mut() {
            v.push(b);
        }
    }

    fn inline(&mut self, i: Inline) {
        match self.stack.last_mut() {
            Some(Frame::Inlines(_, v)) => v.push(i),
            Some(Frame::Code { text, .. }) => {
                if let Inline::Text(t) = i {
                    text.push_str(&t)
                }
            }
            Some(Frame::Blocks(_)) => self.stack.push(Frame::Inlines(Kind::Implicit, vec![i])),
            _ => {}
        }
    }

    fn end_inline(&mut self) {
        self.close_implicit();
        let Some(Frame::Inlines(kind, v)) = self.stack.pop() else { return };
        match kind {
            Kind::Para | Kind::Implicit => self.block(Block::Para(tidy(v))),
            Kind::Heading(n) => self.block(Block::Heading(n, tidy(v))),
            Kind::Bold => self.inline(Inline::Bold(v)),
            Kind::Italic => self.inline(Inline::Italic(v)),
            Kind::Strike => self.inline(Inline::Strike(v)),
            Kind::Link(href) => self.inline(Inline::Link { href, children: v }),
            Kind::Image(src) => self.inline(Inline::Image { src, alt: plain(&v) }),
            Kind::Cell => {
                if let Some(Frame::Row(cells)) = self.stack.last_mut() {
                    cells.push(tidy(v));
                }
            }
            Kind::Quote | Kind::Item => {}
        }
    }
}

pub fn read(md: &str) -> Doc {
    let mut b = Builder { stack: vec![Frame::Blocks(vec![])] };
    // Block quotes and list items are block containers; keep a parallel
    // record of which kind each `Blocks` frame is.
    let mut containers: Vec<Kind> = vec![];

    for ev in Parser::new_ext(md, options()) {
        match ev {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    b.close_implicit();
                    b.stack.push(Frame::Inlines(Kind::Para, vec![]));
                }
                Tag::Heading { level, .. } => {
                    b.close_implicit();
                    b.stack.push(Frame::Inlines(Kind::Heading(heading_level(level)), vec![]));
                }
                Tag::BlockQuote(_) => {
                    b.close_implicit();
                    containers.push(Kind::Quote);
                    b.stack.push(Frame::Blocks(vec![]));
                }
                Tag::CodeBlock(kind) => {
                    b.close_implicit();
                    let lang = match kind {
                        CodeBlockKind::Fenced(info) => info.split_whitespace().next().unwrap_or("").to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                    b.stack.push(Frame::Code { lang, text: String::new() });
                }
                Tag::List(start) => {
                    b.close_implicit();
                    b.stack.push(Frame::List { ordered: start.is_some(), start: start.unwrap_or(1), items: vec![] });
                }
                Tag::Item => {
                    containers.push(Kind::Item);
                    b.stack.push(Frame::Blocks(vec![]));
                }
                Tag::Emphasis => b.stack.push(Frame::Inlines(Kind::Italic, vec![])),
                Tag::Strong => b.stack.push(Frame::Inlines(Kind::Bold, vec![])),
                Tag::Strikethrough => b.stack.push(Frame::Inlines(Kind::Strike, vec![])),
                Tag::Link { dest_url, .. } => b.stack.push(Frame::Inlines(Kind::Link(dest_url.into_string()), vec![])),
                Tag::Image { dest_url, .. } => b.stack.push(Frame::Inlines(Kind::Image(dest_url.into_string()), vec![])),
                Tag::Table(_) => {
                    b.close_implicit();
                    b.stack.push(Frame::Table { header: false, rows: vec![] });
                }
                Tag::TableHead | Tag::TableRow => b.stack.push(Frame::Row(vec![])),
                Tag::TableCell => b.stack.push(Frame::Inlines(Kind::Cell, vec![])),
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::Emphasis
                | TagEnd::Strong
                | TagEnd::Strikethrough
                | TagEnd::Link
                | TagEnd::Image
                | TagEnd::TableCell => b.end_inline(),
                TagEnd::BlockQuote(_) | TagEnd::Item => {
                    b.close_implicit();
                    let kind = containers.pop();
                    let Some(Frame::Blocks(v)) = b.stack.pop() else { continue };
                    match (kind, b.stack.last_mut()) {
                        (Some(Kind::Item), Some(Frame::List { items, .. })) => items.push(v),
                        _ => b.block(Block::Quote(v)),
                    }
                }
                TagEnd::CodeBlock => {
                    if let Some(Frame::Code { lang, mut text }) = b.stack.pop() {
                        if text.ends_with('\n') {
                            text.pop();
                        }
                        b.block(Block::Code { lang, text });
                    }
                }
                TagEnd::List(_) => {
                    b.close_implicit();
                    if let Some(Frame::List { ordered, start, items }) = b.stack.pop() {
                        b.block(Block::List { ordered, start, items });
                    }
                }
                TagEnd::TableHead | TagEnd::TableRow => {
                    let head = matches!(tag, TagEnd::TableHead);
                    if let Some(Frame::Row(cells)) = b.stack.pop() {
                        if let Some(Frame::Table { header, rows }) = b.stack.last_mut() {
                            *header |= head;
                            rows.push(cells);
                        }
                    }
                }
                TagEnd::Table => {
                    if let Some(Frame::Table { header, rows }) = b.stack.pop() {
                        b.block(Block::Table { header, rows });
                    }
                }
                _ => {}
            },
            Event::Text(t) => b.inline(Inline::Text(t.into_string())),
            Event::Code(t) => b.inline(Inline::Code(t.into_string())),
            Event::SoftBreak => b.inline(Inline::Text(" ".into())),
            Event::HardBreak => b.inline(Inline::Break),
            Event::Rule => b.block(Block::Rule),
            Event::TaskListMarker(done) => b.inline(Inline::Text(if done { "[x] " } else { "[ ] " }.into())),
            Event::FootnoteReference(label) => b.inline(Inline::Text(format!("[{label}]"))),
            Event::InlineHtml(h) if h.trim().trim_end_matches('/').trim().eq_ignore_ascii_case("<br") => {
                b.inline(Inline::Break)
            }
            _ => {}
        }
    }
    b.close_implicit();
    let blocks = match b.stack.into_iter().next() {
        Some(Frame::Blocks(v)) => v,
        _ => vec![],
    };
    Doc { title: None, blocks }
}

fn heading_level(l: HeadingLevel) -> u8 {
    match l {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

/* ---------- writing ---------- */

pub fn write(doc: &Doc) -> String {
    let mut out = blocks(&doc.blocks);
    out.push('\n');
    out
}

fn blocks(bs: &[Block]) -> String {
    bs.iter().map(block).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n")
}

fn block(b: &Block) -> String {
    match b {
        Block::Heading(n, inl) => format!("{} {}", "#".repeat((*n).clamp(1, 6) as usize), line_safe(&inlines(inl, false)).replace('\n', " ")),
        Block::Para(inl) => para(inl),
        Block::Quote(bs) => prefix_lines(&blocks(bs), "> ", "> "),
        Block::List { ordered, start, items } => {
            let tight = items.iter().all(|it| it.len() <= 1 || (it.len() == 2 && matches!(it[1], Block::List { .. })));
            let mut parts = Vec::new();
            for (n, item) in items.iter().enumerate() {
                let marker = if *ordered { format!("{}. ", start + n as u64) } else { "- ".to_string() };
                let pad = " ".repeat(marker.len());
                let body = if tight {
                    item.iter().map(block).collect::<Vec<_>>().join("\n")
                } else {
                    blocks(item)
                };
                parts.push(prefix_lines(&body, &marker, &pad));
            }
            parts.join(if tight { "\n" } else { "\n\n" })
        }
        Block::Code { lang, text } => {
            let mut fence = "```".to_string();
            while text.contains(&fence) {
                fence.push('`');
            }
            format!("{fence}{lang}\n{text}\n{fence}")
        }
        Block::Table { rows, .. } => table(rows),
        Block::Rule => "---".into(),
    }
}

fn para(inl: &[Inline]) -> String {
    line_safe(&inlines(inl, false))
}

/// Escapes a leading character that would make a paragraph line mean
/// something else (a heading, a list item, a quote).
fn line_safe(s: &str) -> String {
    s.split('\n')
        .map(|line| {
            let t = line.trim_start();
            let lead = &line[..line.len() - t.len()];
            let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
            if t.starts_with(['#', '>', '+', '=']) || t.starts_with("- ") || t == "-" || t.starts_with("---") {
                format!("{lead}\\{t}")
            } else if digits > 0 && t[digits..].starts_with(['.', ')']) && t[digits + 1..].starts_with(' ') {
                format!("{lead}{}\\{}", &t[..digits], &t[digits..])
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn prefix_lines(s: &str, first: &str, rest: &str) -> String {
    let mut out = String::new();
    for (n, line) in s.split('\n').enumerate() {
        if n > 0 {
            out.push('\n');
        }
        let p = if n == 0 { first } else { rest };
        if line.is_empty() {
            out.push_str(p.trim_end());
        } else {
            out.push_str(p);
            out.push_str(line);
        }
    }
    out
}

fn table(rows: &[Vec<Vec<Inline>>]) -> String {
    let cols = rows.iter().map(Vec::len).max().unwrap_or(0).max(1);
    let cell = |c: Option<&Vec<Inline>>| c.map(|c| inlines(c, true)).unwrap_or_default();
    let row = |r: &[Vec<Inline>]| {
        let cells: Vec<String> = (0..cols).map(|i| cell(r.get(i))).collect();
        format!("| {} |", cells.join(" | "))
    };
    let mut lines = Vec::new();
    let mut iter = rows.iter();
    lines.push(row(iter.next().map(Vec::as_slice).unwrap_or(&[])));
    lines.push(format!("|{}", " --- |".repeat(cols)));
    for r in iter {
        lines.push(row(r));
    }
    lines.join("\n")
}

/// Inline Markdown. `in_table` swaps line breaks for <br> and escapes pipes.
fn inlines(inl: &[Inline], in_table: bool) -> String {
    let mut s = String::new();
    for i in inl {
        match i {
            Inline::Text(t) => s.push_str(&escape(t, in_table)),
            Inline::Bold(c) => wrap(&mut s, "**", &inlines(c, in_table)),
            Inline::Italic(c) => wrap(&mut s, "*", &inlines(c, in_table)),
            Inline::Strike(c) => wrap(&mut s, "~~", &inlines(c, in_table)),
            Inline::Code(t) => s.push_str(&code_span(t, in_table)),
            Inline::Link { href, children } => {
                s.push_str(&format!("[{}]({})", inlines(children, in_table), url(href)));
            }
            Inline::Image { src, alt } => s.push_str(&format!("![{}]({})", escape(alt, in_table), url(src))),
            Inline::Break => s.push_str(if in_table { "<br>" } else { "\\\n" }),
        }
    }
    s
}

/// Emphasis markers must hug the text: move edge spaces outside them.
fn wrap(out: &mut String, mark: &str, inner: &str) {
    let t = inner.trim();
    if t.is_empty() {
        out.push_str(inner);
        return;
    }
    let lead = &inner[..inner.len() - inner.trim_start().len()];
    let trail = &inner[inner.trim_end().len()..];
    out.push_str(lead);
    out.push_str(mark);
    out.push_str(t);
    out.push_str(mark);
    out.push_str(trail);
}

fn code_span(t: &str, in_table: bool) -> String {
    let t = if in_table { t.replace('|', "\\|") } else { t.to_string() };
    let mut ticks = "`".to_string();
    while t.contains(&ticks) {
        ticks.push('`');
    }
    let pad = if t.starts_with('`') || t.ends_with('`') { " " } else { "" };
    format!("{ticks}{pad}{t}{pad}{ticks}")
}

fn url(u: &str) -> String {
    if u.contains([' ', '(', ')', '<', '>']) {
        format!("<{}>", u.replace('<', "%3C").replace('>', "%3E"))
    } else {
        u.to_string()
    }
}

fn escape(t: &str, in_table: bool) -> String {
    let chars: Vec<char> = t.chars().collect();
    let mut s = String::with_capacity(t.len());
    for (n, &c) in chars.iter().enumerate() {
        match c {
            '\\' | '*' | '`' | '<' | '~' => {
                s.push('\\');
                s.push(c);
            }
            // A link needs `](`, `][` or `]:`; breaking that is enough, and
            // leaves "[x]" and "[note]" readable.
            ']' if matches!(chars.get(n + 1), Some('(' | '[' | ':')) => s.push_str("\\]"),
            // Intraword underscores can't start emphasis: leave snake_case readable.
            '_' => {
                let word = |i: Option<&char>| i.is_some_and(|c| c.is_alphanumeric());
                if !(n > 0 && word(chars.get(n - 1)) && word(chars.get(n + 1))) {
                    s.push('\\');
                }
                s.push('_');
            }
            '|' if in_table => s.push_str("\\|"),
            '\n' => s.push(' '),
            _ => s.push(c),
        }
    }
    s
}
