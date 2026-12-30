import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HarRecorder, computeTimings, parseSetCookies } from '../extension/core/recorder.js';
import { registrableDomain, siteOf, isIP, isPrivateIP, isPrivateHost, redirectChain, mainEntry, serverIPs } from '../extension/core/har-util.js';
import { reverseName, cymruOriginName, txtValue, expandIPv6 } from '../extension/core/doh.js';
import { CREATOR, createReading, ensureHarPlus, indexRecord, makeTarget, toMarkdown, issueMarkdown, stripForSharing, entriesFromResourceTiming, findings, severityCounts } from '../extension/core/harplus.js';
import { runPlugins } from '../extension/core/plugin-host.js';

import { readFileSync } from 'node:fs';
import { getPlugins } from '../extension/plugins/index.js';
import { scoreReading } from '../extension/core/score.js';
import { feedNavigation, W } from './helpers.mjs';

test('recorder builds HAR pages and entries with redirects, headers, cookies, TLS', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  rec.setPageTitle('Example Domain');
  const { pages, entries, tls } = rec.build({ dropImplicit: true });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].title, 'Example Domain');
  assert.equal(Math.round(pages[0].pageTimings.onContentLoad), 800);
  assert.equal(Math.round(pages[0].pageTimings.onLoad), 1200);
  assert.equal(entries.length, 3);
  const [redirect, doc, script] = entries;
  assert.equal(redirect.response.status, 301);
  assert.equal(redirect.response.redirectURL, 'https://www.example.com/');
  assert.deepEqual(redirect.request.cookies.map((c) => c.name), ['a', 'b']);
  assert.ok(redirect.response.headersSize > 0);
  assert.equal(doc.response.status, 200);
  assert.equal(doc.serverIPAddress, '93.184.215.14');
  assert.equal(doc.response.httpVersion, 'h2');
  assert.equal(doc.response.content.size, 5000);
  assert.equal(doc.response._transferSize, 1800);
  assert.equal(doc.response.cookies.length, 2);
  assert.deepEqual(doc.response.cookies[0], { name: 'sid', value: 'abc', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
  assert.equal(doc.timings.dns, 10);
  assert.equal(doc.timings.connect, 40);
  assert.equal(doc.timings.ssl, 30);
  assert.equal(doc.timings.wait, 100);
  assert.equal(script._resourceType, 'script');
  assert.equal(script.request.queryString[0].value, 'GTM-1');
  assert.equal(tls['https://www.example.com'].protocol, 'TLS 1.3');
  assert.equal(tls['https://www.example.com'].sanCount, 2);
  for (const e of entries) {
    assert.ok(e.time >= 0);
    for (const k of ['send', 'wait', 'receive']) assert.ok(e.timings[k] >= 0, k);
  }
});

test('recorder drops pre-navigation traffic in reload mode and tracks bodies policy', () => {
  const rec = new HarRecorder({ bodies: 'document' });
  rec.handle('Network.requestWillBeSent', { requestId: 'old', loaderId: 'X', frameId: 'F', type: 'XHR', timestamp: 99, wallTime: W - 1, request: { url: 'https://www.example.com/poll', method: 'GET', headers: {} } });
  feedNavigation(rec);
  const { entries } = rec.build({ dropImplicit: true });
  assert.ok(!entries.some((e) => e.request.url.endsWith('/poll')));
  assert.equal(rec.wantsBody(rec.get('L1')), true);
  assert.equal(rec.wantsBody(rec.get('R2')), false);
});

test('timings fall back without ResourceTiming', () => {
  const t = computeTimings({ wsTs: 1, respTs: 1.25, endTs: 1.5 });
  assert.equal(t.wait, 250);
  assert.equal(t.receive, 250);
});

test('set-cookie parsing', () => {
  const [c] = parseSetCookies(['id=1; Domain=.ex.com; Expires=Wed, 21 Oct 2037 07:28:00 GMT; SameSite=None; Secure; Partitioned']);
  assert.equal(c.domain, '.ex.com');
  assert.equal(c.sameSite, 'None');
  assert.equal(c._partitioned, true);
  assert.match(c.expires, /^2037-10-21/);
});

