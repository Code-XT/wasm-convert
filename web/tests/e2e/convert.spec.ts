import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).pathname;

async function addFiles(page: Page, ...names: string[]) {
  await page.locator('#picker').setInputFiles(names.map(fixture));
}

const row = (page: Page, name: string) => page.locator('.file', { hasText: name });
/** The bar above the list: "Select all", then what applies to the selected files. */
const bar = (page: Page) => page.locator('#groups .group');

async function download(page: Page, r: Locator) {
  const [dl] = await Promise.all([page.waitForEvent('download'), r.getByRole('link', { name: /Download/ }).click()]);
  return { name: dl.suggestedFilename(), bytes: readFileSync((await dl.path())!) };
}

async function convertAll(page: Page) {
  await page.getByRole('button', { name: /^Convert \d+ files?$/ }).click();
}

test('loads without any converter, then fetches only the one a file needs', async ({ page }) => {
  const wasm: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('.wasm')) wasm.push(r.url().split('/').pop()!); });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Drop files here to convert them' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(wasm, 'no engine on first load').toHaveLength(0);

  await addFiles(page, 'sample.png');
  // Prefetch starts before Convert is clicked: our engine plus libwebp.
  await expect.poll(() => wasm.length).toBe(2);
  expect(wasm.some((w) => w.startsWith('image_rs_engine'))).toBe(true);
  expect(wasm.some((w) => w.startsWith('ffmpeg') || w.startsWith('data_rs'))).toBe(false);

  await row(page, 'sample.png').locator('select.to').selectOption('jpeg');
  await convertAll(page);
  await expect(row(page, 'sample.png')).toHaveAttribute('data-status', 'done');
  // The thumbnail now shows the result, and screen readers hear one summary.
  await expect(row(page, 'sample.png').getByRole('img', { name: 'Preview of sample.jpg' })).toBeVisible();
  await expect(page.locator('#announce')).toHaveText('1 file converted.');
  await expect(page.getByRole('button', { name: 'Remove sample.png' })).toBeEnabled();
  await expect(page.getByRole('link', { name: /^Download sample\.jpg, / })).toBeVisible();

  const { name, bytes } = await download(page, row(page, 'sample.png'));
  expect(name).toBe('sample.jpg');
  expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
});

test('lossy WebP through libwebp, lossless at quality 100', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'sample.png');
  // One file: its options sit in its own row.
  const g = row(page, 'sample.png');
  await g.locator('select.to').selectOption('webp');
  await g.getByRole('slider', { name: 'Quality' }).fill('50');
  await convertAll(page);
  const r = row(page, 'sample.png');
  await expect(r).toHaveAttribute('data-status', 'done');
  const lossy = (await download(page, r)).bytes;
  expect(lossy.subarray(8, 16).toString('latin1')).toBe('WEBPVP8 '); // VP8 = lossy

  await g.getByRole('slider', { name: 'Quality' }).fill('100');
  await expect(g).toContainText('(lossless)');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done');
  const lossless = (await download(page, r)).bytes;
  expect(lossless.subarray(8, 16).toString('latin1')).toBe('WEBPVP8L'); // VP8L = lossless
});

test('HEIC and AVIF photos: read, and AVIF written, each engine only when needed', async ({ page }) => {
  test.setTimeout(90_000);
  const wasm: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('.wasm')) wasm.push(r.url().split('/').pop()!.replace(/-[\w-]+\.wasm$/, '')); });
  await page.goto('/');

  await addFiles(page, 'photo.heic', 'photo.avif');
  await expect.poll(() => wasm.includes('libheif') && wasm.includes('avif_dec')).toBe(true);
  expect(wasm).not.toContain('avif_enc');
  await row(page, 'photo.heic').locator('select.to').selectOption('jpeg');
  await row(page, 'photo.avif').locator('select.to').selectOption('png');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(2, { timeout: 30_000 });
  const jpg = (await download(page, row(page, 'photo.heic'))).bytes;
  expect([...jpg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  const png = (await download(page, row(page, 'photo.avif'))).bytes;
  expect(png.readUInt32BE(16)).toBe(120); // same size as the source PNG
  expect(png.readUInt32BE(20)).toBe(80);

  // AVIF output: the encoder downloads now, and HEIC input works there too.
  await addFiles(page, 'sample.png');
  await row(page, 'photo.heic').locator('select.to').selectOption('avif');
  await row(page, 'sample.png').last().locator('select.to').selectOption('avif');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(3, { timeout: 60_000 });
  expect(wasm).toContain('avif_enc');
  for (const name of ['photo.heic', 'sample.png']) {
    const avif = (await download(page, row(page, name).last())).bytes;
    expect(avif.subarray(4, 12).toString('latin1'), name).toBe('ftypavif');
  }
});

