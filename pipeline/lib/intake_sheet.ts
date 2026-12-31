// The owner's review sheet: a private artifact page with the picks and the reserves of a run side
// by side. Each tap saves one answer to `checks/<photo code>` in the artifact's db, and
// `intake check` reads the export of that collection. Pure: it returns the page HTML. The look is
// the one of the eval's review sheet (evals/2026-10-14-intake-eval/pages/).
import { creditParts } from '../../app/logic/licenses.js';
import type { Candidate } from './candidates.ts';
import { STEPS, type Answers, type Step } from './intake.ts';
import type { PicksFile } from './intake_check.ts';

/** A sheet with more photos is split into pages, by species. */
export const PAGE_PHOTOS = 200;

export interface SheetItem {
  code: string;
  step: Step;
  heading: string;
  chips: string[];
  /** The judge's `not_for`. */
  not_for: string[];
  note: string;
  origin: string;
  credit: string;
}

export interface SheetSection {
  target: string;
  title: string;
  items: SheetItem[];
}

const esc = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (one) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[one] as string);

/** One section for each cell: the picks, then the reserves, then the thin-cell photo. */
export function sheetSections(input: {
  file: PicksFile;
  codes: Record<string, string>;
  candidates: Map<string, Candidate>;
  judge: Answers;
  trees: Map<string, string>;
}): SheetSection[] {
  const { file, codes, candidates, judge, trees } = input;
  const item = (id: string, step: Step, heading: string): SheetItem => {
    const answer = judge[id];
    const photo = candidates.get(id) as Candidate;
    const chips = [
      ...(answer.growth_stage === null ? [] : [answer.growth_stage.replace(/_/g, ' ')]),
      answer.season === 'any' ? 'any season' : answer.season,
      answer.usual_look ? 'usual look' : 'not the usual look',
      ...(answer.side === null ? [] : [answer.side === 'both' ? 'both sides' : `${answer.side} side`]),
      ...answer.not_for.map((one) => `not for ${one}`),
    ];
    return {
      code: codes[id], step, heading, chips, not_for: answer.not_for, note: answer.note,
      origin: photo.origin, credit: creditParts(photo).join(''),
    };
  };
  return file.cells.flatMap((cell) => {
    const on = (ids: string[]): string[] => ids.filter((id) => file.sheet[id] !== undefined && id !== cell.thin_cell);
    const items = [
      ...STEPS.flatMap((step) => on(cell.picks[step]).map((id) => item(id, step, `Step ${step}`))),
      ...STEPS.flatMap((step) => on(cell.reserves[step]).map((id) => item(id, step, `Step ${step}, reserve`))),
      ...(cell.thin_cell !== null && file.sheet[cell.thin_cell] !== undefined
        ? [item(cell.thin_cell, 3, 'Step 3, the only photo of a thin cell')]
        : []),
    ];
    const tree = trees.get(cell.target) ?? cell.target;
    return items.length === 0 ? [] : [{ target: cell.target, title: `${tree}, ${cell.part}`, items }];
  });
}

/** Packs whole species into pages of at most 200 photos. A larger species has its own page. */
export function sheetPages(sections: SheetSection[], limit = PAGE_PHOTOS): SheetSection[][] {
  const pages: SheetSection[][] = [];
  const size = (list: SheetSection[]): number => list.reduce((sum, one) => sum + one.items.length, 0);
  for (const target of new Set(sections.map((one) => one.target))) {
    const own = sections.filter((one) => one.target === target);
    const page = pages.at(-1);
    if (page !== undefined && size(page) + size(own) <= limit) page.push(...own);
    else pages.push([...own]);
  }
  return pages;
}

const DEPTHS = ['species', 'subgroup', 'group', 'none'];

function card(one: SheetItem): string {
  const { code } = one;
  const origin = one.origin.startsWith('https://') ? `<a href="${esc(one.origin)}">Source page</a>` : esc(one.origin);
  const extra = one.not_for.filter((key) => !DEPTHS.includes(key)).join(', ');
  return `<article class="card" data-id="${esc(code)}" data-step="${one.step}">
<img src="photos/${esc(code)}.jpg" alt="Photo ${esc(code)}" loading="lazy" width="440" height="330">
<div class="body">
<h3>${esc(code)}</h3>
<p class="step">${esc(one.heading)}</p>
<p class="chips">${one.chips.map((chip) => `<span class="chip">${esc(chip)}</span>`).join('')}</p>
<p>${esc(one.note)}</p>
<p class="src">${esc(one.credit)} ${origin}</p>
<div class="row" role="group" aria-label="Keep or drop ${esc(code)}"><button type="button" data-v="keep">Keep</button><button type="button" data-v="drop">Drop</button></div>
<div class="row steps" role="group" aria-label="Difficulty step of ${esc(code)}">${STEPS.map((step) => `<button type="button" data-s="${step}" aria-label="Difficulty step ${step}">${step}</button>`).join('')}</div>
<details><summary>Not for, flag, note</summary>
<div class="row" role="group" aria-label="Not for">${DEPTHS.map((depth) => `<button type="button" data-d="${depth}" data-on="${one.not_for.includes(depth)}">${depth}</button>`).join('')}</div>
<label for="k-${esc(code)}">Not for these word features (commas)</label>
<input id="k-${esc(code)}" class="keys" value="${esc(extra)}" data-was="${esc(extra)}">
<div class="row"><button type="button" class="flag">The caption looks wrong</button></div>
<label for="n-${esc(code)}">Note</label>
<textarea id="n-${esc(code)}" rows="2"></textarea>
</details>
<p class="state" aria-live="polite"></p>
</div>
</article>`;
}

