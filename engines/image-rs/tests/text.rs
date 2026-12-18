#![cfg(feature = "text")]

use image_rs_engine::convert::{convert, Opts};
use image_rs_engine::fonts::add_font;
use image_rs_engine::formats::Fmt;

const FONTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../web/src/engines/svg-text/fonts/");

fn dark_pixels(svg: &str) -> usize {
    let png = convert(svg.as_bytes(), Some(Fmt::Svg), Fmt::Png, Opts::default()).unwrap();
    let img = image::load_from_memory(&png).unwrap().to_rgba8();
    img.pixels().filter(|p| p[3] > 128 && p[0] < 100).count()
}

fn svg(family: &str) -> String {
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><rect width="200" height="60" fill="#fff"/><text x="10" y="40" font-family="{family}" font-size="32">Hello</text></svg>"##
    )
}

#[test]
fn draws_text_with_the_fonts_it_is_given() {
    // Without fonts, text is left out.
    assert_eq!(dark_pixels(&svg("sans-serif")), 0);

    for f in ["NotoSans-Regular", "NotoSans-Bold", "NotoSerif-Regular", "NotoSansMono-Regular"] {
        add_font(std::fs::read(format!("{FONTS}{f}.ttf")).unwrap());
    }
    let sans = dark_pixels(&svg("sans-serif"));
    assert!(sans > 200, "text drawn: {sans} dark pixels");
    // A family we don't have renders like sans-serif, not serif.
    assert_eq!(dark_pixels(&svg("Arial, Helvetica")), sans);
    assert_ne!(dark_pixels(&svg("serif")), sans);
}