test('text in SVGs: fonts download only to draw it, and can be left out', async ({ page }) => {
  const fetched: string[] = [];
  page.on('request', (r) => { if (/\.(wasm|ttf)$/.test(r.url())) fetched.push(r.url().split('/').pop()!); });
  await page.goto('/');
  await addFiles(page, 'text.svg');
  const field = row(page, 'text.svg').getByRole('combobox', { name: 'Text in SVGs' });
  await expect(field).toHaveValue('draw');
  await row(page, 'text.svg').locator('select.to').selectOption('png');
  await page.waitForTimeout(300);
  expect(fetched.some((f) => f.endsWith('.ttf') || f.startsWith('image_rs_text')), 'nothing before Convert').toBe(false);

  await convertAll(page);
  await expect(row(page, 'text.svg')).toHaveAttribute('data-status', 'done', { timeout: 20_000 });
  expect(fetched.filter((f) => f.endsWith('.ttf'))).toHaveLength(4);
  const drawn = (await download(page, row(page, 'text.svg'))).bytes;

  await field.selectOption('skip');
  await expect(row(page, 'text.svg')).toHaveAttribute('data-status', 'ready');
  await convertAll(page);
  await expect(row(page, 'text.svg')).toHaveAttribute('data-status', 'done');
  const blank = (await download(page, row(page, 'text.svg'))).bytes;
  // A white box compresses to almost nothing; lettering doesn't.
  expect(drawn.length).toBeGreaterThan(blank.length * 2);
});

test('converts SVG with a size bound, and zips several results', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'sample.svg', 'sample.png');
  const g = bar(page);
  await g.getByRole('checkbox', { name: 'Select all 2 files' }).check();
  await g.getByRole('combobox', { name: 'Convert selected files to' }).selectOption('png');
  await g.getByLabel('Maximum width').fill('240');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(2);

  const { bytes } = await download(page, row(page, 'sample.svg'));
  expect(bytes.readUInt32BE(16)).toBe(240);
  expect(bytes.readUInt32BE(20)).toBe(160);

  const [zip] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download all as zip' }).click()]);
  expect(zip.suggestedFilename()).toBe('converted.zip');
});

test('data and documents: JSON to YAML, CSV to JSON, Markdown to HTML', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'people.json', 'stock.csv', 'notes.md');
  await expect(bar(page).getByRole('checkbox', { name: 'Select all 3 files' })).not.toBeChecked();
  // Defaults never convert a file into its own format.
  await expect(row(page, 'people.json').locator('select.to')).toHaveValue('yaml');
  await expect(row(page, 'notes.md').locator('select.to')).toHaveValue('html');

  await row(page, 'people.json').locator('select.to').selectOption('yaml');
  await row(page, 'stock.csv').locator('select.to').selectOption('json');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(3);

  const yaml = (await download(page, row(page, 'people.json'))).bytes.toString();
  expect(yaml).toMatch(/name: Ada/);
  const json = JSON.parse((await download(page, row(page, 'stock.csv'))).bytes.toString());
  expect(json).toEqual([{ sku: 'A-1', qty: 2, price: 1.5 }, { sku: 'B-7', qty: 10, price: 0.99 }]);
  const html = await download(page, row(page, 'notes.md'));
  expect(html.name).toBe('notes.html');
  expect(html.bytes.toString()).toContain('<title>Release notes</title>');
});

