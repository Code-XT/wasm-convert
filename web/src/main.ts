import './style.css';
import { registerSW } from 'virtual:pwa-register';

import { detectFile, type Detection } from './detect';
import { ensureCached, getEngine, isCached } from './engines/host';
import { ENGINES } from './engines/manifest';
import type { ConvertOpts, EngineSpec } from './engines/types';
import { CATEGORIES, FORMATS, formatBytes, outputName, type Category, type Fmt } from './formats';
import { allReadable, engineFor, targetsFor, usesQuality, type Source } from './registry';
import { setupTheme } from './theme';
import { zipFiles } from './zip';

type Status = 'ready' | 'queued' | 'loading' | 'converting' | 'done' | 'error' | 'unsupported';

interface Item {
  id: number;
  file: File;
  det: Detection;
  /** Chosen per file; follows the group's choice until changed on the row. */
  target: Fmt | null;
  pinned: boolean;
  status: Status;
  message: string;
  progress: number | null;
  abort?: AbortController;
  output?: { blob: Blob; url: string; name: string; key: string; parts: number };
  previewUrl?: string;
  el: HTMLLIElement;
  /** This file's own options, used unless its group shares one set. */
  set: Settings;
  /** What the row's option controls were built for; rebuilt only when it changes. */
  optsKey?: string;
}

/** Options a conversion can take. Only those the target uses are shown. */
interface Settings {
  quality: number;
  maxWidth: number;
  maxHeight: number;
  /** Set once the user picks a resolution; until then GIF targets get 480p. */
  resolutionChosen: boolean;
  pretty: boolean;
  /** SVG text: draw it with the bundled fonts (a separate download), or leave it out. */
  svgText: boolean;
}

/** "Convert all … the same way": off until the user ticks it. */
interface GroupSettings {
  same: boolean;
  target: Fmt;
  set: Settings;
}

const DEFAULT_QUALITY: Record<Category, number> = { image: 85, data: 0, document: 85, audio: 75, video: 75 };
const freshSettings = (cat: Category): Settings => ({
  quality: DEFAULT_QUALITY[cat], maxWidth: 0, maxHeight: 0, resolutionChosen: false, pretty: true, svgText: true,
});

/** Default targets in order of preference, per kind of file. */
const PREFERRED: Record<Category, Fmt[]> = {
  image: ['webp', 'png', 'jpeg'],
  data: ['json', 'yaml', 'csv'],
  // PDFs: pictures of the pages.
  document: ['html', 'md', 'docx', 'png'],
  audio: ['mp3', 'm4a', 'wav'],
  video: ['mp4', 'webm', 'gif'],
};

const SETTINGS = Object.fromEntries(
  CATEGORIES.map((c) => [c.id, { same: false, target: PREFERRED[c.id][0], set: freshSettings(c.id) }]),
) as Record<Category, GroupSettings>;

