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
  /** This file's options. The selection bar writes into these too. */
  set: Settings;
  /** Ticked for the selection bar: change several files at once, or combine them. */
  selected: boolean;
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
const source = (i: Item): Source => ({ ...baseSource(i), text: !!i.det.text && i.set.svgText });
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
      selected: false,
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
    renderSelection();
  });
  row.querySelector('.remove')!.addEventListener('click', () => removeItem(item));
  const pick = row.querySelector<HTMLInputElement>('.select')!;
  pick.disabled = !item.det.format;
  pick.addEventListener('change', () => {
    item.selected = pick.checked;
    render(item);
    renderSelection();
  });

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
  sel.disabled = isBusy(item);
  row.classList.toggle('is-selected', item.selected);
  const pick = row.querySelector<HTMLInputElement>('.select')!;
  pick.checked = item.selected;
  pick.setAttribute('aria-label', `Select ${item.file.name}`);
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
  } else if (needsConvert(item)) {
    // Just this file: ready, changed since its last result, or failed.
    const one = el('button', { type: 'button', className: 'convert-one', textContent: item.status === 'error' ? 'Try again' : 'Convert' });
    one.setAttribute('aria-label', `${item.status === 'error' ? 'Try again with' : 'Convert'} ${item.file.name}`);
    one.addEventListener('click', () => startJobs([item]));
    out.replaceChildren(one);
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

/* ---------- Selection and per-file settings ---------- */

function convertible(): Item[] {
  return items.filter((i) => i.det.format);
}

const selected = () => convertible().filter((i) => i.selected);

/** Targets every one of these files can become. */
function commonTargets(files: Item[]): Fmt[] {
  return files.map((i) => targetsFor(baseSource(i))).reduce((a, b) => a.filter((f) => b.includes(f)));
}

/** The selection bar's own choices; writing an option sets it on every selected file. */
let bulkTarget: Fmt | null = null;
let bulkSet: Settings | null = null;

const selBox = el('input', { type: 'checkbox' });
const selText = el('span');
const selBody = el('div', { className: 'group-rest' });
const selBar = el('div', { className: 'group' }, el('label', { className: 'same' }, selBox, selText), selBody);
// Some selected: clear them. None: select every idle file.
selBox.addEventListener('change', () => {
  const on = selected().length === 0;
  for (const i of convertible()) {
    i.selected = on && !isBusy(i);
    render(i);
  }
  renderSelection();
});

/**
 * Above the list: "Select all" while nothing is selected; once files are,
 * a target and options that apply to just those. Rebuilt when the selection
 * or a target changes, not on every keystroke.
 */
function renderSelection() {
  const all = convertible();
  const picked = selected();
  list.classList.toggle('can-select', all.length > 1);
  groupsSection.hidden = all.length < 2;
  if (all.length < 2) {
    for (const i of picked) i.selected = false;
    updateControls();
    return;
  }

  // The checkbox stays the same element, so a click on it is never lost to a rebuild.
  if (selBar.parentNode !== groupRows) groupRows.replaceChildren(selBar);
  selBox.checked = picked.length === all.length;
  selBox.indeterminate = picked.length > 0 && picked.length < all.length;
  selText.textContent = picked.length ? `${picked.length} selected` : `Select all ${all.length} files`;
  const bar = selBody;
  bar.replaceChildren();

  if (picked.length) {
    const options = commonTargets(picked);
    if (bulkTarget && !options.includes(bulkTarget)) bulkTarget = null;
    if (!options.length) {
      bar.append(el('p', { className: 'hint-line', textContent: 'These files have no format in common.' }));
    } else {
      const select = el('select');
      select.setAttribute('aria-label', 'Convert selected files to');
      select.add(new Option('Choose a format', ''));
      const allPdf = picked.every((m) => m.det.format === 'pdf');
      for (const f of options) select.add(new Option(targetLabel(f, allPdf ? 'pdf' : null), f));
      select.value = bulkTarget ?? '';
      select.addEventListener('change', () => {
        bulkTarget = (select.value || null) as Fmt | null;
        if (bulkTarget) {
          // Start from the first file's options, so choosing a format changes as little as possible.
          bulkSet = { ...picked[0].set };
          for (const i of picked) {
            if (isBusy(i)) continue;
            i.target = bulkTarget;
            i.pinned = true;
            preloadFor(i);
            render(i);
          }
        }
        renderSelection();
      });
      const body = el('div', { className: 'group-body' },
        el('div', { className: 'group-pair' }, el('span', { className: 'arrow', ariaHidden: 'true' }), select));
      if (bulkTarget && bulkSet) {
        const shared = new Proxy(bulkSet, {
          set(t, k, v) {
            (t as unknown as Record<string | symbol, unknown>)[k] = v;
            for (const i of selected()) {
              (i.set as unknown as Record<string | symbol, unknown>)[k] = v;
              i.optsKey = undefined; // show the new value in the row
              render(i);
            }
            return true;
          },
        });
        body.append(...optionFields(shared, picked, bulkTarget, () => updateControls()));
      }
      bar.append(body);
    }
  } else {
    bulkTarget = null;
  }
  updateControls();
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

/** A row's own option controls. */
function renderOpts(item: Item) {
  const box = item.el.querySelector<HTMLFieldSetElement>('.opts')!;
  const key = String(item.target);
  box.disabled = isBusy(item);
  if (item.optsKey === key) return;
  item.optsKey = key;
  box.replaceChildren(...(item.target ? optionFields(item.set, [item], item.target, () => updateControls()) : []));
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
  select.add(new Option(`Draw it (${formatBytes(spec?.approxBytes ?? 0)} of fonts)`, 'draw'));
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
  const s = item.set;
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

/** Ready to convert: never converted, changed since its result, or failed. */
const needsConvert = (i: Item) => !!i.det.format && !!i.target && !isBusy(i) && (!i.output || i.output.key !== jobKey(i));

function todo(): Item[] {
  return items.filter(needsConvert);
}

function updateControls() {
  for (const item of items) {
    if (item.status === 'done' && item.output && item.output.key !== jobKey(item)) {
      item.status = 'ready';
      render(item);
    }
  }
  const n = buttonJobs().length;
  const busy = items.some(isBusy);
  const sel = partlySelected() ? 'selected ' : '';
  convertBtn.disabled = n === 0;
  convertBtn.textContent =
    n === 0
      ? busy ? 'Converting…' : sel ? 'Selected files converted' : 'All converted'
      : `Convert ${n} ${sel}${n === 1 ? 'file' : 'files'}`;
  // Offered once there is more than one result to bundle.
  zipBtn.hidden = items.filter((i) => i.status === 'done').length < 2;
  if (!combining) {
    const n = combinable().length;
    combineBtn.hidden = n < 2;
    combineBtn.textContent = `Combine ${n} ${combiningSelection() ? 'selected ' : ''}files into one PDF`;
  }
}

function layout() {
  filesSection.hidden = items.length === 0;
  drop.classList.toggle('is-compact', items.length > 0);
  $('drop-title').textContent = items.length ? 'Drop more files here' : 'Drop files here to convert them';
  renderSelection();
}

/* ---------- Converting ---------- */

/** What the main button converts: the selected files if any are selected, otherwise all. */
function buttonJobs(): Item[] {
  const all = todo();
  return partlySelected() ? all.filter((i) => i.selected) : all;
}

/** Some files selected but not all: only then does "selected" narrow anything. */
const partlySelected = () => {
  const n = selected().length;
  return n > 0 && n < convertible().length;
};

convertBtn.addEventListener('click', () => startJobs(buttonJobs()));

function startJobs(jobs: Item[]) {
  if (!jobs.length) return;
  for (const item of jobs) {
    item.status = 'queued';
    item.message = '';
    item.progress = null;
    render(item);
  }
  updateControls();
  void Promise.all(jobs.map(convertItem)).then(() => announceBatch(jobs));
}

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
/** Every file the PDF engine can put into a combined PDF. */
function combinableAll(): Item[] {
  const ok = combiner?.combines?.from ?? [];
  return items.filter((i) => i.det.format && ok.includes(i.det.format));
}

/** What Combine takes: two or more selected (but not all) of them, in list order; else all. */
function combinable(): Item[] {
  const all = combinableAll();
  const picked = all.filter((i) => i.selected);
  return picked.length >= 2 && picked.length < all.length ? picked : all;
}
const combiningSelection = () => combinable().length < combinableAll().length;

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
