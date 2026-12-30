// Site punch list: one site set's recorded pages as a single Markdown checklist. Findings every recorded page shares
// become site-wide items (IDs scoped "*" instead of a path); the rest stay under their page. Pure; built on punchlist.js.

import { THROTTLE_WORD } from './compare.js';
import {
  itemId, pathOf, punchItems, hasRuleIds, INCLUDED, SECTIONS, captureSettings, text, safeUrl, itemMarkdown, blockStatus,
  snapshot, dismissedList, blockLine, readBlock, visibleItemIds, recheckList, isLocalRecheck, pageError, itemStatus,
  earlierFix, localDate, usableItem, damagedItem,
} from './punchlist.js';

/** The path a site-wide item's ID is computed with. */
export const SITE_SCOPE = '*';

/** A site-wide item's ID: its plugin, rule and subject on SITE_SCOPE, the same whichever page it came from. */
export const siteItemId = (item) => itemId(item.plugin, item.rule, SITE_SCOPE, item.subject);

const keyOf = (it) => `${it.plugin}|${it.rule}|${it.subject || ''}`;
const pagePath = (page) => page.path || pathOf(page.url);
const lastRound = (set) => set.rounds?.[set.rounds.length - 1];
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The punch list of a site set: { pages (recorded, in set order, each with its own items), site (items on every
 * recorded page), recorded, notRecorded ({ path, name, reason }), capturedAt, settings (the first recorded page's
 * capture), ran (plugin ids that finished ok on every recorded page) }. `readings` ({ [page url]: Reading | null })
 * come from the set's last round. A finding is site-wide when at least two pages were recorded and each has exactly
 * one item with its plugin, rule and subject; its text comes from the first recorded page (the start page when it was).
 */
export function sitePunch(set, readings, { plugins = [] } = {}) {
  const entries = new Map((lastRound(set)?.readings || []).map((e) => [e.url, e]));
  const pages = [];
  const notRecorded = [];
  const recorded = [];
  for (const p of set.site?.pages || []) {
    const path = pagePath(p);
    const reading = readings[p.url];
    if (!reading) {
      notRecorded.push({ path, name: p.name, reason: entries.get(p.url)?.error || 'not recorded' });
      continue;
    }
    recorded.push(reading);
    pages.push({
      path, url: p.url, name: p.name, kind: p.kind, typeId: p.typeId, stands: (p.stands || []).map(pathOf),
      items: punchItems(reading, { plugins, path }),
    });
  }
  const site = [];
  if (pages.length >= 2) {
    // Keys found exactly once on every recorded page.
    const once = (page) => {
      const n = new Map();
      for (const it of page.items) n.set(keyOf(it), (n.get(keyOf(it)) || 0) + 1);
      return new Set([...n].filter(([, c]) => c === 1).map(([k]) => k));
    };
    const sets = pages.map(once);
    const shared = new Set([...sets[0]].filter((k) => sets.every((s) => s.has(k))));
    const paths = pages.map((p) => p.path);
    for (const it of pages[0].items) {
      if (!shared.has(keyOf(it))) continue;
      const id = siteItemId(it);
      site.push({ id, item: { ...it, id }, pages: paths });
    }
    for (const page of pages) page.items = page.items.filter((it) => !shared.has(keyOf(it)));
  }
  const first = recorded[0];
  return {
    pages, site, recorded: pages.length, notRecorded,
    capturedAt: first?.log._harplus?.capturedAt, settings: first ? captureSettings(first) : {}, ran: ranOnAll(recorded),
  };
}

/** Why this set can't export a site punch list (null when it can). */
export function siteBlocker(set, readings) {
  const recorded = (set.site?.pages || []).map((p) => readings[p.url]).filter(Boolean);
  if (!recorded.length) return 'Record these pages before exporting';
  if (!recorded.every(hasRuleIds)) return 'Record these pages again to export a punch list';
  return null;
}