const IMAGE_PREVIEW: Fmt[] = ['png', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'];
const VIDEO_PREVIEW: Fmt[] = ['mp4', 'webm', 'mov'];
const RESOLUTIONS = [0, 2160, 1440, 1080, 720, 480, 360];
/** GIFs are large (256 colours, weak compression): smaller unless asked. */
const GIF_DEFAULT_HEIGHT = 480;

/** The height bound a video job runs with: the user's pick, else the default. */
function videoHeight(s: Settings, target: Fmt | null): number {
  if (!s.resolutionChosen && target === 'gif') return GIF_DEFAULT_HEIGHT;
  return s.maxHeight;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const drop = $('drop');
const picker = $<HTMLInputElement>('picker');
const groupsSection = $('groups');
const groupRows = $('group-rows');
const convertBtn = $<HTMLButtonElement>('convert');
const filesSection = $('files-section');
const list = $<HTMLUListElement>('files');
const zipBtn = $<HTMLButtonElement>('zip');
const combineBtn = $<HTMLButtonElement>('combine');
const appStatus = $('app-status');
const enginesList = $<HTMLUListElement>('engines');
const saveAllBtn = $<HTMLButtonElement>('save-all');
const offlineSummary = $<HTMLElement>('offline-summary');
const rowTpl = $<HTMLTemplateElement>('row');

const items: Item[] = [];
let nextId = 1;
let appOfflineReady = false;

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

/** For listing targets: these don't depend on the file's options. */
const baseSource = (i: Item): Source => ({ format: i.det.format!, animated: i.det.animated, text: !!i.det.text });
/** For routing to an engine: SVG text left out needs no fonts. */
const source = (i: Item): Source => ({ ...baseSource(i), text: !!i.det.text && settingsOf(i).svgText });
const categoryOf = (i: Item): Category => FORMATS[i.det.format!].category;
const isBusy = (i: Item) => i.status === 'queued' || i.status === 'loading' || i.status === 'converting';

/* ---------- Setup ---------- */

setupTheme();

$('formats').replaceChildren(
  ...CATEGORIES.flatMap((c) => {
    const fmts = allReadable().filter((f) => FORMATS[f].category === c.id);
    if (!fmts.length) return [];
    const label = c.many.charAt(0).toUpperCase() + c.many.slice(1);
    return [el('dt', { textContent: label }), el('dd', {}, ...fmts.map((f) => el('span', { textContent: FORMATS[f].label })))];
  }),
);
picker.accept = allReadable()
  .flatMap((f) => [FORMATS[f].mime, `.${FORMATS[f].ext}`, ...FORMATS[f].aliases.map((a) => `.${a}`)])
  .join(',');

/* ---------- Adding files ---------- */

$('choose').addEventListener('click', () => picker.click());
drop.addEventListener('click', (e) => {
  if (e.target === drop || (e.target as HTMLElement).classList.contains('table-title')) picker.click();
});
picker.addEventListener('change', () => {
  if (picker.files) void addFiles([...picker.files]);
  picker.value = '';
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  drop.classList.add('is-over');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) drop.classList.remove('is-over');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  drop.classList.remove('is-over');
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length) void addFiles(files);
});
window.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.length) void addFiles(files);
});

async function addFiles(files: File[]) {
  for (const file of files) {
    const det = await detectFile(file);
    const item: Item = {
      id: nextId++,
      file,
      det,
      target: null,
      pinned: false,
      status: det.format ? 'ready' : 'unsupported',
      message: det.format ? '' : unsupportedMessage(det),
      progress: null,
      el: rowTpl.content.firstElementChild!.cloneNode(true) as HTMLLIElement,
      set: freshSettings(det.format ? FORMATS[det.format].category : 'image'),
    };
    if (det.format && (IMAGE_PREVIEW.includes(det.format) || VIDEO_PREVIEW.includes(det.format))) {
      item.previewUrl = URL.createObjectURL(file);
    }
    item.target = pickTarget(item);
    items.push(item);
    bindRow(item);
    list.append(item.el);
    render(item);

    // Start downloading the engine now, while the user picks a format.
    preloadFor(item);
  }
  layout();
}

/** Downloads the engine the file's current target needs, if it isn't loaded. */
function preloadFor(item: Item) {
  if (!item.det.format || !item.target) return;
  const spec = engineFor(source(item), item.target);
  // Opt-in extras (fonts for SVG text) download when converting, not on drop.
  if (spec && spec.preload !== false) void preload(spec);
}

function unsupportedMessage(_det: Detection): string {
  return 'This file type isn’t supported.';
}

/** A target's name in menus; PDF to PDF means splitting it. */
function targetLabel(to: Fmt, from?: Fmt | null): string {
  return to === 'pdf' && from === 'pdf' ? 'PDF pages' : FORMATS[to].label;
}

function pickTarget(item: Item): Fmt | null {
  const from = item.det.format;
  if (!from) return null;
  const options = targetsFor(baseSource(item));
  const cat = categoryOf(item);
  if (sharing(cat) && options.includes(SETTINGS[cat].target)) return SETTINGS[cat].target;
  const preferred = PREFERRED[categoryOf(item)].find((f) => f !== from && options.includes(f));
  return preferred ?? options.find((f) => f !== from) ?? options[0] ?? null;
}

/* ---------- Rows ---------- */

