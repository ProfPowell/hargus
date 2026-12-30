import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pluginReading } from './helpers.mjs';
import { newSiteSet } from '../extension/core/sets.js';
import { itemId, BLOCK_LINE, blockLine, punchItems, punchMarkdown, parsePunchList } from '../extension/core/punchlist.js';
import {
  SITE_SCOPE, siteItemId, sitePunch, sitePunchMarkdown, siteBlocker, listKind, parseSitePunchList, pagesToCheck, recheckSite,
  redirectedTo,
} from '../extension/core/site-punchlist.js';

const ORIGIN = 'https://shop.example';
const hsts = { id: 'missing-hsts', severity: 'medium', category: 'security', title: 'No HSTS header' };
const big = { id: 'big', severity: 'high', category: 'quality', title: 'Big CSS' };
const tiny = { id: 'tiny-text', severity: 'low', category: 'accessibility', title: 'Tiny text' };
const small = { id: 'small-targets', severity: 'low', category: 'accessibility', title: 'Small targets' };

const stands = Array.from({ length: 27 }, (_, i) => `${ORIGIN}/products/p${i + 1}`);
const PAGES = [
  { url: `${ORIGIN}/products/a`, path: '/products/a', name: 'Product page', kind: 'content', typeId: 't1', stands },
  { url: `${ORIGIN}/`, path: '/', name: 'Home', kind: 'section', typeId: null, stands: [], start: true },
  { url: `${ORIGIN}/about`, path: '/about', name: 'About', kind: 'content', typeId: null, stands: [] },
];

/**
 * A site set of PAGES with one done round, and its readings: `found` maps a path to its plugin results
 * ({ id: { area?, findings } }); a path mapped to null was not recorded (its round entry failed with `error`).
 */
function site(found, { pages = PAGES, error } = {}) {
  const set = newSiteSet({
    name: 'shop.example', startUrl: `${ORIGIN}/`, settings: { device: 'desktop', throttle: 'none', runs: 1 }, pages,
    coverage: { read: 12, linked: 40, further: 3 },
  }, 1_760_000_000_000);
  const readings = {};
  const entries = set.site.pages.map((p) => {
    const plugins = found[p.path];
    readings[p.url] = plugins ? pluginReading(p.url, plugins) : null;
    return plugins ? { url: p.url, id: `r${p.path}`, error: null, state: 'done' }
      : { url: p.url, id: null, error: error ?? null, state: error ? 'failed' : 'waiting' };
  });
  return { set: { ...set, rounds: [{ at: 1_760_000_000_000, state: 'done', readings: entries }] }, readings };
}

const all = (plugins) => Object.fromEntries(PAGES.map((p) => [p.path, plugins]));
const blockOf = (md) => {
  const last = md.trimEnd().split('\n').at(-1);
  return JSON.parse(last.match(BLOCK_LINE)[1]);
};

test('a finding on every recorded page is one site item, gone from each page', () => {
  const { set, readings } = site(all({ security: { area: 'security', findings: [hsts] }, css: { findings: [big] } }));
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.equal(punch.recorded, 3);
  assert.equal(punch.site.length, 2);
  const s = punch.site.find((x) => x.item.rule === 'missing-hsts');
  assert.equal(s.id, siteItemId(s.item));
  assert.equal(s.item.id, s.id);
  assert.deepEqual(s.pages, ['/', '/products/a', '/about']);
  for (const p of punch.pages) assert.equal(p.items.length, 0);
});

test('a finding on 2 of 3 pages stays on both pages', () => {
  const { set, readings } = site({
    '/': { security: { area: 'security', findings: [hsts] } },
    '/products/a': { security: { area: 'security', findings: [hsts] } },
    '/about': { css: { findings: [big] } },
  });
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.deepEqual(punch.site, []);
  const by = Object.fromEntries(punch.pages.map((p) => [p.path, p.items.map((i) => i.rule)]));
  assert.deepEqual(by, { '/': ['missing-hsts'], '/products/a': ['missing-hsts'], '/about': ['big'] });
  assert.equal(punch.pages[0].items[0].id, itemId('security', 'missing-hsts', '/'));
});

test('pages keep the set order (start, types, singles) and stands become paths', () => {
  const { set, readings } = site(all({ css: { findings: [] } }));
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.deepEqual(punch.pages.map((p) => p.path), ['/', '/products/a', '/about']);
  const product = punch.pages[1];
  assert.equal(product.stands.length, 27);
  assert.equal(product.stands[0], '/products/p1');
  assert.deepEqual([product.name, product.kind, product.typeId, product.url], ['Product page', 'content', 't1', `${ORIGIN}/products/a`]);
});

test('a rule firing twice on a page with the same subject is never site-wide', () => {
  const dup = (title) => ({ id: 'dup', severity: 'low', category: 'quality', title });
  const { set, readings } = site(all({ css: { findings: [dup('One'), dup('Two')] } }));
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.deepEqual(punch.site, []);
  for (const p of punch.pages) assert.equal(p.items.length, 2);
});

test('one recorded page: no site-wide items', () => {
  const { set, readings } = site({ '/': { security: { area: 'security', findings: [hsts] } } });
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.deepEqual(punch.site, []);
  assert.equal(punch.recorded, 1);
  assert.equal(punch.pages[0].items.length, 1);
});

test('a page not recorded goes to notRecorded; site-wide comes from the rest', () => {
  const { set, readings } = site({
    '/': { security: { area: 'security', findings: [hsts] } },
    '/products/a': { security: { area: 'security', findings: [hsts] } },
    '/about': null,
  }, { error: 'timed out' });
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.deepEqual(punch.notRecorded, [{ path: '/about', name: 'About', reason: 'timed out' }]);
  assert.equal(punch.recorded, 2);
  assert.equal(punch.site.length, 1);
  assert.deepEqual(punch.site[0].pages, ['/', '/products/a']);
  assert.deepEqual(punch.pages.map((p) => p.path), ['/', '/products/a']);
  const quiet = site({ '/': { css: { findings: [] } }, '/products/a': { css: { findings: [] } }, '/about': null });
  assert.equal(sitePunch(quiet.set, quiet.readings, { plugins: [] }).notRecorded[0].reason, 'not recorded');
});