/** The "How to use this list" section for a site: phase 1's, with --url as an origin, --only and page types. */
function howTo() {
  return [
    '## How to use this list',
    '',
    'HARgus saw these pages from outside and cannot see their source. Fix **Page** items and recheck locally; verify ' +
      '**Deploy** and **Timing** items after you deploy. Recheck a local production build (build, then preview): every ' +
      'recorded page is rechecked at its own path and query, swapping only scheme and host:',
    '',
    '`node <path-to-hargus>/cli/harplus.mjs recheck <this file> --url http://localhost:<port>`',
    '',
    '`--url` takes scheme and host only. Add `--only <path>` to recheck one page, `--local` if the host is not seen as ' +
      'local, `--settings <file>` for validator endpoints, keys and plugin options. Exit 0: nothing still there or new; ' +
      '1: something is, or a page could not be checked (it stays 1 until that page is checked); 2: no page could be checked.',
    '',
    'Site-wide items were found on every recorded page and are rechecked on each. A fix to a page type\'s template ' +
      'should clear the item on every page of that type: after it rechecks as fixed on the recorded page, spot-check ' +
      'one of the pages it stands for.',
    '',
    'Deleting an item line dismisses it for good; deleting a whole page section stops that page being rechecked. ' +
      'A page under **Not recorded** failed to record and is not rechecked: export a fresh list to include it. ' +
      'Setup, once, in the HARgus folder: `npm install` and `npx playwright install chromium`.',
  ];
}

/**
 * A site-wide item's status over its pages ({ [path]: status }): open while no page has been rechecked; fixed when
 * fixed on every page (since the latest fix); verify after deploy when every page is that or fixed; can't check when
 * no page is still there or unchecked and one can't be checked; else still there. Never fixed while any page is not.
 */
function siteStatus(byPage, paths) {
  const all = paths.map((p) => blockStatus(byPage?.[p]));
  const every = (...st) => all.every((s) => st.includes(s.status));
  if (!all.length || every('open')) return { status: 'open' };
  if (every('fixed')) {
    const since = all.map((s) => s.since || '').sort().at(-1);
    return { status: 'fixed', ...(since ? { since } : {}) };
  }
  if (every('deploy', 'fixed')) return { status: 'deploy' };
  if (every('deploy', 'fixed', 'cantcheck')) return all.find((s) => s.status === 'cantcheck');
  return { status: 'still' };
}

const SEEN_WORDS = { still: 'Still on', deploy: 'To verify after deploy on', cantcheck: 'Could not check on' };

/**
 * The "Seen on" line under a site-wide item: every page before a recheck; after one, fixed on all, or the pages
 * behind its status (not fixed when still there; verify after deploy or can't check otherwise).
 */
function seenOn(byPage, paths) {
  const { status } = siteStatus(byPage, paths);
  if (status === 'open') return `  - **Seen on:** all ${paths.length} recorded pages`;
  if (status === 'fixed') return `  - **Seen on:** Fixed on all ${plural(paths.length, 'page')}`;
  const left = paths.filter((p) => (status === 'still' ? blockStatus(byPage?.[p]).status !== 'fixed' : blockStatus(byPage?.[p]).status === status));
  return `  - **Seen on:** ${SEEN_WORDS[status]} ${left.length} of ${plural(paths.length, 'page')}: ${left.map((p) => `\`${safeUrl(p)}\``).join(', ')}`;
}

/** A new site-wide item from a recheck: an `added` entry { page: SITE_SCOPE, item, pages }. */
const isSiteAdd = (a) => a.page === SITE_SCOPE && Array.isArray(a.pages);

/** Items under High / Medium / When you have time sub-headings, empty sections left out. */
function bySeverity(items, line) {
  const out = [];
  for (const [sev, heading] of SECTIONS) {
    const list = items.filter((i) => i.severity === sev);
    if (list.length) out.push('', `### ${heading}`, '', ...list.map(line));
  }
  return out;
}

