import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardHtml, setCardHtml, siteCardHtml } from '../extension/ui/library-card.js';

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
