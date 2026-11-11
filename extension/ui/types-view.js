// The Find page types page: discovery progress, the picker and the pages that stop it. Pure markup: no DOM access,
// so it can be tested in node. types.js loads the reading, runs discovery and wires the controls drawn here.

import { html } from './render.js';
import { KIND_PILL } from './library-card.js';
import { pagesToRecord, estimateMinutes, shownPath } from '../core/picks.js';
import { coverageLine, startProblem } from '../core/discover.js';
import { CAPTURE_DEFAULTS, THROTTLE_WORD } from '../core/compare.js';

const LONG_ROUND = 15; // more pages than this and the bar warns that the round takes a while
const LANGUAGES_SHOWN = 3;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const START_UNREADABLE = 'HARgus could not read the starting page, so it cannot find the pages it links to.';

const BUILT_IN_BROWSER = 'HARgus could not tell page types apart on this site: its pages are built in the browser.';
export const NO_LINKS = "HARgus found no pages linked from this page's HTML: the page may be built in the browser.";

/**
 * Why the picker cannot help on this site, or null when it can. After plain requests (`via: 'fetch'`) a start page
 * that is an empty shell, or links to nothing, is a reason too: a picker holding the start page alone helps nobody
 * while reading in tabs might find the pages. On the tab route that picker is all there is, and it is shown.
 */
export function blockedReason(discovery, grouping, { via } = {}) {
  if (discovery.blocked && discovery.linked === 0) {
    // The tab route did not get past the start page: stopped there, or could not read it.
    return discovery.stoppedBy === 'user' ? 'Stopped before the starting page was read.' : START_UNREADABLE;
  }
  if (discovery.blocked) return 'HARgus could not tell page types apart on this site: most pages answered with a sign-in page or a bot check.';
  if (grouping.shell) return BUILT_IN_BROWSER;
  const problem = via === 'fetch' ? startProblem(discovery) : null;
  if (problem) return problem === 'shell' ? BUILT_IN_BROWSER : NO_LINKS;
  return null;
}

/** The coverage box's text: what was read, then what was found. */
export function coverageText(discovery, grouping) {
  return `${coverageLine(discovery)} Found ${plural(grouping.types.length, 'type')} and ${plural(grouping.singles.length, 'one-of-a-kind page')}.`;
}

/** The starting reading's capture settings in one line: "desktop, no throttling, 1 run". */
export function settingsLine(capture = {}) {
  const c = capture || {};
  const throttle = c.throttle ?? CAPTURE_DEFAULTS.throttle;
  const runs = c.runs ?? CAPTURE_DEFAULTS.runs;
  return [c.device ?? CAPTURE_DEFAULTS.device, THROTTLE_WORD[throttle] ?? throttle, plural(runs, 'run'), c.coverage ? 'code coverage' : '']
    .filter(Boolean).join(', ');
}

const pill = (kind) => {
  const [cls, label] = KIND_PILL[kind] || ['kind-none', 'unclear'];
  return html`<span class="kind-pill ${cls}">${label}</span>`;
};

// The quiet line under a name: language versions under the start page, the pages a type stands for under a type.
function noteHtml(row) {
  if (row.group === 'start') {
    const langs = row.languageVersions || [];
    if (!langs.length) return '';
    const shown = langs.slice(0, LANGUAGES_SHOWN).map(shownPath).join(', ');
    return html`<div class="pk-note">${plural(langs.length, 'language version')} folded in (${shown}${langs.length > LANGUAGES_SHOWN ? ' …' : ''})</div>`;
  }
  const more = row.members.length - row.examples.length;
  if (row.group !== 'type' || more < 1) return '';
  return html`<details class="pk-note pk-members" data-members="${row.id}"><summary>Stands for ${plural(more, 'more page')} · <span class="pk-link">show all</span></summary>
    <ul class="pk-paths">${row.members.map((m) => html`<li>${shownPath(m)}</li>`)}</ul></details>`;
}

// A select that reads as a link: the placeholder is its label, the options are the row's other pages.
function memberSelect(row, attrs, placeholder, label) {
  const others = row.members.filter((m) => !row.examples.includes(m));
  if (!others.length) return '';
  return html`<select class="pk-select" ${attrs} aria-label="${label}"><option value="" selected disabled>${placeholder}</option>${others.map((m) => html`<option value="${m}">${shownPath(m)}</option>`)}</select>`;
}

const dot = html` <span class="pk-dot" aria-hidden="true">·</span> `;

/** A row's control names, which carry its name: the checkbox, the rename button, Change (per example index), Add another. */
export function rowLabels(row) {
  const several = row.examples.length > 1;
  return {
    toggle: `Record ${row.name}${row.group === 'start' ? ' (always recorded)' : ''}`,
    rename: `Rename ${row.name}`,
    change: (i) => `Change the page to record for ${row.name}${several ? `: ${shownPath(row.examples[i])}` : ''}`,
    add: `Add another page to record for ${row.name}`,
  };
}

// The page-to-record cell: each example's path; for a type, Change and Add another beneath (Change per path once there are several).
function pageCell(row) {
  if (row.group !== 'type') return html`${row.examples.map((u) => html`<div class="pk-path">${shownPath(u)}</div>`)}`;
  const several = row.examples.length > 1;
  const labels = rowLabels(row);
  const change = (i) => memberSelect(row, html`data-change="${row.id}" data-index="${i}"`, 'Change', labels.change(i));
  const add = memberSelect(row, html`data-add="${row.id}"`, 'Add another', labels.add);
  const lines = row.examples.map((u, i) => html`<div class="pk-path">${shownPath(u)}</div>${several ? html`<div class="pk-acts">${change(i)}${dot}<button type="button" class="pk-linkbtn" data-remove="${row.id}" data-index="${i}" aria-label="Stop recording ${shownPath(u)}">Remove</button></div>` : ''}`);
  const acts = [several ? '' : change(0), add].filter((x) => String(x));
  return html`${lines}${acts.length ? html`<div class="pk-acts">${acts.map((a, i) => html`${i ? dot : ''}${a}`)}</div>` : ''}`;
}