test('the start page failing: the site item comes from the first recorded page', () => {
  const { set, readings } = site({
    '/': null,
    '/products/a': { security: { area: 'security', findings: [{ ...hsts, title: 'From product' }] } },
    '/about': { security: { area: 'security', findings: [{ ...hsts, title: 'From about' }] } },
  });
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.equal(punch.site[0].item.title, 'From product');
});

test('siteItemId: the same for one finding on two paths, unlike either page id', () => {
  const a = { plugin: 'security', rule: 'missing-hsts', id: itemId('security', 'missing-hsts', '/a') };
  const b = { plugin: 'security', rule: 'missing-hsts', id: itemId('security', 'missing-hsts', '/b') };
  assert.equal(SITE_SCOPE, '*');
  assert.equal(siteItemId(a), siteItemId(b));
  assert.equal(siteItemId(a), itemId('security', 'missing-hsts', '*'));
  assert.notEqual(siteItemId(a), a.id);
  assert.notEqual(siteItemId(a), b.id);
  assert.notEqual(siteItemId({ ...a, subject: 'x' }), siteItemId(a), 'the subject counts');
});

test('info and remote-plugin findings are left out', () => {
  const info = { id: 'fyi', severity: 'info', category: 'security', title: 'FYI' };
  const { set, readings } = site(all({
    security: { area: 'security', findings: [info] },
    'remote:x': { findings: [{ id: 'r', severity: 'high', category: 'quality', title: 'Remote' }] },
  }));
  const punch = sitePunch(set, readings, { plugins: [] });
  assert.deepEqual(punch.site, []);
  for (const p of punch.pages) assert.deepEqual(p.items, []);
});

