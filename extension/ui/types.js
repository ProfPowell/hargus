// Find page types (types.html?reading=<id>): read the pages a reading's page links to, group them into types and let
// the user pick which to record as a site set. Markup comes from types-view.js; this file loads, fetches and wires.

import { getReading, saveSet, deleteSet } from '../browser/store.js';
import { discover, shouldOfferTabs, plainFetcher, GAP_MS } from '../core/discover.js';
import { openTabReader } from '../browser/tab-reader.js';
import { groupPages } from '../core/page-types.js';
import { newSiteSet } from '../core/sets.js';
import {
  initialPicks, toggle, rename, setExample, addExample, removeExample, pagesToRecord, readStart, siteSettings, startRecording,
} from '../core/picks.js';
import { suggestNames } from '../core/type-names.js';
import {
  pickerHtml, discoveringHtml, blockedHtml, blockedReason, coverageText, settingsLine, rowLabels, START_UNREADABLE,
} from './types-view.js';
import { toast } from './render.js';

const $ = (s) => document.querySelector(s);
const SINGLES_SHOWN = 6;

/** Validate a reading's starting URL: must parse and use http: or https: with a hostname. */
export function parseStartUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let u;
  try { u = new URL(rawUrl); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname) return null;
  return u;
}

let site = null; // { reading, host, startUrl }: what discovery starts from, on either route
let state = null; // { host, startUrl, capture, discovery, grouping, picks, shownSingles }
let stopRequested = false;
let stopper = new AbortController(); // Stop ends the plain request under way
let recording = false;
let canSuggest = false;
let suggesting = false;
const SUGGEST_LIMIT_MS = 60000;

/** One page by plain request (plainFetcher): given up after 20 seconds, ended at once by Stop. */
const fetchHtml = (url) => plainFetcher({ signal: stopper.signal })(url);

let tabReader = null; // the background tab of the tab route, while it is open
let leaving = false; // the picker page is going away (pagehide)

/** How discovery reads a page: plain requests, or (`via: 'tabs'`) a background tab, opened here and closed by closeTab. */
async function pageFetcher(via) {
  if (via !== 'tabs') return fetchHtml;
  const reader = await openTabReader();
  if (leaving) { await reader.close(); throw new Error('the page was closed'); } // closed while the tab opened
  tabReader = reader;
  if (stopRequested) closeTab(); // Stop while the tab opened: discovery then ends at once, as stopped
  return reader.fetchPage;
}

async function closeTab() {
  const r = tabReader;
  tabReader = null;
  await r?.close();
}

/** The page shown when there is no picker to offer; `offerTabs` adds the way forward through a background tab. */
function showBlocked(reason, offerTabs = false) {
  draw(blockedHtml(reason, { offerTabs }), offerTabs ? { focus: '#read-in-tabs' } : undefined);
}

// The control with focus as a selector that finds it again after a redraw.
function focusKey(el) {
  if (!el || el === document.body) return null;
  if (el.id) return `#${CSS.escape(el.id)}`;
  for (const a of ['toggle', 'rename', 'change', 'add', 'remove']) {
    if (el.dataset?.[a] == null) continue;
    const index = el.dataset.index != null ? `[data-index="${CSS.escape(el.dataset.index)}"]` : '';
    return `[data-${a}="${CSS.escape(el.dataset[a])}"]${index}`;
  }
  return null;
}

/** Replace the page's content, keeping focus on the same control and the open member lists open. */
function draw(markup, { focus } = {}) {
  const key = focus ?? focusKey(document.activeElement);
  const open = [...document.querySelectorAll('details[data-members][open]')].map((d) => d.dataset.members);
  $('#app').innerHTML = String(markup);
  for (const id of open) document.querySelector(`details[data-members="${CSS.escape(id)}"]`)?.setAttribute('open', '');
  if (key) document.querySelector(key)?.focus();
}

function renderPicker(opts) {
  const s = state;
  draw(pickerHtml({
    host: s.host, coverage: coverageText(s.discovery, s.grouping), picks: s.picks, canSuggest,
    settingsLine: settingsLine(s.capture), shownSingles: s.shownSingles, unreadable: s.discovery.unreadable, runs: s.capture.runs ?? 1,
  }), opts);
  if (suggesting) setSuggestButton();
}

function setSuggestButton() {
  const b = $('#suggest-names');
  if (b) { b.disabled = true; b.textContent = 'Suggesting…'; }
}

// Whether Chrome's built-in model might be there; any throw means no.
async function modelMayExist() {
  try { return 'LanguageModel' in self && (await LanguageModel.availability()) !== 'unavailable'; } catch { return false; }
}

