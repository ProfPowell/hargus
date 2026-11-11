// Find page types (types.html?reading=<id>): read the pages a reading's page links to, group them into types and let
// the user pick which to record as a site set. Markup comes from types-view.js; this file loads, fetches and wires.

import { getReading, saveSet, deleteSet } from '../browser/store.js';
import { discover } from '../core/discover.js';
import { groupPages } from '../core/page-types.js';
import { newSiteSet } from '../core/sets.js';
import {
  initialPicks, toggle, rename, setExample, addExample, removeExample, pagesToRecord, startHtml,
} from '../core/picks.js';
import { pickerHtml, discoveringHtml, blockedHtml, blockedReason, coverageText, settingsLine } from './types-view.js';
import { toast } from './render.js';

const $ = (s) => document.querySelector(s);
const SINGLES_SHOWN = 6;
const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

let state = null; // { host, startUrl, capture, discovery, grouping, picks, shownSingles }
let stopRequested = false;
let recording = false;

/** One page as discovery reads it: no cookies, redirects followed, HTML only. */
async function fetchHtml(url) {
  const res = await fetch(url, { credentials: 'omit', redirect: 'follow', headers: { Accept: ACCEPT } });
  const html = /html/i.test(res.headers.get('content-type') || '') ? await res.text() : null;
  return { status: res.status, url: res.url, html };
}

/** How discovery reads a page. The one place to choose another way of reading pages. */
function pageFetcher() {
  return fetchHtml;
}

/** The page shown when there is no picker to offer. The one place to add a way forward. */
function showBlocked(reason) {
  draw(blockedHtml(reason));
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
    host: s.host, coverage: coverageText(s.discovery, s.grouping), picks: s.picks, canSuggest: false,
    settingsLine: settingsLine(s.capture), shownSingles: s.shownSingles, unreadable: s.discovery.unreadable, runs: s.capture.runs ?? 1,
  }), opts);
}

// The start page's HTML from the reading, else one plain fetch of it; null when neither works.
async function startPageHtml(reading, startUrl) {
  const held = startHtml(reading);
  if (held) return held;
  try {
    const res = await fetch(startUrl, { credentials: 'omit' });
    return res.ok ? await res.text() : null;
  } catch { return null; }
}

async function main() {
  const id = new URLSearchParams(location.search).get('reading');
  const reading = id ? await getReading(id) : null;
  if (!reading) { showBlocked('This reading no longer exists.'); return; }
  const hp = reading.log._harplus || {};
  if (hp.capture?.mode === 'record') { showBlocked('Open a single-page reading to find page types'); return; }
  const startUrl = hp.target?.finalUrl || hp.target?.url;
  const host = new URL(startUrl).hostname;
  $('#appbar-title').textContent = host;
  document.title = `Page types on ${host} — HARgus`;

  draw(discoveringHtml());
  const html = await startPageHtml(reading, startUrl);
  if (!html) { showBlocked('HARgus could not read the starting page, so it cannot find the pages it links to.'); return; }

  const discovery = await discover({
    startUrl, startHtml: html, fetchPage: pageFetcher(), stopped: () => stopRequested,
    onProgress: (p) => { if (!stopRequested) draw(discoveringHtml(p)); },
  });
  const grouping = groupPages([discovery.start, ...discovery.pages], { start: startUrl });
  const reason = blockedReason(discovery, grouping);
  if (reason) { showBlocked(reason); return; }
  state = { host, startUrl, capture: hp.capture || {}, discovery, grouping, picks: initialPicks(grouping), shownSingles: SINGLES_SHOWN };
  renderPicker({ focus: '.pk-title' });
}

function update(picks, focus) {
  if (picks === state.picks) return;
  state.picks = picks;
  renderPicker(focus ? { focus } : undefined);
}

// Rename in place: the name becomes a text box; Enter or leaving it keeps the name, Escape drops the change.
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
  input.addEventListener('blur', () => finish(true));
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
  let error = null;
  try {
    await saveSet(set);
    const reply = await chrome.runtime.sendMessage({ type: 'harplus:record-set', setId: set.id });
    error = reply?.error || null;
  } catch (err) {
    error = err?.message || 'Could not start recording';
  }
  if (!error) { location.href = 'library.html#sets'; return; }
  // Not recorded (another set is recording, say): drop the set so trying again does not leave a copy behind.
  await deleteSet(set.id).catch(() => {});
  toast(error, 6000);
  recording = false;
  btn.disabled = false;
}

$('#app').addEventListener('click', (e) => {
  if (e.target.closest('#stop-discovery')) {
    stopRequested = true;
    e.target.closest('#stop-discovery').disabled = true;
    return;
  }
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

main().catch((err) => {
  draw(blockedHtml(`Finding page types failed: ${err?.message || err}`));
});