test('registrable domains', () => {
  assert.equal(registrableDomain('www.example.com'), 'example.com');
  assert.equal(registrableDomain('a.b.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('shop.example.com.au'), 'example.com.au');
  assert.equal(registrableDomain('b.foo.kawasaki.jp'), 'b.foo.kawasaki.jp');
  assert.equal(registrableDomain('www.city.kawasaki.jp'), 'city.kawasaki.jp');
  assert.equal(registrableDomain('profpowell.github.io'), 'github.io');
  assert.equal(siteOf('profpowell.github.io'), 'profpowell.github.io');
  assert.equal(registrableDomain('bucket.s3.amazonaws.com'), 'amazonaws.com');
  assert.equal(siteOf('bucket.s3.amazonaws.com'), 'bucket.s3.amazonaws.com');
  assert.equal(registrableDomain('localhost'), 'localhost');
  assert.equal(registrableDomain('10.0.0.1'), '10.0.0.1');
});

test('ip helpers', () => {
  assert.ok(isPrivateIP('192.168.1.10'));
  assert.ok(isPrivateIP('::1'));
  assert.ok(!isPrivateIP('1.1.1.1'));
  assert.equal(reverseName('1.2.3.4'), '4.3.2.1.in-addr.arpa');
  assert.equal(cymruOriginName('8.8.8.8'), '8.8.8.8.origin.asn.cymru.com');
  assert.equal(expandIPv6('2606:4700::1111'), '2606:4700:0000:0000:0000:0000:0000:1111');
  assert.ok(reverseName('2606:4700::1111').endsWith('.0.0.7.4.6.0.6.2.ip6.arpa'));
  assert.equal(txtValue('"v=spf1 include:_spf.google.com" " ~all"'), 'v=spf1 include:_spf.google.com ~all');
});

test('reading helpers: main entry, redirect chain, markdown, strip', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  const built = rec.build({ dropImplicit: true });
  const reading = createReading({ ...built, target: makeTarget('http://www.example.com/', 'Example', 'https://www.example.com/'), screenshots: [{ kind: 'thumbnail', mimeType: 'image/webp', data: 'AA' }, { kind: 'viewport', mimeType: 'image/webp', data: 'BB' }] });
  assert.equal(mainEntry(reading).response.status, 200);
  assert.equal(redirectChain(reading).length, 2);
  assert.equal(serverIPs(reading)[0].main, true);
  assert.equal(reading.log._harplus.target.domain, 'example.com');
  const lite = stripForSharing(reading);
  assert.equal(lite.log._harplus.screenshots.length, 1);
  assert.match(toMarkdown(reading), /^# Example/);
  reading.log._harplus.analysis = 'pending';
  reading.log._harplus.capture.viewsPending = true;
  const shared = stripForSharing(reading).log._harplus;
  assert.equal(shared.analysis, 'done');
  assert.equal(shared.capture.viewsPending, undefined, 'an export never waits for a views patch');
  assert.equal(reading.log._harplus.analysis, 'pending');
  assert.equal(reading.log._harplus.capture.viewsPending, true, 'the original is untouched');
});

test('markdown brief: console finding details (page messages) are left out, titles stay', () => {
  const reading = createReading({ entries: [], target: makeTarget('https://s.test/', 'S', 'https://s.test/') });
  reading.log._harplus.plugins = {
    console: { id: 'console', name: 'Console', status: 'ok', summary: [], findings: [{ severity: 'medium', category: 'quality', title: '2 uncaught JavaScript errors', detail: 'Error: user 42 not found (https://s.test/a.js:3)' }] },
    css: { id: 'css', name: 'CSS', status: 'ok', summary: [], findings: [{ severity: 'low', category: 'quality', title: 'Big CSS', detail: 'app.css 300 KB' }] },
  };
  const md = toMarkdown(reading);
  assert.match(md, /2 uncaught JavaScript errors _\(Console\)_/);
  assert.doesNotMatch(md, /user 42/);
  assert.match(md, /Big CSS — app\.css 300 KB/, 'other plugins keep their detail');
});

test('ensureHarPlus upgrades a plain HAR', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  const plain = { log: { version: '1.2', creator: { name: 'WebInspector', version: '537.36' }, ...rec.build({ dropImplicit: true }) } };
  delete plain.log.tls;
  const r = ensureHarPlus(plain, { fileName: 'x.har' });
  assert.equal(r.log._harplus.target.finalUrl, 'https://www.example.com/');
  assert.equal(r.log._harplus.capture.source, 'WebInspector 537.36');
  assert.throws(() => ensureHarPlus({ nope: 1 }));
});

test('resource timing → synthetic entries', () => {
  const entries = entriesFromResourceTiming([
    { name: 'https://a.com/', initiatorType: 'navigation', startTime: 0, duration: 300, transferSize: 5000, encodedBodySize: 4700, decodedBodySize: 12000, nextHopProtocol: 'h2', responseStatus: 200, fetchStart: 1, domainLookupStart: 2, domainLookupEnd: 10, connectStart: 10, connectEnd: 40, secureConnectionStart: 20, requestStart: 41, responseStart: 140, responseEnd: 300 },
    { name: 'https://a.com/app.css', initiatorType: 'link', startTime: 150, duration: 50, transferSize: 0, encodedBodySize: 0, decodedBodySize: 0 },
  ], { timeOrigin: Date.UTC(2026, 0, 1) });
  assert.equal(entries[0]._resourceType, 'document');
  assert.equal(entries[1]._resourceType, 'stylesheet');
  assert.equal(entries[0].timings.wait, 99);
});

test('plugin host: phases, dependencies, skip, error, timeout, probes', async () => {
  const reading = createReading({ target: makeTarget('https://x.com/') });
  const order = [];
  const plugins = [
    { id: 'b', name: 'B', phase: 'analyze', after: ['a'], run: (r, ctx) => { order.push('b'); return { summary: [{ label: 'saw a', value: ctx.results.a.data.v }] }; } },
    { id: 'a', name: 'A', phase: 'analyze', run: () => { order.push('a'); return { data: { v: 42 }, findings: [{ severity: 'bogus', title: 'x' }] }; } },
    { id: 's', name: 'S', phase: 'analyze', run: (r, ctx) => ctx.skip('nope') },
    { id: 'e', name: 'E', phase: 'analyze', run: () => { throw new Error('boom'); } },
    { id: 't', name: 'T', phase: 'enrich', timeoutMs: 50, run: () => new Promise(() => {}) },
    { id: 'off', name: 'Off', phase: 'analyze', defaultEnabled: false, run: () => ({}) },
    { id: 'p', name: 'P', phase: 'page', run: () => ({}) },
    { id: 'pr', name: 'Probe', phase: 'analyze', probe: { collect: () => 1 }, run: (r, ctx) => ({ data: { probe: ctx.probe ?? null } }) },
  ];
  await runPlugins(reading, plugins, { phases: ['analyze', 'enrich'] });
  const res = reading.log._harplus.plugins;
  assert.deepEqual(order.slice(0, 2), ['a', 'b']);
  assert.equal(res.b.summary[0].value, '42');
  assert.equal(res.a.findings[0].severity, 'info');
  assert.equal(res.s.status, 'skipped');
  assert.equal(res.e.status, 'error');
  assert.match(res.t.error, /timed out/);
  assert.equal(res.off, undefined);
  assert.equal(res.p, undefined);
  assert.equal(res.pr.data.probe, null);

  const live = createReading({ target: makeTarget('https://x.com/') });
  await runPlugins(live, plugins, { phases: ['page', 'analyze'], evaluate: async (fn) => fn() });
  assert.equal(live.log._harplus.probes.pr, 1);
  assert.equal(live.log._harplus.plugins.pr.data.probe, 1);
  assert.equal(live.log._harplus.plugins.p.status, 'ok');
});

test('cross-site iframe document finishing in the child session closes the parent record', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  rec.handle('Network.requestWillBeSent', { requestId: 'FR', loaderId: 'FR', frameId: 'CHILD', type: 'Document', timestamp: 101, wallTime: W + 1, request: { url: 'https://other.test/frame.html', method: 'GET', headers: {} } });
  rec.handle('Network.responseReceived', { requestId: 'FR', type: 'Document', timestamp: 101.1, response: { url: 'https://other.test/frame.html', status: 200, headers: {}, mimeType: 'text/html' } });
  rec.handle('Network.dataReceived', { requestId: 'FR', dataLength: 300, encodedDataLength: 300 }, 'S1');
  rec.handle('Network.loadingFinished', { requestId: 'FR', timestamp: 101.2, encodedDataLength: 420 }, 'S1');
  assert.equal(rec.inflight.size, 0);
  const frame = rec.build().entries.find((e) => e.request.url.endsWith('frame.html'));
  assert.equal(frame._incomplete, undefined);
  assert.equal(frame.response.content.size, 300);
});