const STYLE = `:root { --bg: #f4f6f2; --card: #ffffff; --fg: #1c231f; --muted: #5a675f; --line: #d6ddd5; --accent: #2d6a4f; --accent-fg: #ffffff; --drop: #9b2c2c; --chip: #e6ece4; color-scheme: light }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #141a17; --card: #1c2420; --fg: #e3e9e4; --muted: #9aa89f; --line: #2f3b35; --accent: #6fbf94; --accent-fg: #0d1511; --drop: #e08c8c; --chip: #26312b; color-scheme: dark } }
:root[data-theme="dark"] { --bg: #141a17; --card: #1c2420; --fg: #e3e9e4; --muted: #9aa89f; --line: #2f3b35; --accent: #6fbf94; --accent-fg: #0d1511; --drop: #e08c8c; --chip: #26312b; color-scheme: dark }
* { box-sizing: border-box; min-width: 0 }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 "IBM Plex Sans", system-ui, sans-serif }
.wrap { max-width: 1240px; margin: 0 auto; padding: 20px 16px 48px; display: grid; gap: 28px }
h1, h2 { font-family: "Source Serif 4", Georgia, serif; font-weight: 600; margin: 0; text-wrap: balance }
h1 { font-size: 1.8rem; line-height: 1.1 } h2 { font-size: 1.3rem } h2 i { font-style: italic }
h3 { margin: 0; font: 500 0.95rem "IBM Plex Mono", ui-monospace, monospace }
header { display: grid; gap: 8px; max-width: 68ch } p { margin: 0; overflow-wrap: anywhere }
.bar { position: sticky; top: 0; z-index: 5; background: var(--bg); border-bottom: 1px solid var(--line); padding-block: 10px; color: var(--muted); font-variant-numeric: tabular-nums }
section { display: grid; gap: 12px }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); gap: 14px }
@media (max-width: 640px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px } body { font-size: 13px } }
.card { background: var(--card); border: 2px solid var(--line); border-radius: 6px; overflow: hidden }
.card.keep { border-color: var(--accent) } .card.drop { border-color: var(--drop) } .card.drop img { opacity: .45 }
.card img { width: 100%; height: auto; aspect-ratio: 4 / 3; object-fit: contain; background: var(--chip); display: block }
.body { padding: 10px; display: grid; gap: 8px }
.step { font-weight: 600 } .src, .state, label, summary { color: var(--muted); font-size: 13px } a { color: var(--accent) }
.chips, .row { display: flex; flex-wrap: wrap; gap: 5px } .chip { background: var(--chip); border-radius: 3px; padding: 1px 6px; font-size: 13px }
button { font: inherit; font-weight: 500; min-height: 44px; padding: 6px 8px; border-radius: 4px; border: 1px solid var(--line); background: var(--card); color: var(--fg); cursor: pointer; flex: 1 1 auto }
button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--accent-fg) }
button[data-v="drop"][aria-pressed="true"] { background: var(--drop); border-color: var(--drop) }
button:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
button:disabled { opacity: .6; cursor: default } summary { cursor: pointer; padding-block: 8px }
details[open] { display: grid; gap: 8px } input, textarea { font: inherit; font-size: 16px; width: 100%; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: var(--fg); padding: 6px }
.card:not(.keep) .steps { display: none } .state:empty { display: none }`;

