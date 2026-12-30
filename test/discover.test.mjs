import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLink, candidates, discover, unreadableReason, coverageLine, shouldOfferTabs, startProblem, plainFetcher,
  MAX_PAGES, GAP_MS, TAB_LOAD_MS, TAB_SETTLE_MS, PLAIN_TIMEOUT_MS,
} from '../extension/core/discover.js';
import { pageSignals } from '../extension/core/page-signals.js';

const BASE = 'https://s.test/';
const body = (words = 200) => `<html><head><title>Page</title></head><body><main><p>${'word '.repeat(words)}</p></main></body></html>`;
const linksTo = (...paths) => paths.map((p) => `<a href="${p}">x</a>`).join('');
const startPage = (...paths) => `<html><body><main><p>${'word '.repeat(200)}</p>${linksTo(...paths)}</main></body></html>`;

// A fake site from a { url: html } map; records calls and how many fetches overlap.
function fakeSite(map, { status = {}, redirect = {} } = {}) {
  const calls = [];
  const state = { inFlight: 0, maxInFlight: 0 };
  const fetchPage = async (url) => {
    calls.push(url);
    state.maxInFlight = Math.max(state.maxInFlight, ++state.inFlight);
    await Promise.resolve();
    state.inFlight--;
    const html = url in map ? map[url] : null;
    return { status: status[url] ?? (url in map ? 200 : 404), url: redirect[url] || url, html };
  };
  return { fetchPage, calls, state };
}

test('constants', () => {
  assert.equal(MAX_PAGES, 100);
  assert.equal(GAP_MS, 500);
});

test('normalizeLink folds the ways one page is linked', () => {
  const b = 'https://S.test/dir/';
  for (const h of ['/a', '/a/', '/a#x', '/a?utm=1', 'https://s.test/a/index.html', '//S.TEST/a']) assert.equal(normalizeLink(h, b), 'https://s.test/a');
  for (const h of [
    'mailto:a@b.c', 'https://other.test/a', '/f.pdf', '/account/logout', 'javascript:void(0)',
    '/%6cogout', '/account/%73ign-out', '/?action=%64elete', '/%256cogout', '/%ZZ/%6cogout', '/doc%2epdf',
  ]) assert.equal(normalizeLink(h, b), null, h);
  assert.equal(normalizeLink('/%ZZ/about', b), 'https://s.test/%ZZ/about');
  assert.equal(normalizeLink('/', b), 'https://s.test/');
  assert.equal(normalizeLink('/index.php', b), 'https://s.test/');
});

test('candidates: unique, start page removed, nav first', () => {
  const html = '<html><body><header><nav><a href="/a">A</a></nav></header><main><a href="/b">B</a><a href="/b/">B again</a>'
    + '<a href="/">home</a><a href="/a#x">A again</a><a href="/c?x=1">C</a></main></body></html>';
  const out = candidates(pageSignals(html, BASE));
  // url: as first linked, query string and fragment dropped (what is requested and recorded); key: one per page.
  assert.deepEqual(out, [
    { url: 'https://s.test/a', key: 'https://s.test/a', nav: true },
    { url: 'https://s.test/b', key: 'https://s.test/b', nav: false },
    { url: 'https://s.test/c', key: 'https://s.test/c', nav: false },
  ]);
});

test('discover reads one at a time with a gap, caps at max, counts coverage', async () => {
  const urls = ['a', 'b', 'c', 'd', 'e', 'f'].map((p) => `https://s.test/${p}`);
  const site = fakeSite(Object.fromEntries(urls.map((u) => [u, body()])));
  const sleeps = [];
  const progress = [];
  const d = await discover({
    startUrl: BASE, startHtml: startPage('/a', '/b', '/c', '/d', '/e', '/f'), fetchPage: site.fetchPage,
    sleep: async (ms) => { sleeps.push(ms); }, onProgress: (p) => progress.push(p), max: 4,
  });
  assert.deepEqual(site.calls, urls.slice(0, 4));
  assert.equal(site.state.maxInFlight, 1);
  assert.deepEqual(sleeps, [500, 500, 500]);
  assert.deepEqual([d.linked, d.read, d.notRead, d.stoppedBy, d.blocked], [6, 4, 2, null, false]);
  assert.equal(d.pages.length, 4);
  assert.equal(d.start.url, BASE);
  assert.deepEqual(progress.map((p) => [p.done, p.total]), [[1, 4], [2, 4], [3, 4], [4, 4]]);
  assert.equal(progress[0].url, urls[0]);
});