test('ExtraInfo skips cached and internal redirect hops', () => {
  const rec = new HarRecorder();
  rec.mainFrameId = 'F';
  const ev = (m, p) => rec.handle(m, p);
  ev('Network.requestWillBeSent', { requestId: 'N', loaderId: 'N', frameId: 'F', type: 'Document', timestamp: 1, wallTime: W, request: { url: 'http://a.test/', method: 'GET', headers: {} } });
  // HSTS internal redirect (no ExtraInfo), then a disk-cached 301 (no ExtraInfo), then the network 200
  ev('Network.requestWillBeSent', { requestId: 'N', loaderId: 'N', frameId: 'F', type: 'Document', timestamp: 1.01, wallTime: W, request: { url: 'https://a.test/', method: 'GET', headers: {} },
    redirectResponse: { url: 'http://a.test/', status: 307, statusText: 'Internal Redirect', headers: { Location: 'https://a.test/', 'Non-Authoritative-Reason': 'HSTS' }, mimeType: '' } });
  ev('Network.requestWillBeSent', { requestId: 'N', loaderId: 'N', frameId: 'F', type: 'Document', timestamp: 1.02, wallTime: W, request: { url: 'https://www.a.test/', method: 'GET', headers: {} },
    redirectResponse: { url: 'https://a.test/', status: 301, headers: { location: 'https://www.a.test/' }, mimeType: '', fromDiskCache: true } });
  ev('Network.requestWillBeSentExtraInfo', { requestId: 'N', headers: { cookie: 'x=1' } });
  ev('Network.responseReceivedExtraInfo', { requestId: 'N', statusCode: 200, headers: { 'set-cookie': 'fin=1; Secure' } });
  ev('Network.responseReceived', { requestId: 'N', type: 'Document', timestamp: 1.1, response: { url: 'https://www.a.test/', status: 200, headers: {}, mimeType: 'text/html' } });
  ev('Network.loadingFinished', { requestId: 'N', timestamp: 1.2, encodedDataLength: 10 });
  const [hsts, cached, final] = rec.build().entries;
  assert.equal(hsts.response.status, 307);
  assert.equal(cached.response.redirectURL, 'https://www.a.test/');
  assert.equal(cached.response.cookies.length, 0);
  assert.equal(final.response.cookies[0].name, 'fin');
  assert.equal(final.request.cookies[0].name, 'x');
});

test('dropping a child session clears its in-flight requests', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  rec.handle('Network.requestWillBeSent', { requestId: 'W1', frameId: 'X', type: 'Fetch', timestamp: 102, wallTime: W + 2, request: { url: 'https://w.test/poll', method: 'GET', headers: {} } }, 'S9');
  assert.equal(rec.inflight.size, 1);
  rec.dropSession('S9');
  assert.equal(rec.inflight.size, 0);
});

test('a redirect to an extension stub keeps the redirect hop and ignores the stub', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  const ev = (m, p) => rec.handle(m, p);
  const gtm = 'https://stub-me.test/tag.js';
  ev('Network.requestWillBeSent', { requestId: 'B', frameId: 'F', type: 'Script', timestamp: 103, wallTime: W + 3, request: { url: gtm, method: 'GET', headers: {} } });
  ev('Network.requestWillBeSent', { requestId: 'B', frameId: 'F', type: 'Script', timestamp: 103.01, wallTime: W + 3, request: { url: 'chrome-extension://abc/web_accessible_resources/googletagmanager_gtm.js', method: 'GET', headers: {} },
    redirectResponse: { url: gtm, status: 307, statusText: 'Internal Redirect', headers: { Location: 'chrome-extension://abc/x.js' }, mimeType: '' } });
  ev('Network.responseReceived', { requestId: 'B', type: 'Script', timestamp: 103.02, response: { url: 'chrome-extension://abc/x.js', status: 200, headers: {}, mimeType: 'text/javascript' } });
  const done = ev('Network.loadingFinished', { requestId: 'B', timestamp: 103.03, encodedDataLength: 0 });
  assert.equal(done, undefined, 'no body fetch for the stub');
  const entries = rec.build().entries.filter((e) => e.request.url.includes('stub-me') || e.request.url.startsWith('chrome-extension'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].response.status, 307);
  assert.ok(![...rec.inflight].some((k) => k.endsWith('|B')));
});

test('summaryValue shows ratings; plugin host keeps rating/headline and stamps area', async () => {
  const { summaryValue } = await import('../extension/core/harplus.js');
  assert.equal(summaryValue({ label: 'LCP', value: '3.1 s', rating: 'needs-improvement' }), '3.1 s (needs improvement)');
  assert.equal(summaryValue({ label: 'x', value: 'y' }), 'y');
  const { runPlugins } = await import('../extension/core/plugin-host.js');
  const r = { log: { entries: [], pages: [], _harplus: { plugins: {}, target: {}, capture: {} } } };
  const p = { id: 'p1', name: 'P1', phase: 'analyze', group: 'security', run: () => ({ summary: [
    { label: 'A', value: '1', rating: 'Needs Improvement', headline: true }, { label: 'B', value: '2', rating: 'bogus' },
  ] }) };
  await runPlugins(r, [p], { phases: ['analyze'] });
  const res = r.log._harplus.plugins.p1;
  assert.equal(res.area, 'security');
  assert.deepEqual(res.summary, [{ label: 'A', value: '1', rating: 'needs-improvement', headline: true }, { label: 'B', value: '2' }]);
});

