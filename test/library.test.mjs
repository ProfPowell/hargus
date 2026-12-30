import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cardHtml, setCardHtml, siteCardHtml, siteGroupHtml } from '../extension/ui/library-card.js';
import { groupReadingsBySite } from '../extension/core/library-groups.js';

const base = { id: 'a1', title: 'Example', host: 'example.com', capturedAt: 0, entries: 3, bytes: 100, mode: 'load' };

test('library card: severity chips carry a glyph and an sr word; ring has its grade word', () => {
  const out = String(cardHtml({ ...base, score: 78, status: 'warning', counts: { high: 6, medium: 2, low: 0 } }));
  assert.match(out, /data-sev="high"[^>]*><span class="sev-ico" aria-hidden="true"><\/span><span class="sr-only">6 high<\/span><\/span>\s*<span aria-hidden="true">6<\/span>/);
  assert.match(out, /<span class="sr-only">2 medium<\/span>/);
  assert.doesNotMatch(out, /data-sev="low"/);
  assert.doesNotMatch(out, /sev-high/);
  assert.match(out, /C\+ · needs work/);
});

test('library card: no scores gives no ring, grade word or chips', () => {
  const out = String(cardHtml(base));
  assert.doesNotMatch(out, /card-score|card-grade|class="chips"|data-sev/);
});

test('library card: ×N after the mode when the reading had several runs', () => {
  assert.match(String(cardHtml({ ...base, runs: 3 })), /load · ×3/);
  assert.doesNotMatch(String(cardHtml({ ...base, runs: 1 })), /×/);
  assert.doesNotMatch(String(cardHtml(base)), /×/);
});

