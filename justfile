set shell := ["bash", "-euo", "pipefail", "-c"]

# List recipes
default:
    @just --list

# Build both Rust engines to wasm
build-wasm: build-image build-image-text build-data build-docs

build-image:
    cd engines/image-rs && wasm-pack build --release --target web --out-dir ../../web/src/engines/image-rs/pkg
    @echo "image engine (gzip): $(gzip -9 -c web/src/engines/image-rs/pkg/image_rs_engine_bg.wasm | wc -c) bytes"

# The image engine again, with SVG text support (fonts come from the app)
build-image-text:
    cd engines/image-rs && wasm-pack build --release --target web --out-dir ../../web/src/engines/image-rs/pkg-text --out-name image_rs_text -- --features text
    @echo "image engine with text (gzip): $(gzip -9 -c web/src/engines/image-rs/pkg-text/image_rs_text_bg.wasm | wc -c) bytes"

build-data:
    cd engines/data-rs && wasm-pack build --release --target web --out-dir ../../web/src/engines/data-rs/pkg
    @echo "data engine (gzip): $(gzip -9 -c web/src/engines/data-rs/pkg/data_rs_engine_bg.wasm | wc -c) bytes"

build-docs:
    cd engines/docs-rs && wasm-pack build --release --target web --out-dir ../../web/src/engines/docs-rs/pkg
    @echo "docs engine (gzip): $(gzip -9 -c web/src/engines/docs-rs/pkg/docs_rs_engine_bg.wasm | wc -c) bytes"

# Install web dependencies
setup:
    cd web && npm ci

# Dev server with hot reload (no service worker in dev)
# Extra options go to Vite, e.g. `just dev --host` to open it from another device
dev *args: build-wasm
    cd web && npm run dev -- {{args}}

# Production build into web/dist
build: build-wasm
    cd web && npm run build

# Serve the production build (offline mode works here). Extra options go to
# Vite, e.g. `just preview --host` to open it from a phone (see README)
preview *args: build
    cd web && npm run preview -- {{args}}

# All tests: Rust engines, TS unit tests, browser end-to-end
test: build
    cd engines/image-rs && cargo test --release
    cd engines/image-rs && cargo test --release --features text
    cd engines/data-rs && cargo test --release
    cd engines/docs-rs && cargo test --release
    cd web && npm test
    cd web && npm run e2e

# Fail if the first page load or an engine grows past budget
size: build
    #!/usr/bin/env bash
    set -euo pipefail
    cd web/dist/assets
    check() { local name=$1 bytes=$2 budget=$3 unit=${4:-gz}; echo "$name: $bytes bytes $unit (budget $budget)"; [ "$bytes" -le "$budget" ]; }
    check "initial JS" "$(cat index-*.js | gzip -9 | wc -c)" 51200
    # Vercel's free (Hobby) plan takes at most 100 MB per deployment, uncompressed.
    check "whole site" "$(du -sb .. | cut -f1)" 104857600 uncompressed
    check "image engine" "$(cat image_rs_engine_bg-*.wasm webp_enc_simd-*.wasm | gzip -9 | wc -c)" 2097152
    check "data engine" "$(gzip -9 -c data_rs_engine_bg-*.wasm | wc -c)" 524288
    check "docs engine" "$(gzip -9 -c docs_rs_engine_bg-*.wasm | wc -c)" 524288
    for f in ffmpeg-core-*.wasm; do check "ffmpeg core ($f)" "$(gzip -9 -c "$f" | wc -c)" 12582912; done
    check "HEIC and AVIF decoders" "$(cat libheif-*.wasm avif_dec-*.wasm | gzip -9 | wc -c)" 1048576
    check "AVIF encoder" "$(gzip -9 -c avif_enc-*.wasm | wc -c)" 1310720
    check "PDF engine" "$(cat pdfium-*.wasm pdfium.worker-*.js | gzip -9 | wc -c)" 2621440
    check "SVG text engine" "$(cat image_rs_text_bg-*.wasm Noto*.ttf | gzip -9 | wc -c)" 2621440