test('indexRecord score matches the report score when given plugins', () => {
  const r = JSON.parse(readFileSync(new URL('./fixtures/local-site.har', import.meta.url), 'utf8'));
  assert.equal(indexRecord(r, getPlugins()).score, scoreReading(r, getPlugins()).overall.score);
});

test('indexRecord marks pending analysis; old readings are not pending', async () => {
  const { indexRecord } = await import('../extension/core/harplus.js');
  const r = { log: { entries: [], _harplus: { id: 'x', target: {}, capture: {}, screenshots: [], plugins: {}, analysis: 'pending' } } };
  assert.equal(indexRecord(r).pending, true);
  r.log._harplus.analysis = 'done';
  assert.equal(indexRecord(r).pending, false);
  delete r.log._harplus.analysis;
  assert.equal(indexRecord(r).pending, false);
});

test('indexRecord scores with the given profile and records it', () => {
  const r = JSON.parse(readFileSync(new URL('./fixtures/local-site.har', import.meta.url), 'utf8'));
  const gen = indexRecord(r, getPlugins());
  assert.equal(gen.profile, 'general');
  const pub = indexRecord(r, getPlugins(), { profile: 'public' });
  assert.equal(pub.profile, 'public');
  assert.equal(pub.score, scoreReading(r, getPlugins(), { profile: 'public' }).overall.score);
  const custom = indexRecord(r, getPlugins(), { profile: { id: 'custom', weights: { build: 5 }, critical: [] } });
  assert.equal(custom.profile, 'custom');
});

test('plugin host: ctx.progress reports running text', async () => {
  const seen = [];
  const plugin = { id: 'p', name: 'P', phase: 'analyze', run: (r, ctx) => { ctx.progress('Checking links 1/2'); return { data: {} }; } };
  const reading = createReading({ target: makeTarget('https://a.test/') });
  await runPlugins(reading, [plugin], { phases: ['analyze'], onProgress: (p) => seen.push(p) });
  assert.deepEqual(seen.map((p) => [p.status, p.text]), [['running', undefined], ['running', 'Checking links 1/2'], ['ok', undefined]]);
});

test('plugin host: findings keep their extent fields (count, of, unit)', async () => {
  const plugin = { id: 'p', name: 'P', phase: 'analyze', run: () => ({ findings: [
    { id: 'a', severity: 'low', category: 'accessibility', title: 'A', count: 5, of: 200, unit: 'links' },
    { id: 'b', severity: 'low', category: 'accessibility', title: 'B' },
    { id: 'c', severity: 'low', category: 'accessibility', title: 'C', count: '65', of: { n: 3 }, unit: { u: 1 } },
    { id: 'd', severity: 'low', category: 'accessibility', title: 'D', count: 0, of: 2.5, unit: 'x'.repeat(60) },
  ] }) };
  const reading = createReading({ target: makeTarget('https://a.test/') });
  await runPlugins(reading, [plugin], { phases: ['analyze'] });
  const [a, b, c, d] = reading.log._harplus.plugins.p.findings;
  assert.deepEqual([a.count, a.of, a.unit], [5, 200, 'links']);
  assert.ok(!('count' in b) && !('of' in b) && !('unit' in b));
  assert.ok(!('count' in c) && !('of' in c) && !('unit' in c), 'a string count, object of and object unit are dropped');
  assert.ok(!('count' in d) && !('of' in d));
  assert.equal(d.unit, 'x'.repeat(40));
});

test('the product is named HARgus in the HAR creator block', () => {
  assert.equal(CREATOR.name, 'HARgus');
});

test('normalize keeps supersedes strings and drops others', async () => {
  const reading = createReading({ entries: [], target: makeTarget('https://s.test/', 'S', 'https://s.test/') });
  const plugin = { id: 'sup', name: 'Sup', phase: 'analyze', run: async () => ({ supersedes: ['a:b', 3, 'x'.repeat(200)] }) };
  await runPlugins(reading, [plugin], {});
  assert.deepEqual(reading.log._harplus.plugins.sup.supersedes, ['a:b']);
});

test('findings and severityCounts drop a superseded finding only while Link check is ok, agreeing with the score', () => {
  const net = { id: 'network', name: 'Network', status: 'ok', summary: [], data: {}, findings: [
    { id: 'asset-errors', severity: 'medium', category: 'quality', title: '1 asset request returned HTTP errors' },
    { id: 'request-errors', severity: 'medium', category: 'quality', title: '1 other request returned HTTP errors' },
  ] };
  const links = (status) => ({ id: 'links', name: 'Link check', status, summary: [], data: {}, findings: [], supersedes: ['network:asset-errors'] });
  const at = (status) => ({ log: { entries: [], _harplus: { plugins: { network: net, links: links(status) } } } });
  const scored = (reading) => {
    const counts = { high: 0, medium: 0, low: 0, info: 0 };
    for (const a of Object.values(scoreReading(reading, getPlugins()).areas)) for (const s of Object.keys(counts)) counts[s] += a.counts[s];
    return counts;
  };
  const ok = at('ok');
  assert.deepEqual(findings(ok).map((f) => f.id), ['request-errors']);
  assert.deepEqual(severityCounts(ok), scored(ok));
  assert.equal(severityCounts(ok).medium, 1);
  const skipped = at('skipped');
  assert.deepEqual(findings(skipped).map((f) => f.id).sort(), ['asset-errors', 'request-errors']);
  assert.deepEqual(severityCounts(skipped), scored(skipped));
  assert.equal(severityCounts(skipped).medium, 2);
});

