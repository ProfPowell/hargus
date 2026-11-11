import test from 'node:test';
import assert from 'node:assert/strict';
import { openTabReader, isSkipped, notAPage, sameUrl, offSite, SKIPPED, NOT_HTML, OFF_SITE } from '../extension/browser/tab-reader.js';

const MAIN = 'F1';
const PAGE = '<html><body><main><p>hello</p></main></body></html>';

// A stand-in for chrome.tabs and chrome.debugger: a log of calls, events to emit, and per-command answers.
function fakeChrome(answer = {}) {
  const log = [];
  const on = { event: new Set(), detach: new Set() };
  const emit = (method, params) => { for (const f of [...on.event]) f({ tabId: 7 }, method, params); };
  const listener = (set) => ({ addListener: (f) => set.add(f), removeListener: (f) => set.delete(f) });
  // By default a navigation answers 200 and loads on the next turn.
  const defaults = {
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: MAIN } } }),
    'Page.navigate': ({ url }) => {
      setTimeout(() => {
        emit('Network.responseReceived', { type: 'Document', frameId: MAIN, response: { status: 200, url, mimeType: 'text/html' } });
        emit('Page.loadEventFired', {});
      });
      return { frameId: MAIN, loaderId: 'L' };
    },
    'Runtime.evaluate': () => ({ result: { value: { html: PAGE, url: 'https://s.test/a' } } }),
  };
  const api = {
    tabs: {
      create: async (opts) => { log.push(['create', opts]); return { id: 7 }; },
      remove: async (id) => { log.push(['remove', id]); },
    },
    debugger: {
      attach: async () => { log.push(['attach']); },
      detach: async () => { log.push(['detach']); },
      sendCommand: async (target, method, params) => {
        log.push([method, params]);
        const f = answer[method] || defaults[method];
        return f ? f(params, emit) : {};
      },
      onEvent: listener(on.event),
      onDetach: listener(on.detach),
    },
  };
  const sent = (method) => log.filter((l) => l[0] === method).map((l) => l[1]);
  return { api, log, emit, sent, on };
}

const quick = { settleMs: 0, loadMs: 200 };
const reasonOf = async (p) => { try { await p; return 'resolved'; } catch (e) { return e.reason ?? e.message; } };

test('isSkipped and notAPage', () => {
  assert.equal(isSkipped('https://s.test/account/logout'), true);
  assert.equal(isSkipped('https://s.test/x?action=delete'), true);
  assert.equal(isSkipped('https://s.test/articles/one'), false);
  const h = (pairs) => Object.entries(pairs).map(([name, value]) => ({ name, value }));
  assert.equal(notAPage(h({ 'Content-Disposition': 'attachment; filename=a.csv', 'Content-Type': 'text/html' }), false), true);
  assert.equal(notAPage(h({ 'content-type': 'text/csv' }), true), true);
  assert.equal(notAPage(h({ 'content-type': 'text/csv' }), false), false, 'a frame that renders is left alone');
  assert.equal(notAPage(h({ 'content-type': 'text/html; charset=utf-8' }), true), false);
});

test('a page read in the tab: background tab, documents intercepted, status, URL and HTML', async () => {
  const c = fakeChrome();
  const r = await openTabReader({ api: c.api, ...quick });
  assert.deepEqual(c.log[0], ['create', { active: false, url: 'about:blank' }]);
  assert.deepEqual(c.sent('Fetch.enable')[0].patterns.map((p) => [p.resourceType, p.requestStage]), [['Document', 'Request'], ['Document', 'Response']]);
  assert.deepEqual(await r.fetchPage('https://s.test/a'), { status: 200, url: 'https://s.test/a', html: PAGE });
  await r.close();
});

test('an evaluate that never answers ends at the deadline', async () => {
  const c = fakeChrome({ 'Runtime.evaluate': () => new Promise(() => {}) });
  const r = await openTabReader({ api: c.api, settleMs: 0, loadMs: 30 });
  assert.equal(await reasonOf(r.fetchPage('https://s.test/a')), 'did not finish loading');
  await r.close();
});

test('dialogs are answered Cancel, except leaving the page', async () => {
  const c = fakeChrome();
  const r = await openTabReader({ api: c.api, ...quick });
  c.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete everything?' });
  c.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
  c.emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
  assert.deepEqual(c.sent('Page.handleJavaScriptDialog'), [{ accept: false }, { accept: false }, { accept: true }]);
  await r.close();
});