function bindRow(item: Item) {
  const row = item.el;
  const sel = row.querySelector<HTMLSelectElement>('.to')!;
  if (item.det.format) {
    for (const f of targetsFor(baseSource(item))) sel.add(new Option(targetLabel(f, item.det.format), f));
  }
  sel.addEventListener('change', () => {
    item.target = sel.value as Fmt;
    item.pinned = true;
    preloadFor(item);
    render(item);
    renderGroups();
  });
  row.querySelector('.remove')!.addEventListener('click', () => removeItem(item));

  const thumb = row.querySelector<HTMLDivElement>('.thumb')!;
  if (item.previewUrl && VIDEO_PREVIEW.includes(item.det.format!)) {
    const video = el('video', { muted: true, preload: 'metadata', playsInline: true });
    video.src = `${item.previewUrl}#t=0.5`;
    video.onloadeddata = () => thumb.classList.add('has-preview');
    video.onerror = () => video.remove();
    thumb.querySelector('img')!.replaceWith(video);
  } else {
    // Also used for the result preview, so set up even without an input preview.
    const img = thumb.querySelector('img')!;
    img.onload = () => thumb.classList.add('has-preview');
    img.onerror = () => {
      img.removeAttribute('src');
      thumb.classList.remove('has-preview');
    };
    if (item.previewUrl) img.src = item.previewUrl;
  }
}

/** The thumbnail shows the result once an image is converted, the original otherwise. */
function renderThumb(item: Item) {
  const thumb = item.el.querySelector<HTMLDivElement>('.thumb')!;
  const img = thumb.querySelector('img');
  const out = item.output;
  const result = item.status === 'done' && out && out.parts === 1 && !!item.target && IMAGE_PREVIEW.includes(item.target);
  thumb.classList.toggle('is-result', !!result);
  const fmt = result ? item.target : item.det.format;
  thumb.querySelector('.thumb-fmt')!.textContent = fmt ? FORMATS[fmt].ext.toUpperCase() : '?';
  if (!img) return; // a video preview stays as it is
  const want = result ? out!.url : item.previewUrl;
  img.alt = result ? `Preview of ${out!.name}` : '';
  if (!want) {
    img.removeAttribute('src');
    thumb.classList.remove('has-preview');
  } else if (img.getAttribute('src') !== want) {
    img.src = want;
  }
}

function render(item: Item) {
  const row = item.el;
  row.dataset.status = item.status;
  const media = !!item.det.format && !['data', 'document'].includes(categoryOf(item));
  row.toggleAttribute('data-grew', media && !!item.output && item.output.blob.size > item.file.size);
  row.querySelector('.name')!.textContent = item.file.name;
  row.querySelector('.to')!.setAttribute('aria-label', `Convert ${item.file.name} to`);
  row.querySelector('.remove')!.setAttribute('aria-label', `Remove ${item.file.name}`);
  row.querySelector('.bytes')!.textContent = formatBytes(item.file.size);

  const fmtLabel = item.det.format ? FORMATS[item.det.format].label : '?';
  row.querySelector('.from')!.textContent = item.det.animated ? `${fmtLabel}*` : fmtLabel;
  if (item.det.animated) row.querySelector('.from')!.setAttribute('title', 'Animated GIF');

  const sel = row.querySelector<HTMLSelectElement>('.to')!;
  if (item.target) sel.value = item.target;
  const shared = !!item.det.format && sharing(categoryOf(item));
  sel.disabled = isBusy(item) || shared;
  row.classList.toggle('is-shared', shared);
  sel.title = shared ? 'Set for the whole group above' : '';
  row.querySelector<HTMLButtonElement>('.remove')!.disabled = isBusy(item);
  renderOpts(item);

  row.querySelector('.state')!.textContent = stateText(item);
  const bar = row.querySelector<HTMLDivElement>('.bar')!;
  bar.hidden = !(item.status === 'converting' && item.progress !== null);
  bar.querySelector('span')!.style.width = `${Math.round((item.progress ?? 0) * 100)}%`;
  bar.setAttribute('aria-valuenow', String(Math.round((item.progress ?? 0) * 100)));
  renderThumb(item);

  const out = row.querySelector('.out')!;
  if (item.status === 'done' && item.output) {
    out.replaceChildren(el('a', {
      href: item.output.url,
      download: item.output.name,
      title: item.output.name,
      textContent: `Download ${formatBytes(item.output.blob.size)}`,
      ariaLabel: `Download ${item.output.name}, ${formatBytes(item.output.blob.size)}`,
    }));
  } else if (isBusy(item) && item.abort) {
    const cancel = el('button', { type: 'button', textContent: 'Cancel' });
    cancel.addEventListener('click', () => item.abort?.abort());
    out.replaceChildren(cancel);
  } else {
    out.replaceChildren();
  }
}

/** Progress updates touch only the bar and the label. */
function renderProgress(item: Item) {
  const row = item.el;
  row.querySelector('.state')!.textContent = stateText(item);
  const bar = row.querySelector<HTMLDivElement>('.bar')!;
  bar.hidden = item.progress === null;
  bar.querySelector('span')!.style.width = `${Math.round((item.progress ?? 0) * 100)}%`;
  bar.setAttribute('aria-valuenow', String(Math.round((item.progress ?? 0) * 100)));
  renderThumb(item);
}

