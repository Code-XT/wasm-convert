# wasm-convert

A file converter that runs entirely in the browser. Files never leave the device,
and after the first visit it works offline. Conversions run in WebAssembly
inside Web Workers. Light and dark themes (follows the system, or pick one).

| Kind | Reads | Writes | Engine |
|---|---|---|---|
| Images | PNG, JPEG, GIF, WebP, BMP, TIFF, ICO, QOI, TGA, PNM, SVG | PNG, JPEG, WebP (lossy or lossless), GIF, BMP, TIFF, ICO, QOI, TGA, PNM | `image-rs` (Rust) + libwebp |
| Photos | HEIC, AVIF | the image formats above | libheif, libavif (dav1d) + `image-rs` |
| AVIF output | any image or photo | AVIF | libavif (aom) + `image-rs` |
| Data | JSON, YAML, TOML, CSV, TSV, XML | any of those | `data-rs` (Rust) |
| Documents | Markdown, HTML, Word (.docx) | any other of those | `docs-rs` (Rust) |
| PDF | PDF | each page as PNG, JPEG, WebP, AVIF… (zipped); one PDF per page (split) | PDFium + `image-rs` |
| Into PDF | any image or photo | PDF (one page); or several images and PDFs combined into one | `image-rs`, PDFium |
| Audio | MP3, M4A, OGG, Opus, FLAC, WAV | any of those | ffmpeg.wasm |
| Video | MP4, WebM, MKV, MOV, AVI | any of those, plus GIF, animated WebP, and audio only | ffmpeg.wasm |
| Animated GIF | GIF | MP4, WebM, animated WebP, GIF | ffmpeg.wasm |

## How it loads

1. The first page load is only the app shell: about 14 KB of JS (gzipped), no converter.
2. Dropping a file starts downloading the engine that reads it, while you pick the output:
   images ~940 KB, data ~300 KB, documents ~290 KB, audio and video ~10 MB (all gzipped).
   Rarer codecs are separate: HEIC/AVIF input +830 KB, AVIF output +1.1 MB, PDF +2.2 MB, each only when a file needs it.
   The engine fetched is the one for the output currently chosen.
3. The service worker stores each engine once used; after that it loads instantly, online or offline.
   The footer shows each engine's state and can save any of them, or all at once, for offline use
   ahead of time (without starting them). Saving asks the browser to keep the app's storage, so it
   isn't cleared when the device runs low on space; the installed app asks on launch.

## Notes on behaviour

- **Video:** if the target container can hold the existing streams and nothing is resized, streams are
  copied rather than re-encoded (MKV ⇄ MP4 ⇄ MOV with H.264/AAC is near-instant). Otherwise H.264/AAC
  for MP4 and MOV, VP8/Opus for WebM (VP9 is much slower in wasm), MPEG-4/MP3 for AVI.
  Long conversions show progress and can be cancelled.
- **Data:** keys keep their order. CSV numbers and true/false become typed values; codes like `007` stay
  text. The CSV delimiter (`,` `;` tab `|`) is guessed. Nested objects become `a.b` columns in CSV. XML uses
  `@attr` and `#text` keys, and repeated elements become lists. TOML has no null, so empty fields are dropped.
- **Documents:** converted through one small model of headings, paragraphs, emphasis, links, lists,
  quotes, code, tables and pictures. Layout, fonts and colours are left behind; Word output uses real
  Word styles (Heading 1, Quote, …), so it restyles cleanly. Pictures in Word files become embedded
  images in HTML and Markdown, and embedded images go into Word; web images stay links (offline).
  Web pages lose their scripts, styles and forms.
- **SVG text:** text needs fonts, which the browser can't lend to wasm. SVGs that contain text are
  drawn by a second build of the image engine with text shaping and four Noto fonts (sans, sans bold,
  serif, mono; ~2.2 MB), downloaded only when such a file is converted. "Text in SVGs: Leave it out"
  skips that download and renders without the text. Unknown font families (Arial…) use Noto Sans.
- **PDF:** pages render at 2 pixels per point (144 dpi) on white, or smaller to fit the size bounds.
  Several pages come as a zip. Images become a page the size of the image (at 96 dpi); JPEGs are embedded
  as they are, without re-compression. "Combine into one PDF" joins every image and PDF in the list, in order.
  Password-protected PDFs aren't supported.
- **WebP:** quality below 100 uses libwebp (lossy); 100 is lossless.
- **HEIC/AVIF:** the primary image is converted (not bursts or depth maps), at 8 bits per channel.
  AVIF output uses quality 1-99 lossy, 100 lossless; encoding is slower than other formats.

## Layout

```
engines/image-rs/        Rust: image decode/resize/encode, SVG rendering
engines/data-rs/         Rust: JSON/YAML/TOML/CSV/TSV/XML through one value model
engines/docs-rs/         Rust: Markdown/HTML/Word through one document model
web/
  src/engines/manifest.ts    what each engine converts (pairs, not a cross product); no wasm needed to read it
  src/engines/pool.ts        worker pool sharing modules compiled once on the main thread
  src/engines/host.ts        lazy loading and offline cache checks
  src/engines/ffmpeg/args.ts ffmpeg command lines (pure, unit-tested)
  src/workers/               one worker script per Rust engine
  src/detect.ts              format sniffing (signatures, then extension, then a text guess)
  src/main.ts, theme.ts      UI
```

