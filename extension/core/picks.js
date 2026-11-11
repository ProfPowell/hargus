// The picker's state for Find page types: which rows are ticked, their names and the example pages to record.
// Pure; every function returns new objects, and a change it refuses returns the picks it was given.

import { mainEntry, resourceType, bodyText } from './har-util.js';
import { captureSettings, pathOf } from './punchlist.js';

export const NAME_MAX = 80;
const SECONDS_PER_PAGE = 20;

const pickRow = (row, group, on) => ({
  id: row.id, group, name: row.name, generatedName: row.name, kind: row.kind, members: [...row.members],
  examples: [row.example], on,
  ...(row.languageVersions ? { languageVersions: [...row.languageVersions] } : {}),
});

/** Start row on and locked, types on with their one example, one-of-a-kind pages off. */
export function initialPicks(grouping) {
  return {
    rows: [
      pickRow(grouping.start, 'start', true),
      ...grouping.types.map((r) => pickRow(r, 'type', true)),
      ...grouping.singles.map((r) => pickRow(r, 'single', false)),
    ],
  };
}

// The picks with one row changed by fn; fn returning null refuses the change.
function withRow(picks, id, fn) {
  const i = picks.rows.findIndex((r) => r.id === id);
  if (i < 0) return picks;
  const next = fn(picks.rows[i]);
  if (!next) return picks;
  return { ...picks, rows: picks.rows.map((r, j) => (j === i ? next : r)) };
}

/** Tick or untick a row; the start row stays ticked. */
export const toggle = (picks, id) => withRow(picks, id, (r) => (r.group === 'start' ? null : { ...r, on: !r.on }));

/** Rename a row: trimmed, whitespace collapsed, at most 80 characters; an empty name restores the generated one. */
export function rename(picks, id, name) {
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim();
  return withRow(picks, id, (r) => ({ ...r, name: clean || r.generatedName }));
}

/** Replace example `index` with another of the row's pages. */
export function setExample(picks, id, index, url) {
  return withRow(picks, id, (r) => {
    if (!r.members.includes(url) || !(index in r.examples) || r.examples.some((e, i) => e === url && i !== index)) return null;
    return { ...r, examples: r.examples.map((e, i) => (i === index ? url : e)) };
  });
}

/** Record one more of the row's pages. */
export function addExample(picks, id, url) {
  return withRow(picks, id, (r) => (r.members.includes(url) && !r.examples.includes(url) ? { ...r, examples: [...r.examples, url] } : null));
}

/** Stop recording example `index`; a row always keeps one. */
export function removeExample(picks, id, index) {
  return withRow(picks, id, (r) => (r.examples.length > 1 && index in r.examples ? { ...r, examples: r.examples.filter((_, i) => i !== index) } : null));
}

/** A URL's path as the picker shows it: no trailing slash, the root as "/", any query kept. For display only. */
export function shownPath(url) {
  try {
    const u = new URL(url);
    return (u.pathname.replace(/\/+$/, '') || '/') + u.search;
  } catch { return String(url); }
}

/**
 * One SitePage per example of the start row and each ticked row, in display order. `path` is the page's path and query
 * as recorded, trailing slash kept (punchlist.js pathOf): it scopes the page's item IDs and is the path rechecked.
 */
export function pagesToRecord(picks) {
  const rows = [...picks.rows.filter((r) => r.group === 'start'), ...picks.rows.filter((r) => r.group !== 'start' && r.on)];
  return rows.flatMap((r) => r.examples.map((url) => ({
    url, path: pathOf(url), name: r.name, kind: r.kind, typeId: r.group === 'type' ? r.id : null,
    stands: r.members.filter((m) => !r.examples.includes(m)),
    ...(r.group === 'start' ? { start: true } : {}),
  })));
}

/** Minutes a round of `count` pages takes at about 20 seconds a page per run; at least 1. */
export const estimateMinutes = (count, runs) => Math.max(1, Math.round(count * SECONDS_PER_PAGE * runs / 60));

/**
 * The settings a site set records its pages with: the starting reading's device, throttling, cache, runs, coverage and
 * views as capture options ({ [view]: boolean }). The reading's own `capture.views` holds view results, keyed only by
 * the views it measured; passed to capture as options it would turn every other view on.
 */
export const siteSettings = (reading) => captureSettings(reading);

/** The starting page's HTML as the reading holds it (its main document's body), or null when it has none. */
export function startHtml(reading) {
  const entry = mainEntry(reading);
  if (!entry || resourceType(entry) !== 'document') return null;
  return bodyText(entry) || null;
}

/**
 * The starting page's HTML for discovery: the reading's copy, else one `fetchStart(url)` (HTML or null) followed by
 * a `gapMs` wait, so discovery's first request keeps the polite gap after it. Null when neither works.
 */
export async function readStart({ reading, startUrl, fetchStart, sleep, gapMs }) {
  const held = startHtml(reading);
  if (held) return held;
  let html = null;
  try { html = await fetchStart(startUrl); } catch { /* unreachable: the caller shows the blocked page */ }
  if (html) await sleep(gapMs);
  return html || null;
}

/**
 * Saves `set` and asks the background to record it: null once recording has started, else the message to show. The
 * saved set is removed only when the background answered with an error (another set is recording, say), so trying
 * again leaves no copy behind; when the message itself failed the background may be recording the set, and it stays.
 */
export async function startRecording({ set, save, send, remove }) {
  let reply;
  try {
    await save(set);
    reply = await send({ type: 'harplus:record-set', setId: set.id });
  } catch (err) {
    return err?.message || 'Could not start recording';
  }
  if (!reply?.error) return null;
  await remove(set.id).catch(() => {});
  return reply.error;
}
