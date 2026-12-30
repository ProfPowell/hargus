import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerHtml, discoveringHtml, blockedHtml, blockedReason, settingsLine, coverageText, rowLabels, START_UNREADABLE, NO_LINKS } from '../extension/ui/types-view.js';
import { initialPicks, toggle } from '../extension/core/picks.js';

const u = (p) => `https://s.test${p}`;
const blogMembers = Array.from({ length: 28 }, (_, i) => u(`/blog/p${String(i).padStart(2, '0')}`));
const grouping = ({ singles = 2 } = {}) => ({
  start: { id: '/', name: 'Home', kind: 'section', members: [u('/')], example: u('/'), languageVersions: [u('/ja'), u('/ko'), u('/zh-hans'), u('/zh-hant')] },
  types: [
    { id: '/blog/p00', name: 'Blog', kind: 'content', members: blogMembers, example: blogMembers[3] },
    { id: '/shop/x', name: 'Shop <b>sale</b>', kind: null, members: [u('/shop/x'), u('/shop/y')], example: u('/shop/x') },
  ],
  singles: Array.from({ length: singles }, (_, i) => ({ id: `/one${i}`, name: `One ${i}`, kind: 'form', members: [u(`/one${i}`)], example: u(`/one${i}`) })),
  shell: false,
});
const view = (opts = {}) => String(pickerHtml({
  host: 's.test', coverage: 'Read 30 of 40 pages linked from the starting page.', picks: initialPicks(grouping()), canSuggest: false,
  settingsLine: 'desktop, no throttling, 1 run', shownSingles: 6, unreadable: [{ url: u('/gone'), reason: 'answered 404' }], ...opts,
}));

test('pickerHtml: the five column headers', () => {
  const out = view();
  const heads = [...out.matchAll(/<th scope="col"[^>]*>(.*?)<\/th>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''));
  assert.deepEqual(heads, ['Record', 'Name', 'Kind', 'Pages', 'Page to record']);
});

test('pickerHtml: kind pills, stands-for line and language versions', () => {
  const out = view();
  assert.match(out, /<span class="kind-pill kind-content">content page<\/span>/);
  assert.match(out, /<span class="kind-pill kind-none">unclear<\/span>/);
  assert.match(out, /Stands for 27 more pages/);
  assert.match(out, /Stands for 1 more page\b/);
  assert.match(out, /4 language versions folded in \(\/ja, \/ko, \/zh-hans …\)/);
  assert.match(out, /aria-label="Rename Blog"/);
});

test('pickerHtml: Suggest button only when the model can suggest', () => {
  assert.doesNotMatch(view(), /suggest-names/);
  assert.match(view({ canSuggest: true }), /<button[^>]*id="suggest-names"[^>]*>Suggest friendlier names<\/button>/);
});

test('pickerHtml: could-not-read group lists each URL and its reason', () => {
  const out = view();
  assert.match(out, /Could not read \(1\)/);
  assert.match(out, /\/gone[\s\S]*answered 404/);
  assert.doesNotMatch(view({ unreadable: [] }), /Could not read/);
});

test('pickerHtml: bottom bar counts the pages and the time; long rounds say so', () => {
  let picks = initialPicks(grouping({ singles: 20 }));
  for (let i = 0; i < 6; i++) picks = toggle(picks, `/one${i}`);
  const out = view({ picks });
  const text = (s) => s.replace(/<[^>]+>/g, '');
  assert.match(text(out), /9 pages to record · about 3 minutes/);
  assert.match(out, /Same settings as the starting reading: desktop, no throttling, 1 run/);
  assert.match(out, /<button[^>]*id="record"[^>]*>Record these pages<\/button>/);
  assert.doesNotMatch(out, /take a while/);
  for (let i = 6; i < 13; i++) picks = toggle(picks, `/one${i}`);
  assert.match(text(view({ picks })), /16 pages to record · about 5 minutes — this will take a while/);
});

