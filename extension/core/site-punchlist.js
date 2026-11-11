// Site punch list: one site set's recorded pages as a single Markdown checklist. Findings every recorded page shares
// become site-wide items (IDs scoped "*" instead of a path); the rest stay under their page. Pure; built on punchlist.js.

import { THROTTLE_WORD } from './compare.js';
import {
  itemId, pathOf, punchItems, hasRuleIds, INCLUDED, SECTIONS, captureSettings, text, safeUrl, itemMarkdown, blockStatus,
  snapshot, dismissedList, blockLine,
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
      '1: something is; 2: could not check.',
    '',
    'Site-wide items were found on every recorded page and are rechecked on each. A fix to a page type\'s template ' +
      'should clear the item on every page of that type: after it rechecks as fixed on the recorded page, spot-check ' +
      'one of the pages it stands for.',
    '',
    'Deleting an item line dismisses it for good; deleting a whole page section stops that page being rechecked. ' +
      'Setup, once, in the HARgus folder: `npm install` and `npx playwright install chromium`.',
  ];
}

/**
 * A site-wide item's status over its pages ({ [path]: status }), for its checkbox line: fixed when fixed everywhere
 * (since the latest fix), else still, can't check or verify after deploy when any page is, else open.
 */
function siteStatus(byPage, paths) {
  const all = paths.map((p) => blockStatus(byPage?.[p]));
  if (all.length && all.every((s) => s.status === 'fixed')) {
    const since = all.map((s) => s.since || '').sort().at(-1);
    return { status: 'fixed', ...(since ? { since } : {}) };
  }
  return ['still', 'cantcheck', 'deploy'].map((st) => all.find((s) => s.status === st)).find(Boolean) || { status: 'open' };
}

/** The "Seen on" line under a site-wide item: every page before a recheck, the pages it is still on after one. */
function seenOn(byPage, paths) {
  const checked = paths.some((p) => blockStatus(byPage?.[p]).status !== 'open');
  if (!checked) return `  - **Seen on:** all ${paths.length} recorded pages`;
  const still = paths.filter((p) => blockStatus(byPage?.[p]).status === 'still');
  return `  - **Seen on:** Still on ${still.length} of ${paths.length} pages${still.length ? `: ${still.map((p) => `\`${safeUrl(p)}\``).join(', ')}` : ''}`;
}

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
 * the page items as open.
 */
function siteBlock(set, punch, { url, statuses = {}, siteStatuses = {}, added = [], dismissed = [], dismissedPages = [] }) {
  const cov = set.site?.coverage || {};
  return {
    v: 2, kind: 'site', url, capturedAt: punch.capturedAt, settings: punch.settings, ran: punch.ran,
    coverage: { read: cov.read, linked: cov.linked, further: cov.further, types: typesRecorded(punch) },
    pages: punch.pages.map((p) => ({ path: p.path, name: p.name, kind: p.kind, typeId: p.typeId, stands: p.stands })),
    items: Object.fromEntries([
      ...punch.pages.flatMap((p) => p.items.map((i) => [i.id, { page: p.path, ...blockStatus(statuses[i.id]), item: snapshot(i) }])),
      ...added.map((a) => [a.item.id, { page: a.page, status: 'open', item: snapshot(a.item) }]),
    ]),
    site: Object.fromEntries(punch.site.map((s) => [s.id, {
      item: snapshot(s.item), pages: Object.fromEntries(s.pages.map((p) => [p, blockStatus(siteStatuses[s.id]?.[p])])),
    }])),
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
 * entries are { page: path, item }; `dismissed` (IDs or { id, title }) and `dismissedPages` (paths) are kept in the
 * block and listed under `## Dismissed`.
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
  if (punch.site.length) {
    const startPage = punch.pages[0]?.url || startUrl;
    lines.push('', '## Site-wide', ...bySeverity(punch.site.map((x) => x.item), (it) => {
      const site = punch.site.find((x) => x.id === it.id);
      return `${itemMarkdown(it, startPage, siteStatus(siteStatuses[it.id], site.pages))}\n${seenOn(siteStatuses[it.id], site.pages)}`;
    }));
  }
  for (const p of punch.pages) {
    lines.push('', `## ${text(p.name)}`, '', `Recorded page: \`${safeUrl(p.path)}\``);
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
    lines.push('', '## New since last check', '', ...added.map((a) => itemMarkdown(a.item, urlOf(a.page))));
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