function stateText(item: Item): string {
  switch (item.status) {
    case 'ready': return item.message || (item.output ? 'Settings changed' : '');
    case 'queued': return 'Waiting';
    case 'loading': return 'Getting converter';
    case 'converting': return item.progress !== null ? `Converting ${Math.floor(item.progress * 100)}%` : 'Converting';
    case 'done': {
      // Sizes only mean something for media; Markdown -> HTML "1700% larger" is noise.
      const cat = categoryOf(item);
      if (item.output!.parts > 1) return `${item.output!.parts} pages, zipped`;
      return cat === 'data' || cat === 'document' ? 'Done' : sizeChange(item.file.size, item.output!.blob.size);
    }
    case 'error':
    case 'unsupported': return item.message;
  }
}

function sizeChange(before: number, after: number): string {
  const pct = Math.round(((after - before) / before) * 100);
  if (pct === 0) return 'Same size';
  return pct < 0 ? `${-pct}% smaller` : `${pct}% larger`;
}

function removeItem(item: Item) {
  if (item.output) URL.revokeObjectURL(item.output.url);
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  item.el.remove();
  items.splice(items.indexOf(item), 1);
  layout();
}

$('clear').addEventListener('click', () => {
  for (const item of [...items]) if (!isBusy(item)) removeItem(item);
});

/* ---------- Settings: one row per kind of file ---------- */

function convertible(): Item[] {
  return items.filter((i) => i.det.format);
}

function itemsIn(cat: Category): Item[] {
  return convertible().filter((i) => categoryOf(i) === cat);
}

/**
 * Files of one kind that can share a target: at least two, with a target in
 * common. Only these get the "same way" option.
 */
function groupable(cat: Category): { members: Item[]; options: Fmt[] } | null {
  const members = itemsIn(cat);
  if (members.length < 2) return null;
  const options = members.map((i) => targetsFor(baseSource(i))).reduce((a, b) => a.filter((f) => b.includes(f)));
  return options.length ? { members, options } : null;
}

/** Whether a kind of file is converted the same way, by the group's choices. */
function sharing(cat: Category): boolean {
  return SETTINGS[cat].same && !!groupable(cat);
}

function settingsOf(item: Item): Settings {
  const cat = categoryOf(item);
  return sharing(cat) ? SETTINGS[cat].set : item.set;
}

/** Rebuilds the group bar. Called when files or targets change, not on every keystroke. */
function renderGroups() {
  const rows: HTMLElement[] = [];
  for (const c of CATEGORIES) {
    const g = groupable(c.id);
    if (g) rows.push(groupRow(c.id, g, c.many));
  }
  groupRows.replaceChildren(...rows);
  groupsSection.hidden = rows.length === 0;
  updateControls();
}

function groupRow(cat: Category, g: { members: Item[]; options: Fmt[] }, noun: string): HTMLElement {
  const s = SETTINGS[cat];
  const row = el('div', { className: 'group' });
  row.dataset.category = cat;
  const n = g.members.length;

  const box = el('input', { type: 'checkbox', checked: s.same });
  box.addEventListener('change', () => {
    s.same = box.checked;
    if (s.same) {
      // Start from the first file's choices, so ticking the box changes as little as possible.
      const first = g.members[0];
      s.target = first.target && g.options.includes(first.target) ? first.target : defaultTarget(cat, g);
      s.set = { ...first.set };
    }
    applyGroup(cat);
    renderGroups();
  });
  row.append(el('label', { className: 'same' }, box, n === 2 ? `Convert both ${noun} the same way` : `Convert all ${n} ${noun} the same way`));
  if (!s.same) return row;

  if (!g.options.includes(s.target)) s.target = defaultTarget(cat, g);
  const select = el('select');
  select.setAttribute('aria-label', `Convert ${noun} to`);
  const allPdf = g.members.every((m) => m.det.format === 'pdf');
  for (const f of g.options) select.add(new Option(targetLabel(f, allPdf ? 'pdf' : null), f));
  select.value = s.target;
  select.addEventListener('change', () => {
    s.target = select.value as Fmt;
    applyGroup(cat);
    renderGroups();
  });
  const body = el('div', { className: 'group-body' },
    el('div', { className: 'group-pair' }, el('span', { className: 'arrow', ariaHidden: 'true' }), select),
    ...optionFields(s.set, g.members, s.target, () => updateControls()),
  );
  row.append(body);
  return row;
}