/** The plugin ids that finished ok on every recorded reading, sorted. */
function ranOnAll(readings) {
  const ok = (r) => new Set(Object.values(r.log._harplus?.plugins || {}).filter((p) => p?.status === 'ok' && p.id).map((p) => p.id));
  const [first, ...rest] = readings.map(ok);
  return first ? [...first].filter((id) => rest.every((s) => s.has(id))).sort() : [];
}

/**
 * The block a site punch list ends with (v 2, kind "site"). `statuses` ({ [id]: status }) and `siteStatuses`
 * ({ [id]: { [path]: status } }) are optional: every entry is open without them. `added` entries ({ page, item }) join
 * the page items as open; a new site-wide one ({ page: SITE_SCOPE, item, pages }) joins the site items, open on its
 * pages. Not-recorded pages are kept so a rewritten list still lists them. A page that could not be checked keeps the
 * reason as `unchecked` until it is next read.
 */
function siteBlock(set, punch, { url, statuses = {}, siteStatuses = {}, added = [], dismissed = [], dismissedPages = [] }) {
  const cov = set.site?.coverage || {};
  return {
    v: 2, kind: 'site', url, capturedAt: punch.capturedAt, settings: punch.settings, ran: punch.ran,
    coverage: { read: cov.read, linked: cov.linked, further: cov.further, types: typesRecorded(punch) },
    pages: punch.pages.map((p) => ({
      path: p.path, name: p.name, kind: p.kind, typeId: p.typeId, stands: p.stands, ...(p.unchecked ? { unchecked: p.unchecked } : {}),
    })),
    notRecorded: punch.notRecorded.map((n) => ({ path: n.path, name: n.name, reason: n.reason })),
    items: Object.fromEntries([
      ...punch.pages.flatMap((p) => p.items.map((i) => [i.id, { page: p.path, ...blockStatus(statuses[i.id]), item: snapshot(i) }])),
      ...added.filter((a) => !isSiteAdd(a)).map((a) => [a.item.id, { page: a.page, status: 'open', item: snapshot(a.item) }]),
    ]),
    site: Object.fromEntries([
      ...punch.site.map((s) => [s.id, {
        item: snapshot(s.item), pages: Object.fromEntries(s.pages.map((p) => [p, blockStatus(siteStatuses[s.id]?.[p])])),
      }]),
      ...added.filter(isSiteAdd).map((a) => [a.item.id, {
        item: snapshot(a.item), pages: Object.fromEntries(a.pages.map((p) => [p, { status: 'open' }])),
      }]),
    ]),
    dismissed: dismissedList(dismissed),
    dismissedPages: [...new Set(dismissedPages.filter((p) => typeof p === 'string'))],
  };
}

/** The page types the recorded pages cover (distinct type ids). */
const typesRecorded = (punch) => new Set(punch.pages.map((p) => p.typeId).filter((t) => t != null)).size;

const STANDS_SHOWN = 10;

/**
 * The site punch list as Markdown: header with coverage and counts, how to use it, `## Site-wide`, one `## <name>`
 * section per recorded page (identified by its "Recorded page:" line, not its name), `## Not recorded`,
 * `## New since last check`, `## Dismissed`, and the block as the last line. `baseUrl` keeps the list's own start URL
 * when the punch comes from a recheck of another host; `checkedAt` and `summary` add a "Rechecked" line; `added`
 * entries are { page: path, item }, or { page: SITE_SCOPE, item, pages } for a new site-wide item; `dismissed` (IDs or { id, title }) and `dismissedPages` (paths) are kept in the
 * block and listed under `## Dismissed`.
 * @param {any} set
 * @param {any} punch
 * @param {{ statuses?: Record<string, any>, siteStatuses?: Record<string, any>, added?: any[], dismissed?: any[], dismissedPages?: string[], checkedAt?: string, summary?: any, baseUrl?: string }} [opts]
 */