test('isPrivateIP and isPrivateHost handle IPv4 ranges, full 128-bit IPv6, brackets, and mapped forms', () => {
  for (const ip of [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254',
    '127.0.0.1', '127.255.255.254', '169.254.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.168.0.1', '192.168.255.255', ' 10.0.0.1 ',
    '::', '::1', '[::]', '[::1]', ' [::1] ', '0:0:0:0:0:0:0:0', '0:0:0:0:0:0:0:1',
    'fc00::1', 'fd12:3456::1', '[fdff::1]',
    'fe80::1', 'fe80::1%eth0', 'fe81::1', 'fea0::1', 'febf:ffff::1',
    '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:172.16.0.1',
    '::ffff:192.168.1.1', '::ffff:100.64.0.1', '::ffff:0.0.0.0', '0:0:0:0:0:ffff:10.0.0.1',
    '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:a00:1', '[::ffff:c0a8:101]', '::FFFF:A9FE:A9FE',
  ]) {
    assert.equal(isPrivateIP(ip), true, `expected private: ${ip}`);
  }
  for (const ip of [
    '1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.1',
    '192.169.0.1', '256.0.0.1', '10.0.0.999',
    '2606:4700::1111', 'fc::1', 'fd::1', 'fe8::1', 'fec0::1', 'fbff::1',
    '::ffff:8.8.8.8', '::ffff:808:808', '1:2:3:4:5:6:7:8:9', '1::2::3', '',
  ]) {
    assert.equal(isPrivateIP(ip), false, `expected public/invalid: ${ip}`);
  }

  for (const h of [
    'localhost', 'LOCALHOST', 'localhost.', 'sub.localhost', 'a.b.localhost.',
    'printer.local', 'app.internal', 'router.home.arpa', 'home.arpa.',
    '[::1]', '[fe81::1]', '[::ffff:a9fe:a9fe]', '169.254.169.254',
  ]) {
    assert.equal(isPrivateHost(h), true, `expected private host: ${h}`);
  }
  for (const h of [
    '', 'example.com', 'localhost.example', 'local.example.com', 'internal.example.com',
    'home.arpa.example.com', '[fc::1]', '[fe8::1]', '8.8.8.8', '2606:4700::1111',
  ]) {
    assert.equal(isPrivateHost(h), false, `expected public host: ${h}`);
  }
  assert.equal(isIP('10.0.0.1'), true);
  assert.equal(isIP('[::1]'), true);
  assert.equal(isIP('example.com:8080'), false);
  assert.equal(isIP('999.0.0.1'), false);
});

test('serverIPs drops malformed serverIPAddress values from imported HARs', () => {
  const mk = (ip) => ({ request: { url: 'https://example.com/' }, response: { status: 200, headers: [], content: { mimeType: 'text/html' } }, serverIPAddress: ip });
  const har = {
    log: {
      entries: [
        mk('93.184.215.14'),
        mk('[2606:4700::1111]'),
        mk('1.2.3.4/../../secret'),
        mk('1.2.3.4?token=1'),
        mk('999.0.0.1'),
        mk('010.0.0.1'),
        mk('1:2:3:4:5:6:7:8:9'),
        mk('::1%eth0'),
        mk('not-an-ip'),
        mk('foo:bar'),
      ],
    },
  };
  assert.deepEqual(serverIPs(har).map((r) => r.ip), ['93.184.215.14', '2606:4700::1111']);
});

test('expandIPv6 validates group counts and expands IPv4-mapped IPv6 cleanly', () => {
  assert.equal(expandIPv6('::1'), '0000:0000:0000:0000:0000:0000:0000:0001');
  assert.equal(expandIPv6('::ffff:192.0.2.1'), '0000:0000:0000:0000:0000:ffff:c000:0201');
  assert.equal(reverseName('::ffff:192.0.2.1'), '1.0.2.0.0.0.0.c.f.f.f.f.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa');
  assert.equal(cymruOriginName('::ffff:192.0.2.1'), '1.0.2.0.0.0.0.c.f.f.f.f.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.origin6.asn.cymru.com');
  for (const bad of ['1:2:3:4:5:6:7:8:9', '1:2:3:4:5::6:7:8:9', '1::2::3', '1:2:3:4:5:6:7:8::', 'gggg::1', 'not-ip', '']) {
    assert.equal(expandIPv6(bad), '', `malformed must return empty string: ${bad}`);
  }
  assert.equal(reverseName('1:2:3:4:5:6:7:8:9'), '');
  assert.equal(cymruOriginName('1:2:3:4:5:6:7:8:9'), '');
});

