//! A minimal element tree, built from HTML (lenient) or XML (strict enough
//! for Office files). Readers walk this rather than raw tokens.

#[derive(Debug, Clone)]
pub enum Node {
    El(El),
    Text(String),
}

#[derive(Debug, Clone, Default)]
pub struct El {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<Node>,
}

impl El {
    pub fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    /// Child elements, skipping text.
    pub fn elements(&self) -> impl Iterator<Item = &El> {
        self.children.iter().filter_map(|n| match n {
            Node::El(e) => Some(e),
            Node::Text(_) => None,
        })
    }

    pub fn child(&self, name: &str) -> Option<&El> {
        self.elements().find(|e| e.name == name)
    }

    /// First descendant with this name, depth-first.
    pub fn find(&self, name: &str) -> Option<&El> {
        for e in self.elements() {
            if e.name == name {
                return Some(e);
            }
            if let Some(f) = e.find(name) {
                return Some(f);
            }
        }
        None
    }

    /// All the text inside, concatenated.
    pub fn text(&self) -> String {
        let mut s = String::new();
        collect_text(&self.children, &mut s);
        s
    }
}

fn collect_text(nodes: &[Node], out: &mut String) {
    for n in nodes {
        match n {
            Node::Text(t) => out.push_str(t),
            Node::El(e) => collect_text(&e.children, out),
        }
    }
}

/* ---------- HTML ---------- */

const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
];

/// Elements that end an open <p> (the HTML spec's implied end tags, simplified).
const CLOSES_P: &[&str] = &[
    "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "footer", "form", "h1", "h2",
    "h3", "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
];

/// Parse HTML into a tree under a synthetic root. Mis-nesting is repaired the
/// simple way: an end tag closes up to its matching open element, if any.
pub fn parse_html(src: &str) -> El {
    use html5gum::{DefaultEmitter, Token, Tokenizer};

    let mut emitter = DefaultEmitter::default();
    emitter.naively_switch_states(true); // raw text in <script>, <style>, <textarea>...
    let mut stack: Vec<El> = vec![El { name: "#root".into(), ..Default::default() }];

    fn close_until(stack: &mut Vec<El>, pred: impl Fn(&str) -> bool, stop_at: &[&str]) -> bool {
        let Some(pos) = stack.iter().rposition(|e| pred(&e.name) || stop_at.contains(&e.name.as_str())) else {
            return false;
        };
        if pos == 0 || !pred(&stack[pos].name) {
            return false;
        }
        while stack.len() > pos {
            let el = stack.pop().unwrap();
            stack.last_mut().unwrap().children.push(Node::El(el));
        }
        true
    }

    for token in Tokenizer::new_with_emitter(src, emitter).flatten() {
        match token {
            Token::StartTag(tag) => {
                let name = String::from_utf8_lossy(&tag.name).to_ascii_lowercase();
                // Implied end tags.
                if CLOSES_P.contains(&name.as_str()) {
                    close_until(&mut stack, |n| n == "p", &["button", "td", "th", "li", "blockquote", "div"]);
                }
                match name.as_str() {
                    "li" => {
                        close_until(&mut stack, |n| n == "li", &["ul", "ol"]);
                    }
                    "td" | "th" => {
                        close_until(&mut stack, |n| n == "td" || n == "th", &["tr", "table"]);
                    }
                    "tr" => {
                        close_until(&mut stack, |n| n == "tr", &["table"]);
                    }
                    "dt" | "dd" => {
                        close_until(&mut stack, |n| n == "dt" || n == "dd", &["dl"]);
                    }
                    _ => {}
                }
                let attrs = tag
                    .attributes
                    .iter()
                    .map(|(k, v)| (String::from_utf8_lossy(k).to_ascii_lowercase(), String::from_utf8_lossy(v).into_owned()))
                    .collect();
                let el = El { name: name.clone(), attrs, children: vec![] };
                if VOID.contains(&name.as_str()) || tag.self_closing {
                    stack.last_mut().unwrap().children.push(Node::El(el));
                } else {
                    stack.push(el);
                }
            }
            Token::EndTag(tag) => {
                let name = String::from_utf8_lossy(&tag.name).to_ascii_lowercase();
                if name == "br" {
                    stack.last_mut().unwrap().children.push(Node::El(El { name, ..Default::default() }));
                    continue;
                }
                close_until(&mut stack, |n| n == name, &[]);
            }
            Token::String(s) => {
                let text = String::from_utf8_lossy(&s);
                let top = stack.last_mut().unwrap();
                if let Some(Node::Text(prev)) = top.children.last_mut() {
                    prev.push_str(&text);
                } else {
                    top.children.push(Node::Text(text.into_owned()));
                }
            }
            _ => {}
        }
    }
    while stack.len() > 1 {
        let el = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(Node::El(el));
    }
    stack.pop().unwrap()
}

/* ---------- XML ---------- */

/// Parse XML into a tree under a synthetic root. Names keep their prefixes
/// (`w:p`); Office files use fixed prefixes, so that's enough.
pub fn parse_xml(src: &str) -> Result<El, String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    let mut reader = Reader::from_str(src);
    let mut stack: Vec<El> = vec![El { name: "#root".into(), ..Default::default() }];

    let start = |e: &quick_xml::events::BytesStart| -> Result<El, String> {
        let name = e.name().as_ref().to_string();
        let mut attrs = Vec::new();
        for a in e.attributes() {
            let a = a.map_err(|e| e.to_string())?;
            let key = a.key.as_ref().to_string();
            let value = a
                .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                .map_err(|e| e.to_string())?
                .into_owned();
            attrs.push((key, value));
        }
        Ok(El { name, attrs, children: vec![] })
    };

    loop {
        match reader.read_event().map_err(|e| format!("broken XML: {e}"))? {
            Event::Start(e) => stack.push(start(&e)?),
            Event::Empty(e) => {
                let el = start(&e)?;
                stack.last_mut().unwrap().children.push(Node::El(el));
            }
            Event::End(_) => {
                if stack.len() < 2 {
                    return Err("broken XML: unbalanced tags".into());
                }
                let el = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(Node::El(el));
            }
            Event::Text(t) => {
                push_text(stack.last_mut().unwrap(), t.as_ref());
            }
            Event::CData(t) => {
                push_text(stack.last_mut().unwrap(), t.as_ref());
            }
            Event::GeneralRef(r) => {
                let text = if r.is_char_ref() {
                    r.resolve_char_ref().map_err(|e| format!("broken XML: {e}"))?.map(String::from).unwrap_or_default()
                } else {
                    let name: &str = r.as_ref();
                    quick_xml::escape::resolve_predefined_entity(name).map(String::from).unwrap_or_else(|| format!("&{name};"))
                };
                push_text(stack.last_mut().unwrap(), &text);
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if stack.len() != 1 {
        return Err("broken XML: unclosed tags".into());
    }
    Ok(stack.pop().unwrap())
}

fn push_text(el: &mut El, text: &str) {
    if let Some(Node::Text(prev)) = el.children.last_mut() {
        prev.push_str(text);
    } else {
        el.children.push(Node::Text(text.to_string()));
    }
}
