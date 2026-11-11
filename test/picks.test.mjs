import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initialPicks, toggle, rename, setExample, addExample, removeExample, pagesToRecord, estimateMinutes, startHtml, readStart, siteSettings,
  shownPath, startRecording,
} from '../extension/core/picks.js';

const u = (p) => `https://s.test${p}`;
const grouping = () => ({
  start: { id: '/', name: 'Home', kind: 'section', members: [u('/')], example: u('/'), languageVersions: [u('/ja'), u('/ko')] },
  types: [
    { id: '/blog/a', name: 'Blog · content pages', kind: 'content', members: [u('/blog/a'), u('/blog/b'), u('/blog/c')], example: u('/blog/b') },
    { id: '/shop/x', name: 'Shop', kind: null, members: [u('/shop/x'), u('/shop/y')], example: u('/shop/x') },
  ],
  singles: [
    { id: '/about', name: 'About', kind: 'content', members: [u('/about')], example: u('/about') },
    { id: '/contact', name: 'Contact', kind: 'form', members: [u('/contact')], example: u('/contact') },
  ],
  shell: false,
});

test('initialPicks: start on, types on with their example, singles off', () => {
  const p = initialPicks(grouping());
  assert.deepEqual(p.rows.map((r) => [r.id, r.group, r.on]), [
    ['/', 'start', true], ['/blog/a', 'type', true], ['/shop/x', 'type', true], ['/about', 'single', false], ['/contact', 'single', false],
  ]);
  assert.deepEqual(p.rows[1].examples, [u('/blog/b')]);
  assert.deepEqual(p.rows[0].languageVersions, [u('/ja'), u('/ko')]);
});

test('toggle: flips a row; the start row cannot be unticked', () => {
  const p = initialPicks(grouping());
  assert.equal(toggle(p, '/').rows[0].on, true);
  assert.equal(toggle(p, '/about').rows[3].on, true);
  assert.equal(toggle(p, '/blog/a').rows[1].on, false);
  assert.equal(p.rows[3].on, false, 'the input is unchanged');
});

test('rename: trims, collapses whitespace, caps at 80; empty restores the generated name', () => {
  const p = initialPicks(grouping());
  const r = rename(p, '/blog/a', '  Blog   posts \n ');
  assert.equal(r.rows[1].name, 'Blog posts');
  assert.equal(rename(p, '/blog/a', 'x'.repeat(100)).rows[1].name.length, 80);
  assert.equal(rename(r, '/blog/a', '   ').rows[1].name, 'Blog · content pages');
});

test('pagesToRecord: start first, ticked rows in order, stands and typeId', () => {
  const p = toggle(initialPicks(grouping()), '/contact');
  const pages = pagesToRecord(p);
  assert.deepEqual(pages.map((x) => x.url), [u('/'), u('/blog/b'), u('/shop/x'), u('/contact')]);
  assert.deepEqual(pages[0], { url: u('/'), path: '/', name: 'Home', kind: 'section', typeId: null, stands: [], start: true });
  assert.deepEqual(pages[1], { url: u('/blog/b'), path: '/blog/b', name: 'Blog · content pages', kind: 'content', typeId: '/blog/a', stands: [u('/blog/a'), u('/blog/c')] });
  assert.equal(pages[3].typeId, null);
  assert.deepEqual(pages[3].stands, []);
  assert.equal(pages[3].start, undefined);
});

test('a second example yields two SitePages, each standing for the rest', () => {
  const p = addExample(initialPicks(grouping()), '/blog/a', u('/blog/c'));
  assert.deepEqual(p.rows[1].examples, [u('/blog/b'), u('/blog/c')]);
  const blog = pagesToRecord(p).filter((x) => x.typeId === '/blog/a');
  assert.deepEqual(blog.map((x) => x.url), [u('/blog/b'), u('/blog/c')]);
  for (const x of blog) assert.deepEqual(x.stands, [u('/blog/a')]);
});

test('setExample: a member replaces; a non-member or a duplicate is refused', () => {
  const p = addExample(initialPicks(grouping()), '/blog/a', u('/blog/c'));
  assert.deepEqual(setExample(p, '/blog/a', 0, u('/blog/a')).rows[1].examples, [u('/blog/a'), u('/blog/c')]);
  assert.deepEqual(setExample(p, '/blog/a', 0, u('/elsewhere')), p);
  assert.deepEqual(setExample(p, '/blog/a', 0, u('/blog/c')), p);
  assert.deepEqual(addExample(p, '/blog/a', u('/blog/c')), p);
  assert.deepEqual(addExample(p, '/blog/a', u('/shop/x')), p);
});

test('removeExample: never below one', () => {
  const p = addExample(initialPicks(grouping()), '/blog/a', u('/blog/c'));
  const one = removeExample(p, '/blog/a', 0);
  assert.deepEqual(one.rows[1].examples, [u('/blog/c')]);
  assert.deepEqual(removeExample(one, '/blog/a', 0), one);
});

test('estimateMinutes', () => {
  assert.equal(estimateMinutes(8, 1), 3);
  assert.equal(estimateMinutes(1, 1), 1);
  assert.equal(estimateMinutes(9, 3), 9);
});

