use pulldown_cmark::{html, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

/// A complete, self-contained HTML page with readable default styling
/// (light and dark), so the result looks right when opened directly.
pub fn to_html(md: &str) -> String {
    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_SMART_PUNCTUATION
        | Options::ENABLE_HEADING_ATTRIBUTES;

    let title = first_heading(md, opts).unwrap_or_else(|| "Document".into());
    let mut body = String::new();
    html::push_html(&mut body, Parser::new_ext(md, opts));

    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
<title>{}</title>\n<style>{STYLE}</style>\n</head>\n<body>\n<main>\n{body}</main>\n</body>\n</html>\n",
        escape(&title)
    )
}

fn first_heading(md: &str, opts: Options) -> Option<String> {
    let mut inside = false;
    let mut text = String::new();
    for ev in Parser::new_ext(md, opts) {
        match ev {
            Event::Start(Tag::Heading { level: HeadingLevel::H1, .. }) => inside = true,
            Event::End(TagEnd::Heading(HeadingLevel::H1)) if inside => return Some(text),
            Event::Text(t) | Event::Code(t) if inside => text.push_str(&t),
            _ => {}
        }
    }
    None
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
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