test('card: checkbox, and record-mode checkbox disabled with the copy', () => {
  assert.doesNotMatch(String(cardHtml(base)), /type="checkbox"/);
  const on = String(cardHtml(base, { selectable: true, sets: [] }));
  assert.match(on, /<input type="checkbox"[^>]*data-select="a1"/);
  assert.doesNotMatch(on, /disabled/);
  const rec = String(cardHtml({ ...base, mode: 'record' }, { selectable: true, sets: [] }));
  assert.match(rec, /data-select="a1"[^>]*disabled|disabled[^>]*data-select="a1"/);
  assert.match(rec, /Recordings of several pages can(&#39;|')t be compared yet/);
});

test('card: set chips link to compare.html?set=', () => {
  const sets = [{ id: 's1', name: 'Q<4', rounds: [{ readings: [{ id: 'a1' }] }] }, { id: 's2', name: 'Other', rounds: [{ readings: [{ id: 'zz' }] }] }];
  const out = String(cardHtml(base, { selectable: true, sets }));
  assert.match(out, /href="compare\.html\?set=s1"/);
  assert.match(out, /Q&lt;4/);
  assert.doesNotMatch(out, /compare\.html\?set=s2/);
  assert.match(out, /data-add-menu="a1"/);
});

test('setCardHtml: name, rounds, last date, buttons, escaped name', () => {
  const set = { id: 's1', name: '<b>Peers</b>', urls: ['https://a.com/', 'https://b.org/'], rounds: [{ at: 0 }, { at: Date.UTC(2026, 9, 31) }] };
  const out = String(setCardHtml(set));
  assert.doesNotMatch(out, /<b>Peers/);
  assert.match(out, /&lt;b&gt;Peers/);
  assert.match(out, /2 rounds/);
  assert.ok(out.includes(new Date(Date.UTC(2026, 9, 31)).toLocaleDateString()));
  assert.match(out, /href="compare\.html\?set=s1"[^>]*>Compare/);
  assert.match(out, /data-record="s1"[^>]*>Record again/);
  assert.match(out, /data-delete-set="s1"[^>]*>Delete/);
  assert.match(out, />A</);
  assert.match(String(setCardHtml({ ...set, rounds: [] })), /no rounds yet/);
  assert.match(String(setCardHtml({ ...set, rounds: [{ at: 1 }] })), /1 round[^s]/);
});

test('setCardHtml: the recording set shows its progress line; others leave it empty', () => {
  const round = { at: 1, state: 'running', readings: [
    { url: 'https://a.com/', state: 'done', id: 'r1' }, { url: 'https://b.org/', state: 'analysing', id: 'r2' }, { url: 'https://c.net/', state: 'waiting' }] };
  const set = { id: 's1', name: 'Peers', urls: ['https://a.com/', 'https://b.org/', 'https://c.net/'], rounds: [round] };
  assert.match(String(setCardHtml(set, { running: true })), /data-progress="s1"[^>]*>Recording · site 2 of 3: b\.org, analysing</);
  assert.match(String(setCardHtml(set, { running: false })), /data-progress="s1"[^>]*><\/div>/);
  assert.match(String(setCardHtml(set)), /data-progress="s1"[^>]*><\/div>/);
  const between = { ...set, rounds: [{ ...round, readings: [{ url: 'https://a.com/', state: 'done' }, { url: 'https://b.org/', state: 'waiting' }] }] };
  assert.match(String(setCardHtml(between, { running: true })), /Recording · 1 of 2 sites finished/);
});

const siteSet = (rounds = []) => ({
  id: 'w1', name: 'a.com', kind: 'site', urls: ['https://a.com/', 'https://a.com/news'], rounds,
  site: { startUrl: 'https://a.com/', coverage: { read: 2, linked: 2, further: 0 }, pages: [
    { url: 'https://a.com/', path: '/', name: 'Home', kind: 'section', typeId: null, stands: [], start: true },
    { url: 'https://a.com/news', path: '/news', name: 'News <b>', kind: null, typeId: 't1', stands: [] }] },
});

test('siteCardHtml: counts, pages with kind pills, no compare link, no punch list yet', () => {
  const out = String(siteCardHtml(siteSet()));
  assert.match(out, /1 page type · 0 pages recorded · not recorded yet/, 'the start page is not a type');
  assert.match(out, /<span class="kind-pill kind-section">section page<\/span>/);
  assert.match(out, /<span class="kind-pill kind-none">unclear<\/span>/);
  assert.match(out, /News &lt;b&gt;/);
  assert.doesNotMatch(out, /compare\.html/);
  assert.match(out, /data-site-punchlist="w1"[^>]*aria-disabled="true"/);
  assert.match(out, /data-record="w1"[^>]*>Record again/);
  assert.match(out, /data-delete-set="w1"[^>]*>Delete/);
});

test('siteCardHtml: a done page links its reading, a failed one shows its error, punch list enabled', () => {
  const round = { at: Date.UTC(2026, 9, 31), state: 'done', readings: [
    { url: 'https://a.com/', state: 'done', id: 'r1', error: null }, { url: 'https://a.com/news', state: 'failed', id: null, error: 'timed out' }] };
  const out = String(siteCardHtml(siteSet([round])));
  assert.match(out, /1 page type · 1 page recorded · last /);
  assert.match(out, /href="reading\.html\?id=r1"/);
  assert.match(out, /failed: timed out/);
  assert.doesNotMatch(out, /data-site-punchlist="w1"[^>]*(disabled|aria-disabled)/);
});

test('siteCardHtml: page types are the distinct type ids, two examples of one type count once', () => {
  const page = (url, typeId) => ({ url, path: new URL(url).pathname, name: url, kind: 'content', typeId, stands: [] });
  const set = siteSet();
  const pages = [set.site.pages[0], page('https://a.com/b1', 'blog'), page('https://a.com/b2', 'blog'), page('https://a.com/s', 'shop'),
    page('https://a.com/n', 'news'), page('https://a.com/about', null)];
  const round = { at: 1, state: 'done', readings: [{ url: 'https://a.com/b1', state: 'done', id: 'r1' }] };
  assert.match(String(siteCardHtml({ ...set, site: { ...set.site, pages }, rounds: [round] })), /3 page types · 1 page recorded · /);
});

test('reading card: a site set chip links to the library, a compare set chip to compare', () => {
  const round = { readings: [{ id: 'a1' }] };
  const out = String(cardHtml(base, { selectable: true, sets: [{ ...siteSet([round]), name: 'S' }, { id: 's2', name: 'C', rounds: [round] }] }));
  assert.match(out, /href="library\.html#sets"[^>]*>S</);
  assert.match(out, /href="compare\.html\?set=s2"[^>]*>C</);
});

test('siteCardHtml: progress line says page, only while running', () => {
  const round = { at: 1, state: 'running', readings: [{ url: 'https://a.com/', state: 'analysing', id: 'r1' }, { url: 'https://a.com/news', state: 'waiting' }] };
  assert.match(String(siteCardHtml(siteSet([round]), { running: true })), /data-progress="w1"[^>]*>Recording · page 1 of 2: a\.com, analysing</);
  assert.match(String(siteCardHtml(siteSet([round]))), /data-progress="w1"[^>]*><\/div>/);
});

test('siteGroupHtml: renders collapsible site header, sparkline, delta pill, latest score, and selectable cards', () => {
  const rows = [
    { ...base, id: 'r1', title: 'Home Mar', host: 'www.example.com', capturedAt: '2026-03-01T12:00:00Z', score: 70, status: 'warning' },
    { ...base, id: 'r2', title: 'Docs Apr', host: 'docs.example.com', capturedAt: '2026-04-01T12:00:00Z', score: 88, status: 'good' },
  ];
  const [group] = groupReadingsBySite(rows);
  const out = String(siteGroupHtml(group, { selectable: true, sets: [], open: true }));
  assert.match(out, /<details class="site-group" data-site="example\.com" open>/);
  assert.match(out, /<span class="site-group-name">example\.com<\/span>/);
  assert.match(out, /2 readings · 2 hosts · latest Apr 1, 2026/);
  assert.match(out, /<svg class="chart trend-spark" data-dir="up"/);
  assert.match(out, /class="trend-delta" data-dir="up"/);
  assert.match(out, /\+18/);
  assert.match(out, /up 18 points, from 70 to 88/);
  assert.match(out, /class="site-group-score"/);
  assert.match(out, /<strong>B\+<\/strong><small>good<\/small>/);
  assert.match(out, /data-select="r1"/);
  assert.match(out, /data-select="r2"/);

  const closed = String(siteGroupHtml(group, { open: false }));
  assert.match(closed, /<details class="site-group" data-site="example\.com">/);
  assert.doesNotMatch(closed, /<details class="site-group"[^>]* open>/);
});

test('siteGroupHtml: single reading omits sparkline and delta pill; unscored site omits score cluster', () => {
  const [one] = groupReadingsBySite([{ ...base, id: 'r1', score: 82, status: 'warning', capturedAt: '2026-04-01T00:00:00Z' }]);
  const oneOut = String(siteGroupHtml(one));
  assert.match(oneOut, /1 reading · Apr 1, 2026/);
  assert.doesNotMatch(oneOut, /trend-spark|trend-delta/);
  assert.match(oneOut, /site-group-score/);

  const [unscored] = groupReadingsBySite([{ ...base, id: 'r2', score: null, capturedAt: '2026-04-01T00:00:00Z' }]);
  const unscoredOut = String(siteGroupHtml(unscored));
  assert.doesNotMatch(unscoredOut, /site-group-metrics|trend-spark|site-group-score/);
});

test('siteGroupHtml: escapes untrusted site names and titles', () => {
  const [group] = groupReadingsBySite([
    { ...base, id: 'x1', site: '<b>evil</b>.example', title: '<script>x</script>', capturedAt: '2026-03-01T00:00:00Z', score: 60 },
    { ...base, id: 'x2', site: '<b>evil</b>.example', title: 'Ok', capturedAt: '2026-03-02T00:00:00Z', score: 50 },
  ]);
  const out = String(siteGroupHtml(group));
  assert.doesNotMatch(out, /<b>evil<\/b>|<script>/);
  assert.match(out, /&lt;b&gt;evil&lt;\/b&gt;\.example/);
  assert.match(out, /data-dir="down"/);
  assert.match(out, /−10/);
});

test('library.html wires library-groups.css and the view toggle defaulting to By date', () => {
  const html = readFileSync(new URL('../extension/ui/library.html', import.meta.url), 'utf8');
  assert.match(html, /<link rel="stylesheet" href="library-groups\.css">/);
  assert.match(html, /data-view="date"[^>]*aria-pressed="true"/);
  assert.match(html, /data-view="site"[^>]*aria-pressed="false"/);
});

test('cardHtml, siteCardHtml, setCardHtml and popup.js URL-encode reading and set ids', () => {
  const tricky = 'a&b=1#x/y?z';
  const enc = encodeURIComponent(tricky);
  const sets = [{ id: tricky, name: 'Set', rounds: [{ readings: [{ id: tricky }] }] }];
  const card = String(cardHtml({ ...base, id: tricky }, { selectable: true, sets }));
  assert.ok(card.includes(`href="reading.html?id=${enc}"`), 'cardHtml encodes r.id');
  assert.ok(card.includes(`href="compare.html?set=${enc}"`), 'cardHtml encodes s.id');

  const site = siteSet([{ at: 1, state: 'done', readings: [{ url: 'https://a.com/', state: 'done', id: tricky }] }]);
  const siteOut = String(siteCardHtml(site));
  assert.ok(siteOut.includes(`href="reading.html?id=${enc}"`), 'siteCardHtml encodes e.id');

  const setOut = String(setCardHtml({ id: tricky, name: 'Peers', urls: ['https://a.com/'], rounds: [] }));
  assert.ok(setOut.includes(`href="compare.html?set=${enc}"`), 'setCardHtml encodes set.id');

  const popupSrc = readFileSync(new URL('../extension/ui/popup.js', import.meta.url), 'utf8');
  assert.match(popupSrc, /reading\.html\?id=\$\{encodeURIComponent\(s\.readingId\)\}&tab=\$\{encodeURIComponent\(s\.tabId\)\}/);
  assert.match(popupSrc, /reading\.html\?id=\$\{encodeURIComponent\(msg\.readingId\)\}/);
});