test('startHtml: the main document body, base64 decoded; null when there is none', () => {
  const doc = (content, extra = {}) => ({ request: { url: u('/') }, response: { status: 200, content: { mimeType: 'text/html', ...content } }, _resourceType: 'document', ...extra });
  const reading = (entries) => ({ log: { entries, _harplus: { target: { url: u('/'), finalUrl: u('/') } } } });
  const css = { request: { url: u('/a.css') }, response: { status: 200, content: { mimeType: 'text/css', text: 'body{}' } }, _resourceType: 'stylesheet' };
  assert.equal(startHtml(reading([css, doc({ text: '<p>hi</p>' })])), '<p>hi</p>');
  assert.equal(startHtml(reading([doc({ text: Buffer.from('<p>é</p>').toString('base64'), encoding: 'base64' })])), '<p>é</p>');
  assert.equal(startHtml(reading([doc({})])), null);
  assert.equal(startHtml(reading([css])), null);
  assert.equal(startHtml(reading([])), null);
});

test('readStart: the held copy needs no fetch; a fetched start page waits the gap before discovery', async () => {
  const log = [];
  const fetchStart = async (url) => { log.push(`fetch ${url}`); return '<p>start</p>'; };
  const sleep = async (ms) => { log.push(`sleep ${ms}`); };
  const held = { log: { entries: [{ request: { url: u('/') }, response: { status: 200, content: { mimeType: 'text/html', text: '<p>held</p>' } }, _resourceType: 'document' }], _harplus: { target: { finalUrl: u('/') } } } };
  assert.equal(await readStart({ reading: held, startUrl: u('/'), fetchStart, sleep, gapMs: 500 }), '<p>held</p>');
  assert.deepEqual(log, []);
  const empty = { log: { entries: [], _harplus: { target: { finalUrl: u('/') } } } };
  assert.equal(await readStart({ reading: empty, startUrl: u('/'), fetchStart, sleep, gapMs: 500 }), '<p>start</p>');
  assert.deepEqual(log, [`fetch ${u('/')}`, 'sleep 500']);
  const failing = async () => { throw new Error('offline'); };
  assert.equal(await readStart({ reading: empty, startUrl: u('/'), fetchStart: failing, sleep, gapMs: 500 }), null);
});

test('siteSettings: a site round records with the start reading\'s view options, not its view results', () => {
  const reading = (capture) => ({ log: { entries: [], _harplus: { capture, screenshots: [] } } });
  // Views turned off: the reading holds no view results, which a round must not read as "every view".
  const off = siteSettings(reading({ device: 'desktop', throttle: 'none', views: {}, viewsSkipped: [{ view: 'dark', reason: 'disabled' }] }));
  assert.ok(Object.keys(off.views).length > 5, 'a boolean for every view option');
  assert.deepEqual(Object.entries(off.views).filter(([, on]) => on), [], 'no view on');
  assert.equal(off.device, 'desktop');
  assert.equal(off.runs, 1);
  // A measured view stays on, the rest off.
  const dark = siteSettings(reading({ device: 'mobile', views: { dark: { measured: true } } }));
  assert.deepEqual(Object.entries(dark.views).filter(([, on]) => on).map(([k]) => k), ['dark']);
  assert.equal(dark.device, 'mobile');
});

test('a page is recorded at the path of its URL, trailing slash kept (and a query, which only the starting page can carry); the shown path drops the slash', () => {
  const g = grouping();
  g.singles[0] = { id: '/about', name: 'About', kind: 'content', members: [u('/about/')], example: u('/about/') };
  g.singles[1] = { id: '/search', name: 'Search', kind: 'form', members: [u('/search/?q=x')], example: u('/search/?q=x') };
  const pages = pagesToRecord(toggle(toggle(initialPicks(g), '/about'), '/search'));
  assert.deepEqual(pages.slice(-2).map((p) => [p.url, p.path]), [[u('/about/'), '/about/'], [u('/search/?q=x'), '/search/?q=x']]);
  assert.equal(pages[0].path, '/');
  // The starting page keeps the path and query its reading was recorded at.
  const g2 = grouping();
  g2.start = { ...g2.start, members: [u('/shop/?lang=en')], example: u('/shop/?lang=en') };
  assert.equal(pagesToRecord(initialPicks(g2))[0].path, '/shop/?lang=en');
  assert.equal(shownPath(u('/about/')), '/about');
  assert.equal(shownPath(u('/search/?q=x')), '/search?q=x');
  assert.equal(shownPath(u('/')), '/');
});

test('startRecording: the saved set is removed only when the background refuses it', async () => {
  const set = { id: 's1' };
  const run = async (send) => {
    const log = [];
    const error = await startRecording({
      set, save: async (s) => { log.push(['save', s.id]); }, send: async (m) => { log.push(['send', m.type, m.setId]); return send(); },
      remove: async (id) => { log.push(['remove', id]); },
    });
    return { error, log };
  };
  const ok = await run(() => ({ ok: true }));
  assert.deepEqual(ok, { error: null, log: [['save', 's1'], ['send', 'harplus:record-set', 's1']] });
  const refused = await run(() => ({ error: 'Another set is recording' }));
  assert.equal(refused.error, 'Another set is recording');
  assert.deepEqual(refused.log.at(-1), ['remove', 's1']);
  // The message failed (the worker restarted, say): the background may be recording the set, so it stays.
  const threw = await run(() => { throw new Error('The message port closed before a response was received.'); });
  assert.equal(threw.error, 'The message port closed before a response was received.');
  assert.ok(!threw.log.some((l) => l[0] === 'remove'));
  const failedSave = await startRecording({ set, save: async () => { throw new Error(''); }, send: async () => ({}), remove: async () => {} });
  assert.equal(failedSave, 'Could not start recording');
});