test('discover stops on 429 and on Stop', async () => {
  const map = Object.fromEntries(['a', 'b', 'c', 'd'].map((p) => [`https://s.test/${p}`, body()]));
  const start = startPage('/a', '/b', '/c', '/d');
  const limited = fakeSite(map, { status: { 'https://s.test/c': 429 } });
  const d = await discover({ startUrl: BASE, startHtml: start, fetchPage: limited.fetchPage, sleep: async () => {} });
  assert.equal(limited.calls.length, 3);
  assert.equal(d.stoppedBy, 'rate-limit');
  assert.equal(d.read, 2);
  assert.equal(d.notRead, 1);
  assert.match(coverageLine(d), /Stopped early: the site asked HARgus to slow down\.$/);

  const site = fakeSite(map);
  const u = await discover({ startUrl: BASE, startHtml: start, fetchPage: site.fetchPage, sleep: async () => {}, stopped: () => site.calls.length >= 2 });
  assert.equal(site.calls.length, 2);
  assert.equal(u.stoppedBy, 'user');
  assert.equal(u.read, 2);
  assert.equal(u.notRead, 2);
  assert.match(coverageLine(u), / Stopped early\.$/);
});

test('unreadable pages are listed with a reason and never grouped', async () => {
  const map = {
    'https://s.test/ok': body(),
    'https://s.test/pdfish': null,
    'https://s.test/away': body(),
    'https://s.test/login': '<html><head><title>Welcome</title></head><body><main><p>hello</p><input type="password"></main></body></html>',
  };
  const site = fakeSite(map, { status: { 'https://s.test/pdfish': 200 }, redirect: { 'https://s.test/away': 'https://other.test/x' } });
  const d = await discover({ startUrl: BASE, startHtml: startPage('/ok', '/missing', '/pdfish', '/away', '/login'), fetchPage: site.fetchPage, sleep: async () => {} });
  assert.deepEqual(d.pages.map((p) => p.url), ['https://s.test/ok']);
  assert.deepEqual(d.unreadable, [
    { url: 'https://s.test/missing', reason: 'answered 404' },
    { url: 'https://s.test/pdfish', reason: 'not an HTML page' },
    { url: 'https://s.test/away', reason: 'redirected to another site' },
    { url: 'https://s.test/login', reason: 'sign-in or bot check' },
  ]);
  assert.equal(d.blocked, true); // 4 of 5 requested came back unreadable
});

test('unreadableReason: bot-check titles, long pages with a form, and network errors in discover', async () => {
  const bot = '<html><head><title>Just a moment...</title></head><body><main><p>checking</p></main></body></html>';
  assert.equal(unreadableReason({ status: 200, url: 'https://s.test/a', html: bot }, 'https://s.test/a'), 'sign-in or bot check');
  const long = `<html><head><title>Sign in</title></head><body><main><p>${'word '.repeat(400)}</p><input type="password"></main></body></html>`;
  assert.equal(unreadableReason({ status: 200, url: 'https://s.test/a', html: long }, 'https://s.test/a'), null);
  assert.equal(unreadableReason({ status: 503, url: 'https://s.test/a', html: bot }, 'https://s.test/a'), 'answered 503');
  const d = await discover({
    startUrl: BASE, startHtml: startPage('/a'), sleep: async () => {},
    fetchPage: async () => { throw new Error('net down'); },
  });
  assert.equal(d.read, 0);
  assert.equal(d.unreadable.length, 1);
  assert.equal(d.unreadable[0].url, 'https://s.test/a');
});

test('a page that redirects to one already read is dropped, not listed twice', async () => {
  const site = fakeSite({ 'https://s.test/a': body(), 'https://s.test/b': body() }, { redirect: { 'https://s.test/b': 'https://s.test/a' } });
  const d = await discover({ startUrl: BASE, startHtml: startPage('/a', '/b'), fetchPage: site.fetchPage, sleep: async () => {} });
  assert.deepEqual(d.pages.map((p) => p.url), ['https://s.test/a']);
  assert.deepEqual(d.unreadable, []);
});