function rowHtml(row) {
  const start = row.group === 'start';
  const labels = rowLabels(row);
  return html`<tr class="pk-row${row.on ? '' : ' off'}" data-group="${row.group}">
    <td class="pk-check"><input type="checkbox" data-toggle="${row.id}" aria-label="${labels.toggle}"${row.on ? ' checked' : ''}${start ? ' disabled' : ''}></td>
    <td class="pk-namecell"><span class="pk-name">${row.name}</span>${start ? '' : html` <button type="button" class="pk-rename" data-rename="${row.id}" aria-label="${labels.rename}"><span aria-hidden="true">✎</span></button>`}${noteHtml(row)}</td>
    <td>${pill(row.kind)}</td>
    <td class="pk-n">${row.members.length}</td>
    <td class="pk-page">${pageCell(row)}</td>
  </tr>`;
}

const groupHead = (text) => html`<tr class="pk-grp"><th scope="rowgroup" colspan="5"><h2>${text}</h2></th></tr>`;

/** The picker: coverage, the rows in their groups, what could not be read, and the bar that records the picks. */
export function pickerHtml({ host, coverage, picks, canSuggest = false, settingsLine: settings, shownSingles = 6, unreadable = [], runs = 1 }) {
  const of = (g) => picks.rows.filter((r) => r.group === g);
  const singles = of('single');
  const hiddenSingles = Math.max(0, singles.length - shownSingles);
  const count = pagesToRecord(picks).length;
  const long = count > LONG_ROUND ? ' — this will take a while' : '';
  return html`<h1 class="pk-title" tabindex="-1">Page types on ${host}</h1>
  <div class="pk-cover"><p>${coverage}</p>${canSuggest ? html`<button class="btn" type="button" id="suggest-names">Suggest friendlier names</button>` : ''}</div>
  <div class="pk-wrap"><table class="pk-table">
    <thead><tr><th scope="col" class="pk-check"><span class="sr-only">Record</span></th><th scope="col">Name</th><th scope="col">Kind</th><th scope="col" class="pk-n">Pages</th><th scope="col">Page to record</th></tr></thead>
    <tbody>${groupHead('Starting page')}${of('start').map(rowHtml)}</tbody>
    ${of('type').length ? html`<tbody>${groupHead('Types — one example each')}${of('type').map(rowHtml)}</tbody>` : ''}
    ${singles.length ? html`<tbody>${groupHead(`One-of-a-kind pages (${singles.length}) — tick the ones that matter`)}${singles.slice(0, shownSingles).map(rowHtml)}${hiddenSingles ? html`<tr class="pk-more"><td></td><td colspan="4"><button type="button" class="pk-linkbtn" id="more-singles">Show ${hiddenSingles} more…</button></td></tr>` : ''}</tbody>` : ''}
  </table></div>
  ${unreadable.length ? html`<section class="pk-unread"><h2>Could not read (${unreadable.length})</h2>
    <ul>${unreadable.map((u) => html`<li><span class="pk-path" title="${u.url}">${shownPath(u.url)}</span> <span class="muted">— ${u.reason}</span></li>`)}</ul></section>` : ''}
  <div class="pk-bar">
    <p><strong>${plural(count, 'page')} to record</strong> · about ${plural(estimateMinutes(count, runs), 'minute')}${long}<br><span class="pk-quiet">Same settings as the starting reading: ${settings}</span></p>
    <button class="btn primary" type="button" id="record">Record these pages</button>
  </div>`;
}

/** Discovery under way: how many linked pages are read, the one being read, and Stop. `via: 'tabs'` on the tab route. */
export function discoveringHtml({ done = 0, total = 0, url = '', via = 'fetch' } = {}) {
  const tabs = via === 'tabs';
  let line;
  if (!total) line = tabs ? 'Reading the starting page in a tab…' : 'Reading the starting page…';
  else if (tabs) line = `Reading pages in a tab · ${done} of ${total}`;
  else line = html`Reading linked page ${done} of ${total}: <span class="pk-path">${shownPath(url)}</span>`;
  return html`<section class="pk-progress">
    <h1 class="pk-title">Finding page types</h1>
    <p role="status">${line}</p>
    <progress max="${total || 1}" value="${total ? done : 0}" aria-label="Pages read"></progress>
    <button class="btn" type="button" id="stop-discovery">Stop</button>
  </section>`;
}

/** No picker: why, the offer to read the pages in tabs when plain requests failed, and the way back. */
export function blockedHtml(reason, { offerTabs = false } = {}) {
  return html`<section class="pk-blocked">
    <h1 class="pk-title">Find page types</h1>
    <p>${reason}</p>
    ${offerTabs ? html`<div class="pk-offer"><button class="btn primary" type="button" id="read-in-tabs" aria-describedby="read-in-tabs-note">Read these pages in tabs instead</button>
      <p class="pk-quiet" id="read-in-tabs-note">Slower. Each page opens fully in a background tab, as you, signed in if you are.</p></div>` : ''}
    <p><a href="library.html">Back to readings</a></p>
  </section>`;
}