/** A default some file actually changes into: for JSON and CSV, YAML rather than JSON. */
function defaultTarget(cat: Category, g: { members: Item[]; options: Fmt[] }): Fmt {
  const useful = (f: Fmt) => g.options.includes(f) && g.members.some((m) => m.det.format !== f);
  return PREFERRED[cat].find(useful) ?? g.options.find(useful) ?? g.options[0];
}

/** Points every idle file of a kind at the group's target, or back to its own choice. */
function applyGroup(cat: Category) {
  for (const item of itemsIn(cat)) {
    if (isBusy(item)) continue;
    if (sharing(cat)) item.target = SETTINGS[cat].target;
    preloadFor(item);
    render(item);
  }
}

/** The option controls a target uses, labelled for what they change. */
function optionFields(set: Settings, files: Item[], target: Fmt, changed: () => void): HTMLElement[] {
  const cat = categoryOf(files[0]);
  const kind = FORMATS[target].category;
  const fields: HTMLElement[] = [];
  if (files.some((i) => usesQuality(baseSource(i), target))) {
    const label = kind === 'audio' ? 'Audio quality' : cat === 'video' && kind === 'video' ? 'Video quality' : 'Quality';
    const lossless = () => target === 'webp' && set.quality === 100 && files.some((i) => i.det.format !== 'gif');
    fields.push(qualityField(set, label, lossless, changed));
  }
  if (cat === 'image' && kind === 'image') fields.push(fitField(set, changed));
  if (cat === 'video' && kind !== 'audio') fields.push(resolutionField(set, target, changed));
  if (target === 'json' || target === 'xml') fields.push(prettyField(set, target, changed));
  if (files.some((i) => i.det.text)) fields.push(svgTextField(set, changed));
  return fields;
}

/** A row's own option controls, hidden while its group shares one set. */
function renderOpts(item: Item) {
  const box = item.el.querySelector<HTMLFieldSetElement>('.opts')!;
  const shared = !!item.det.format && sharing(categoryOf(item));
  const key = `${item.target}|${shared}`;
  box.disabled = isBusy(item);
  if (item.optsKey === key) return;
  item.optsKey = key;
  box.replaceChildren(...(item.target && !shared ? optionFields(item.set, [item], item.target, () => updateControls()) : []));
}

function qualityField(set: Settings, label: string, lossless: () => boolean, changed: () => void): HTMLElement {
  const out = el('output', { textContent: String(set.quality) });
  const hint = el('span', { className: 'hint', textContent: lossless() ? '(lossless)' : '' });
  const input = el('input', { type: 'range', min: '1', max: '100', value: String(set.quality) });
  input.setAttribute('aria-label', label);
  input.addEventListener('input', () => {
    set.quality = Number(input.value);
    out.textContent = input.value;
    hint.textContent = lossless() ? '(lossless)' : '';
    changed();
  });
  return el('label', { className: 'field quality' }, el('span', {}, `${label} `, out, ' ', hint), input);
}

function fitField(set: Settings, changed: () => void): HTMLElement {
  const num = (placeholder: string, label: string, key: 'maxWidth' | 'maxHeight') => {
    const input = el('input', { type: 'number', min: '1', placeholder, inputMode: 'numeric' });
    input.setAttribute('aria-label', label);
    if (set[key]) input.value = String(set[key]);
    input.addEventListener('input', () => {
      const v = Math.floor(Number(input.value));
      set[key] = Number.isFinite(v) && v > 0 ? v : 0;
      changed();
    });
    return input;
  };
  return el('fieldset', { className: 'field fit' },
    el('legend', { textContent: 'Fit inside (px)' }),
    num('width', 'Maximum width', 'maxWidth'),
    el('span', { ariaHidden: 'true', textContent: '×' }),
    num('height', 'Maximum height', 'maxHeight'),
  );
}

function resolutionField(set: Settings, target: Fmt, changed: () => void): HTMLElement {
  const select = el('select');
  for (const r of RESOLUTIONS) select.add(new Option(r ? `${r}p` : 'Original', String(r)));
  // Until the user picks one, show the default the job will actually use.
  select.value = String(videoHeight(set, target));
  select.addEventListener('change', () => {
    set.maxHeight = Number(select.value);
    set.resolutionChosen = true;
    changed();
  });
  return el('label', { className: 'field resolution' }, el('span', { textContent: 'Resolution' }), select);
}