test('documents: Markdown to Word and back, web page to Markdown', async ({ page }) => {
  const wasm: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('.wasm')) wasm.push(r.url().split('/').pop()!); });
  await page.goto('/');
  await addFiles(page, 'notes.md');
  await row(page, 'notes.md').locator('select.to').selectOption('docx');
  await convertAll(page);
  await expect(row(page, 'notes.md')).toHaveAttribute('data-status', 'done');
  const word = await download(page, row(page, 'notes.md'));
  expect(word.name).toBe('notes.docx');
  expect(word.bytes.subarray(0, 2).toString()).toBe('PK');
  expect(wasm.some((w) => w.startsWith('data_rs')), 'documents no longer need the data engine').toBe(false);

  // The Word file goes back in (no extension: recognised by content).
  await page.locator('#picker').setInputFiles([
    { name: 'from-word', mimeType: '', buffer: word.bytes },
    { name: 'page.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Hello</h1><p>A <b>bold</b> <a href="https://x.test">move</a>.</p><script>no()</script>') },
  ]);
  await expect(row(page, 'from-word').locator('.pair')).toContainText('Word');
  await row(page, 'from-word').locator('select.to').selectOption('md');
  await expect(row(page, 'page.html').locator('select.to')).toHaveValue('md');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(3);
  const md = (await download(page, row(page, 'from-word'))).bytes.toString();
  expect(md).toBe('# Release notes\n\n| Version | Date |\n| --- | --- |\n| 1.0 | today |\n\n- [x] Offline\n');
  const fromPage = (await download(page, row(page, 'page.html'))).bytes.toString();
  expect(fromPage).toBe('# Hello\n\nA **bold** [move](https://x.test).\n');
});

test('PDF: pages to pictures, split into pages, and combine with images', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await addFiles(page, 'two-pages.pdf');
  const pdfRow = row(page, 'two-pages.pdf');
  await expect(pdfRow.locator('select.to')).toHaveValue('png');
  await expect(pdfRow.locator('select.to option[value="pdf"]')).toHaveText('PDF pages');
  await convertAll(page);
  await expect(pdfRow).toHaveAttribute('data-status', 'done', { timeout: 20_000 });
  await expect(pdfRow).toContainText('2 pages, zipped');
  const pngs = await download(page, pdfRow);
  expect(pngs.name).toBe('two-pages-pages.zip');
  const files = unzipSync(new Uint8Array(pngs.bytes));
  expect(Object.keys(files)).toEqual(['page-1.png', 'page-2.png']);
  expect(Buffer.from(files['page-1.png']).readUInt32BE(16)).toBe(180); // 90 pt at 2 px/pt

  await pdfRow.locator('select.to').selectOption('pdf');
  await convertAll(page);
  await expect(pdfRow).toHaveAttribute('data-status', 'done');
  const split = unzipSync(new Uint8Array((await download(page, pdfRow)).bytes));
  expect(Object.keys(split)).toEqual(['page-1.pdf', 'page-2.pdf']);
  expect(Buffer.from(split['page-1.pdf'].subarray(0, 5)).toString()).toBe('%PDF-');

  // Images become PDF pages too, singly or combined with the PDF, in list order.
  await addFiles(page, 'sample.png', 'photo.heic');
  await expect(page.getByRole('button', { name: 'Combine 3 files into one PDF' })).toBeVisible();
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Combine 3 files into one PDF' }).click(),
  ]);
  expect(dl.suggestedFilename()).toBe('combined.pdf');
  const combined = readFileSync((await dl.path())!);
  expect(combined.subarray(0, 5).toString()).toBe('%PDF-');
  const pageCount = (combined.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  expect(pageCount).toBe(4);

  // Two selected: only those go in.
  await row(page, 'two-pages.pdf').getByRole('checkbox', { name: 'Select two-pages.pdf' }).check();
  await row(page, 'sample.png').getByRole('checkbox', { name: 'Select sample.png' }).check();
  const [two] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Combine 2 selected files into one PDF' }).click(),
  ]);
  const picked = readFileSync((await two.path())!).toString('latin1');
  expect((picked.match(/\/Type\s*\/Page[^s]/g) ?? []).length).toBe(3);
  // Partly selected (a dash, not a tick): clicking clears the selection.
  await bar(page).getByRole('checkbox', { name: '2 selected' }).click();
  await expect(bar(page)).toContainText('Select all 3 files');

  await row(page, 'sample.png').locator('select.to').selectOption('pdf');
  await convertAll(page);
  await expect(row(page, 'sample.png')).toHaveAttribute('data-status', 'done');
  const single = (await download(page, row(page, 'sample.png'))).bytes;
  expect(single.subarray(0, 8).toString()).toBe('%PDF-1.4');
});