test('stripForSharing redacts credentials, cookies, postData, sensitive query params, and notes by default', () => {
  const reading = createReading({
    pages: [{ id: 'page_1', startedDateTime: '2026-01-01T00:00:00.000Z', title: 'https://user:pw@app.test/cb?code=oauth123&page=2' }],
    entries: [{
      request: {
        method: 'POST',
        url: 'https://user:pw@app.test/api?token=tok1&api_key=ak2&apikey=ak3&secret=s4&auth=a5&code=c6&sig=s7&signature=s8&password=p9&passwd=p10&pwd=p11&session=s12&jwt=j13&access_token=at14&id_token=it15&refresh_token=rt16&key=k17&page=2',
        headers: [
          { name: 'Authorization', value: 'Bearer supersecret' },
          { name: 'Proxy-Authorization', value: 'Basic dXNlcjpwYXNz' },
          { name: 'Cookie', value: 'sid=secret-cookie' },
          { name: 'X-API-Key', value: 'sk-live-123' },
          { name: 'X-Auth-Token', value: 'at-123' },
          { name: 'X-CSRF-Token', value: 'csrf-123' },
          { name: 'X-XSRF-Token', value: 'xsrf-123' },
          { name: 'X-Custom-Session', value: 'sess-123' },
          { name: 'Referer', value: 'https://app.test/reset?token=ref-secret&tab=1' },
          { name: 'Content-Type', value: 'application/json' },
        ],
        cookies: [{ name: 'sid', value: 'secret-cookie' }],
        queryString: [
          { name: 'token', value: 'tok1' },
          { name: 'api_key', value: 'ak2' },
          { name: 'page', value: '2' },
        ],
        postData: { mimeType: 'application/json', text: '{"password":"hunter2"}' },
      },
      response: {
        status: 302,
        headers: [
          { name: 'Set-Cookie', value: 'sid=new-secret; HttpOnly; Secure' },
          { name: 'X-App-Secret', value: 'top-secret' },
          { name: 'Location', value: 'https://app.test/done?access_token=loc-secret&ok=1' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        cookies: [{ name: 'sid', value: 'new-secret', httpOnly: true }],
        redirectURL: 'https://app.test/done?access_token=loc-secret&ok=1',
        content: { size: 10, mimeType: 'text/plain', text: 'response body', encoding: 'utf8' },
      },
      _initiator: { type: 'script', url: 'https://app.test/app.js?jwt=init-secret' },
    }],
    target: makeTarget('https://app.test/?token=t-url&ok=1', 'App', 'https://app.test/cb?code=t-final&ok=1'),
    screenshots: [
      { kind: 'thumbnail', mimeType: 'image/webp', data: 'AA' },
      { kind: 'viewport', mimeType: 'image/webp', data: 'BB' },
    ],
  });
  reading.log._harplus.notes = 'Confidential client notes';

  const stripped = stripForSharing(reading);
  const json = JSON.stringify(stripped);
  for (const secret of [
    'supersecret', 'dXNlcjpwYXNz', 'secret-cookie', 'sk-live-123', 'at-123', 'csrf-123', 'xsrf-123',
    'sess-123', 'ref-secret', 'hunter2', 'new-secret', 'top-secret', 'loc-secret', 'init-secret',
    'oauth123', 't-url', 't-final', 'tok1', 'ak2', 'ak3', 'p9', 'p10', 'p11', 'j13', 'at14', 'it15', 'rt16',
    'Confidential client notes', 'response body', 'user:pw',
  ]) {
    assert.ok(!json.includes(secret), `leaked secret in stripped reading: ${secret}`);
  }
  const e = stripped.log.entries[0];
  assert.equal(e.request.postData, undefined);
  assert.deepEqual(e.request.cookies, [{ name: 'sid', value: '' }]);
  assert.deepEqual(e.response.cookies, [{ name: 'sid', value: '', httpOnly: true }]);
  assert.equal(e.request.headers.find((h) => h.name === 'Content-Type').value, 'application/json');
  assert.equal(e.response.headers.find((h) => h.name === 'Cache-Control').value, 'no-store');
  assert.equal(new URL(e.request.url).searchParams.get('page'), '2');
  assert.equal(new URL(e.request.url).searchParams.get('token'), 'REDACTED');
  assert.equal(e.request.queryString.find((q) => q.name === 'page').value, '2');
  assert.equal(e.request.queryString.find((q) => q.name === 'token').value, 'REDACTED');
  assert.equal(stripped.log._harplus.notes, '');
  assert.equal(stripped.log._harplus.stripped.credentials, true);
  assert.equal(stripped.log._harplus.stripped.notes, true);
  assert.equal(reading.log.entries[0].request.postData.text, '{"password":"hunter2"}', 'original untouched');
  assert.equal(reading.log._harplus.notes, 'Confidential client notes', 'original notes untouched');

  const withNotes = stripForSharing(reading, { notes: true });
  assert.equal(withNotes.log._harplus.notes, 'Confidential client notes');
  assert.equal(withNotes.log._harplus.stripped.notes, false);

  // Null-guarding minimal imported HARs and avoiding cloning dropped huge fields:
  let clonedDropped = false;
  const minimal = {
    log: {
      entries: [{
        request: { method: 'GET', url: 'https://example.com/' },
        response: { status: 200 },
      }, {
        request: {
          method: 'POST', url: 'https://example.com/u',
          get postData() { clonedDropped = true; return { text: 'big' }; },
        },
        response: {
          status: 200,
          content: {
            mimeType: 'text/html',
            get text() { clonedDropped = true; return 'huge'; },
          },
        },
      }],
      _harplus: { id: crypto.randomUUID(), target: {}, capture: {} },
    },
  };
  const minOut = stripForSharing(minimal);
  assert.deepEqual(minOut.log._harplus.screenshots, []);
  assert.equal(clonedDropped, false, 'dropped fields are not accessed/cloned');
});

test('ensureHarPlus validates log._harplus.id and regenerates malformed IDs', () => {
  const validId = '550e8400-e29b-41d4-a716-446655440000';
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const good = ensureHarPlus({ log: { entries: [], _harplus: { version: '0.1', id: validId, plugins: { a: { status: 'ok' } } } } });
  assert.equal(good.log._harplus.id, validId);
  assert.equal(good.log._harplus.plugins.a.status, 'ok');

  for (const badId of ['x&capture=1', '../etc/passwd', '', 'not-a-uuid', 12345, null]) {
    const r = ensureHarPlus({ log: { entries: [], _harplus: { version: '0.1', id: badId, plugins: { kept: { status: 'ok' } } } } });
    assert.match(r.log._harplus.id, uuidRe, `regenerated UUID for ${String(badId)}`);
    assert.notEqual(r.log._harplus.id, badId);
    assert.equal(r.log._harplus.plugins.kept.status, 'ok', 'existing _harplus data preserved');
  }
});

test('toMarkdown escapes untrusted page-derived text and URLs against Markdown/HTML injection', () => {
  const reading = createReading({
    entries: [],
    target: {
      url: 'https://s.test/>[phish](https://evil.test)<script>',
      finalUrl: 'https://s.test/>[phish](https://evil.test)<script>',
      host: 's.test',
      title: 'Home\n# Fake Heading [click](https://evil.test) <script>alert(1)</script> `code` *em*',
    },
  });
  reading.log._harplus.plugins = {
    meta: {
      id: 'meta', name: 'Meta <img src=x>', status: 'ok',
      summary: [{ label: 'Title [x]', value: '<b>bad</b>\n## Injected' }],
      findings: [{
        severity: 'high', category: 'seo',
        title: 'Bad title [click](https://evil.test) <svg onload=alert(1)>',
        detail: 'Line1\n- Fake bullet <script>x</script>',
        places: [{ url: 'https://s.test/a', text: '![img](https://evil.test/p.png) <iframe src=x>' }],
      }],
    },
  };
  reading.log._harplus.tags = ['tag<script>'];
  const md = toMarkdown(reading);
  assert.doesNotMatch(md, /^# Fake Heading/m);
  assert.doesNotMatch(md, /^## Injected/m);
  assert.doesNotMatch(md, /^- Fake bullet/m);
  assert.doesNotMatch(md, /(?<!\\)<(?:script|svg|iframe|img|b)\b/i);
  assert.doesNotMatch(md, /(?<!\\)\[click\]\(https:\/\/evil\.test\)/);
  assert.doesNotMatch(md, /!(?<!\\)\[img\]\(https:\/\/evil\.test\/p\.png\)/);
  assert.ok(md.includes('\\<script>alert(1)\\</script>'));
  assert.ok(md.includes('\\[click\\](https://evil.test)'));
  assert.ok(md.includes('<https://s.test/%3E%5Bphish%5D%28https://evil.test%29%3Cscript%3E>'));

  const jsUrlReading = createReading({ entries: [], target: { url: 'javascript:alert(1)', finalUrl: 'javascript:alert(1)', host: '', title: 'JS' } });
  const jsMd = toMarkdown(jsUrlReading);
  assert.ok(!jsMd.includes('<javascript:alert(1)>'), 'non-http(s) URL is not emitted as an autolink');
});

test('recorder computeTimings clamps negative phases and guards non-finite receiveHeadersEnd', () => {
  const neg = computeTimings({
    wsTs: 10, respTs: 10.2, endTs: 10.3,
    response: {
      timing: {
        requestTime: 10, dnsStart: 5, dnsEnd: -1, connectStart: 20, connectEnd: 10,
        sslStart: 15, sslEnd: -1, sendStart: 20, sendEnd: 21, receiveHeadersEnd: 120,
      },
    },
  });
  assert.equal(neg.dns, -1);
  assert.equal(neg.connect, 0);
  assert.equal(neg.ssl, -1);
  assert.equal(neg.send, 1);
  assert.equal(neg.wait, 99);
  assert.equal(neg.receive, 180);

  const missingRecv = computeTimings({
    wsTs: 10, respTs: 10.15, endTs: 10.25,
    response: {
      timing: {
        requestTime: 10, dnsStart: -1, dnsEnd: -1, connectStart: -1, connectEnd: -1,
        sslStart: -1, sslEnd: -1, sendStart: 10, sendEnd: 12, receiveHeadersEnd: undefined,
      },
    },
  });
  assert.ok(Number.isFinite(missingRecv.wait) && missingRecv.wait >= 0);
  assert.ok(Number.isFinite(missingRecv.receive) && missingRecv.receive >= 0);

  const nanRecv = computeTimings({
    wsTs: 10, respTs: 10.15, endTs: 10.25,
    response: { timing: { requestTime: 10, sendStart: 0, sendEnd: 0, receiveHeadersEnd: NaN } },
  });
  assert.ok(Number.isFinite(nanRecv.wait) && Number.isFinite(nanRecv.receive));
});

test('recorder guards non-finite CDP timestamps and validates parseSetCookies max-age', () => {
  const rec = new HarRecorder();
  rec.handle('Network.requestWillBeSent', {
    requestId: 'R1', loaderId: 'R1', frameId: 'F', type: 'Document',
    timestamp: NaN, wallTime: NaN, request: { url: 'https://example.com/', method: 'GET', headers: {} },
  });
  rec.handle('Network.responseReceived', {
    requestId: 'R1', type: 'Document', timestamp: NaN,
    response: {
      url: 'https://example.com/', status: 200, headers: {}, mimeType: 'text/html',
      securityDetails: { protocol: 'TLS 1.3', cipher: 'AES', validFrom: undefined, validTo: 1e20 },
    },
  });
  rec.handle('Network.loadingFinished', { requestId: 'R1', timestamp: NaN, encodedDataLength: 10 });
  const built = rec.build();
  assert.equal(built.entries.length, 1);
  assert.match(built.entries[0].startedDateTime, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(built.pages[0].startedDateTime, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(built.tls['https://example.com'].validFrom, undefined);
  assert.equal(built.tls['https://example.com'].validTo, undefined);

  const cookies = parseSetCookies([
    'a=1; Max-Age=3600',
    'b=2; Max-Age=0',
    'c=3; Max-Age=-10',
    'd=4; Max-Age=',
    'e=5; Max-Age=abc',
    'f=6; Max-Age=12.5',
  ]);
  assert.equal(cookies[0]._maxAge, 3600);
  assert.equal(cookies[1]._maxAge, 0);
  assert.equal(cookies[2]._maxAge, -10);
  assert.equal('_maxAge' in cookies[3], false);
  assert.equal('_maxAge' in cookies[4], false);
  assert.equal('_maxAge' in cookies[5], false);
});

test('recorder resolveKey walks parentSessionId chains for nested cross-origin iframes', () => {
  const rec = new HarRecorder();
  feedNavigation(rec);
  // Root attaches outer iframe S1, which attaches nested cross-origin iframe S2
  rec.handle('Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'iframe' } });
  rec.handle('Target.attachedToTarget', { sessionId: 'S2', targetInfo: { type: 'iframe' } }, 'S1');
  // S1 initiates S2's document request; response/data/finish arrive under S2
  rec.handle('Network.requestWillBeSent', {
    requestId: 'NESTED', loaderId: 'NESTED', frameId: 'F2', type: 'Document',
    timestamp: 102, wallTime: W + 2, request: { url: 'https://nested.test/frame.html', method: 'GET', headers: {} },
  }, 'S1');
  rec.handle('Network.responseReceived', {
    requestId: 'NESTED', type: 'Document', timestamp: 102.1,
    response: { url: 'https://nested.test/frame.html', status: 200, headers: {}, mimeType: 'text/html' },
  }, 'S2');
  rec.handle('Network.dataReceived', { requestId: 'NESTED', dataLength: 250 }, 'S2');
  rec.handle('Network.loadingFinished', { requestId: 'NESTED', timestamp: 102.2, encodedDataLength: 300 }, 'S2');
  assert.equal(rec.inflight.size, 0);
  const frame = rec.build().entries.find((e) => e.request.url === 'https://nested.test/frame.html');
  assert.ok(frame);
  assert.equal(frame._incomplete, undefined);
  assert.equal(frame.response.status, 200);
  assert.equal(frame.response.content.size, 250);
  rec.dropSession('S2');
  assert.equal(rec.parentSessions.has('S2'), false);
});

test('plugin host: shared dnsCache uses run-scoped signal and evicts aborted/timed-out entries', async () => {
  // 1. Plugin A times out at 25ms while DoH takes 70ms; Plugin B (500ms) still receives the real answer.
  let calls = 0;
  const slowDoh = (url, init) => new Promise((resolve, reject) => {
    calls++;
    const t = setTimeout(() => resolve({
      ok: true,
      json: async () => ({ Status: 0, AD: false, Answer: [{ name: 'example.com.', type: 1, TTL: 60, data: '93.184.215.14' }] }),
    }), 70);
    init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason); });
  });
  const reading = createReading({ target: makeTarget('https://example.com/') });
  const plugins = [
    { id: 'fast-timeout', name: 'Fast', phase: 'enrich', timeoutMs: 25, run: async (r, ctx) => ({ data: await ctx.dns('example.com', 'A') }) },
    { id: 'patient', name: 'Patient', phase: 'enrich', timeoutMs: 1000, run: async (r, ctx) => ({ data: await ctx.dns('example.com', 'A') }) },
  ];
  await runPlugins(reading, plugins, { phases: ['enrich'], fetch: slowDoh });
  assert.equal(calls, 1, 'DoH query shared without being aborted by fast-timeout');
  assert.equal(reading.log._harplus.plugins['fast-timeout'].status, 'error');
  assert.equal(reading.log._harplus.plugins.patient.status, 'ok');
  assert.equal(reading.log._harplus.plugins.patient.data.status, 'NOERROR');
  assert.equal(reading.log._harplus.plugins.patient.data.answers[0].data, '93.184.215.14');

  // 2. When DoH itself rejects with a timeout/abort error, the entry is evicted so a subsequent plugin retries.
  let attempt = 0;
  const flakyDoh = async () => {
    attempt++;
    if (attempt === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    return { ok: true, json: async () => ({ Status: 0, AD: false, Answer: [{ name: 'retry.test.', type: 1, TTL: 60, data: '1.1.1.1' }] }) };
  };
  const r2 = createReading({ target: makeTarget('https://retry.test/') });
  await runPlugins(r2, [
    { id: 'first', name: 'First', phase: 'enrich', run: async (r, ctx) => ({ data: await ctx.dns('retry.test', 'A') }) },
    { id: 'second', name: 'Second', phase: 'enrich', after: ['first'], run: async (r, ctx) => ({ data: await ctx.dns('retry.test', 'A') }) },
  ], { phases: ['enrich'], fetch: flakyDoh });
  assert.equal(attempt, 2, 'timed-out dnsCache entry was evicted');
  assert.equal(r2.log._harplus.plugins.first.data.status, 'ERROR');
  assert.equal(r2.log._harplus.plugins.second.data.status, 'NOERROR');
  assert.equal(r2.log._harplus.plugins.second.data.answers[0].data, '1.1.1.1');
});

test('plugin host: fetch combines init.signal with plugin signal; probe timer clears and early abort causes no unhandled rejection', async () => {
  let seenSignalAbortedByPlugin = false;
  const fetchSpy = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      seenSignalAbortedByPlugin = true;
      reject(init.signal.reason);
    });
  });
  const reading = createReading({ target: makeTarget('https://example.com/') });
  const callerCtrl = new AbortController();
  await runPlugins(reading, [{
    id: 'sig-test', name: 'Sig', phase: 'enrich', timeoutMs: 30,
    run: async (r, ctx) => {
      // Caller passes its own long-lived init.signal; plugin's 30ms timeout must STILL abort fetch!
      await ctx.fetch('https://example.com/slow', { signal: callerCtrl.signal });
      return {};
    },
  }], { phases: ['enrich'], fetch: fetchSpy });
  assert.equal(seenSignalAbortedByPlugin, true, 'plugin timeout signal still aborts fetch when init.signal is provided');
  assert.equal(reading.log._harplus.plugins['sig-test'].status, 'error');

  // Probe timeout clears cleanly, and early-aborted withAbort path causes no unhandledRejection:
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const r3 = createReading({ target: makeTarget('https://example.com/') });
    await runPlugins(r3, [
      { id: 'probe-fast', name: 'FastProbe', phase: 'analyze', timeoutMs: 60_000, probe: { collect: () => 7 }, run: (r, ctx) => ({ data: ctx.probe }) },
      { id: 'probe-slow', name: 'SlowProbe', phase: 'analyze', timeoutMs: 25, probe: { collect: () => 1 }, run: (r, ctx) => ({ data: ctx.probe }) },
      {
        id: 'early-abort', name: 'EarlyAbort', phase: 'page', timeoutMs: 15,
        inject: ['a.js'],
        collect: () => 1,
        run: () => ({}),
      },
    ], {
      phases: ['page', 'analyze'],
      inject: () => new Promise((r) => setTimeout(r, 40)),
      evaluate: (fn) => (fn() === 7 ? Promise.resolve(7) : new Promise((_, rej) => setTimeout(() => rej(new Error('late')), 50))),
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(r3.log._harplus.probes['probe-fast'], 7);
    assert.match(r3.log._harplus.probes['probe-slow'].error, /probe timed out/);
    assert.equal(r3.log._harplus.plugins['early-abort'].status, 'error');
    assert.equal(unhandled, null, 'no unhandled promise rejection on early-aborted or timed-out path');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('plugin host: ctx.offline reflects settings.phases.enrich === false or env.offline', async () => {
  const seen = [];
  const p = { id: 'p', name: 'P', phase: 'analyze', run: (r, ctx) => { seen.push(ctx.offline); return { data: { offline: ctx.offline } }; } };
  const r = () => createReading({ target: makeTarget('https://example.com/') });
  await runPlugins(r(), [p], { phases: ['analyze'] });
  await runPlugins(r(), [p], { phases: ['analyze'], settings: { phases: { enrich: false } } });
  await runPlugins(r(), [p], { phases: ['analyze'], settings: { phases: { enrich: true } }, offline: true });
  await runPlugins(r(), [p], { phases: ['analyze'], settings: { phases: { enrich: true } } });
  assert.deepEqual(seen, [false, true, true, false]);
});