test('pickerHtml: singles fold after shownSingles behind Show N more', () => {
  const out = view({ picks: initialPicks(grouping({ singles: 10 })) });
  assert.match(out, /One-of-a-kind pages \(10\) — tick the ones that matter/);
  assert.match(out, /Show 4 more…/);
  assert.equal((out.match(/data-group="single"/g) || []).length, 6);
  assert.doesNotMatch(view({ picks: initialPicks(grouping({ singles: 10 })), shownSingles: 10 }), /Show \d+ more/);
});

test('pickerHtml: names are escaped', () => {
  const out = view();
  assert.match(out, /Shop &lt;b&gt;sale&lt;\/b&gt;/);
  assert.doesNotMatch(out, /<b>sale<\/b>/);
});

test('pickerHtml: Change and Add another list the row\'s members; singles show the path only', () => {
  const out = view();
  assert.match(out, /<select[^>]*data-change="\/shop\/x"[^>]*>[\s\S]*?<option value="https:\/\/s\.test\/shop\/y">\/shop\/y<\/option>/);
  assert.match(out, /data-add="\/blog\/p00"/);
  assert.doesNotMatch(out, /data-change="\/one0"/);
});

test('discoveringHtml and blockedHtml', () => {
  const d = String(discoveringHtml({ done: 3, total: 40, url: u('/blog/x') }));
  assert.match(d, /3 of 40/);
  assert.match(d, /\/blog\/x/);
  assert.match(d, /id="stop-discovery"/);
  assert.match(String(blockedHtml('Nope <x>')), /Nope &lt;x&gt;/);
});

test('blockedHtml: the offer to read pages in tabs, only when asked for', () => {
  const plain = String(blockedHtml('Nope'));
  assert.doesNotMatch(plain, /read-in-tabs/);
  assert.doesNotMatch(String(blockedHtml('Nope', { offerTabs: false })), /read-in-tabs/);
  const offer = String(blockedHtml('Nope', { offerTabs: true }));
  assert.match(offer, /<button[^>]*id="read-in-tabs"[^>]*>Read these pages in tabs instead<\/button>/);
  assert.ok(offer.includes('Slower. Each page opens fully in a background tab, as you, signed in if you are.'));
});

test('discoveringHtml: the tab route says so', () => {
  const d = String(discoveringHtml({ done: 12, total: 40, url: u('/blog/x'), via: 'tabs' }));
  assert.match(d, /Reading pages in a tab · 12 of 40/);
  assert.match(d, /id="stop-discovery"/);
  assert.match(String(discoveringHtml({ via: 'tabs' })), /Reading the starting page in a tab…/);
});

test('blockedReason: a starting page the tab could not read', () => {
  assert.equal(blockedReason({ blocked: true, linked: 0 }, { shell: false }), START_UNREADABLE);
  assert.match(START_UNREADABLE, /could not read the starting page/);
  assert.equal(blockedReason({ blocked: true, linked: 0, stoppedBy: 'user' }, { shell: false }), 'Stopped before the starting page was read.');
});

test('blockedReason: blocked discovery and shell sites show no picker', () => {
  assert.match(blockedReason({ blocked: true }, { shell: false }), /sign-in page or a bot check/);
  assert.match(blockedReason({ blocked: false }, { shell: true }), /built in the browser/);
  assert.equal(blockedReason({ blocked: false }, { shell: false }), null);
});

test('settingsLine', () => {
  assert.equal(settingsLine({ device: 'desktop', throttle: 'none', runs: 1 }), 'desktop, no throttling, 1 run');
  assert.equal(settingsLine({ device: 'mobile', throttle: 'slow-4g', runs: 3, coverage: true }), 'mobile, Slow 4G + 4× CPU, 3 runs, code coverage');
  assert.equal(settingsLine(undefined), 'desktop, no throttling, 1 run');
});