test('blocked: most candidates are sign-in pages', async () => {
  const login = '<html><head><title>Sign in</title></head><body><main><input type="password"></main></body></html>';
  const map = {
    'https://s.test/a': body(), 'https://s.test/b': body(),
    'https://s.test/c': login, 'https://s.test/d': login, 'https://s.test/e': login, 'https://s.test/f': login,
  };
  const site = fakeSite(map);
  const d = await discover({ startUrl: BASE, startHtml: startPage('/a', '/b', '/c', '/d', '/e', '/f'), fetchPage: site.fetchPage, sleep: async () => {} });
  assert.equal(d.blocked, true);
  assert.equal(d.read, 2);
  assert.equal(d.unreadable.length, 4);

  // Fewer than 5 requested is never "blocked".
  const few = await discover({ startUrl: BASE, startHtml: startPage('/c', '/d', '/e', '/f'), fetchPage: site.fetchPage, sleep: async () => {} });
  assert.equal(few.blocked, false);
});

test('further counts links beyond the candidates once', async () => {
  const map = {
    'https://s.test/a': body() + linksTo('/a', '/b', '/x', '/y/', '/'),
    'https://s.test/b': body() + linksTo('/x', '/y', '/z#frag', '/w.pdf', '/a'),
  };
  const site = fakeSite(map);
  const d = await discover({ startUrl: BASE, startHtml: startPage('/a', '/b'), fetchPage: site.fetchPage, sleep: async () => {} });
  assert.equal(d.further, 3); // x, y, z: not the start page, not a or b, each once
});

test('tab route constants', () => {
  assert.equal(TAB_LOAD_MS, 20_000);
  assert.equal(TAB_SETTLE_MS, 1_000);
});

test('startViaFetchPage: the start page is read through fetchPage first, counted as neither linked nor read', async () => {
  const site = fakeSite({ [BASE]: startPage('/a', '/b'), 'https://s.test/a': body(), 'https://s.test/b': body() });
  const sleeps = [];
  const progress = [];
  const d = await discover({
    startUrl: BASE, startHtml: startPage('/ignored'), startViaFetchPage: true, fetchPage: site.fetchPage,
    sleep: async (ms) => { sleeps.push(ms); }, onProgress: (p) => progress.push([p.done, p.total]),
  });
  assert.deepEqual(site.calls, [BASE, 'https://s.test/a', 'https://s.test/b']);
  assert.equal(site.state.maxInFlight, 1);
  assert.deepEqual(sleeps, [500, 500], 'a gap after the start page and between pages');
  assert.deepEqual([d.linked, d.read, d.notRead, d.blocked], [2, 2, 0, false]);
  assert.equal(d.start.url, BASE);
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
});

test('startViaFetchPage: an unreadable start page ends discovery as blocked, no candidate requested', async () => {
  const site = fakeSite({ [BASE]: startPage('/a', '/b') }, { status: { [BASE]: 403 } });
  const d = await discover({ startUrl: BASE, startViaFetchPage: true, fetchPage: site.fetchPage, sleep: async () => {} });
  assert.deepEqual(site.calls, [BASE]);
  assert.equal(d.blocked, true);
  assert.deepEqual(d.pages, []);
  assert.deepEqual(d.unreadable, [{ url: BASE, reason: 'answered 403' }]);
  assert.equal(d.linked, 0);
  assert.equal(d.start.url, BASE);

  const thrown = await discover({ startUrl: BASE, startViaFetchPage: true, sleep: async () => {}, fetchPage: async () => { throw new Error('gone'); } });
  assert.deepEqual(thrown.unreadable, [{ url: BASE, reason: 'request failed' }]);
});

test('Stop that ends the page being read: that page is not read, not listed as unreadable', async () => {
  let stop = false;
  const fetchPage = async (url) => {
    if (url === 'https://s.test/b') { stop = true; throw new Error('the tab was closed'); }
    return { status: 200, url, html: url === BASE ? startPage('/a', '/b', '/c') : body() };
  };
  const d = await discover({ startUrl: BASE, startViaFetchPage: true, fetchPage, sleep: async () => {}, stopped: () => stop });
  assert.deepEqual([d.read, d.notRead, d.stoppedBy, d.unreadable.length], [1, 2, 'user', 0]);

  // Stopped while the start page was being read.
  const s = await discover({ startUrl: BASE, startViaFetchPage: true, sleep: async () => {}, stopped: () => true, fetchPage: async () => { throw new Error('closed'); } });
  assert.deepEqual([s.blocked, s.stoppedBy, s.unreadable.length, s.linked], [true, 'user', 0, 0]);
});