// Ask the built-in model for friendlier names, from the button's click (a user gesture). The session is made here,
// destroyed when done, and the whole thing gives up after a minute. Failure toasts and changes nothing.
async function suggest() {
  if (suggesting) return;
  suggesting = true;
  setSuggestButton();
  const before = state.picks;
  const titles = Object.fromEntries([state.discovery.start, ...state.discovery.pages].map((p) => [p.url, p.title]));
  let session = null;
  let timer;
  let late = false; // the limit passed before the session arrived
  try {
    const run = (async () => {
      const made = await LanguageModel.create();
      if (late) { made.destroy?.(); return before; }
      session = made;
      return suggestNames(before, session, titles);
    })();
    const limit = new Promise((_, reject) => { timer = setTimeout(() => { late = true; reject(new Error('timeout')); }, SUGGEST_LIMIT_MS); });
    const named = await Promise.race([run, limit]);
    if (named === before) throw new Error('no names');
    // Keep what the user did meanwhile: take a suggested name only for a row still carrying the name it had.
    let next = state.picks;
    for (const r of named.rows) {
      const was = before.rows.find((b) => b.id === r.id);
      if (was && r.name !== was.name && next.rows.find((n) => n.id === r.id)?.name === was.name) next = rename(next, r.id, r.name);
    }
    state.picks = next;
  } catch {
    toast('Names could not be suggested');
  } finally {
    clearTimeout(timer);
    try { session?.destroy(); } catch { /* nothing to free */ }
    suggesting = false;
    renderPicker();
  }
}

// One plain request for the start page when the reading holds no copy of it, made as every other page's is.
async function fetchStart(url) {
  const res = await fetchHtml(url);
  return res.status >= 200 && res.status < 300 ? res.html : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const id = new URLSearchParams(location.search).get('reading');
  const reading = id ? await getReading(id) : null;
  if (!reading) { showBlocked('This reading no longer exists.'); return; }
  const hp = reading.log._harplus || {};
  if (hp.capture?.mode === 'record') { showBlocked('Open a single-page reading to find page types'); return; }
  const startUrl = hp.target?.finalUrl || hp.target?.url;
  const parsed = parseStartUrl(startUrl);
  if (!parsed) { showBlocked('Page types can only be found for http:// or https:// pages.'); return; }
  const host = parsed.hostname;
  $('#appbar-title').textContent = host;
  document.title = `Page types on ${host} — HARgus`;

  site = { reading, host, startUrl: parsed.href };
  draw(discoveringHtml());
  const html = await readStart({ reading, startUrl: parsed.href, fetchStart, sleep, gapMs: GAP_MS });
  if (!html && stopRequested) { showBlocked('Stopped before the starting page was read.'); return; }
  if (!html) { showBlocked(START_UNREADABLE, shouldOfferTabs({ startFailed: true, via: 'fetch' })); return; }
  await findTypes('fetch', html);
}

// Discovery, read all one way (`via`: 'fetch' or 'tabs'), then the picker or the page saying why there is none.
async function findTypes(via, startHtml) {
  const { reading, host, startUrl } = site;
  if (!parseStartUrl(startUrl)) { showBlocked('Page types can only be found for http:// or https:// pages.'); return; }
  stopRequested = false;
  stopper = new AbortController();
  draw(discoveringHtml({ via }));
  let discovery;
  try {
    discovery = await discover({
      startUrl, startHtml, startViaFetchPage: via === 'tabs', fetchPage: await pageFetcher(via), stopped: () => stopRequested,
      onProgress: (p) => { if (!stopRequested) draw(discoveringHtml({ ...p, via })); },
    });
  } finally {
    await closeTab();
  }
  const grouping = groupPages([discovery.start, ...discovery.pages], { start: startUrl });
  const reason = blockedReason(discovery, grouping, { via });
  if (reason) { showBlocked(reason, shouldOfferTabs({ discovery, grouping, via })); return; }
  canSuggest = await modelMayExist();
  state = { host, startUrl, capture: siteSettings(reading), discovery, grouping, picks: initialPicks(grouping), shownSingles: SINGLES_SHOWN };
  renderPicker({ focus: '.pk-title' });
}

// The offer on the blocked page. The debugger has one user at a time: not while a set is recording.
async function readInTabs(btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  let running = null;
  try { running = (await chrome.runtime.sendMessage({ type: 'harplus:set-status' }))?.running ?? null; } catch { /* no worker: nothing records */ }
  if (running != null) { toast('Wait for the recording to finish'); btn.disabled = false; return; }
  findTypes('tabs').catch(failed);
}

function failed(err) {
  draw(blockedHtml(`Finding page types failed: ${err?.message || err}`));
}

function update(picks, focus) {
  if (picks === state.picks) return;
  state.picks = picks;
  renderPicker(focus ? { focus } : undefined);
}

// Whether a mouse or touch press is under way, so leaving the rename box can wait until that press's click is done.
let pressing = false;

if (typeof document !== 'undefined') {
  // Leaving the page closes the tab too.
  addEventListener('pagehide', () => { leaving = true; closeTab(); });

  document.addEventListener('pointerdown', () => { pressing = true; }, true);
  for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, () => { pressing = false; }, true);
}