test('video: copy into MKV, extract MP3, re-encode to WebM with progress', async ({ page }) => {
  test.setTimeout(120_000);
  const threads: string[] = [];
  page.on('request', (r) => { if (r.url().includes('ffmpeg-core.worker-')) threads.push(r.url()); });
  await page.goto('/');
  // The preview server sends COOP/COEP, so the multithreaded ffmpeg runs.
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  await addFiles(page, 'clip.mp4');
  const r = row(page, 'clip.mp4');
  const to = r.locator('select.to');
  await expect(to).toHaveValue('webm');

  await to.selectOption('mkv');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  const mkv = (await download(page, r)).bytes;
  expect([...mkv.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);

  await to.selectOption('mp3');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 30_000 });
  const mp3 = await download(page, r);
  expect(mp3.name).toBe('clip.mp3');
  expect(mp3.bytes.subarray(0, 3).toString('latin1')).toBe('ID3');

  await to.selectOption('webm');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  const webm = (await download(page, r)).bytes;
  expect(webm.includes(Buffer.from('webm'))).toBe(true);

  // H.264 re-encode (a size bound forces it): x264 is the encoder most prone
  // to deadlock in the threaded build.
  await to.selectOption('mp4');
  await r.getByRole('combobox', { name: 'Resolution' }).selectOption('360');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 30_000 });
  expect(threads.length, 'thread workers started').toBeGreaterThan(1);
});

test('without cross-origin isolation, video falls back to single-threaded ffmpeg', async ({ page }) => {
  test.setTimeout(90_000);
  // A server that doesn't send COOP/COEP.
  await page.route('**/*', async (route) => {
    const res = await route.fetch();
    const headers = { ...res.headers() };
    delete headers['cross-origin-embedder-policy'];
    delete headers['cross-origin-opener-policy'];
    await route.fulfill({ response: res, headers });
  });
  const cores: string[] = [];
  page.on('request', (r) => { if (r.url().includes('ffmpeg-core')) cores.push(r.url().split('/').pop()!); });
  await page.goto('/');
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(false);
  await addFiles(page, 'clip.mp4');
  await row(page, 'clip.mp4').locator('select.to').selectOption('webm');
  await convertAll(page);
  await expect(row(page, 'clip.mp4')).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  expect(cores.some((c) => c.includes('.worker-')), 'no thread workers').toBe(false);
  expect(cores.some((c) => c.endsWith('.wasm'))).toBe(true);
});

test('audio and animated GIF go through ffmpeg', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await addFiles(page, 'tone.wav', 'anim.gif');
  await expect(row(page, 'anim.gif').locator('.from')).toHaveText('GIF*');

  await row(page, 'tone.wav').locator('select.to').selectOption('opus');
  await row(page, 'anim.gif').locator('select.to').selectOption('mp4');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(2, { timeout: 60_000 });

  const opus = (await download(page, row(page, 'tone.wav'))).bytes;
  expect(opus.subarray(0, 4).toString('latin1')).toBe('OggS');
  expect(opus.includes(Buffer.from('OpusHead'))).toBe(true);
  const mp4 = (await download(page, row(page, 'anim.gif'))).bytes;
  expect(mp4.subarray(4, 8).toString('latin1')).toBe('ftyp');
});

test('changing a setting offers to convert again', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'sample.png');
  const g = row(page, 'sample.png');
  await g.locator('select.to').selectOption('jpeg');
  await convertAll(page);
  await expect(row(page, 'sample.png')).toHaveAttribute('data-status', 'done');
  await expect(page.getByRole('button', { name: 'All converted' })).toBeDisabled();

  await g.getByRole('slider', { name: 'Quality' }).fill('30');
  await expect(row(page, 'sample.png').locator('.state')).toHaveText('Settings changed');
  await expect(page.getByRole('button', { name: 'Convert 1 file' })).toBeEnabled();
});

test('explains files it cannot read', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'notes.txt');
  const r = row(page, 'notes.txt');
  await expect(r).toHaveAttribute('data-status', 'unsupported');
  await expect(r.locator('.state')).toHaveText('This file type isn’t supported.');
  await expect(page.locator('#groups')).toBeHidden();
});