test('coverageText: the coverage line, then what was found', () => {
  const d = { read: 30, linked: 40, further: 12, stoppedBy: null };
  assert.equal(coverageText(d, grouping({ singles: 1 })),
    'Read 30 of 40 pages linked from the starting page. 12 more pages are one click further and were not looked at. Found 2 types and 1 one-of-a-kind page.');
});

test('rowLabels: the names the row\'s controls carry, as pickerHtml draws them', () => {
  const picks = initialPicks(grouping());
  const shop = picks.rows.find((r) => r.id === '/shop/x');
  const l = rowLabels({ ...shop, name: 'Shop' });
  assert.equal(l.toggle, 'Record Shop');
  assert.equal(l.rename, 'Rename Shop');
  assert.equal(l.change(0), 'Change the page to record for Shop');
  assert.equal(l.add, 'Add another page to record for Shop');
  assert.equal(rowLabels(picks.rows[0]).toggle, 'Record Home (always recorded)');
  assert.equal(rowLabels({ ...shop, name: 'Shop', examples: [u('/shop/x'), u('/shop/y')] }).change(1), 'Change the page to record for Shop: /shop/y');
  const out = view();
  for (const label of [rowLabels(shop).toggle, rowLabels(shop).rename, rowLabels(shop).add]) assert.ok(out.includes(`aria-label="${label.replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`), label);
});

test('blockedReason: after plain requests, a start page that links to nothing or is an empty shell shows no picker', () => {
  const shell = { url: 'https://s.test/', words: 0, skeleton: [], outline: [], links: [] };
  const page = { url: 'https://s.test/', words: 300, skeleton: ['a', 'b', 'c', 'd', 'e'], outline: [], links: [] };
  const grouping = { shell: false };
  assert.equal(NO_LINKS, "HARgus found no pages linked from this page's HTML: the page may be built in the browser.");
  assert.equal(blockedReason({ blocked: false, linked: 0, start: page }, grouping, { via: 'fetch' }), NO_LINKS);
  assert.equal(blockedReason({ blocked: false, linked: 0, start: shell }, grouping, { via: 'fetch' }),
    'HARgus could not tell page types apart on this site: its pages are built in the browser.');
  assert.match(blockedReason({ blocked: false, linked: 4, start: shell }, grouping, { via: 'fetch' }), /built in the browser\.$/);
  assert.equal(blockedReason({ blocked: false, linked: 4, start: page }, grouping, { via: 'fetch' }), null);
  // On the tab route the picker is shown, the start page alone: there is nothing more to offer.
  assert.equal(blockedReason({ blocked: false, linked: 0, start: page }, grouping, { via: 'tabs' }), null);
  assert.equal(blockedReason({ blocked: false, linked: 0, start: shell }, grouping, { via: 'tabs' }), null);
});

test('types.js parseStartUrl requires valid http(s) URL and rejects non-http or malformed inputs', async () => {
  const { parseStartUrl } = await import('../extension/ui/types.js');
  const { readFileSync } = await import('node:fs');
  assert.equal(parseStartUrl('https://example.com/shop')?.hostname, 'example.com');
  assert.equal(parseStartUrl('http://localhost:3000/')?.hostname, 'localhost');
  assert.equal(parseStartUrl('HTTPS://Example.COM/a')?.href, 'https://example.com/a');
  for (const bad of [
    undefined, null, '', '   ', 'not-a-url', '://missing',
    'file:///etc/passwd', 'chrome://settings', 'chrome-extension://abcdef/ui/library.html',
    'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/file',
  ]) {
    assert.equal(parseStartUrl(bad), null, `rejects ${String(bad)}`);
  }
  const src = readFileSync(new URL('../extension/ui/types.js', import.meta.url), 'utf8');
  assert.match(src, /const parsed = parseStartUrl\(startUrl\);/);
  assert.match(src, /async function findTypes[\s\S]*?if \(!parseStartUrl\(startUrl\)\)/);
});