test('close removes the tab at once, ends the page being read, and is safe twice', async () => {
  const c = fakeChrome({ 'Page.navigate': () => new Promise(() => {}) });
  const r = await openTabReader({ api: c.api, settleMs: 0, loadMs: 10_000 });
  const reading = r.fetchPage('https://s.test/slow');
  await new Promise((res) => setTimeout(res));
  const t = Date.now();
  const closing = r.close();
  assert.deepEqual(c.log.filter((l) => l[0] === 'remove' || l[0] === 'detach').map((l) => l[0]), ['remove', 'detach'], 'the remove is sent first, before anything is awaited');
  assert.equal(await reasonOf(reading), 'the tab was closed');
  assert.ok(Date.now() - t < 100, 'at once, not at the deadline');
  await closing;
  await r.close();
  assert.equal(c.log.filter((l) => l[0] === 'remove').length, 1);
  assert.equal(c.on.event.size, 0, 'listeners removed');
  assert.match(await reasonOf(r.fetchPage('https://s.test/b')), /the tab is gone/);
});

test('a document request to a sign-out URL is failed before it is sent and the page is not read', async () => {
  const c = fakeChrome({
    'Page.navigate': (_, emit) => {
      setTimeout(() => {
        emit('Fetch.requestPaused', { requestId: 'r1', frameId: MAIN, request: { url: 'https://s.test/bye' } });
        emit('Fetch.requestPaused', { requestId: 'r2', frameId: MAIN, request: { url: 'https://s.test/account/logout' } });
      });
      return new Promise(() => {}); // the navigation never settles on its own
    },
  });
  const r = await openTabReader({ api: c.api, ...quick });
  assert.equal(await reasonOf(r.fetchPage('https://s.test/bye')), SKIPPED);
  assert.deepEqual(c.sent('Fetch.continueRequest'), [{ requestId: 'r1' }]);
  assert.deepEqual(c.sent('Fetch.failRequest'), [{ requestId: 'r2', errorReason: 'BlockedByClient' }]);
  assert.equal(c.sent('Page.stopLoading').length, 1);
  assert.equal(c.sent('Runtime.evaluate').length, 0, 'nothing is read');
  await r.close();
});

test('a redirect response is let through whatever its content type', async () => {
  const c = fakeChrome({
    'Page.navigate': ({ url }, emit) => {
      emit('Fetch.requestPaused', {
        requestId: 'r1', frameId: MAIN, request: { url }, responseStatusCode: 302,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }, { name: 'Location', value: 'https://s.test/a/' }],
      });
      setTimeout(() => {
        emit('Network.responseReceived', { type: 'Document', frameId: MAIN, response: { status: 200, url: 'https://s.test/a/', mimeType: 'text/html' } });
        emit('Page.loadEventFired', {});
      });
      return { frameId: MAIN, loaderId: 'L' };
    },
  });
  const r = await openTabReader({ api: c.api, ...quick });
  assert.equal((await r.fetchPage('https://s.test/a')).status, 200);
  assert.deepEqual(c.sent('Fetch.continueRequest'), [{ requestId: 'r1' }]);
  assert.deepEqual(c.sent('Fetch.failRequest'), []);
  await r.close();
});

test('the page asked for is read even when its URL matches the skip list; a navigation on to one is not', async () => {
  const start = 'https://s.test/help/unsubscribe/'; // ("rubbish-removal" does not match SKIP: "remov-al")
  assert.equal(isSkipped(start), true);
  let leave = false;
  const c = fakeChrome({
    'Page.navigate': ({ url }, emit) => {
      emit('Fetch.requestPaused', { requestId: 'r1', frameId: MAIN, request: { url: url.replace(/\/$/, '') } }); // no trailing slash: still the page
      setTimeout(() => {
        if (leave) emit('Fetch.requestPaused', { requestId: 'r2', frameId: MAIN, request: { url: 'https://s.test/logout' } });
        emit('Network.responseReceived', { type: 'Document', frameId: MAIN, response: { status: 200, url, mimeType: 'text/html' } });
        emit('Page.loadEventFired', {});
      });
      return { frameId: MAIN, loaderId: 'L' };
    },
    'Fetch.continueRequest': () => ({}),
  });
  const r = await openTabReader({ api: c.api, settleMs: 20, loadMs: 500 });
  assert.equal((await r.fetchPage(start)).status, 200, 'the starting page is read');
  assert.deepEqual(c.sent('Fetch.failRequest'), []);
  // A frame at a skip-listed URL is still failed, even the same URL.
  c.emit('Fetch.requestPaused', { requestId: 'f1', frameId: 'child', request: { url: start } });
  assert.deepEqual(c.sent('Fetch.failRequest'), [{ requestId: 'f1', errorReason: 'BlockedByClient' }]);
  leave = true;
  assert.equal(await reasonOf(r.fetchPage(start)), SKIPPED, 'the same page sending the browser on to /logout');
  assert.deepEqual(c.sent('Fetch.failRequest').at(-1), { requestId: 'r2', errorReason: 'BlockedByClient' });
  await r.close();
});

