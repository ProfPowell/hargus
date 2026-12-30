import { test } from 'node:test';
import assert from 'node:assert/strict';
import htmlValidate from '../extension/plugins/html-validate.js';
import cssValidate from '../extension/plugins/css-validate.js';
import { pluginEnabled, runPlugins } from '../extension/core/plugin-host.js';
import { ensureHarPlus } from '../extension/core/harplus.js';
import { h } from '../extension/ui/render.js';
import { CASES, reading, runValidator } from './fixtures/validate-cases.mjs';
import BASELINE from './fixtures/validate-findings-baseline.json' with { type: 'json' };
import { assertRuleIds } from './helpers.mjs';

const html = (x) => String(x);
const noHeadline = (summary) => summary.map(({ headline, ...s }) => s);

test('validators: every finding field but places is unchanged from before places (score-check cannot replay enrich plugins)', async () => {
  for (const [name, run] of Object.entries(CASES)) {
    const r = await run();
    assert.equal(r.status, 'ok', `${name}: ${r.error}`);
    assert.deepEqual(JSON.parse(JSON.stringify(r.findings.map(({ places, ...f }) => f))), BASELINE[name].findings, name);
    assertRuleIds(r.findings, name);
    // The summary only gains the headline flag.
    assert.deepEqual(noHeadline(r.summary), BASELINE[name].summary, name);
    assert.equal(r.summary.find((s) => s.headline)?.label, 'Errors', name);
  }
});

test('html-validate: each error is a place with its line, the quoted source and the message', async () => {
  const r = await CASES['html few']();
  assert.deepEqual(r.findings[0].places, [
    { line: 10, text: '</div>', note: 'Stray end tag “div”.' },
    { line: 12, text: '</div>\n</div>', note: 'Stray end tag “div”.' },
    { line: 30, text: '<div><li>x', note: 'Element “li” not allowed as child of element “div” in this context.' },
  ]);
  assert.equal(r.summary[0].value, '3 (2 kinds)');
});