test('sitePunchMarkdown: header, sections in order, page lines, block', () => {
  const { set, readings } = site({
    '/': { security: { area: 'security', findings: [hsts] }, css: { findings: [tiny] } },
    '/products/a': { security: { area: 'security', findings: [hsts] }, css: { findings: [big, tiny, small] } },
    '/about': null,
  }, { error: 'timed out' });
  const punch = sitePunch(set, readings, { plugins: [] });
  const md = sitePunchMarkdown(set, punch);
  const lines = md.split('\n');
  assert.equal(lines[0], '# Site punch list: shop.example');
  assert.ok(md.includes(`<${ORIGIN}/>`));
  assert.match(md, /\nRecorded .+ · desktop · no throttling · 1 run\n/);
  assert.ok(md.includes('Read 12 of 40 pages linked from the starting page; 1 page type recorded; 2 pages recorded. ' +
    'Pages more than one click from the starting page were not looked at.'));
  assert.ok(md.includes('4 items (1 high / 1 medium / 2 low): 2 site-wide, the rest on 2 pages'));
  assert.ok(md.includes(`Recheck: \`node <path-to-hargus>/cli/harplus.mjs recheck <this file> --url ${ORIGIN}\``));
  assert.ok(md.includes('A fix to a page type\'s template should clear the item on every page of that type: after it rechecks ' +
    'as fixed on the recorded page, spot-check one of the pages it stands for.'));
  assert.match(md, /--only <path>/);
  assert.ok(md.includes('1: something is, or a page could not be checked (it stays 1 until that page is checked); 2: no page could be checked.'));
  assert.ok(md.includes('A page under **Not recorded** failed to record and is not rechecked: export a fresh list to include it.'));
  const order = ['## How to use this list', '## Site-wide', '## Home', '## Product page', '## Not recorded'].map((h) => md.indexOf(`\n${h}\n`));
  assert.ok(order.every((i) => i > 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(md.includes('Recorded page: `/products/a`'));
  assert.ok(md.includes('  - **Seen on:** all 2 recorded pages'));
  const standsLine = lines.find((l) => l.startsWith('Stands for'));
  assert.match(standsLine, /^Stands for 27 more pages: /);
  assert.equal((standsLine.match(/`\/products\/p\d+`/g) || []).length, 10);
  assert.match(standsLine, /, …and 17 more$/);
  assert.match(md, /## Not recorded\n\n- About \(`\/about`\): timed out/);
  // Within a page: High before When you have time.
  const product = md.slice(md.indexOf('\n## Product page\n'), md.indexOf('\n## Not recorded\n'));
  assert.ok(product.indexOf('Big CSS') < product.indexOf('Small targets'));
  assert.ok(!product.includes('Tiny text'), 'site-wide items are not repeated on the page');
  assert.ok(product.indexOf('### High') < product.indexOf('### When you have time'));
  assert.ok(!md.includes('## New since last check') && !md.includes('## Dismissed'));

  const block = blockOf(md);
  assert.equal(block.v, 2);
  assert.equal(block.kind, 'site');
  assert.equal(block.url, `${ORIGIN}/`);
  assert.deepEqual(block.coverage, { read: 12, linked: 40, further: 3, types: 1 });
  assert.deepEqual(block.ran, ['css', 'security']);
  assert.deepEqual(block.pages.map((p) => p.path), ['/', '/products/a']);
  assert.equal(block.pages[1].stands.length, 27);
  assert.equal(block.pages[1].typeId, 't1');
  const pageIds = Object.keys(block.items);
  assert.equal(pageIds.length, 2);
  assert.ok(pageIds.every((id) => block.items[id].status === 'open'));
  assert.equal(block.items[itemId('css', 'big', '/products/a')].page, '/products/a');
  const sid = siteItemId({ plugin: 'security', rule: 'missing-hsts' });
  assert.deepEqual(block.site[sid].pages, { '/': { status: 'open' }, '/products/a': { status: 'open' } });
  assert.equal(block.site[sid].item.title, 'No HSTS header');
  assert.equal(block.site[sid].item.id, undefined);
  assert.deepEqual(block.dismissed, []);
  assert.deepEqual(block.dismissedPages, []);
});

test('sitePunchMarkdown: ran keeps plugins that finished ok on every recorded page', () => {
  const { set, readings } = site(all({ security: { area: 'security', findings: [] }, css: { findings: [] } }));
  readings[`${ORIGIN}/about`].log._harplus.plugins.css.status = 'error';
  const md = sitePunchMarkdown(set, sitePunch(set, readings, { plugins: [] }));
  assert.deepEqual(blockOf(md).ran, ['security']);
});

test('sitePunchMarkdown: after a recheck, Still on K of N pages, statuses, new and dismissed', () => {
  const { set, readings } = site(all({ security: { area: 'security', findings: [hsts] }, css: { findings: [big] } }));
  const punch = sitePunch(set, readings, { plugins: [] });
  const sid = punch.site.find((s) => s.item.rule === 'missing-hsts').id;
  const added = { page: '/about', item: { ...punch.site[0].item, id: itemId('css', 'new', '/about'), rule: 'new', title: 'New thing' } };
  const md = sitePunchMarkdown(set, punch, {
    siteStatuses: { [sid]: { '/': { status: 'fixed', since: '2026-11-10' }, '/products/a': { status: 'still' }, '/about': { status: 'still' } } },
    added: [added], dismissed: [{ id: itemId('css', 'old', '/'), title: 'Old thing' }], dismissedPages: ['/gone'],
    checkedAt: 1_760_000_000_000, summary: '2 items',
  });
  assert.ok(md.includes('  - **Seen on:** Still on 2 of 3 pages: `/products/a`, `/about`'));
  assert.match(md, /\nRechecked .+ · 2 items\n/);
  assert.match(md, /## New since last check\n\n- \[ \] \*\*New thing\*\*/);
  assert.match(md, /## Dismissed\n\n- `HG-[0-9a-f]{8}` Old thing\n- Page `\/gone`/);
  const block = blockOf(md);
  assert.deepEqual(block.site[sid].pages['/'], { status: 'fixed', since: '2026-11-10' });
  assert.equal(block.items[added.item.id].page, '/about');
  assert.equal(block.items[added.item.id].status, 'open');
  assert.deepEqual(block.dismissedPages, ['/gone']);
});

test('a page name with markup: heading inert, block line intact, name round-trips', () => {
  const name = 'A `b` --> <c>\nd';
  const pages = PAGES.map((p) => (p.path === '/about' ? { ...p, name } : p));
  const { set, readings } = site(all({ css: { findings: [big] } }), { pages });
  const md = sitePunchMarkdown(set, sitePunch(set, readings, { plugins: [] }));
  assert.ok(md.includes('\n## A \\`b\\` --> \\<c> d\n'));
  const last = md.trimEnd().split('\n').at(-1);
  assert.match(last, BLOCK_LINE);
  assert.equal(blockOf(md).pages.find((p) => p.path === '/about').name, name);
});

test('siteBlocker: nothing recorded, or a reading without rule ids', () => {
  const none = site({ '/': null, '/products/a': null, '/about': null });
  assert.equal(siteBlocker(none.set, none.readings), 'Record these pages before exporting');
  const old = site(all({ css: { findings: [{ severity: 'high', category: 'quality', title: 'No id' }] } }));
  assert.equal(siteBlocker(old.set, old.readings), 'Record these pages again to export a punch list');
  const ok = site(all({ css: { findings: [big] } }));
  assert.equal(siteBlocker(ok.set, ok.readings), null);
});

// ---- Read back and recheck ----

const NOW = new Date(2026, 10, 10, 12).getTime();
const LATER = new Date(2026, 10, 12, 12).getTime();
const fresh = { id: 'fresh', severity: 'medium', category: 'quality', title: 'Fresh problem' };
const cache = { id: 'no-cache', severity: 'low', category: 'security', title: 'No caching' };
const SEC = (...f) => ({ area: 'security', findings: f });
const CSS = (...f) => ({ area: 'content', findings: f }); // a content-area plugin: Page items
/** The exported list: HSTS on every page (site-wide), Big CSS on two pages, Small targets and No caching on one each. */
const BASE = {
  '/': { security: SEC(hsts), css: CSS(big) },
  '/products/a': { security: SEC(hsts), css: CSS(big, small) },
  '/about': { security: SEC(hsts, cache), css: CSS() },
};
const noHsts = (found) => Object.fromEntries(Object.entries(found).map(([p, pl]) => [p, { ...pl, security: SEC(...pl.security.findings.filter((f) => f !== hsts)) }]));

function exported(found = BASE, opts) {
  const { set, readings } = site(found, opts);
  return sitePunchMarkdown(set, sitePunch(set, readings, { plugins: [] }));
}
/** A new reading of `path` on `origin` whose main document answered `status`. */
function newReading(path, plugins, { origin = ORIGIN, status = 200 } = {}) {
  const r = pluginReading(`${origin}${path}`, plugins);
  r.log.entries.push({ _resourceType: 'document', request: { method: 'GET', url: `${origin}${path}` }, response: { status } });
  return r;
}
const results = (byPath, opts) => Object.fromEntries(Object.entries(byPath).map(([p, pl]) => [p, { reading: newReading(p, pl, opts) }]));
const recheck = (md, res, opts = {}) => recheckSite(parseSitePunchList(md), res, { base: ORIGIN, now: NOW, plugins: [], ...opts });
/** The rechecked list as Markdown, as the CLI will write it. */
const written = (out, now = NOW) => sitePunchMarkdown(out.set, out.punch, {
  statuses: out.statuses, siteStatuses: out.siteStatuses, added: out.added, dismissed: out.dismissed,
  dismissedPages: out.dismissedPages, checkedAt: now, summary: out.summary,
});
const SID = siteItemId({ plugin: 'security', rule: 'missing-hsts' });
const lineWith = (md, id) => md.split('\n').find((l) => l.startsWith('- [') && l.includes(`\`${id}\``));
/** `md` without the whole section of the page recorded at `path`: its heading, its "Recorded page" line and its items. */
const cutPage = (md, path) => {
  const lines = md.split('\n');
  const at = lines.indexOf(`Recorded page: \`${path}\``);
  const from = lines.findLastIndex((l, i) => i < at && l.startsWith('## '));
  const to = lines.findIndex((l, i) => i > at && (l.startsWith('## ') || BLOCK_LINE.test(l)));
  return [...lines.slice(0, from), ...lines.slice(to)].join('\n');
};

test('recheck, unchanged: nothing fixed or new, exit 1, the same IDs written back', () => {
  const md = exported();
  const out = recheck(md, results(BASE));
  assert.equal(out.exitCode, 1);
  assert.deepEqual(out.added, []);
  assert.ok(Object.values(out.statuses).every((s) => s.status === 'still'));
  assert.deepEqual(Object.values(out.siteStatuses[SID]).map((s) => s.status), ['still', 'still', 'still']);
  assert.equal(out.summary, '5 items on 3 pages: 0 fixed, 5 still there, 0 verify after deploy; 0 new');
  const before = blockOf(md);
  const after = blockOf(written(out));
  assert.deepEqual(Object.keys(after.items).sort(), Object.keys(before.items).sort());
  assert.deepEqual(Object.keys(after.site), Object.keys(before.site));
  assert.deepEqual(after.pages, before.pages);
});

test('recheck: a site item gone from 1 of 3 pages is still there; gone from all 3 is fixed today', () => {
  const md = exported();
  const one = recheck(md, results({ ...BASE, '/about': { security: SEC(cache), css: CSS() } }));
  assert.deepEqual(one.siteStatuses[SID], {
    '/': { status: 'still' }, '/products/a': { status: 'still' }, '/about': { status: 'fixed', since: '2026-11-10' },
  });
  assert.match(one.summary, /: 0 fixed, 5 still there/);
  const md1 = written(one);
  assert.ok(md1.includes('  - **Seen on:** Still on 2 of 3 pages: `/`, `/products/a`'));
  assert.match(md1, /- \[ \] \*\*No HSTS header\*\* · medium · Deploy · `HG-[0-9a-f]{8}` — still there/);

  const all = recheck(md, results(noHsts(BASE)));
  assert.ok(Object.values(all.siteStatuses[SID]).every((s) => s.status === 'fixed' && s.since === '2026-11-10'));
  assert.match(all.summary, /^5 items on 3 pages: 1 fixed, 4 still there/);
  const md2 = written(all);
  assert.match(md2, /- \[x\] \*\*No HSTS header\*\* · medium · Deploy · `HG-[0-9a-f]{8}` — fixed 2026-11-10/);
  assert.ok(md2.includes('  - **Seen on:** Fixed on all 3 pages'));
});

test('recheck --only: the site item is fixed on that page, never fixed overall (the false-fixed guard)', () => {
  const md = exported();
  // Readings of the other pages are ignored under only: those pages were not rechecked this run.
  const out = recheck(md, results(noHsts(BASE)), { only: '/about' });
  assert.deepEqual(out.siteStatuses[SID], {
    '/': { status: 'open' }, '/products/a': { status: 'open' }, '/about': { status: 'fixed', since: '2026-11-10' },
  });
  assert.equal(out.exitCode, 1);
  assert.equal(out.summary, '5 items on 3 pages: 0 fixed, 5 still there, 0 verify after deploy; 0 new · rechecked 1 of 3 pages');
  assert.equal(out.statuses[itemId('css', 'big', '/')].status, 'open', 'the other pages keep their stored status');
  const md2 = written(out);
  assert.ok(md2.includes('  - **Seen on:** Still on 2 of 3 pages: `/`, `/products/a`'));
  assert.ok(!/\[x\] \*\*No HSTS header/.test(md2));
});

test('recheck: a page that answered 404 marks its own items can\'t check; no site item is fixed', () => {
  const md = exported();
  const res = results({ '/': { security: SEC(), css: CSS(big) }, '/about': { security: SEC(cache), css: CSS() } });
  res['/products/a'] = { error: 'the page answered 404' };
  const out = recheck(md, res);
  for (const rule of ['big', 'small-targets']) {
    assert.deepEqual(out.statuses[itemId('css', rule, '/products/a')], { status: 'cantcheck', reason: 'the page answered 404' });
  }
  assert.deepEqual(out.statuses[itemId('css', 'big', '/')], { status: 'still' });
  assert.deepEqual(out.siteStatuses[SID]['/products/a'], { status: 'cantcheck', reason: 'the page answered 404' });
  assert.equal(out.siteStatuses[SID]['/'].status, 'fixed');
  assert.match(out.summary, /: 0 fixed, 2 still there, 0 verify after deploy, 3 can't check; 0 new$/);
  const md404 = written(out);
  assert.match(md404, /- \[ \] \*\*No HSTS header\*\* .* — can't check: the page answered 404/);
  assert.ok(md404.includes('  - **Seen on:** Could not check on 1 of 3 pages: `/products/a`'));

  // A reading whose main document failed counts the same (pageError).
  const res2 = results({ '/': BASE['/'], '/about': BASE['/about'] });
  res2['/products/a'] = { reading: newReading('/products/a', noHsts(BASE)['/products/a'], { status: 500 }) };
  const out2 = recheck(md, res2);
  assert.equal(out2.statuses[itemId('css', 'big', '/products/a')].status, 'cantcheck');
  assert.match(out2.statuses[itemId('css', 'big', '/products/a')].reason, /^the page returned 500/);
  assert.equal(out2.siteStatuses[SID]['/products/a'].status, 'cantcheck');

  // A page whose plugin did not run proves nothing about the site item there.
  const out3 = recheck(md, results({ ...noHsts(BASE), '/about': { css: CSS() } }));
  assert.deepEqual(out3.siteStatuses[SID]['/about'], { status: 'cantcheck', reason: 'security did not run' });
  assert.equal(out3.siteStatuses[SID]['/'].status, 'fixed');
});

test('recheck on a local base: Deploy and Timing items read verify after deploy, found or not', () => {
  const md = exported();
  const local = { origin: 'http://localhost:4173' };
  const out = recheck(md, results({ ...BASE, '/': { css: CSS(big) } }, local), { base: local.origin });
  assert.deepEqual(Object.values(out.siteStatuses[SID]).map((s) => s.status), ['deploy', 'deploy', 'deploy']);
  assert.deepEqual(out.statuses[itemId('security', 'no-cache', '/about')], { status: 'deploy' });
  assert.deepEqual(out.statuses[itemId('css', 'big', '/')], { status: 'still' });
  assert.match(out.summary, /: 0 fixed, 3 still there, 2 verify after deploy; 0 new$/);
  assert.ok(written(out).includes('  - **Seen on:** To verify after deploy on 3 of 3 pages: `/`, `/products/a`, `/about`'));
});

test('recheck: a finding new on every checked page is one site item; on one page, or under --only, it stays with the page', () => {
  const md = exported();
  const plus = Object.fromEntries(Object.entries(BASE).map(([p, pl]) => [p, { ...pl, css: CSS(...pl.css.findings, fresh) }]));
  const out = recheck(md, results(plus));
  assert.equal(out.added.length, 1);
  const [a] = out.added;
  assert.equal(a.page, SITE_SCOPE);
  assert.equal(a.item.id, siteItemId({ plugin: 'css', rule: 'fresh' }));
  assert.deepEqual(a.pages, ['/', '/products/a', '/about']);
  assert.equal(out.exitCode, 1);
  assert.match(out.summary, /; 1 new$/);
  const md2 = written(out);
  assert.match(md2, /## New since last check\n\n- \[ \] \*\*Fresh problem\*\*/);
  assert.ok(md2.includes('  - **Seen on:** all 3 recorded pages'));
  const block = blockOf(md2);
  assert.deepEqual(block.site[a.item.id].pages, { '/': { status: 'open' }, '/products/a': { status: 'open' }, '/about': { status: 'open' } });
  assert.equal(block.items[a.item.id], undefined);

  const oneNew = recheck(md, results({ ...BASE, '/about': { ...BASE['/about'], css: CSS(fresh) } }));
  assert.deepEqual(oneNew.added.map((x) => [x.page, x.item.id]), [['/about', itemId('css', 'fresh', '/about')]]);
  assert.equal(blockOf(written(oneNew)).items[itemId('css', 'fresh', '/about')].page, '/about');

  const only = recheck(md, results(plus), { only: '/about' });
  assert.deepEqual(only.added.map((x) => [x.page, x.item.id]), [['/about', itemId('css', 'fresh', '/about')]]);
});

test('recheck: a finding new on the pages read is never site-wide while another page was not read', () => {
  const md = exported();
  const withFresh = { '/': { ...BASE['/'], css: CSS(big, fresh) }, '/products/a': { ...BASE['/products/a'], css: CSS(big, small, fresh) } };
  const res404 = { ...results(withFresh), '/about': { error: 'the page answered 404' } };
  for (const res of [res404, results(withFresh)]) {
    const out = recheck(md, res);
    assert.deepEqual(out.added.map((x) => [x.page, x.item.id]), [
      ['/', itemId('css', 'fresh', '/')], ['/products/a', itemId('css', 'fresh', '/products/a')],
    ]);
  }
  // Next time it is gone from those two pages but on the page left out: reported there, never "fixed" everywhere.
  const md1 = written(recheck(md, res404));
  const out = recheck(md1, results({ ...BASE, '/about': { ...BASE['/about'], css: CSS(fresh) } }));
  assert.equal(out.statuses[itemId('css', 'fresh', '/')].status, 'fixed');
  assert.deepEqual(out.added.map((x) => [x.page, x.item.id]), [['/about', itemId('css', 'fresh', '/about')]]);
  assert.equal(out.exitCode, 1);
});

/** `md` with its block changed by `fn`. */
const reblock = (md, fn) => {
  const lines = md.trimEnd().split('\n');
  const block = blockOf(md);
  fn(block);
  return `${[...lines.slice(0, -1), blockLine(block)].join('\n')}\n`;
};
const cleanBut = (extra = {}) => ({
  '/': { security: SEC(...(extra['/'] || [])), css: CSS() },
  '/products/a': { security: SEC(...(extra['/products/a'] || [])), css: CSS() },
  '/about': { security: SEC(...(extra['/about'] || [])), css: CSS() },
});

test('recheck: a site entry with no pages is kept as can\'t check, and its finding still counts', () => {
  const md = reblock(exported(), (b) => { for (const s of Object.values(b.site)) s.pages = {}; });
  const out = recheck(md, results(cleanBut({ '/': [hsts], '/products/a': [hsts], '/about': [hsts] })));
  assert.deepEqual(out.siteStatuses[SID], Object.fromEntries(['/', '/products/a', '/about'].map((p) => [p, { status: 'cantcheck', reason: 'list entry damaged' }])));
  assert.equal(out.exitCode, 1, 'the finding is still on every page: never a clean exit');
  assert.ok(out.added.length > 0);
  // With the finding gone everywhere the entry still reads can't check, never fixed.
  const gone = recheck(md, results(cleanBut()));
  assert.equal(gone.siteStatuses[SID]['/'].status, 'cantcheck');
});

test('recheck: a site entry whose pages are all dismissed is dropped; its finding on other pages is reported', () => {
  const md = cutPage(reblock(exported(), (b) => { b.site[SID].pages = { '/about': { status: 'open' } }; }), '/about');
  const out = recheck(md, results(cleanBut({ '/': [hsts], '/products/a': [hsts] })));
  assert.deepEqual(out.punch.site, []);
  assert.ok(!Object.hasOwn(out.siteStatuses, SID));
  assert.ok(!out.dismissed.some((d) => d.id === SID));
  assert.equal(out.exitCode, 1);
  assert.equal(out.added.length, 1);
  assert.deepEqual(out.added[0].pages, ['/', '/products/a']);
});

test('recheck: a page item whose page is unknown is kept as can\'t check, never fixed', () => {
  const cacheId = itemId('security', 'no-cache', '/about');
  const md = reblock(exported(), (b) => { b.items[cacheId].page = '/nowhere'; });
  const out = recheck(md, results(cleanBut({ '/about': [cache] })));
  assert.deepEqual(out.statuses[cacheId], { status: 'cantcheck', reason: 'list entry damaged' });
  assert.ok(out.punch.pages[0].items.some((i) => i.id === cacheId));
  assert.equal(out.exitCode, 1, 'the finding is still there: never a clean exit');
  const gone = recheck(written(recheck(md, results(cleanBut()))), results(cleanBut()));
  assert.equal(gone.statuses[cacheId].status, 'cantcheck', 'still damaged on the next recheck, never fixed');
});

test('recheck: a site item is never brought back as page items, even once dismissed', () => {
  const md = exported();
  const out = recheck(md.replace(`${lineWith(md, SID)}\n`, ''), results(BASE));
  assert.deepEqual(out.added, []);
  assert.deepEqual(out.dismissed.map((d) => d.id), [SID]);
  assert.deepEqual(out.punch.site, []);
  const again = recheck(written(out), results(BASE));
  assert.deepEqual(again.added, [], 'its page-scoped twins stay out on the next recheck too');
  assert.deepEqual(again.dismissed.map((d) => d.id), [SID]);
});

test('deleting a page\'s section dismisses the page: not checked, items gone, site items no longer count it', () => {
  const md = cutPage(exported(), '/about');
  const list = parseSitePunchList(md);
  assert.deepEqual([...list.visiblePages], ['/', '/products/a']);
  assert.deepEqual(pagesToCheck(list, {}), { paths: ['/', '/products/a'] });
  assert.deepEqual(pagesToCheck(list, { only: '/about' }), { paths: [], error: 'no page /about in this list' });
  assert.deepEqual(pagesToCheck(list, { only: '/' }), { paths: ['/'] });
  const out = recheck(md, results({ '/': { security: SEC(), css: CSS(big) }, '/products/a': { security: SEC(), css: CSS(big, small) } }));
  assert.deepEqual(out.dismissedPages, ['/about']);
  assert.deepEqual(out.punch.pages.map((p) => p.path), ['/', '/products/a']);
  assert.ok(!Object.hasOwn(out.statuses, itemId('security', 'no-cache', '/about')));
  assert.deepEqual(out.punch.site[0].pages, ['/', '/products/a']);
  assert.deepEqual(Object.keys(out.siteStatuses[SID]), ['/', '/products/a']);
  assert.equal(out.siteStatuses[SID]['/'].status, 'fixed');
  assert.equal(out.summary, '4 items on 2 pages: 1 fixed, 3 still there, 0 verify after deploy; 0 new; 1 dismissed');
  const md2 = written(out);
  assert.ok(md2.includes('- Page `/about`'));
  assert.deepEqual(pagesToCheck(parseSitePunchList(md2), {}), { paths: ['/', '/products/a'] });
});

test('recheck: everything fixed exits 0; a page never rechecked keeps exit 1', () => {
  const md = exported();
  const clean = { '/': { security: SEC(), css: CSS() }, '/products/a': { security: SEC(), css: CSS() }, '/about': { security: SEC(), css: CSS() } };
  const out = recheck(md, results(clean));
  assert.equal(out.exitCode, 0);
  assert.equal(out.summary, '5 items on 3 pages: 5 fixed, 0 still there, 0 verify after deploy; 0 new');
  const only = recheck(md, results(clean), { only: '/about' });
  assert.equal(only.exitCode, 1);
  assert.equal(only.statuses[itemId('security', 'no-cache', '/about')].status, 'fixed');
  // The rest already clear: --only exits 0.
  assert.equal(recheck(written(out), results(clean), { only: '/about' }).exitCode, 0);
});

test('listKind and the two parsers tell phase 1 and site lists apart', () => {
  const r = newReading('/', BASE['/']);
  const page = punchMarkdown(r, punchItems(r, { plugins: [] }));
  const md = exported();
  assert.equal(listKind(page), 'page');
  assert.equal(listKind(md), 'site');
  assert.equal(listKind('just some text'), null);
  assert.equal(listKind('<!-- hargus-punchlist {"v":3} -->'), null);
  assert.equal(parseSitePunchList(page), null);
  assert.equal(parsePunchList(md), null);
  assert.equal(parseSitePunchList('<!-- hargus-punchlist {bad -->'), null);
  const list = parseSitePunchList(md);
  assert.equal(list.meta.kind, 'site');
  assert.ok(list.visibleIds.has(SID));
  assert.deepEqual([...list.visiblePages], ['/', '/products/a', '/about']);
});

test('page sections are known by their Recorded page line, never a heading: pages named "Dismissed" and "Site-wide"', () => {
  const names = { '/': 'Site-wide', '/products/a': 'Dismissed', '/about': '' };
  const md = exported(BASE, { pages: PAGES.map((p) => ({ ...p, name: names[p.path] })) });
  assert.ok(md.includes('\n## /about\n\nRecorded page: `/about`'), 'an empty name shows the path');
  assert.ok(md.includes('\n## Dismissed\n\nRecorded page: `/products/a`'));
  const out = recheck(md, results(BASE));
  assert.deepEqual(out.dismissed, []);
  assert.deepEqual(out.dismissedPages, []);
  assert.equal(out.punch.pages.length, 3);
  // Deleting the "Dismissed" page's section dismisses that page only.
  const cut = recheck(cutPage(md, '/products/a'), results(BASE));
  assert.deepEqual(cut.dismissedPages, ['/products/a']);
  assert.deepEqual(cut.punch.pages.map((p) => p.name), ['Site-wide', '']);
  assert.equal(cut.statuses[itemId('css', 'big', '/')].status, 'still');
  const md2 = written(cut);
  assert.deepEqual(blockOf(md2).dismissedPages, ['/products/a']);
  assert.deepEqual(pagesToCheck(parseSitePunchList(md2), {}), { paths: ['/', '/about'] });
});

test('round trip: a rechecked list rechecks again with statuses, dates, dismissals and not-recorded pages intact', () => {
  const pages = [...PAGES, { url: `${ORIGIN}/extra`, path: '/extra', name: 'Extra', kind: 'content', typeId: null, stands: [] }];
  const md = exported({ ...BASE, '/extra': null }, { pages, error: 'timed out' });
  const notRecorded = /## Not recorded\n\n- Extra \(`\/extra`\): timed out/;
  assert.match(md, notRecorded);
  const smallId = itemId('css', 'small-targets', '/products/a');
  const first = recheck(md.replace(`${lineWith(md, smallId)}\n`, ''), results({
    '/': { security: SEC(), css: CSS(big, fresh) },
    '/products/a': { security: SEC(hsts), css: CSS(big, small, fresh) },
    '/about': { security: SEC(hsts), css: CSS(fresh) },
  }));
  assert.equal(first.added[0].page, SITE_SCOPE);
  assert.deepEqual(first.dismissed.map((d) => d.id), [smallId]);
  assert.equal(first.punch.recorded, 3, 'a not-recorded page is never counted');
  const md1 = written(first);
  assert.match(md1, notRecorded);

  const second = recheck(md1, results({
    '/': { security: SEC(), css: CSS(fresh) },
    '/products/a': { security: SEC(hsts), css: CSS(big, small, fresh) },
  }), { now: LATER });
  assert.deepEqual(second.siteStatuses[SID], {
    '/': { status: 'fixed', since: '2026-11-10' }, '/products/a': { status: 'still' }, '/about': { status: 'still' },
  }, '/about was not rechecked: its stored status stands');
  assert.equal(second.statuses[itemId('css', 'big', '/')].since, '2026-11-12');
  assert.deepEqual(second.statuses[itemId('security', 'no-cache', '/about')], { status: 'fixed', since: '2026-11-10' });
  assert.deepEqual(second.dismissed.map((d) => d.id), [smallId]);
  assert.deepEqual(second.added, [], 'small targets stays dismissed; fresh is now a site item');
  const freshId = siteItemId({ plugin: 'css', rule: 'fresh' });
  assert.deepEqual(second.siteStatuses[freshId], { '/': { status: 'still' }, '/products/a': { status: 'still' }, '/about': { status: 'open' } });
  const md2 = written(second, LATER);
  assert.match(md2, notRecorded);
  assert.ok(!md2.includes('## New since last check'));
  assert.deepEqual(blockOf(md2).notRecorded, [{ path: '/extra', name: 'Extra', reason: 'timed out' }]);

  const third = recheck(md2, {}, { now: LATER });
  assert.deepEqual(third.statuses, second.statuses);
  assert.deepEqual(third.siteStatuses, second.siteStatuses);
  assert.deepEqual(third.dismissed, second.dismissed);
  assert.deepEqual(pagesToCheck(parseSitePunchList(md2), {}), { paths: ['/', '/products/a', '/about'] });
});

// ---- Pages that could not be checked, and damaged page lines ----

const CLEAN = { security: SEC(), css: CSS() };
const uncheckedOf = (md) => Object.fromEntries(blockOf(md).pages.map((p) => [p.path, p.unchecked]));

test('a page that could not be checked is remembered: --only another page exits 1 until that page is read', () => {
  const md = exported({ '/': { security: SEC(hsts), css: CSS(big) }, '/products/a': { security: SEC(hsts), css: CSS(big) }, '/about': { security: SEC(hsts), css: CSS() } });
  // 1. Everything fixed on the two pages read; /about answers 404.
  const one = recheck(md, { ...results({ '/': CLEAN, '/products/a': { security: SEC(), css: CSS(big) } }), '/about': { error: 'the page answered 404' } });
  assert.equal(one.exitCode, 1);
  const md1 = written(one);
  assert.deepEqual(uncheckedOf(md1), { '/': undefined, '/products/a': undefined, '/about': 'the page answered 404' });
  assert.match(md1, /Recorded page: `\/about`\n\nCould not be checked last time: the page answered 404\n/);
  assert.equal((md1.match(/Could not be checked last time/g) || []).length, 1);
  // 2. --only the page just fixed: the rest of the list is not clear.
  const two = recheck(md1, results({ '/products/a': CLEAN }), { only: '/products/a' });
  assert.equal(two.statuses[itemId('css', 'big', '/products/a')].status, 'fixed');
  assert.equal(two.exitCode, 1, '/about was never checked');
  const md2 = written(two);
  assert.equal(uncheckedOf(md2)['/about'], 'the page answered 404', 'carried untouched');
  // 3. --only the start page: the same.
  const three = recheck(md2, results({ '/': CLEAN }), { only: '/' });
  assert.equal(three.exitCode, 1);
  // 4. The page is read at last: cleared, and the list is clear.
  const four = recheck(written(three), results({ '/about': CLEAN }), { only: '/about' });
  assert.equal(four.exitCode, 0);
  const md4 = written(four);
  assert.deepEqual(uncheckedOf(md4), { '/': undefined, '/products/a': undefined, '/about': undefined });
  assert.ok(!md4.includes('Could not be checked last time'));
});

test('a page with no items at all that could not be checked still leaves its mark', () => {
  const md = exported({ '/': { css: CSS(big) }, '/products/a': { css: CSS(small) }, '/about': { css: CSS() } });
  assert.deepEqual(Object.keys(blockOf(md).site), []);
  const one = recheck(md, { ...results({ '/': { css: CSS() }, '/products/a': { css: CSS() } }), '/about': { error: 'the page answered 404' } });
  assert.equal(one.exitCode, 1);
  assert.doesNotMatch(one.summary, /can't check/, 'no item of that page exists to carry it');
  const md1 = written(one);
  assert.equal(uncheckedOf(md1)['/about'], 'the page answered 404');
  assert.equal(recheck(md1, results({ '/': { css: CSS() } }), { only: '/' }).exitCode, 1);
  // A reading pageError rejects counts the same; a dismissed page's mark does not count.
  const bad = recheck(md, { ...results({ '/': { css: CSS() }, '/products/a': { css: CSS() } }), '/about': { reading: newReading('/about', { css: CSS() }, { status: 500 }) } });
  assert.match(uncheckedOf(written(bad))['/about'], /^the page returned 500/);
  const gone = recheck(cutPage(md1, '/about'), results({ '/': { css: CSS() } }), { only: '/' });
  assert.equal(gone.exitCode, 0);
  // A hand-edited mark that is not text is ignored.
  const odd = reblock(md1, (b) => { b.pages[2].unchecked = { no: 1 }; });
  assert.equal(recheck(odd, results({ '/': { css: CSS() } }), { only: '/' }).exitCode, 0);
});

test('the Recorded page line is found reformatted: emphasis, a bullet, text after the path', () => {
  const md = exported();
  for (const line of ['**Recorded page:** `/about`', '- Recorded page: `/about`', '* __Recorded page__: `/about` (fixed in #12)', '  _Recorded page:_ `/about` and `/other`']) {
    const edited = md.replace('Recorded page: `/about`', line);
    const list = parseSitePunchList(edited);
    assert.deepEqual([...list.visiblePages], ['/', '/products/a', '/about'], line);
    const out = recheck(edited, results(BASE));
    assert.deepEqual(out.dismissedPages, [], line);
    assert.equal(out.statuses[itemId('security', 'no-cache', '/about')].status, 'still', line);
  }
  assert.deepEqual([...parseSitePunchList(md.replace('Recorded page: `/about`', 'Was the recorded page: `/about`')).visiblePages], ['/', '/products/a']);
});

test('a page whose Recorded page line is gone but whose items are still listed is damaged, not dismissed', () => {
  const md = exported().replace('Recorded page: `/products/a`\n', '');
  const list = parseSitePunchList(md);
  assert.deepEqual(pagesToCheck(list, {}), { paths: ['/', '/about'] });
  assert.match(pagesToCheck(list, { only: '/products/a' }).error, /"Recorded page" line of \/products\/a is missing/);
  const clean = { '/': CLEAN, '/products/a': CLEAN, '/about': CLEAN };
  const out = recheck(md, results(clean));
  assert.deepEqual(out.dismissedPages, []);
  assert.deepEqual(out.dismissed, []);
  assert.deepEqual(out.punch.pages.map((p) => p.path), ['/', '/products/a', '/about']);
  for (const rule of ['big', 'small-targets']) {
    assert.deepEqual(out.statuses[itemId('css', rule, '/products/a')], { status: 'cantcheck', reason: 'page line missing' });
  }
  assert.deepEqual(out.siteStatuses[SID]['/products/a'], { status: 'cantcheck', reason: 'page line missing' });
  assert.equal(out.exitCode, 1, 'everything else is fixed, and still not a clean exit');
  // Written back, the line is there again and the page rechecks as usual.
  const md1 = written(out);
  assert.ok(md1.includes('Recorded page: `/products/a`\n\nCould not be checked last time: page line missing'));
  const next = recheck(md1, results(clean));
  assert.equal(next.statuses[itemId('css', 'big', '/products/a')].status, 'fixed');
  assert.equal(next.exitCode, 0);
  // Line and every item line gone: dismissed.
  let cut = md;
  for (const rule of ['big', 'small-targets']) cut = cut.replace(`${lineWith(cut, itemId('css', rule, '/products/a'))}\n`, '');
  const gone = recheck(cut, results(clean));
  assert.deepEqual(gone.dismissedPages, ['/products/a']);
  assert.equal(gone.exitCode, 0);
});

test('redirectedTo: the final path when a page ended somewhere else, a trailing slash aside', () => {
  const at = (path, finalUrl) => {
    const r = newReading(path, CLEAN);
    if (finalUrl) r.log._harplus.target.finalUrl = finalUrl;
    return r;
  };
  assert.equal(redirectedTo(at('/products/a'), '/products/a'), null);
  assert.equal(redirectedTo(at('/products/a', 'http://localhost:4321/'), '/products/a'), '/');
  assert.equal(redirectedTo(at('/about', 'http://localhost:4321/about/'), '/about'), null);
  assert.equal(redirectedTo(at('/about/', 'http://localhost:4321/about'), '/about/'), null);
  assert.equal(redirectedTo(at('/p?x=1', 'http://localhost:4321/p'), '/p?x=1'), '/p');
  assert.equal(redirectedTo(at('/p?x=1', 'http://localhost:4321/p/?x=1'), '/p?x=1'), null);
});

test('a page recorded with a trailing slash is listed, scoped and rechecked at that path', async () => {
  const { initialPicks, toggle, pagesToRecord } = await import('../extension/core/picks.js');
  const u = (path) => `${ORIGIN}${path}`;
  const picks = toggle(initialPicks({
    start: { id: '/', name: 'Home', kind: 'section', members: [u('/')], example: u('/') }, types: [],
    singles: [{ id: '/about', name: 'About', kind: 'content', members: [u('/about/')], example: u('/about/') }], shell: false,
  }), '/about');
  const pages = pagesToRecord(picks);
  const found = { '/': { css: CSS(big) }, '/about/': { css: CSS(small) } };
  const md = exported(found, { pages });
  assert.ok(md.includes('Recorded page: `/about/`'));
  assert.deepEqual(blockOf(md).pages.map((p) => p.path), ['/', '/about/']);
  assert.equal(blockOf(md).items[itemId('css', 'small-targets', '/about/')].page, '/about/');
  assert.deepEqual(pagesToCheck(parseSitePunchList(md), {}), { paths: ['/', '/about/'] });
  const out = recheck(md, results({ '/': { css: CSS() }, '/about/': { css: CSS() } }));
  assert.equal(out.statuses[itemId('css', 'small-targets', '/about/')].status, 'fixed');
  assert.equal(out.exitCode, 0);
});

test('pagesToCheck / recheckSite reject authority-escape and protocol-relative page paths in crafted punch lists', () => {
  const crafted = {
    meta: {
      v: 2, kind: 'site', url: ORIGIN, capturedAt: '2026-10-01T00:00:00Z', settings: {}, ran: ['css'],
      pages: [
        { path: '/', name: 'Home', kind: null, typeId: null, stands: [] },
        { path: '@attacker.example/x', name: 'At', kind: null, typeId: null, stands: [] },
        { path: ':9222/json', name: 'Port', kind: null, typeId: null, stands: [] },
        { path: '//evil.example/x', name: 'ProtoRel', kind: null, typeId: null, stands: [] },
        { path: '/\\evil.example/x', name: 'Backslash', kind: null, typeId: null, stands: [] },
        { path: 'https://evil.example/x', name: 'FullUrl', kind: null, typeId: null, stands: [] },
        { path: '/about', name: 'About', kind: null, typeId: null, stands: [] },
      ],
      notRecorded: [], items: {}, site: {}, dismissed: [], dismissedPages: [],
    },
    visibleIds: new Set(),
    visiblePages: new Set(['/', '@attacker.example/x', ':9222/json', '//evil.example/x', '/\\evil.example/x', 'https://evil.example/x', '/about']),
  };
  assert.deepEqual(pagesToCheck(crafted, {}), { paths: ['/', '/about'] });
  const out = recheckSite(crafted, results({ '/': { css: CSS() }, '/about': { css: CSS() } }), { base: ORIGIN, now: NOW });
  assert.deepEqual(out.punch.pages.map((p) => p.path), ['/', '/about']);
});