test('a fetch that fails with a reason lists that reason', async () => {
  const late = Object.assign(new Error('did not finish loading'), { reason: 'did not finish loading' });
  const d = await discover({ startUrl: BASE, startHtml: startPage('/a'), sleep: async () => {}, fetchPage: async () => { throw late; } });
  assert.deepEqual(d.unreadable, [{ url: 'https://s.test/a', reason: 'did not finish loading' }]);
});

test('shouldOfferTabs: after plain requests that failed, never after the tab route', () => {
  const ok = { discovery: { blocked: false }, grouping: { shell: false } };
  assert.equal(shouldOfferTabs({ startFailed: true, via: 'fetch' }), true);
  assert.equal(shouldOfferTabs({ discovery: { blocked: true }, grouping: { shell: false }, via: 'fetch' }), true);
  assert.equal(shouldOfferTabs({ discovery: { blocked: false }, grouping: { shell: true }, via: 'fetch' }), true);
  assert.equal(shouldOfferTabs({ ...ok, via: 'fetch' }), false);
  for (const failed of [{ startFailed: true }, { discovery: { blocked: true } }, { grouping: { shell: true } }]) {
    assert.equal(shouldOfferTabs({ ...failed, via: 'tabs' }), false);
  }
});

test('coverageLine wording', () => {
  assert.equal(coverageLine({ read: 70, linked: 94, further: 362, stoppedBy: null }), 'Read 70 of 94 pages linked from the starting page. 362 more pages are one click further and were not looked at.');
  assert.equal(coverageLine({ read: 3, linked: 3, further: 0, stoppedBy: null }), 'Read 3 of 3 pages linked from the starting page.');
});

test('a page is requested as the site links to it; /a, /a/ and /a/index.html are still one candidate', async () => {
  const start = startPage('/about/?utm=x#top', '/a?page=2', '/a/', '/a/index.html', '/b/index.html#top', '/b');
  assert.deepEqual(candidates(pageSignals(start, BASE)).map((c) => [c.url, c.key]), [
    ['https://s.test/about/', 'https://s.test/about'],
    ['https://s.test/a', 'https://s.test/a'],
    ['https://s.test/b/index.html', 'https://s.test/b'],
  ]);
  // A server that answers /about/ and not /about: the linked spelling is the one that works. The query string and
  // fragment are dropped, so no tracking parameter or page number reaches the recorded path.
  const site = fakeSite({ 'https://s.test/about/': body() + linksTo('/a/', '/zzz'), 'https://s.test/a': body(), 'https://s.test/b/index.html': body() });
  const d = await discover({ startUrl: BASE, startHtml: start, fetchPage: site.fetchPage, sleep: async () => {} });
  assert.deepEqual(site.calls, ['https://s.test/about/', 'https://s.test/a', 'https://s.test/b/index.html']);
  assert.deepEqual(d.pages.map((p) => p.url), ['https://s.test/about/', 'https://s.test/a', 'https://s.test/b/index.html']);
  assert.deepEqual([d.linked, d.read, d.further], [3, 3, 1], '/a/ on a page read is the candidate /a, not a page further on');
  assert.deepEqual(d.pages.map((p) => p.path), ['/about', '/a', '/b/index.html'], 'row ids stay the normalised path');
});

test('a result without a final URL is read at the address requested', async () => {
  const d = await discover({ startUrl: BASE, startHtml: startPage('/a/'), sleep: async () => {}, fetchPage: async () => ({ status: 200, url: '', html: body() }) });
  assert.deepEqual(d.pages.map((p) => p.url), ['https://s.test/a/']);
});