function prettyField(set: Settings, target: Fmt, changed: () => void): HTMLElement {
  const select = el('select');
  select.add(new Option('Readable', 'pretty'));
  select.add(new Option('Compact', 'compact'));
  select.value = set.pretty ? 'pretty' : 'compact';
  select.addEventListener('change', () => {
    set.pretty = select.value === 'pretty';
    changed();
  });
  return el('label', { className: 'field pretty' }, el('span', { textContent: `${FORMATS[target].label} layout` }), select);
}

function svgTextField(set: Settings, changed: () => void): HTMLElement {
  const spec = ENGINES.find((e) => e.conversions.some((g) => g.needs === 'text'));
  const select = el('select');
  select.add(new Option(`Draw it (fonts: ${formatBytes(spec?.approxBytes ?? 0)} download)`, 'draw'));
  select.add(new Option('Leave it out', 'skip'));
  select.value = set.svgText ? 'draw' : 'skip';
  select.addEventListener('change', () => {
    set.svgText = select.value === 'draw';
    changed();
  });
  return el('label', { className: 'field svg-text' }, el('span', { textContent: 'Text in SVGs' }), select);
}

function opts(item: Item): ConvertOpts {
  const cat = categoryOf(item);
  const s = settingsOf(item);
  const o: ConvertOpts = {};
  if (item.target && usesQuality(source(item), item.target)) o.quality = s.quality;
  if (cat === 'image' || cat === 'video') {
    const h = cat === 'video' ? videoHeight(s, item.target) : s.maxHeight;
    if (s.maxWidth) o.maxWidth = s.maxWidth;
    if (h) o.maxHeight = h;
  }
  if (cat === 'data') o.pretty = s.pretty;
  if (item.det.text) o.svgText = s.svgText;
  return o;
}

/** A conversion is redone only when its result would differ. */
const jobKey = (item: Item) => `${item.target}|${JSON.stringify(opts(item))}`;

function todo(): Item[] {
  return items.filter(
    (i) => i.det.format && i.target && !isBusy(i) && (!i.output || i.output.key !== jobKey(i)),
  );
}

function updateControls() {
  for (const item of items) {
    if (item.status === 'done' && item.output && item.output.key !== jobKey(item)) {
      item.status = 'ready';
      render(item);
    }
  }
  const n = todo().length;
  const busy = items.some(isBusy);
  convertBtn.disabled = n === 0;
  convertBtn.textContent =
    n === 0 ? (busy ? 'Converting…' : 'All converted') : n === 1 ? 'Convert 1 file' : `Convert ${n} files`;
  // Offered once there is more than one result to bundle.
  zipBtn.hidden = items.filter((i) => i.status === 'done').length < 2;
  if (!combining) {
    const n = combinable().length;
    combineBtn.hidden = n < 2;
    combineBtn.textContent = `Combine ${n} files into one PDF`;
  }
}

function layout() {
  filesSection.hidden = items.length === 0;
  drop.classList.toggle('is-compact', items.length > 0);
  $('drop-title').textContent = items.length ? 'Drop more files here' : 'Drop files here to convert them';
  renderGroups();
}

/* ---------- Converting ---------- */

convertBtn.addEventListener('click', () => {
  const jobs = todo();
  for (const item of jobs) {
    item.status = 'queued';
    item.message = '';
    item.progress = null;
    render(item);
  }
  updateControls();
  void Promise.all(jobs.map(convertItem)).then(() => announceBatch(jobs));
});