test('theme switch: follows the system, and remembers a choice', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  const bg = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  expect(await bg()).toBe('rgb(19, 23, 29)');

  await page.getByRole('button', { name: 'Light theme' }).click();
  expect(await bg()).toBe('rgb(245, 248, 250)');
  await expect(page.getByRole('button', { name: 'Light theme' })).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  expect(await bg()).toBe('rgb(245, 248, 250)');
  await page.getByRole('button', { name: 'Match system theme' }).click();
  expect(await bg()).toBe('rgb(19, 23, 29)');
});

test('works offline once a converter has been used', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });

  await addFiles(page, 'sample.png', 'people.json');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(2);
  await expect(page.locator('[data-engine="image-rs"]')).toContainText('saved for offline use');
  await expect(page.locator('[data-engine="data-rs"]')).toContainText('saved for offline use');
  await expect(page.locator('[data-engine="ffmpeg"]')).toContainText('downloads the first time');

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#app-status')).toHaveText('Works offline');

  await addFiles(page, 'sample.png', 'stock.csv');
  await row(page, 'sample.png').locator('select.to').selectOption('bmp');
  await convertAll(page);
  await expect(page.locator('.file[data-status="done"]')).toHaveCount(2);
  const { bytes } = await download(page, row(page, 'sample.png'));
  expect(bytes.subarray(0, 2).toString('latin1')).toBe('BM');
});

test('a long video conversion shows progress and can be cancelled', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await addFiles(page, 'long.mp4');
  const r = row(page, 'long.mp4');
  await r.locator('select.to').selectOption('webm');
  await convertAll(page);

  await expect(r.locator('.state')).toHaveText(/Converting \d+%/, { timeout: 60_000 });
  await expect(r.locator('.bar')).toBeVisible();
  await r.getByRole('button', { name: 'Cancel' }).click();
  await expect(r).toHaveAttribute('data-status', 'ready');
  await expect(r.locator('.state')).toHaveText('Cancelled');

  // ffmpeg restarts cleanly after being stopped.
  await r.locator('select.to').selectOption('mkv');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
});

test('video to GIF defaults to 480p, and the Resolution menu changes it', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await addFiles(page, 'hd.mp4');
  const r = row(page, 'hd.mp4');
  const resolution = r.getByRole('combobox', { name: 'Resolution' });
  await expect(resolution).toHaveValue('0');
  await r.locator('select.to').selectOption('gif');
  await expect(resolution).toHaveValue('480');

  const gifSize = (b: Buffer) => [b.readUInt16LE(6), b.readUInt16LE(8)];
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  expect(gifSize((await download(page, r)).bytes)).toEqual([853, 480]);

  await resolution.selectOption('0');
  await expect(r).toHaveAttribute('data-status', 'ready');
  await convertAll(page);
  await expect(r).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  expect(gifSize((await download(page, r)).bytes)).toEqual([1280, 720]);
});

test('"Save all" makes every converter work offline, and asks to keep storage', async ({ page, context }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    (window as unknown as { persistCalls: number }).persistCalls = 0;
    const storage = navigator.storage;
    storage.persist = async () => {
      (window as unknown as { persistCalls: number }).persistCalls++;
      return true;
    };
    storage.persisted = async () => false;
  });
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });

  const saveAll = page.getByRole('button', { name: /^Save all converters for offline use/ });
  await saveAll.click();
  await expect(page.locator('[data-engine]')).toHaveCount(8);
  await expect(page.locator('[data-engine]').filter({ hasText: 'saved for offline use' })).toHaveCount(8, { timeout: 120_000 });
  await expect(saveAll).toBeHidden();
  expect(await page.evaluate(() => (window as unknown as { persistCalls: number }).persistCalls)).toBeGreaterThan(0);

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#app-status')).toHaveText('Works offline');

  const jobs: [string, string][] = [
    ['sample.png', 'avif'], // AVIF encoder
    ['text.svg', 'png'], // SVG text build and its fonts
    ['photo.heic', 'webp'], // HEIC decoder, plus the WebP codec it loads on demand
    ['two-pages.pdf', 'png'], // PDF engine
    ['people.json', 'yaml'], // data
    ['notes.md', 'docx'], // documents
    ['tone.wav', 'mp3'], // ffmpeg
  ];
  await addFiles(page, ...jobs.map(([f]) => f));
  for (const [f, to] of jobs) await row(page, f).locator('select.to').selectOption(to);
  await convertAll(page);
  await expect(page.locator('.file[data-status="converting"], .file[data-status="queued"]')).toHaveCount(0, { timeout: 60_000 });
  const failed: string[] = [];
  for (const [f, to] of jobs) {
    if ((await row(page, f).getAttribute('data-status')) !== 'done') {
      failed.push(`${f} -> ${to}: ${await row(page, f).locator('.state').textContent()}`);
    }
  }
  expect(failed).toEqual([]);
});