test('startProblem and the tab offer: a start page that is a shell, or links to nothing', () => {
  const shellStart = pageSignals('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', BASE);
  const noLinks = pageSignals(body(), BASE);
  const fine = pageSignals(startPage('/a'), BASE);
  assert.equal(startProblem({ start: shellStart, linked: 0 }), 'shell');
  assert.equal(startProblem({ start: shellStart, linked: 3 }), 'shell');
  assert.equal(startProblem({ start: noLinks, linked: 0 }), 'no-links');
  assert.equal(startProblem({ start: fine, linked: 1 }), null);
  assert.equal(startProblem({ blocked: false }), null);
  const grouping = { shell: false };
  assert.equal(shouldOfferTabs({ discovery: { start: shellStart, linked: 0, blocked: false }, grouping, via: 'fetch' }), true);
  assert.equal(shouldOfferTabs({ discovery: { start: noLinks, linked: 0, blocked: false }, grouping, via: 'fetch' }), true);
  assert.equal(shouldOfferTabs({ discovery: { start: fine, linked: 1, blocked: false }, grouping, via: 'fetch' }), false);
  assert.equal(shouldOfferTabs({ discovery: { start: noLinks, linked: 0, blocked: false }, grouping, via: 'tabs' }), false, 'nothing more to offer');
});

test('a script-built start page: discovery by plain request finds nothing to read', async () => {
  const spa = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
  const site = fakeSite({});
  const d = await discover({ startUrl: BASE, startHtml: spa, fetchPage: site.fetchPage, sleep: async () => {} });
  assert.deepEqual([d.linked, d.read, d.blocked, site.calls.length], [0, 0, false, 0]);
  assert.equal(startProblem(d), 'shell');
  assert.equal(shouldOfferTabs({ discovery: d, grouping: { shell: false }, via: 'fetch' }), true);
});

// A fetch stand-in: answers after `ms` unless its signal aborts first, as fetch does.
const slowFetch = (ms, calls = []) => (url, init) => new Promise((resolve, reject) => {
  calls.push({ url, init });
  const t = setTimeout(() => resolve({ status: 200, url, headers: { get: () => 'text/html; charset=utf-8' }, text: async () => body() }), ms);
  init.signal.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason); });
});

test('plainFetcher: no cookies, the Accept header, HTML only', async () => {
  assert.equal(PLAIN_TIMEOUT_MS, 20_000);
  const calls = [];
  const res = await plainFetcher({ fetch: slowFetch(0, calls) })('https://s.test/a');
  assert.deepEqual([res.status, res.url, res.html], [200, 'https://s.test/a', body()]);
  const { init } = calls[0];
  assert.deepEqual([init.credentials, init.redirect], ['omit', 'manual']);
  assert.match(init.headers.Accept, /^text\/html,/);
  assert.ok(init.signal instanceof AbortSignal);
  const pdf = async (url) => ({ status: 200, url, headers: { get: () => 'application/pdf' }, text: async () => { throw new Error('not read'); } });
  assert.equal((await plainFetcher({ fetch: pdf })('https://s.test/a.pdf')).html, null);
});

test('plainFetcher: a request that hangs ends as "did not finish loading"; Stop ends it at once as not read', async () => {
  const late = await plainFetcher({ fetch: slowFetch(5_000), timeoutMs: 20 })('https://s.test/slow').catch((e) => e);
  assert.equal(late.reason, 'did not finish loading');
  // In discovery: the hanging page is listed, the next page is still read.
  const fetchPage = plainFetcher({ fetch: (url, init) => slowFetch(url.endsWith('/slow') ? 5_000 : 0)(url, init), timeoutMs: 20 });
  const d = await discover({ startUrl: BASE, startHtml: startPage('/a', '/slow', '/b'), fetchPage, sleep: async () => {} });
  assert.deepEqual(d.unreadable, [{ url: 'https://s.test/slow', reason: 'did not finish loading' }]);
  assert.equal(d.read, 2);

  // Stop: the request under way is aborted; discovery ends as stopped and that page is neither read nor unreadable.
  const stop = new AbortController();
  const stoppable = plainFetcher({ fetch: (url, init) => slowFetch(url.endsWith('/slow') ? 5_000 : 0)(url, init), signal: stop.signal, timeoutMs: 5_000 });
  const t = Date.now();
  setTimeout(() => stop.abort(), 20);
  const s = await discover({ startUrl: BASE, startHtml: startPage('/a', '/slow', '/b'), fetchPage: stoppable, sleep: async () => {}, stopped: () => stop.signal.aborted });
  assert.ok(Date.now() - t < 1_000, 'at once, not when the page answers');
  assert.deepEqual([s.read, s.notRead, s.stoppedBy, s.unreadable.length], [1, 2, 'user', 0]);
});