test('html-validate odd values: no location → no place, line 0 kept, long values cut, markup escaped when drawn', async () => {
  const r = await CASES['html odd']();
  const places = r.findings[0].places;
  assert.equal(places.length, 29, 'the error with neither a line nor a quote has no place');
  assert.ok(!places.some((p) => p.note === 'No line at all.'));
  assert.deepEqual(places.find((p) => p.note === 'Line zero.'), { line: 0, text: 'x', note: 'Line zero.' });
  const long = places.find((p) => p.line === 7);
  assert.equal(long.note.length, 500, 'normalize cuts the message');
  assert.equal(long.text.length, 160, 'the quote is already cut to 160');
  const drawn = html(h.places(places));
  assert.doesNotMatch(drawn, /<script>|<a href="</);
  assert.match(drawn, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('html-validate: places stop at 200 while the title and counts keep the true number', async () => {
  const r = await CASES['html many']();
  assert.equal(r.findings[0].places.length, 200);
  assert.deepEqual(r.findings[0].places[199], { line: 200, text: '<x199>', note: 'Odd error.' });
  assert.match(r.findings[0].title, /^250 HTML validation errors/);
  assert.deepEqual(r.data.counts, { errors: 250, warnings: 0, kinds: 2 });
});

test('html-validate: a numeric-string line becomes a place line; other odd lines do not', async () => {
  const reply = { body: { messages: [
    { type: 'error', lastLine: '12', message: 'a', extract: 'q' },
    { type: 'error', lastLine: 'x', message: 'b', extract: 'r' },
    { type: 'error', lastLine: -3, message: 'c', extract: 's' },
    { type: 'error', lastLine: 2.5, message: 'd', extract: '' },
  ] } };
  const r = await runValidator('html-validate', reading(), reply);
  assert.deepEqual(r.findings[0].places, [{ line: 12, text: 'q', note: 'a' }, { text: 'r', note: 'b' }, { text: 's', note: 'c' }]);
});

test('html-validate render: answer first (true counts), kinds and warnings; error locations are the issue\'s places', async () => {
  const r = await CASES['html few']();
  const out = html(htmlValidate.render(r, h));
  assert.ok(out.trimStart().startsWith('<div class="stats">'), 'stats come first');
  assert.match(out, /Errors<\/span><div class="stat-value">3</);
  assert.match(out, /Kinds of error<\/span><div class="stat-value">2</);
  assert.match(out, /Warnings<\/span><div class="stat-value">1</);
  assert.match(out, /Errors by kind/);
  assert.match(out, /Consider adding a “lang” attribute/);
  assert.doesNotMatch(out, /Error locations|<\/div>\n<\/div>/);
  // A reading from before `counts`: falls back to the lists.
  const old = { ...r, data: { ...r.data, counts: undefined } };
  assert.match(html(htmlValidate.render(old, h)), /Errors<\/span><div class="stat-value">3</);
  const clean = await CASES['html clean']();
  assert.match(html(htmlValidate.render(clean, h)), /Errors<\/span><div class="stat-value">0</);
});

test('css-validate: each error is a place with its stylesheet, line, CSS context and message', async () => {
  const r = await CASES['css two sheets']();
  assert.deepEqual(r.findings[0].places, [
    { url: 'https://www.site.test/a.css', line: 1, text: 'a', note: 'Property “colr” doesn’t exist' },
    { url: 'https://www.site.test/a.css', line: 4, text: '.b', note: 'Value Error : color only 0 can be a unit.' },
    { url: 'https://www.site.test/a.css', line: 9, text: 'a', note: 'Property “colr” doesn’t exist' },
  ]);
  const page = await CASES['css page mode']();
  assert.deepEqual(page.findings[0].places, [{ url: 'https://www.site.test/', line: 2, text: 'body', note: 'Parse Error' }], 'validator fetched the page: the page is the place');
  const failed = await CASES['css one failed sheet']();
  assert.deepEqual(failed.findings[0].places, [{ url: 'https://www.site.test/ok.css', line: 1, text: 'a', note: 'Property “colr” doesn’t exist' }]);
});

test('css-validate odd values: no line keeps the sheet, long context cut, markup escaped when drawn', async () => {
  const r = await CASES['css odd']();
  const places = r.findings[0].places;
  assert.equal(places.length, 60);
  const url = 'https://www.site.test/s.css?v=<b>"1"';
  assert.ok(places.every((p) => p.url === url));
  assert.deepEqual(places[1], { url, note: 'No line' });
  assert.equal(places[2].text.length, 500);
  const drawn = html(h.places(places.slice(0, 3)));
  assert.doesNotMatch(drawn, /<b>|<img/);
  assert.match(drawn, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(drawn, /title="https:\/\/www\.site\.test\/s\.css\?v=&lt;b&gt;&quot;1&quot;"/);
});

test('css-validate: places stop at 200 across sheets, sheet by sheet', async () => {
  const errs = (n, tag) => Array.from({ length: n }, (_, i) => ({ line: i + 1, message: `${tag}${i}`, context: '' }));
  const r = await runValidator('css-validate', reading({ sheets: [['https://www.site.test/1.css', 'one'], ['https://www.site.test/2.css', 'two']] }),
    (url, init) => ({ body: JSON.stringify({ cssvalidation: { errors: errs(150, init.body.get('text')) } }) }));
  const places = r.findings[0].places;
  assert.equal(places.length, 200);
  assert.equal(places.filter((p) => p.url.endsWith('/1.css')).length, 150);
  assert.deepEqual(places[199], { url: 'https://www.site.test/2.css', line: 50, note: 'two49' });
  assert.match(r.findings[0].title, /^300 CSS validation errors in 2 stylesheets/);
});

test('css-validate render: answer first, sheets as URL parts, kinds, errors by line closed', async () => {
  const r = await CASES['css two sheets']();
  const out = html(cssValidate.render(r, h));
  assert.ok(out.trimStart().startsWith('<div class="stats">'), 'stats come first');
  assert.match(out, /Errors<\/span><div class="stat-value">3</);
  assert.match(out, /Kinds of error<\/span><div class="stat-value">2</);
  assert.match(out, /Stylesheets checked<\/span><div class="stat-value">2</);
  assert.match(out, /<a href="https:\/\/www\.site\.test\/a\.css"[^>]*><span class="url"/);
  assert.match(out, /<details class="disclosure"><summary>Errors by line<span class="disclosure-meta">1 stylesheet<\/span>/);
  assert.doesNotMatch(out, /<details class="disclosure" open/);
  // A reading from before `kinds`.
  const old = { ...r, data: { ...r.data, kinds: undefined } };
  assert.match(html(cssValidate.render(old, h)), /Kinds of error<\/span><div class="stat-value">2</);
  const page = await CASES['css page mode']();
  assert.match(html(cssValidate.render(page, h)), /validator fetched the page/);
  const clean = await CASES['css clean']();
  const c = html(cssValidate.render(clean, h));
  assert.doesNotMatch(c, /Errors by line|undefined|NaN/);
  assert.match(c, /Warnings<\/span><div class="stat-value">1</);
});

test('html-validate render: capped kinds and warnings say "first N of M"', async () => {
  const r = await CASES['html few']();
  assert.doesNotMatch(html(htmlValidate.render(r, h)), /first \d+ of/, 'nothing capped');
  const capped = { ...r, data: { ...r.data, counts: { ...r.data.counts, kinds: 75, warnings: 400 } } };
  const out = html(htmlValidate.render(capped, h));
  assert.match(out, /<h4>Errors by kind<\/h4><span class="panel-sub">first 2 of 75<\/span>/);
  assert.match(out, /<h4>Warnings<\/h4><span class="panel-sub">first 1 of 400<\/span>/);
});

test('css-validate render: capped kinds and a sheet\'s errors past 60 say "first N of M"', async () => {
  const r = await CASES['css two sheets']();
  assert.doesNotMatch(html(cssValidate.render(r, h)), /first \d+ of/, 'nothing capped');
  const sheets = r.data.sheets.map((x) => (x.errors.length ? { ...x, errors: Array.from({ length: 70 }, (_, i) => ({ ...x.errors[0], line: i + 1 })) } : x));
  const out = html(cssValidate.render({ ...r, data: { ...r.data, kinds: 90, sheets } }, h));
  assert.match(out, /<h4>Errors by kind<\/h4><span class="panel-sub">first 2 of 90<\/span>/);
  assert.match(out, /<span class="panel-sub">first 60 of 70<\/span>/);
  assert.doesNotMatch(out, /disclosure fold/, 'errors by line are closed already: not folded again');
});

const readingFor = (url, { htmlText, sheets = [] } = {}) => ensureHarPlus({
  log: {
    version: '1.2', creator: { name: 'test' }, pages: [],
    entries: [
      {
        startedDateTime: '2026-10-01T00:00:00.000Z', time: 10, _resourceType: 'document',
        request: { method: 'GET', url, httpVersion: 'h2', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status: 200, statusText: '', httpVersion: 'h2', headers: [], cookies: [], content: { size: htmlText ? htmlText.length : 0, mimeType: 'text/html', ...(htmlText ? { text: htmlText } : {}) }, redirectURL: '', headersSize: -1, bodySize: -1 },
        cache: {}, timings: { send: 0, wait: 5, receive: 5 },
      },
      ...sheets.map(([sUrl, text]) => ({
        startedDateTime: '2026-10-01T00:00:00.000Z', time: 10, _resourceType: 'stylesheet',
        request: { method: 'GET', url: sUrl, httpVersion: 'h2', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status: 200, statusText: '', httpVersion: 'h2', headers: [], cookies: [], content: { size: text.length, mimeType: 'text/css', text }, redirectURL: '', headersSize: -1, bodySize: -1 },
        cache: {}, timings: { send: 0, wait: 5, receive: 5 },
      })),
    ],
  },
});

test('validators are disabled by default (opt-in)', () => {
  assert.equal(htmlValidate.defaultEnabled, false);
  assert.equal(cssValidate.defaultEnabled, false);
  assert.equal(pluginEnabled(htmlValidate, {}), false);
  assert.equal(pluginEnabled(cssValidate, {}), false);
  assert.equal(pluginEnabled(htmlValidate, { plugins: { 'html-validate': { enabled: true } } }), true);
  assert.equal(pluginEnabled(cssValidate, { plugins: { 'css-validate': { enabled: true } } }), true);
});

test('html-validate & css-validate skip private/local targets against remote validators, allow them against local validators', async () => {
  for (const targetUrl of ['http://localhost:3000/', 'http://127.0.0.1:8080/', 'http://192.168.1.5/', 'https://app.internal/', 'http://[::1]:8080/']) {
    const calls = [];
    const fetch = async (u) => { calls.push(String(u)); return new Response('{}', { status: 200 }); };
    const r = readingFor(targetUrl, { htmlText: '<!doctype html><title>secret</title>', sheets: [[`${targetUrl}app.css`, 'body{color:red}']] });
    await runPlugins(r, [htmlValidate, cssValidate], { phases: ['enrich'], only: ['html-validate', 'css-validate'], fetch });
    assert.equal(r.log._harplus.plugins['html-validate'].status, 'skipped', `html-validate should skip ${targetUrl}`);
    assert.equal(r.log._harplus.plugins['css-validate'].status, 'skipped', `css-validate should skip ${targetUrl}`);
    assert.deepEqual(calls, [], `must not make any fetch for ${targetUrl}`);
  }

  // With a self-hosted local validator endpoint, local targets are allowed.
  const localCalls = [];
  const localFetch = async (u) => {
    localCalls.push(String(u));
    return new Response(JSON.stringify(String(u).includes('/nu/') ? { messages: [] } : { cssvalidation: { errors: [], warnings: [] } }), { status: 200 });
  };
  const localR = readingFor('http://localhost:3000/', { htmlText: '<!doctype html><title>ok</title>', sheets: [['http://localhost:3000/a.css', 'a{}']] });
  const settings = {
    plugins: {
      'html-validate': { enabled: true, options: { endpoint: 'http://127.0.0.1:8888/nu/' } },
      'css-validate': { enabled: true, options: { endpoint: 'http://127.0.0.1:8888/css' } },
    },
  };
  await runPlugins(localR, [htmlValidate, cssValidate], { phases: ['enrich'], only: ['html-validate', 'css-validate'], settings, fetch: localFetch });
  assert.equal(localR.log._harplus.plugins['html-validate'].status, 'ok');
  assert.equal(localR.log._harplus.plugins['css-validate'].status, 'ok');
  assert.equal(localCalls.length, 2);
});

test('html-validate & css-validate reject non-http(s) and forged private finalUrl before fallback fetch or Jigsaw uri', async () => {
  for (const badFinal of ['file:///etc/passwd', 'chrome-extension://abc/page.html', 'http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/secret']) {
    const calls = [];
    const fetch = async (u) => { calls.push(String(u)); return new Response('{}', { status: 200 }); };
    const r = readingFor('https://www.site.test/', {}); // no recorded HTML or CSS
    r.log._harplus.target.finalUrl = badFinal;
    await runPlugins(r, [htmlValidate, cssValidate], { phases: ['enrich'], only: ['html-validate', 'css-validate'], fetch });
    assert.equal(r.log._harplus.plugins['html-validate'].status, 'skipped', `html-validate should reject ${badFinal}`);
    assert.equal(r.log._harplus.plugins['css-validate'].status, 'skipped', `css-validate should reject ${badFinal}`);
    assert.deepEqual(calls, [], `must never fetch ${badFinal}`);

    // Even with a local validator endpoint, non-http(s) or forged public->private finalUrl is rejected.
    const rLocal = readingFor('https://www.site.test/', {});
    rLocal.log._harplus.target.finalUrl = badFinal;
    const settings = {
      plugins: {
        'html-validate': { enabled: true, options: { endpoint: 'http://127.0.0.1:8888/nu/' } },
        'css-validate': { enabled: true, options: { endpoint: 'http://127.0.0.1:8888/css' } },
      },
    };
    await runPlugins(rLocal, [htmlValidate, cssValidate], { phases: ['enrich'], only: ['html-validate', 'css-validate'], settings, fetch });
    assert.equal(rLocal.log._harplus.plugins['html-validate'].status, 'skipped', `local html-validate should reject ${badFinal}`);
    assert.equal(rLocal.log._harplus.plugins['css-validate'].status, 'skipped', `local css-validate should reject ${badFinal}`);
    assert.deepEqual(calls, [], `local validator must never fetch ${badFinal}`);
  }
});

test('css-validate strips query strings and fragments before passing uri to Jigsaw', async () => {
  const seen = [];
  const r = readingFor('https://www.site.test/account?token=supersecret&session=1#top', {});
  const fetch = async (u) => {
    seen.push(String(u));
    return new Response(JSON.stringify({ cssvalidation: { errors: [], warnings: [] } }), { status: 200 });
  };
  await runPlugins(r, [cssValidate], { phases: ['enrich'], only: ['css-validate'], fetch });
  assert.equal(r.log._harplus.plugins['css-validate'].status, 'ok');
  assert.equal(seen.length, 1);
  assert.equal(new URL(seen[0]).searchParams.get('uri'), 'https://www.site.test/account');
  assert.doesNotMatch(seen[0], /supersecret|session=1|#top/);
});