async function convertItem(item: Item) {
  const from = item.det.format!;
  const to = item.target!;
  const spec = engineFor(source(item), to);
  const key = jobKey(item);
  const o = opts(item);
  if (spec?.cancellable) item.abort = new AbortController();
  try {
    if (!spec) throw new Error(`No converter can turn ${FORMATS[from].label} into ${FORMATS[to].label}.`);
    item.status = 'loading';
    render(item);
    const engine = await getEngine(spec);
    item.status = 'converting';
    if (spec.progress) item.progress = 0;
    render(item);
    const result = await engine.convert({
      file: item.file,
      from,
      to,
      opts: o,
      signal: item.abort?.signal,
      onProgress: (p) => {
        item.progress = p;
        renderProgress(item);
      },
    });
    if (item.output) URL.revokeObjectURL(item.output.url);
    // Several files (the pages of a PDF) come as one zip.
    const zipped = !(result instanceof Uint8Array);
    const bytes = zipped ? result.data : result;
    const blob = new Blob([bytes as BlobPart], { type: zipped ? 'application/zip' : FORMATS[to].mime });
    const name = zipped ? outputName(item.file.name, to).replace(/\.[^.]+$/, '-pages.zip') : outputName(item.file.name, to);
    item.output = { blob, url: URL.createObjectURL(blob), name, key, parts: zipped ? result.parts : 1 };
    item.status = 'done';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      item.status = 'ready';
      item.message = 'Cancelled';
    } else {
      item.status = 'error';
      item.message = friendlyError(err);
    }
  }
  item.abort = undefined;
  item.progress = null;
  if (items.includes(item)) render(item);
  updateControls();
  void refreshEngines();
}

/** One message for screen readers when a batch ends, rather than one per file. */
function announceBatch(jobs: Item[]) {
  const done = jobs.filter((i) => i.status === 'done').length;
  const failed = jobs.filter((i) => i.status === 'error').length;
  const parts = [];
  if (done) parts.push(done === 1 ? '1 file converted' : `${done} files converted`);
  if (failed) parts.push(failed === 1 ? '1 file could not be converted' : `${failed} files could not be converted`);
  if (!done && !failed) parts.push('Conversion cancelled');
  $('announce').textContent = `${parts.join(', ')}.`;
}

function friendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/fetch|download|network|import/i.test(msg) && !navigator.onLine) {
    return 'Couldn’t download the converter. Connect to the internet once, then try again.';
  }
  if (/megapixels|too large|memory|alloc/i.test(msg)) return msg.includes('limit') ? capitalise(msg) : 'This file is too large to convert in the browser.';
  return capitalise(msg);
}

const capitalise = (msg: string) => msg.charAt(0).toUpperCase() + msg.slice(1).replace(/\.?$/, '.');

/* ---------- Combining into one PDF ---------- */

const combiner = ENGINES.find((e) => e.combines);
let combining = false;

/** Files that can go into one PDF, in list order. */
function combinable(): Item[] {
  const ok = combiner?.combines?.from ?? [];
  return items.filter((i) => i.det.format && ok.includes(i.det.format));
}