test('plainFetcher: follows same-host redirects, blocks off-host/private redirects, caps hops, and handles opaqueredirect safely', async () => {
  // Same-host redirect succeeds:
  const sameHostCalls = [];
  const sameHostFetch = async (url) => {
    sameHostCalls.push(url);
    if (url === 'https://s.test/old') return { status: 301, url, headers: { get: (k) => (k.toLowerCase() === 'location' ? '/new' : '') } };
    return { status: 200, url, headers: { get: () => 'text/html' }, text: async () => body() };
  };
  const ok = await plainFetcher({ fetch: sameHostFetch })('https://s.test/old');
  assert.deepEqual(sameHostCalls, ['https://s.test/old', 'https://s.test/new']);
  assert.equal(ok.url, 'https://s.test/new');
  assert.equal(ok.html, body());

  // Public host redirecting to private/loopback/metadata hosts is blocked BEFORE contacting the private target:
  for (const target of [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8080/admin',
    'http://[::ffff:10.0.0.1]/secret',
    'http://localhost/internal',
    'http://router.home.arpa/',
  ]) {
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return { status: 302, url, headers: { get: (k) => (k.toLowerCase() === 'location' ? target : '') } };
    };
    const err = await plainFetcher({ fetch })('https://s.test/redir').catch((e) => e);
    assert.equal(err.reason, 'redirect to private network', target);
    assert.deepEqual(calls, ['https://s.test/redir'], `must never fetch ${target}`);
  }

  // Off-host redirect is blocked BEFORE contacting the other host:
  const offCalls = [];
  const offErr = await plainFetcher({
    fetch: async (url) => {
      offCalls.push(url);
      return { status: 302, url, headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://other.test/x' : '') } };
    },
  })('https://s.test/away').catch((e) => e);
  assert.equal(offErr.reason, 'redirected to another site');
  assert.deepEqual(offCalls, ['https://s.test/away']);

  // Redirect loop capped at 10 hops:
  let loopCalls = 0;
  const loopErr = await plainFetcher({
    fetch: async (url) => {
      loopCalls++;
      return { status: 302, url, headers: { get: (k) => (k.toLowerCase() === 'location' ? `/hop-${loopCalls}` : '') } };
    },
  })('https://s.test/hop-0').catch((e) => e);
  assert.equal(loopErr.reason, 'too many redirects');
  assert.equal(loopCalls, 11);

  // opaqueredirect on a public host is cancelled and rejected without falling back to redirect:'follow':
  let cancelled = false;
  const opaqueCalls = [];
  const opaqueErr = await plainFetcher({
    fetch: async (url, init) => {
      opaqueCalls.push({ url, redirect: init.redirect });
      return { type: 'opaqueredirect', status: 0, url: '', body: { cancel: async () => { cancelled = true; } } };
    },
  })('https://s.test/opaque').catch((e) => e);
  assert.equal(opaqueErr.reason, 'redirect could not be verified');
  assert.equal(cancelled, true);
  assert.deepEqual(opaqueCalls, [{ url: 'https://s.test/opaque', redirect: 'manual' }]);

  // opaqueredirect on a local/private host follows same-host safely, still blocking off-host:
  const localCalls = [];
  const localOk = await plainFetcher({
    fetch: async (url, init) => {
      localCalls.push(init.redirect);
      if (init.redirect === 'manual') return { type: 'opaqueredirect', status: 0, url: '' };
      return { status: 200, url: 'http://localhost:3000/new', headers: { get: () => 'text/html' }, text: async () => body() };
    },
  })('http://localhost:3000/old');
  assert.deepEqual(localCalls, ['manual', 'follow']);
  assert.equal(localOk.url, 'http://localhost:3000/new');

  let localOffCancelled = false;
  const localOffErr = await plainFetcher({
    fetch: async (url, init) => {
      if (init.redirect === 'manual') return { type: 'opaqueredirect', status: 0, url: '' };
      return { status: 200, url: 'https://other.test/x', body: { cancel: async () => { localOffCancelled = true; } }, headers: { get: () => 'text/html' }, text: async () => body() };
    },
  })('http://localhost:3000/away').catch((e) => e);
  assert.equal(localOffErr.reason, 'redirected to another site');
  assert.equal(localOffCancelled, true);
});