## Adding an engine

1. Build it (a Rust crate, or a ready-made wasm port).
2. Add `web/src/engines/<id>/adapter.ts` exporting `assetUrls()` and `load()`.
3. Add an entry to `web/src/engines/manifest.ts` with its conversion groups.

## Commands

Needs Rust with the `wasm32-unknown-unknown` target, `wasm-pack`, `wasm-bindgen`, `binaryen`, Node 20+ and `just`.

```
just setup        # npm ci
just dev          # build wasm + Vite dev server
just preview      # production build at http://localhost:4173 (offline mode works here)
just test         # cargo test (all engines) + vitest + Playwright
just size         # check size budgets
```

## Hosting

Any static file server works: `just build`, then serve `web/dist/`. Two response headers make the page
*cross-origin isolated*, which lets video conversion use threads (H.264 re-encoding measured about 1.6×
faster on a 12-core machine; WebM gains little). Without them everything still works, with single-threaded video.

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Send them on every response (the workers need them too). `.wasm` files must be served as
`application/wasm`. The dev and preview servers already send both headers; `web/public/_headers` covers
Netlify and Cloudflare Pages. Elsewhere:

```nginx
add_header Cross-Origin-Opener-Policy same-origin always;
add_header Cross-Origin-Embedder-Policy require-corp always;
```

```caddy
header Cross-Origin-Opener-Policy same-origin
header Cross-Origin-Embedder-Policy require-corp
```

The app loads nothing from other origins, so `require-corp` blocks nothing. Anything added later from
another origin (analytics, a CDN font) would need a `Cross-Origin-Resource-Policy` header or CORS.

## Deploying

Pushes to `main` deploy to Vercel through GitHub Actions (`.github/workflows/deploy.yml`). The workflow
builds the engines and the app, runs every test and the size checks, and only then deploys `web/dist`.
Vercel builds nothing itself: its build machines have no Rust, and `vercel.json` tells it to take
`web/dist` as it is, with the headers above.

One-time setup:

1. Link the repository to a new Vercel project from the repository root:
   `npx vercel login`, then `npx vercel link`. Don't connect the Git repository in Vercel's dashboard,
   or Vercel will try to build it too. `vercel.json` turns Vercel's own Git deploys off.
2. `.vercel/project.json` now holds the project's `orgId` and `projectId`.
3. Create a token at vercel.com/account/tokens.
4. In the GitHub repository, under Settings, Secrets and variables, Actions, add `VERCEL_TOKEN`,
   `VERCEL_ORG_ID` (the `orgId`) and `VERCEL_PROJECT_ID` (the `projectId`).
5. Push to `main`, or run the Deploy workflow by hand from the Actions tab.

The free Hobby plan allows 100 MB per deployment; the site is about 83 MB, most of it the two ffmpeg
builds, and `just size` fails before a deployment would.

## Trying it on a phone

`just preview --host` (or `just dev --host`) serves the app on your network and prints the address,
such as `http://192.168.1.8:4173/`. Converting works there, but browsers treat a plain `http://` address
other than `localhost` as insecure: no installing, no offline mode, and video runs single-threaded.
For the full app on a phone:

- **Android, over USB:** turn on USB debugging, then run `adb reverse tcp:4173 tcp:4173` and open
  `http://localhost:4173/` on the phone. It counts as `localhost`, so everything works.
- **Any phone, through an HTTPS tunnel**, with `just preview` running:
  - Tailscale (phone on the same tailnet, stays private): `tailscale serve --bg 4173`, then open
    `https://<machine>.<tailnet>.ts.net/`. Needs HTTPS turned on for the tailnet.
  - Cloudflare (public, no account): `cloudflared tunnel --url http://localhost:4173`.
  - ngrok (public, account): `ngrok http 4173`.

  The dev and preview servers accept these host names (`allowedHosts` in `vite.config.ts`). A
  public tunnel makes the app reachable by anyone with the link while it runs; files being
  converted still never leave the device. The installed app and its offline copy belong to the
  tunnel's address, so a tunnel with a new random address each run means a fresh install.
- A self-signed certificate (e.g. https-localhost) won't do: the phone doesn't trust it, and
  browsers refuse service workers on such pages.

## Licences

Our code: MIT. ffmpeg.wasm's core is built with x264/x265 and is **GPL-2.0-or-later**: publishing the
site means offering that part under the GPL (its source is public at github.com/ffmpegwasm/ffmpeg.wasm).
libwebp and libavif (via jSquash) are BSD/Apache. Noto fonts: SIL Open Font License 1.1 (hinting removed; see the OFL.txt beside them). PDFium (via @embedpdf/pdfium) is BSD-3-Clause / Apache-2.0. libheif and libde265 (via libheif-js) are
**LGPL-3.0**: they're shipped as separate, replaceable wasm files, as the LGPL asks.

## Known limits

- Video re-encoding is slower than native ffmpeg, and slower again without the headers above
  (single-threaded). Inputs over 1.5 GB are refused.
- Animated GIFs need the looping marker to be recognised as animated (nearly all have it).