test('sameUrl ignores a trailing slash and the fragment', () => {
  assert.equal(sameUrl('https://s.test/a/', 'https://s.test/a#x'), true);
  assert.equal(sameUrl('https://s.test/a', 'https://s.test/a?x=1'), false);
  assert.equal(sameUrl('https://s.test/a', 'not a url'), false);
});

test('a document that would download is failed and listed as not an HTML page', async () => {
  const c = fakeChrome({
    'Page.navigate': (_, emit) => {
      // The response is paused (and failed) before the navigation answers with its error.
      emit('Fetch.requestPaused', {
        requestId: 'r1', frameId: MAIN, request: { url: 'https://s.test/export' }, responseStatusCode: 200,
        responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename=x.csv' }],
      });
      return { frameId: MAIN, errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
    },
  });
  const r = await openTabReader({ api: c.api, ...quick });
  assert.equal(await reasonOf(r.fetchPage('https://s.test/export')), NOT_HTML);
  assert.deepEqual(c.sent('Fetch.failRequest'), [{ requestId: 'r1', errorReason: 'BlockedByClient' }]);
  await r.close();
});

test('the debugger letting go ends the page being read', async () => {
  const c = fakeChrome({ 'Page.navigate': () => new Promise(() => {}) });
  const r = await openTabReader({ api: c.api, settleMs: 0, loadMs: 10_000 });
  const reading = r.fetchPage('https://s.test/a');
  await new Promise((res) => setTimeout(res));
  for (const f of c.on.detach) f({ tabId: 7 }, 'target_closed');
  assert.equal(await reasonOf(reading), 'the tab is gone (target_closed)');
  await r.close();
});

test('a 200 that carries Location is no redirect: with Content-Disposition attachment it is failed', async () => {
  const c = fakeChrome({
    'Page.navigate': (_, emit) => {
      emit('Fetch.requestPaused', {
        requestId: 'r1', frameId: MAIN, request: { url: 'https://s.test/export' }, responseStatusCode: 200,
        responseHeaders: [{ name: 'Location', value: 'https://s.test/elsewhere' }, { name: 'Content-Disposition', value: 'attachment; filename=x.csv' }],
      });
      return { frameId: MAIN, errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
    },
  });
  const r = await openTabReader({ api: c.api, ...quick });
  assert.equal(await reasonOf(r.fetchPage('https://s.test/export')), NOT_HTML);
  assert.deepEqual(c.sent('Fetch.failRequest'), [{ requestId: 'r1', errorReason: 'BlockedByClient' }]);
  assert.deepEqual(c.sent('Fetch.continueRequest'), []);
  await r.close();
});

test('offSite: another host, web pages only', () => {
  assert.equal(offSite('https://other.test/x', 'https://s.test/a'), true);
  assert.equal(offSite('https://www.s.test/a', 'https://s.test/a'), true);
  assert.equal(offSite('https://s.test:8443/a', 'https://s.test/a'), true);
  assert.equal(offSite('http://s.test/a', 'https://s.test/a'), false, 'the scheme alone is the same site');
  assert.equal(offSite('about:blank', 'https://s.test/a'), false);
  assert.equal(offSite('https://other.test/x', null), false);
});

test('a main-frame request to another host is failed before it is sent; a frame to another host is left alone', async () => {
  const c = fakeChrome({
    'Page.navigate': ({ url }, emit) => {
      setTimeout(() => {
        emit('Fetch.requestPaused', { requestId: 'r1', frameId: MAIN, request: { url } });
        // The same-host link answered with a redirect; the browser now asks the other site for its page.
        emit('Fetch.requestPaused', { requestId: 'r2', frameId: MAIN, request: { url: 'https://other.test/landing' } });
      });
      return new Promise(() => {});
    },
  });
  const r = await openTabReader({ api: c.api, ...quick });
  assert.equal(OFF_SITE, 'redirected to another site');
  assert.equal(await reasonOf(r.fetchPage('https://s.test/out?to=other')), OFF_SITE);
  assert.deepEqual(c.sent('Fetch.continueRequest'), [{ requestId: 'r1' }]);
  assert.deepEqual(c.sent('Fetch.failRequest'), [{ requestId: 'r2', errorReason: 'BlockedByClient' }]);
  assert.equal(c.sent('Page.stopLoading').length, 1);
  assert.equal(c.sent('Runtime.evaluate').length, 0, 'nothing is read');
  // An embed from another host loads as it would for the user.
  c.emit('Fetch.requestPaused', { requestId: 'f1', frameId: 'child', request: { url: 'https://video.test/embed/1' } });
  assert.deepEqual(c.sent('Fetch.continueRequest').at(-1), { requestId: 'f1' });
  assert.equal(c.sent('Fetch.failRequest').length, 1);
  await r.close();
});