// Run fn once the press under way has finished: after its click has reached every handler (window, bubbling), or
// soon after the release when the press makes no click (released somewhere else).
function afterPress(fn) {
  let ran = false;
  const once = () => { if (!ran) { ran = true; fn(); } };
  window.addEventListener('click', once, { once: true });
  document.addEventListener('pointerup', () => setTimeout(once), { once: true, capture: true });
  document.addEventListener('pointercancel', once, { once: true, capture: true });
}

// The name back in place of the rename box, without a redraw: the row's labels follow the new name, and focus and
// the press that left the box stay on the control they went to.
function settleName(input, row, btn) {
  if (!input.isConnected) return; // a redraw (the click's own action) already shows the new name
  const tr = input.closest('tr');
  input.replaceWith(Object.assign(document.createElement('span'), { className: 'pk-name', textContent: row.name }));
  const labels = rowLabels(row);
  btn.hidden = false;
  btn.setAttribute('aria-label', labels.rename);
  tr.querySelector('[data-toggle]')?.setAttribute('aria-label', labels.toggle);
  for (const sel of tr.querySelectorAll('[data-change]')) sel.setAttribute('aria-label', labels.change(Number(sel.dataset.index)));
  tr.querySelector('[data-add]')?.setAttribute('aria-label', labels.add);
}

// Rename in place: the name becomes a text box. Enter keeps the name and Escape drops it, focus back on the rename
// button; leaving the box (Tab, or a click elsewhere) keeps the name and lets that Tab or click go where it was going.
function startRename(btn) {
  const id = btn.dataset.rename;
  const row = state.picks.rows.find((r) => r.id === id);
  const name = btn.closest('td').querySelector('.pk-name');
  const input = Object.assign(document.createElement('input'), { type: 'text', value: row.name, maxLength: 80, className: 'pk-rename-in' });
  input.setAttribute('aria-label', `Name for ${row.name}`);
  name.replaceWith(input);
  btn.hidden = true;
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const back = `[data-rename="${CSS.escape(id)}"]`;
    if (keep) update(rename(state.picks, id, input.value), back);
    if (!keep || document.querySelector('.pk-rename-in')) renderPicker({ focus: back });
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => {
    if (done) return;
    done = true;
    state.picks = rename(state.picks, id, input.value);
    const row = state.picks.rows.find((r) => r.id === id);
    // Left with a press: settle the name only once its click is done, so nothing moves under the pointer first.
    if (pressing) afterPress(() => settleName(input, row, btn));
    else settleName(input, row, btn);
  });
}

async function record(btn) {
  if (recording) return;
  recording = true;
  btn.disabled = true;
  const s = state;
  const set = newSiteSet({
    name: s.host.replace(/^www\./, ''), startUrl: s.startUrl, settings: s.capture, pages: pagesToRecord(s.picks),
    coverage: { read: s.discovery.read, linked: s.discovery.linked, further: s.discovery.further },
  });
  const error = await startRecording({ set, save: saveSet, send: (m) => chrome.runtime.sendMessage(m), remove: deleteSet });
  if (!error) { location.href = 'library.html#sets'; return; }
  toast(error, 6000);
  recording = false;
  btn.disabled = false;
}

if (typeof document !== 'undefined') {
  $('#app').addEventListener('click', (e) => {
    if (e.target.closest('#stop-discovery')) {
      stopRequested = true;
      e.target.closest('#stop-discovery').disabled = true;
      stopper.abort(); // plain requests: the one under way ends now
      closeTab(); // the tab route: the page being read ends now, not when it finishes loading
      return;
    }
    const tabs = e.target.closest('#read-in-tabs');
    if (tabs) { readInTabs(tabs); return; }
    if (!state) return;
    const rn = e.target.closest('[data-rename]');
    if (rn) { startRename(rn); return; }
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      update(removeExample(state.picks, rm.dataset.remove, Number(rm.dataset.index)), `[data-add="${CSS.escape(rm.dataset.remove)}"], [data-change="${CSS.escape(rm.dataset.remove)}"]`);
      return;
    }
    if (e.target.closest('#more-singles')) {
      const first = state.shownSingles;
      state.shownSingles = Infinity;
      const next = state.picks.rows.filter((r) => r.group === 'single')[first];
      renderPicker(next ? { focus: `[data-toggle="${CSS.escape(next.id)}"]` } : undefined);
      return;
    }
    if (e.target.closest('#suggest-names')) { suggest(); return; }
    const rec = e.target.closest('#record');
    if (rec) record(rec);
  });

  $('#app').addEventListener('change', (e) => {
    if (!state) return;
    const t = e.target;
    if (t.dataset.toggle != null) update(toggle(state.picks, t.dataset.toggle));
    else if (t.dataset.change != null) update(setExample(state.picks, t.dataset.change, Number(t.dataset.index), t.value));
    else if (t.dataset.add != null) update(addExample(state.picks, t.dataset.add, t.value));
  });

  main().catch(failed);
}
