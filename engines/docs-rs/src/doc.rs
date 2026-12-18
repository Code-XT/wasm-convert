//! The document model every reader produces and every writer consumes.
//! Deliberately small: what Markdown can say, plus tables and images.

#[derive(Debug, Clone, PartialEq)]
pub enum Inline {
    Text(String),
    Bold(Vec<Inline>),
    Italic(Vec<Inline>),
    Strike(Vec<Inline>),
    Code(String),
    Link { href: String, children: Vec<Inline> },
    /// `src` is a URL or a `data:` URI (embedded pictures).
    Image { src: String, alt: String },
    Break,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Heading(u8, Vec<Inline>),
    Para(Vec<Inline>),
    Quote(Vec<Block>),
    List { ordered: bool, start: u64, items: Vec<Vec<Block>> },
    Code { lang: String, text: String },
    /// Rows of cells; the first row is a header when `header` is set.
    Table { header: bool, rows: Vec<Vec<Vec<Inline>>> },
    Rule,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Doc {
    pub title: Option<String>,
    pub blocks: Vec<Block>,
}

impl Doc {
    /// The explicit title, else the first top-level heading's text.
    pub fn title(&self) -> Option<String> {
        self.title.clone().filter(|t| !t.trim().is_empty()).or_else(|| {
            self.blocks.iter().find_map(|b| match b {
                Block::Heading(_, inl) => Some(plain(inl)).filter(|t| !t.is_empty()),
                _ => None,
            })
        })
    }
}

/// The text of inlines, without formatting.
pub fn plain(inl: &[Inline]) -> String {
    let mut s = String::new();
    for i in inl {
        match i {
            Inline::Text(t) | Inline::Code(t) => s.push_str(t),
            Inline::Bold(c) | Inline::Italic(c) | Inline::Strike(c) | Inline::Link { children: c, .. } => {
                s.push_str(&plain(c))
            }
            Inline::Image { alt, .. } => s.push_str(alt),
            Inline::Break => s.push(' '),
        }
    }
    s.trim().to_string()
}

/// Tidies a run of inlines: merges neighbouring text, trims the edges, and
/// drops what's left empty.
pub fn tidy(v: Vec<Inline>) -> Vec<Inline> {
    let mut v = merge(v);
    trim_edge(&mut v, true);
    trim_edge(&mut v, false);
    while matches!(v.last(), Some(Inline::Break)) {
        v.pop();
    }
    while matches!(v.first(), Some(Inline::Break)) {
        v.remove(0);
    }
    prune(v)
}

fn merge(v: Vec<Inline>) -> Vec<Inline> {
    let mut out: Vec<Inline> = Vec::with_capacity(v.len());
    for i in v {
        let i = match i {
            Inline::Bold(c) => Inline::Bold(merge(c)),
            Inline::Italic(c) => Inline::Italic(merge(c)),
            Inline::Strike(c) => Inline::Strike(merge(c)),
            Inline::Link { href, children } => Inline::Link { href, children: merge(children) },
            other => other,
        };
        match (out.last_mut(), &i) {
            (Some(Inline::Text(a)), Inline::Text(b)) => a.push_str(b),
            (Some(Inline::Bold(a)), Inline::Bold(b)) => a.extend(b.iter().cloned()),
            (Some(Inline::Italic(a)), Inline::Italic(b)) => a.extend(b.iter().cloned()),
            (Some(Inline::Code(a)), Inline::Code(b)) => a.push_str(b),
            _ => out.push(i),
        }
    }
    out
}

fn trim_edge(v: &mut [Inline], start: bool) {
    let Some(i) = (if start { v.first_mut() } else { v.last_mut() }) else { return };
    match i {
        Inline::Text(t) => {
            *t = if start { t.trim_start().to_string() } else { t.trim_end().to_string() };
        }
        Inline::Bold(c) | Inline::Italic(c) | Inline::Strike(c) | Inline::Link { children: c, .. } => {
            trim_edge(c, start)
        }
        _ => {}
    }
}

fn prune(v: Vec<Inline>) -> Vec<Inline> {
    v.into_iter()
        .filter_map(|i| match i {
            Inline::Text(t) if t.is_empty() => None,
            Inline::Bold(c) => Some(prune(c)).filter(|c| !c.is_empty()).map(Inline::Bold),
            Inline::Italic(c) => Some(prune(c)).filter(|c| !c.is_empty()).map(Inline::Italic),
            Inline::Strike(c) => Some(prune(c)).filter(|c| !c.is_empty()).map(Inline::Strike),
            Inline::Link { href, children } => {
                let children = prune(children);
                if children.is_empty() { None } else { Some(Inline::Link { href, children }) }
            }
            other => Some(other),
        })
        .collect()
}

/// Collapses HTML-style whitespace runs to single spaces.
pub fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if c.is_ascii_whitespace() {
            space = true;
        } else {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    if space {
        out.push(' ');
    }
    out
}