export function sitePunchMarkdown(set, punch, {
  statuses = {}, siteStatuses = {}, added = [], dismissed = [], dismissedPages = [], checkedAt, summary, baseUrl,
} = {}) {
  const startUrl = baseUrl || set.site?.startUrl || '';
  let host = startUrl;
  let origin = startUrl;
  try { ({ host, origin } = new URL(startUrl)); } catch { /* keep the raw string */ }
  const block = siteBlock(set, punch, { url: startUrl, statuses, siteStatuses, added, dismissed, dismissedPages });
  const s = block.settings;
  const pageItems = punch.pages.flatMap((p) => p.items);
  const every = [...punch.site.map((x) => x.item), ...pageItems];
  const counts = Object.fromEntries(INCLUDED.map((sev) => [sev, every.filter((i) => i.severity === sev).length]));
  const cov = block.coverage;
  const lines = [
    `# Site punch list: ${text(host)}`,
    '',
    `<${safeUrl(startUrl)}>`,
    '',
    `Recorded ${block.capturedAt ? new Date(block.capturedAt).toLocaleString() : 'at an unknown time'} · ${s.device} · ` +
      `${THROTTLE_WORD[s.throttle] ?? s.throttle} · ${plural(s.runs, 'run')}`,
    '',
    `Read ${cov.read ?? 0} of ${cov.linked ?? 0} pages linked from the starting page; ${plural(cov.types, 'page type')} recorded; ` +
      `${plural(punch.recorded, 'page')} recorded. Pages more than one click from the starting page were not looked at.`,
    '',
    `${plural(every.length, 'item')} (${counts.high} high / ${counts.medium} medium / ${counts.low} low): ` +
      `${punch.site.length} site-wide, the rest on ${plural(punch.recorded, 'page')}`,
    '',
    `Recheck: \`node <path-to-hargus>/cli/harplus.mjs recheck <this file> --url ${safeUrl(origin)}\``,
  ];
  if (checkedAt != null) lines.push('', `Rechecked ${new Date(checkedAt).toLocaleString()}${summary ? ` · ${text(summary)}` : ''}`);
  lines.push('', ...howTo());
  const startPage = punch.pages[0]?.url || startUrl;
  if (punch.site.length) {
    lines.push('', '## Site-wide', ...bySeverity(punch.site.map((x) => x.item), (it) => {
      const site = punch.site.find((x) => x.id === it.id);
      return `${itemMarkdown(it, startPage, siteStatus(siteStatuses[it.id], site.pages))}\n${seenOn(siteStatuses[it.id], site.pages)}`;
    }));
  }
  for (const p of punch.pages) {
    lines.push('', `## ${text(p.name) || text(p.path)}`, '', `Recorded page: \`${safeUrl(p.path)}\``);
    if (p.unchecked) lines.push('', `Could not be checked last time: ${text(p.unchecked)}`);
    if (p.stands.length) {
      const shown = p.stands.slice(0, STANDS_SHOWN).map((x) => `\`${safeUrl(x)}\``).join(', ');
      const more = p.stands.length - STANDS_SHOWN;
      lines.push('', `Stands for ${plural(p.stands.length, 'more page')}: ${shown}${more > 0 ? `, …and ${more} more` : ''}`);
    }
    if (!p.items.length) lines.push('', punch.site.length ? 'Nothing to fix here beyond the site-wide items.' : 'Nothing to fix here.');
    lines.push(...bySeverity(p.items, (it) => itemMarkdown(it, p.url, statuses[it.id])));
  }
  if (punch.notRecorded.length) {
    lines.push('', '## Not recorded', '', ...punch.notRecorded.map((n) => `- ${text(n.name)} (\`${safeUrl(n.path)}\`): ${text(n.reason)}`));
  }
  if (added.length) {
    const urlOf = (path) => punch.pages.find((p) => p.path === path)?.url || path;
    lines.push('', '## New since last check', '', ...added.map((a) => (isSiteAdd(a)
      ? `${itemMarkdown(a.item, startPage)}\n${seenOn(null, a.pages)}` : itemMarkdown(a.item, urlOf(a.page)))));
  }
  // Not checkbox lines: a dismissed ID listed here is never read back as an item.
  if (block.dismissed.length || block.dismissedPages.length) {
    lines.push('', '## Dismissed', '',
      ...block.dismissed.map((d) => `- \`${d.id}\`${d.title ? ` ${text(d.title)}` : ''}`),
      ...block.dismissedPages.map((p) => `- Page \`${safeUrl(p)}\``));
  }
  lines.push('', blockLine(block));
  return `${lines.join('\n')}\n`;
}