test('settings sit with the files they change; selected files change together', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'clip.mp4', 'long.mp4', 'notes.md', 'two-pages.pdf');
  const a = row(page, 'clip.mp4');
  const b = row(page, 'long.mp4');

  // Each option is labelled for what it changes, and only shown when the target uses it.
  await a.locator('select.to').selectOption('m4a');
  await expect(a.getByRole('slider', { name: 'Audio quality' })).toBeVisible();
  await expect(a.getByRole('combobox', { name: 'Resolution' })).toHaveCount(0);
  await a.locator('select.to').selectOption('webm');
  await expect(a.getByRole('slider', { name: 'Video quality' })).toBeVisible();
  await expect(a.getByRole('combobox', { name: 'Resolution' })).toBeVisible();
  await a.locator('select.to').selectOption('mkv');
  await expect(a.getByRole('slider')).toHaveCount(0); // a copy has no quality to pick

  // Nothing selected: the bar only offers to select. Select the two videos.
  const g = bar(page);
  await expect(g.getByRole('checkbox', { name: 'Select all 4 files' })).not.toBeChecked();
  await expect(g.getByRole('combobox')).toHaveCount(0);
  await b.locator('select.to').selectOption('mp3');
  await a.getByRole('checkbox', { name: 'Select clip.mp4' }).check();
  await b.getByRole('checkbox', { name: 'Select long.mp4' }).check();
  await expect(g).toContainText('2 selected');

  // A format and options for just those two; the rows follow and stay editable.
  await g.getByRole('combobox', { name: 'Convert selected files to' }).selectOption('gif');
  await expect(a.locator('select.to')).toHaveValue('gif');
  await expect(b.locator('select.to')).toHaveValue('gif');
  await expect(b.locator('select.to')).toBeEnabled();
  await expect(row(page, 'notes.md').locator('select.to')).toHaveValue('html');
  await expect(g.getByRole('combobox', { name: 'Resolution' })).toHaveValue('480');
  await g.getByRole('combobox', { name: 'Resolution' }).selectOption('360');
  await expect(a.getByRole('combobox', { name: 'Resolution' })).toHaveValue('360');
  await expect(b.getByRole('combobox', { name: 'Resolution' })).toHaveValue('360');

  // A PDF and a Markdown file share no format: the bar says so.
  await a.getByRole('checkbox', { name: 'Select clip.mp4' }).uncheck();
  await b.getByRole('checkbox', { name: 'Select long.mp4' }).uncheck();
  await row(page, 'notes.md').getByRole('checkbox', { name: 'Select notes.md' }).check();
  await row(page, 'two-pages.pdf').getByRole('checkbox', { name: 'Select two-pages.pdf' }).check();
  await expect(g).toContainText('These files have no format in common.');
});

test('convert one file from its row, or just the selected ones', async ({ page }) => {
  await page.goto('/');
  await addFiles(page, 'sample.png', 'people.json', 'notes.md');
  const png = row(page, 'sample.png');
  const json = row(page, 'people.json');
  const md = row(page, 'notes.md');

  // A row's own button converts only that file.
  await json.getByRole('button', { name: 'Convert people.json' }).click();
  await expect(json).toHaveAttribute('data-status', 'done');
  await expect(png).toHaveAttribute('data-status', 'ready');
  await expect(json.getByRole('button', { name: 'Convert people.json' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Convert 2 files' })).toBeEnabled();

  // With a selection, the main button converts just those.
  await png.getByRole('checkbox', { name: 'Select sample.png' }).check();
  await page.getByRole('button', { name: 'Convert 1 selected file' }).click();
  await expect(png).toHaveAttribute('data-status', 'done');
  await expect(md).toHaveAttribute('data-status', 'ready');
  await expect(page.getByRole('button', { name: 'Selected files converted' })).toBeDisabled();

  // A changed setting brings the row's button back.
  await png.locator('select.to').selectOption('jpeg');
  await expect(png.getByRole('button', { name: 'Convert sample.png' })).toBeVisible();
});
