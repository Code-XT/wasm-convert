//! Fonts for SVG text (the `text` build only). The app hands over font files
//! at start-up; nothing is read from the system.

use std::cell::RefCell;
use std::sync::Arc;

use resvg::usvg::{self, fontdb, Font, FontData, FontKey, FontResolver, FontdbResolver};

thread_local! {
    static DB: RefCell<fontdb::Database> = RefCell::new(fontdb::Database::new());
    static SHARED: RefCell<Option<Arc<fontdb::Database>>> = const { RefCell::new(None) };
}

/// Adds a font file; returns how many faces are loaded.
pub fn add_font(data: Vec<u8>) -> usize {
    let n = DB.with(|db| {
        let mut db = db.borrow_mut();
        db.load_font_source(fontdb::Source::Binary(Arc::new(data)));
        db.set_sans_serif_family("Noto Sans");
        db.set_serif_family("Noto Serif");
        db.set_monospace_family("Noto Sans Mono");
        db.set_cursive_family("Noto Sans");
        db.set_fantasy_family("Noto Sans");
        db.len()
    });
    SHARED.with(|s| *s.borrow_mut() = None);
    n
}

fn shared() -> Arc<fontdb::Database> {
    SHARED.with(|s| s.borrow_mut().get_or_insert_with(|| Arc::new(DB.with(|d| d.borrow().clone()))).clone())
}

/// Like usvg's own resolver, but a family we don't have (Arial, Helvetica…)
/// falls back to sans-serif rather than serif: closer to what was meant.
pub struct Resolver {
    db: Arc<fontdb::Database>,
    inner: FontdbResolver,
}

impl Resolver {
    pub fn new() -> Self {
        let db = shared();
        let for_inner = db.clone();
        Resolver { db, inner: FontdbResolver::new(move || for_inner) }
    }
}

impl FontResolver for Resolver {
    fn select_font(&self, font: &Font) -> Option<FontKey> {
        let mut names: Vec<fontdb::Family> = font
            .families()
            .iter()
            .map(|f| match f {
                usvg::FontFamily::Serif => fontdb::Family::Serif,
                usvg::FontFamily::SansSerif => fontdb::Family::SansSerif,
                usvg::FontFamily::Cursive => fontdb::Family::Cursive,
                usvg::FontFamily::Fantasy => fontdb::Family::Fantasy,
                usvg::FontFamily::Monospace => fontdb::Family::Monospace,
                usvg::FontFamily::Named(s) => fontdb::Family::Name(s),
            })
            .collect();
        names.push(fontdb::Family::SansSerif);
        let query = fontdb::Query {
            families: &names,
            weight: fontdb::Weight(font.weight()),
            stretch: font.stretch().into(),
            style: font.style().into(),
        };
        let id = self.db.query(&query)?;
        // Keys are positions in the database, as the inner resolver numbers them.
        self.db.faces().position(|f| f.id == id).map(|i| FontKey(i as u64))
    }

    fn select_fallback(&self, c: char, font: &Font, used: &[FontKey]) -> Option<FontKey> {
        self.inner.select_fallback(c, font, used)
    }

    fn load(&self, key: FontKey) -> Option<FontData> {
        self.inner.load(key)
    }
}