combineBtn.addEventListener('click', async () => {
  const files = combinable();
  if (!combiner || files.length < 2) return;
  combining = true;
  combineBtn.disabled = true;
  combineBtn.textContent = 'Combining…';
  try {
    const engine = await getEngine(combiner);
    const bytes = await engine.combine!(files.map((i) => ({ file: i.file, from: i.det.format! })));
    const a = el('a', { href: URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' })), download: 'combined.pdf' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    combineBtn.textContent = 'Combined: downloading';
    await new Promise((r) => setTimeout(r, 1500));
  } catch (err) {
    combineBtn.textContent = `Couldn’t combine: ${friendlyError(err)}`;
    await new Promise((r) => setTimeout(r, 4000));
  }
  combining = false;
  combineBtn.disabled = false;
  updateControls();
  void refreshEngines();
});

zipBtn.addEventListener('click', async () => {
  const done = items.filter((i) => i.status === 'done' && i.output);
  zipBtn.disabled = true;
  try {
    const blob = await zipFiles(done.map((i) => ({ name: i.output!.name, blob: i.output!.blob })));
    const a = el('a', { href: URL.createObjectURL(blob), download: 'converted.zip' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  } finally {
    zipBtn.disabled = false;
  }
});

/* ---------- Offline state ---------- */

type EngineState = 'idle' | 'downloading' | 'cached' | 'loaded' | 'failed';
const engineState = new Map<string, EngineState>();

async function preload(spec: EngineSpec) {
  if (engineState.get(spec.id) === 'downloading') return;
  const before = engineState.get(spec.id);
  if (before === 'cached' || before === 'loaded') {
    void getEngine(spec);
    return;
  }
  engineState.set(spec.id, 'downloading');
  renderEngines();
  try {
    await getEngine(spec);
  } catch {
    engineState.set(spec.id, 'failed');
    renderEngines();
    return;
  }
  // Ready to convert now; saving it for offline use carries on quietly.
  engineState.set(spec.id, 'loaded');
  renderEngines();
  const cached = (await ensureCached(spec).catch(() => false)) || (await isCached(spec));
  if (cached && engineState.get(spec.id) === 'loaded') {
    engineState.set(spec.id, 'cached');
    renderEngines();
  }
}

/**
 * Downloads an engine's files into the offline cache without starting it
 * (starting ffmpeg alone reserves 1 GB and 32 threads: too much on a phone).
 */
async function saveForOffline(spec: EngineSpec) {
  void keepStorage();
  const state = engineState.get(spec.id);
  if (state === 'cached' || state === 'downloading') return;
  engineState.set(spec.id, 'downloading');
  renderEngines();
  let cached = false;
  try {
    cached = await ensureCached(spec);
  } catch {
    // reported below
  }
  engineState.set(spec.id, cached ? 'cached' : state === 'loaded' ? 'loaded' : 'failed');
  renderEngines();
}

let savingAll = false;

/** One engine at a time, so a phone's connection and storage aren't swamped. */
async function saveAll() {
  savingAll = true;
  renderEngines();
  try {
    for (const spec of ENGINES) await saveForOffline(spec);
  } finally {
    savingAll = false;
    await refreshEngines();
  }
}
saveAllBtn.addEventListener('click', () => void saveAll());

/**
 * Asks the browser not to clear the saved app and converters when space runs
 * low. Chrome decides silently; Firefox may ask the user, so this only runs
 * after the user chose to save something, or in the installed app.
 */
async function keepStorage() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    // Not supported: nothing to do.
  }
}

async function refreshEngines() {
  for (const spec of ENGINES) {
    if (engineState.get(spec.id) === 'downloading') continue;
    if (await isCached(spec)) engineState.set(spec.id, 'cached');
  }
  renderEngines();
}

function renderEngines() {
  const canCache = !!navigator.serviceWorker?.controller;
  enginesList.replaceChildren(
    ...ENGINES.map((s) => {
      const state = engineState.get(s.id) ?? 'idle';
      const size = formatBytes(s.approxBytes);
      const text: Record<EngineState, string> = {
        cached: 'saved for offline use',
        downloading: `downloading (${size})…`,
        loaded: 'ready',
        failed: 'couldn’t download. Check your connection.',
        idle: `downloads the first time you need it (${size})`,
      };
      const li = el('li', {}, el('strong', { textContent: s.label }), el('span', { textContent: text[state] }));
      li.dataset.engine = s.id;
      if (canCache && state !== 'cached' && state !== 'downloading') {
        const btn = el('button', { type: 'button', className: 'link', textContent: `Save for offline use (${size})` });
        btn.addEventListener('click', () => void saveForOffline(s));
        li.append(btn);
      }
      return li;
    }),
  );

  const missing = ENGINES.filter((s) => engineState.get(s.id) !== 'cached');
  const saved = ENGINES.length - missing.length;
  offlineSummary.textContent = canCache
    ? `${saved} of ${ENGINES.length} converters saved for offline use`
    : 'Converters download the first time you need them';
  saveAllBtn.hidden = !canCache || missing.length === 0;
  saveAllBtn.disabled = savingAll;
  // Engines share some files, so the sum is an upper bound.
  const total = formatBytes(missing.reduce((n, s) => n + s.approxBytes, 0));
  saveAllBtn.textContent = savingAll ? 'Saving all converters…' : `Save all converters for offline use (up to ${total})`;

  const working = [...engineState.values()].includes('downloading');
  appStatus.dataset.state = working ? 'working' : appOfflineReady ? 'ready' : '';
  appStatus.textContent = working ? 'Downloading converter…' : appOfflineReady ? 'Works offline' : 'Online';
}

function cacheLoadedEngines() {
  void Promise.all(ENGINES.filter((s) => engineState.has(s.id)).map(ensureCached)).then(refreshEngines);
}

if ('serviceWorker' in navigator) {
  registerSW({
    immediate: true,
    onOfflineReady() {
      appOfflineReady = true;
      cacheLoadedEngines();
    },
    onRegisteredSW(_url, reg) {
      if (reg?.active) appOfflineReady = true;
      void refreshEngines();
    },
  });
  navigator.serviceWorker.addEventListener('controllerchange', cacheLoadedEngines);
  // Installed on a phone or desktop: the user means to keep it.
  if (matchMedia('(display-mode: standalone)').matches) void keepStorage();
} else {
  appStatus.textContent = 'Offline use isn’t supported in this browser';
}

renderEngines();
layout();