/** The script of the page. One write at a time for each photo, and each one holds the whole answer. */
const SCRIPT = `{
  const bar = document.getElementById('bar');
  const cards = [...document.querySelectorAll('.card')];
  const saved = new Map(), queue = new Map();
  const $ = (c, s) => c.querySelector(s), $$ = (c, s) => [...c.querySelectorAll(s)];
  const press = (b, on) => b.setAttribute('aria-pressed', String(on));
  const paint = c => {
    const d = saved.get(c.dataset.id) ?? {};
    c.classList.toggle('keep', d.verdict === 'keep');
    c.classList.toggle('drop', d.verdict === 'drop');
    for (const b of $$(c, '[data-v]')) press(b, d.verdict === b.dataset.v);
    for (const b of $$(c, '[data-s]')) press(b, d.step === Number(b.dataset.s));
    for (const b of $$(c, '[data-d]')) press(b, d.not_for ? d.not_for.includes(b.dataset.d) : b.dataset.on === 'true');
    press($(c, '.flag'), d.flag === true);
    const keys = $(c, '.keys'), note = $(c, 'textarea');
    const depths = $$(c, '[data-d]').map(b => b.dataset.d);
    if (document.activeElement !== keys) keys.value = d.not_for ? d.not_for.filter(k => !depths.includes(k)).join(', ') : keys.dataset.was;
    if (document.activeElement !== note) note.value = d.note ?? '';
    const n = cards.filter(one => saved.get(one.dataset.id)?.verdict).length;
    bar.textContent = n + ' of ' + cards.length + ' photos answered. Each tap saves.';
  };
  const off = text => {
    bar.textContent = text;
    for (const b of document.querySelectorAll('button, input, textarea')) b.disabled = true;
  };
  const start = async () => {
    off('Loading the saved answers…');
    let db = null;
    try { db = await window.claude?.use('db'); } catch { db = null; }
    if (!db) return off('Answers cannot be saved in this view. Open the page in claude.ai while signed in.');
    const timer = setTimeout(() => off('The saved answers did not load. Reload the page to try again.'), 10000);
    let ready = false;
    db.collection('checks').onSnapshot(snap => {
      // A cached snapshot can be older than what is stored, so the first answer waits for the server.
      if (!ready && snap.metadata?.fromCache) return;
      clearTimeout(timer);
      if (!ready) for (const b of document.querySelectorAll('button, input, textarea')) b.disabled = false;
      ready = true;
      for (const d of snap.docs) if (!queue.has(d.id)) saved.set(d.id, d.data());
      cards.forEach(paint);
    }, e => { clearTimeout(timer); off('The saved answers could not load (' + (e.code || 'error') + '). Reload the page to try again.'); });
    const save = (c, patch) => {
      const id = c.dataset.id, state = $(c, '.state');
      saved.set(id, { ...(saved.get(id) ?? {}), ...patch });
      paint(c);
      state.textContent = 'Saving…';
      const write = async () => {
        const body = { ...saved.get(id), at: new Date().toISOString() };
        try { await db.doc('checks/' + id).set(body); state.textContent = 'Saved.'; }
        catch (e) { state.textContent = 'Not saved (' + (e.code || 'error') + '). Tap again.'; }
      };
      const job = (queue.get(id) ?? Promise.resolve()).then(write);
      queue.set(id, job);
      job.then(() => { if (queue.get(id) === job) queue.delete(id); });
    };
    const notFor = c => [...new Set([
      ...$$(c, '[data-d][aria-pressed="true"]').map(b => b.dataset.d),
      ...$(c, '.keys').value.toLowerCase().split(',').map(k => k.replace(/[^a-z]+/g, '_').replace(/^_+|_+$/g, '')).filter(Boolean),
    ])];
    for (const c of cards) {
      const proposed = Number(c.dataset.step);
      for (const b of $$(c, '[data-v]')) b.addEventListener('click', () => save(c, b.dataset.v === 'keep'
        ? { verdict: 'keep', step: saved.get(c.dataset.id)?.step ?? proposed }
        : { verdict: 'drop' }));
      for (const b of $$(c, '[data-s]')) b.addEventListener('click', () => save(c, { step: Number(b.dataset.s) }));
      for (const b of $$(c, '[data-d]')) b.addEventListener('click', () => {
        press(b, b.getAttribute('aria-pressed') !== 'true');
        save(c, { not_for: notFor(c) });
      });
      $(c, '.keys').addEventListener('change', () => save(c, { not_for: notFor(c) }));
      $(c, '.flag').addEventListener('click', () => save(c, { flag: saved.get(c.dataset.id)?.flag !== true }));
      $(c, 'textarea').addEventListener('change', e => save(c, { note: e.target.value.trim() }));
    }
  };
  start();
}`;

export function sheetHtml(title: string, sections: SheetSection[]): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="claude:search" content="A review sheet of tree photos in a grid, one section for each species and part. A person keeps or drops each photo and sets its difficulty step. Each tap saves.">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500&family=IBM+Plex+Sans:wght@400;500;600&family=Source+Serif+4:opsz,wght@8..60,600&display=swap">
<style>
${STYLE}
</style>
</head>
<body>
<div class="wrap">
<header><h1>${esc(title)}</h1><p>Keep or drop each photo, and correct its difficulty step. Keep takes the proposed step. A reserve fills a slot that a drop opens.</p></header>
<div class="bar" id="bar" role="status">${sections.reduce((sum, one) => sum + one.items.length, 0)} photos</div>
${sections.map((one) => `<section><h2>${esc(one.title)} (${one.items.length})</h2><div class="grid">
${one.items.map(card).join('\n')}
</div></section>`).join('\n')}
</div>
<script>
${SCRIPT}
</script>
</body>
</html>
`;
}