// ---- Read back and recheck ----

// The line naming a page section, as written or reformatted: a list bullet or quote mark before it, emphasis around
// the label, text after the path. The path is the first backticked token after the label.
const RECORDED_PAGE = /^\s*(?:[-*+>]\s+)*[*_]*Recorded page[*_]*:[*_]*\s*`([^`]*)`/i;
const PAGE_LINE_MISSING = 'page line missing';
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const originOf = (url) => {
  try { return new URL(String(url)).origin; } catch { return ''; }
};

const noSlash = (path) => {
  const [p, ...q] = String(path).split('?');
  return [p.replace(/\/+$/, '') || '/', ...q].join('?');
};

/**
 * The path and query a recheck reading of `path` ended on when that is another page (a redirect), else null. A
 * trailing-slash difference alone is the same page.
 */
export function redirectedTo(reading, path) {
  const t = reading?.log?._harplus?.target || {};
  const final = t.finalUrl || t.url;
  if (!final) return null;
  const end = pathOf(final);
  return noSlash(end) === noSlash(path) ? null : end;
}

/** Which punch list `md` is, from its block: 'page' (v 1), 'site' (v 2, kind site), or null. */
export function listKind(md) {
  const meta = readBlock(String(md ?? '').split('\n'));
  if (meta?.v === 1) return 'page';
  if (meta?.v === 2 && meta.kind === 'site') return 'site';
  return null;
}

/**
 * A site punch list read back: { meta (the block), visibleIds (IDs still on a checkbox line, as phase 1),
 * visiblePages (paths still on a "Recorded page:" line, as written) }; null when the block is missing, unreadable, or
 * not a v 2 site block. A page section is known only by its "Recorded page:" line: page names are free text.
 */
export function parseSitePunchList(md) {
  const lines = String(md ?? '').split('\n');
  const meta = readBlock(lines);
  if (!isObj(meta) || meta.v !== 2 || meta.kind !== 'site' || typeof meta.url !== 'string' || !meta.url) return null;
  if (!isObj(meta.items) || !isObj(meta.site) || !Array.isArray(meta.pages)) return null;
  const visiblePages = new Set();
  for (const line of lines) {
    const m = line.match(RECORDED_PAGE);
    if (m) visiblePages.add(m[1]);
  }
  return { meta, visibleIds: visibleItemIds(lines), visiblePages };
}

/**
 * The block's pages split into { live (still listed, in list order), dismissedPages (dismissed before, or whose
 * "Recorded page:" line and every item line are gone), damaged (live paths whose "Recorded page:" line is gone while
 * one of their items is still listed: an edit that lost the line, not a dismissal) }.
 */
function pagesOf({ meta, visiblePages, visibleIds }) {
  const before = new Set((Array.isArray(meta.dismissedPages) ? meta.dismissedPages : []).filter((p) => typeof p === 'string'));
  const listed = new Set(Object.entries(meta.items).filter(([id]) => visibleIds.has(id)).map(([, e]) => e?.page));
  const seen = new Set();
  const live = [];
  const dismissedPages = [...before];
  const damaged = new Set();
  for (const p of meta.pages) {
    if (!isObj(p) || typeof p.path !== 'string' || !p.path.startsWith('/') || p.path.startsWith('//') || p.path.startsWith('/\\') ||
        seen.has(p.path) || before.has(p.path)) continue;
    seen.add(p.path);
    if (visiblePages.has(safeUrl(p.path))) live.push(p);
    else if (listed.has(p.path)) { live.push(p); damaged.add(p.path); }
    else dismissedPages.push(p.path);
  }
  return { live, dismissedPages, damaged };
}

/**
 * The paths a recheck records: the list's pages neither dismissed nor damaged (a damaged page reads can't check and
 * gets its line back when the list is rewritten); with `only`, that one path (or an error).
 * @param {any} list
 * @param {{ only?: string }} [opts]
 */
export function pagesToCheck(list, { only } = {}) {
  const { live, damaged } = pagesOf(list);
  const paths = live.map((p) => p.path).filter((p) => !damaged.has(p));
  if (only == null) return { paths };
  if (damaged.has(only)) return { paths: [], error: `the "Recorded page" line of ${only} is missing: recheck the whole list to restore it` };
  return paths.includes(only) ? { paths: [only] } : { paths: [], error: `no page ${only} in this list` };
}

/** Can't check for `reason`, keeping an earlier fix's date. */
const cantCheck = (reason, prev) => {
  const since = earlierFix(prev);
  return { status: 'cantcheck', reason, ...(since ? { since } : {}) };
};

/**
 * Merges a parsed site list with new readings, `results` ({ [path]: { reading } | { error } }), taken at `base`
 * (scheme and host; default the list's). Page items go through phase 1's recheckList per page (url = base + path, IDs
 * on the page's path); a page with an error (or a reading pageError rejects) marks its items can't check and is
 * remembered as unchecked (`unchecked`: the reason, in the block and under its heading) until a later run reads it; a
 * page whose "Recorded page:" line was lost is treated the same; a page not in `results`, or not `only`, keeps every
 * stored status and its unchecked mark. Site-wide items keep one status per page: still when the page
 * has the finding, else what phase 1 gives a missing item; never demoted to page items, and never added back to a page.
 * A finding new on every listed page, all read without error (at least two, without `only`), is one new site-wide
 * item ({ page: SITE_SCOPE, item, pages }); others are new under their page ({ page, item }). A damaged entry (a site
 * item without listed pages, a page item on an unknown page) is kept as can't check, never dropped or fixed. Returns what sitePunchMarkdown takes: { set (its
 * start URL and coverage), punch, statuses, siteStatuses, added, dismissed, dismissedPages, summary, exitCode }.
 * exitCode 1 when any item, or any page of a site-wide item, is still there or unchecked, anything is new, or any
 * listed page could not be checked (this run or, not read since, an earlier one); else 0.
 * @param {any} list
 * @param {Record<string, any>} [results]
 * @param {{ base?: string, local?: boolean, now?: number, plugins?: any[], held?: Record<string, string>, only?: string }} [opts]
 */
export function recheckSite(list, results = {}, { base, local = false, now = Date.now(), plugins = [], held = {}, only } = {}) {
  const { meta, visibleIds } = list;
  const today = localDate(now);
  const listOrigin = originOf(meta.url);
  const checkOrigin = originOf(base) || listOrigin;
  const isLocal = isLocalRecheck(meta.url, `${checkOrigin}/`, local);
  const { live, dismissedPages, damaged } = pagesOf(list);
  const livePaths = live.map((p) => p.path);
  const dismissed = new Map(dismissedList(meta.dismissed).map((d) => [d.id, d.title]));
  const titleOf = (entry) => (typeof entry?.item?.title === 'string' ? entry.item.title : '');
  const siteEntries = Object.entries(meta.site);
  const storedPages = (entry) => (isObj(entry?.pages) ? Object.keys(entry.pages) : []);
  // The site-wide keys each page answers for: only the site items stored with that page.
  const siteKeysOn = (path) => new Set(siteEntries.filter(([, e]) => usableItem(e?.item) && storedPages(e).includes(path))
    .map(([, e]) => keyOf(e.item)));

  // What each page rechecked this run gave: { reading, counts (findings per key) } or { error }.
  const checked = new Map();
  for (const path of livePaths) {
    if (damaged.has(path)) { checked.set(path, { error: PAGE_LINE_MISSING }); continue; }
    const r = only == null || path === only ? results?.[path] : null;
    if (!isObj(r)) continue;
    const error = r.error ? String(r.error) : r.reading ? pageError(r.reading) : 'no reading';
    if (error) { checked.set(path, { error }); continue; }
    const counts = new Map();
    for (const it of punchItems(r.reading, { plugins, path })) counts.set(keyOf(it), (counts.get(keyOf(it)) || 0) + 1);
    checked.set(path, { reading: r.reading, counts });
  }

  const pages = [];
  const statuses = {};
  const addedOn = new Map();
  for (const p of live) {
    const entries = Object.fromEntries(Object.entries(meta.items).filter(([, e]) => e?.page === p.path));
    const c = checked.get(p.path);
    const items = [];
    if (c?.reading) {
      const view = {
        meta: { v: 1, url: listOrigin + p.path, path: p.path, items: entries, dismissed: [...dismissed].map(([id, title]) => ({ id, title })) },
        visibleIds,
      };
      const out = recheckList(view, c.reading, { url: checkOrigin + p.path, path: p.path, local, now, plugins, held });
      for (const d of out.dismissed) if (!dismissed.has(d.id)) dismissed.set(d.id, d.title);
      items.push(...out.items);
      Object.assign(statuses, out.statuses);
      const siteKeys = siteKeysOn(p.path);
      addedOn.set(p.path, out.added.filter((i) => !siteKeys.has(keyOf(i)) && !dismissed.has(siteItemId(i))));
    } else {
      for (const [id, entry] of Object.entries(entries)) {
        if (dismissed.has(id)) continue;
        if (!visibleIds.has(id)) { dismissed.set(id, titleOf(entry)); continue; }
        const ok = usableItem(entry?.item);
        const prev = blockStatus(isObj(entry) ? entry : null);
        items.push(ok ? { id, ...entry.item } : damagedItem(id, entry?.item));
        statuses[id] = c ? cantCheck(ok ? c.error : 'list entry damaged', prev) : prev;
      }
    }
    // Not checked this run: the reason; read this run: cleared; not asked for: what the list held.
    const unchecked = c ? c.error : typeof p.unchecked === 'string' && p.unchecked ? p.unchecked : undefined;
    pages.push({
      path: p.path, url: listOrigin + p.path, name: p.name, kind: p.kind, typeId: p.typeId,
      stands: Array.isArray(p.stands) ? p.stands : [], items, ...(unchecked ? { unchecked } : {}),
    });
  }
  // A page item whose page is neither listed nor dismissed is damaged: kept, as can't check, under the first page. Its
  // stand-in (no plugin) stays damaged on every later recheck, so it can never read fixed.
  const known = new Set([...livePaths, ...dismissedPages]);
  for (const [id, entry] of Object.entries(meta.items)) {
    if (!pages.length || (typeof entry?.page === 'string' && known.has(entry.page)) || dismissed.has(id)) continue;
    if (!visibleIds.has(id)) { dismissed.set(id, titleOf(entry)); continue; }
    pages[0].items.push(damagedItem(id, entry?.item));
    statuses[id] = cantCheck('list entry damaged', blockStatus(isObj(entry) ? entry : null));
  }

  const site = [];
  const siteStatuses = {};
  for (const [id, entry] of siteEntries) {
    if (dismissed.has(id)) continue;
    if (!visibleIds.has(id)) { dismissed.set(id, titleOf(entry)); continue; }
    const stored = isObj(entry?.pages) ? entry.pages : {};
    const was = storedPages(entry);
    if (was.length && was.every((p) => dismissedPages.includes(p))) continue; // every page it was on is dismissed
    let paths = livePaths.filter((p) => Object.hasOwn(stored, p));
    // Its pages are missing or none is listed: damaged, kept as can't check on every listed page.
    const lost = !paths.length;
    if (lost) paths = livePaths;
    if (!paths.length) continue;
    const ok = usableItem(entry?.item);
    const item = ok ? { id, ...entry.item } : damagedItem(id, entry?.item);
    const byPage = {};
    for (const path of paths) {
      const prev = blockStatus(stored[path]);
      const c = checked.get(path);
      if (lost) byPage[path] = cantCheck('list entry damaged', prev);
      else if (!c) byPage[path] = prev;
      else if (c.error || !ok) byPage[path] = cantCheck(c.error || 'list entry damaged', prev);
      else byPage[path] = itemStatus(c.reading, item, { hit: c.counts.has(keyOf(item)), isLocal, held, fixedSince: earlierFix(prev), today });
    }
    site.push({ id, item, pages: paths });
    siteStatuses[id] = byPage;
  }

  // New findings: one site-wide item when new, once, on every listed page, each read without error this run (two or
  // more); otherwise new under each page that has it. A page not read could still have it.
  const added = [];
  const read = livePaths.filter((p) => checked.get(p)?.reading);
  if (only == null && read.length >= 2 && read.length === livePaths.length) {
    for (const it of addedOn.get(read[0])) {
      const k = keyOf(it);
      if (!read.every((p) => checked.get(p).counts.get(k) === 1 && addedOn.get(p).some((x) => keyOf(x) === k))) continue;
      added.push({ page: SITE_SCOPE, item: { ...it, id: siteItemId(it) }, pages: read });
      for (const p of read) addedOn.set(p, addedOn.get(p).filter((x) => keyOf(x) !== k));
    }
  }
  for (const p of livePaths) for (const item of addedOn.get(p) || []) added.push({ page: p, item });

  // Each site-wide item counts once, under its overall status; an unchecked (open) entry counts as still there.
  const all = [...Object.values(statuses), ...site.map((s) => siteStatus(siteStatuses[s.id], s.pages))]
    .map((s) => (s.status === 'open' ? 'still' : s.status));
  const count = (st) => all.filter((s) => s === st).length;
  const cant = count('cantcheck');
  const gone = dismissed.size + dismissedPages.length;
  const summary = `${plural(all.length, 'item')} on ${plural(live.length, 'page')}: ${count('fixed')} fixed, ` +
    `${count('still')} still there, ${count('deploy')} verify after deploy${cant ? `, ${cant} can't check` : ''}; ` +
    `${added.length} new${gone ? `; ${gone} dismissed` : ''}${only != null ? ` · rechecked 1 of ${plural(live.length, 'page')}` : ''}`;
  const unfinished = (s) => s.status === 'still' || s.status === 'open';
  const exitCode = Object.values(statuses).some(unfinished) ||
    Object.values(siteStatuses).some((byPage) => Object.values(byPage).some(unfinished)) || added.length ||
    pages.some((p) => p.unchecked) ? 1 : 0;

  const cov = isObj(meta.coverage) ? meta.coverage : {};
  const notRecorded = (Array.isArray(meta.notRecorded) ? meta.notRecorded : [])
    .filter((n) => isObj(n) && typeof n.path === 'string').map((n) => ({ path: n.path, name: n.name, reason: n.reason }));
  return {
    set: { site: { startUrl: meta.url, coverage: { read: cov.read, linked: cov.linked, further: cov.further } } },
    punch: {
      pages, site, recorded: live.length, notRecorded, capturedAt: meta.capturedAt,
      settings: isObj(meta.settings) ? meta.settings : {}, ran: Array.isArray(meta.ran) ? meta.ran : [],
    },
    statuses, siteStatuses, added, dismissed: [...dismissed].map(([id, title]) => ({ id, title })), dismissedPages, summary, exitCode,
  };
}
