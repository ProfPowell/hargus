import { test } from 'node:test';
import assert from 'node:assert/strict';
import tech from '../extension/plugins/tech.js';
import { cachedJSON } from '../extension/plugins/kb/reference.js';
import { compile, match, loadFingerprints, DEFAULT_SOURCE } from '../extension/plugins/kb/fingerprints.js';
import { h } from '../extension/ui/render.js';
import { createReading, makeTarget } from '../extension/core/harplus.js';
import { runPlugins } from '../extension/core/plugin-host.js';
import { assertRuleIds } from './helpers.mjs';

const S = 'https://s.test/';
const entry = (url, type = 'script') => ({
  _resourceType: type, startedDateTime: '2026-10-30T00:00:00Z', time: 1,
  request: { method: 'GET', url, headers: [], cookies: [] },
  response: { status: 200, headers: [], cookies: [], content: { size: 0, mimeType: 'text/javascript' } },
});

async function analyze() {
  const reading = createReading({
    entries: [entry(S, 'document'), entry(`${S}js/jquery-3.4.1.min.js`), entry('https://static.hotjar.com/c/hotjar-1.js?sv=6'), entry('https://www.clarity.ms/tag/abc')],
    target: makeTarget(S, 'S', S),
  });
  reading.log._harplus.probes = { tech: { globals: {}, dom: {}, meta: {}, scripts: [], customElements: ['x-a', 'x-b'], serviceWorker: false, errors: [] } };
  await runPlugins(reading, [tech], { phases: ['analyze'], settings: { plugins: { tech: { options: { fingerprintDb: false } } } } });
  const r = reading.log._harplus.plugins.tech;
  assert.equal(r.status, 'ok', r.error);
  return r;
}

test('findings: names stay evidence, no places; data keeps the fields Built with reads', async () => {
  const r = await analyze();
  const trackers = r.findings.find((f) => /advertising \/ session-replay vendors/.test(f.title));
  assert.equal(trackers.title, '2 advertising / session-replay vendors');
  assert.equal(trackers.detail, 'Hotjar, Microsoft Clarity');
  assert.ok(r.findings.some((f) => /jQuery below 3\.5\.0/.test(f.title)));
  assertRuleIds(r.findings, 'tech');
  for (const f of r.findings) assert.equal(f.places, undefined, f.title);
  const jq = r.data.technologies.find((t) => t.name === 'jQuery');
  assert.deepEqual(Object.keys(jq).sort(), ['category', 'evidence', 'name', 'version']);
  assert.equal(jq.version, '3.4.1');
});

test('glance: the first 8 technologies as chips by category, the rest under "+N more"', () => {
  const technologies = Array.from({ length: 11 }, (_, i) => ({ name: `T${i}`, category: i < 6 ? 'CMS' : 'CDN' }));
  const s = String(tech.glance({ status: 'ok', data: { technologies } }, h));
  assert.match(s, /<h4>Technology stack · 11<\/h4>/);
  const [open, folded] = s.split('<details');
  assert.equal((open.match(/<li class="badge">/g) || []).length, 8);
  assert.equal((folded.match(/<li class="badge">/g) || []).length, 3);
  assert.match(folded, /^ class="disclosure"><summary>\+3 more<\/summary>/);
  assert.match(folded, /<h4>CDN<\/h4>/);
  assert.doesNotMatch(s, /class="badge more"/, 'no dead-end "+N" chip');
  const few = String(tech.glance({ status: 'ok', data: { technologies: technologies.slice(0, 8) } }, h));
  assert.doesNotMatch(few, /<details/);
  assert.equal(String(tech.glance({ status: 'ok', data: { technologies: [] } }, h)), '');
});

test('render: stats first; request and script URLs in evidence as parts; custom element names left to HTML composition', async () => {
  const r = await analyze();
  const data = { ...r.data, technologies: [...r.data.technologies, { name: 'Cut', category: 'CDN', evidence: [`request https://cdn.test/${'a'.repeat(80)}…`, 'script https://x.test/s.js?q=<b>'] }] };
  const s = String(tech.render({ ...r, data }, h));
  assert.ok(s.indexOf('class="stats"') < s.indexOf('<table'), 'stats first');
  assert.match(s, /Technologies<\/span><div class="stat-value">\d+/);
  assert.match(s, /Ad and replay vendors<\/span><div class="stat-value">2/);
  assert.match(s, /request <span class="url" title="https:\/\/static\.hotjar\.com\/c\/hotjar-1\.js\?sv=6"><span class="url-host">static\.hotjar\.com<\/span>/);
  assert.match(s, /<span class="url-path">\/a{80}<\/span><\/span>…/, 'the cut mark sits outside the parts, not percent-encoded');
  assert.match(s, /script <span class="url"[^>]*><span class="url-host">x\.test<\/span><span class="url-path">\/s\.js<\/span><span class="url-query">\?q=%3Cb%3E<\/span>/);
  assert.doesNotMatch(s, /<b>/);
  assert.doesNotMatch(s, /x-a, x-b/, 'tag names are HTML composition\'s');
  assert.match(s, /Custom elements[^]*?2 tags/);
});

test('kb/reference: parses JSON before caching, evicts corrupt Cache Storage entries, and respects offline flag', async () => {
  const storeMap = new Map();
  let deletes = 0;
  let puts = 0;
  const fakeStore = {
    async match(u) { return storeMap.get(u); },
    async put(u, res) { puts++; storeMap.set(u, res); },
    async delete(u) { deletes++; storeMap.delete(u); },
  };
  const savedCaches = globalThis.caches;
  globalThis.caches = { async open() { return fakeStore; } };
  try {
    // 1. Network returns invalid JSON: rejects and does NOT write to Cache Storage.
    const badUrl = 'https://ref.test/bad-json.json';
    await assert.rejects(
      cachedJSON(async () => new Response('<html>error</html>', { status: 200 }), badUrl),
      SyntaxError,
    );
    assert.equal(puts, 0);
    assert.equal(storeMap.has(badUrl), false);

    // 2. Corrupt entry already in Cache Storage: evicted and re-fetched cleanly.
    const corruptUrl = 'https://ref.test/corrupt-cached.json';
    storeMap.set(corruptUrl, new Response('{broken', { headers: { 'x-harplus-fetched': String(Date.now()) } }));
    let calls = 0;
    const recovered = await cachedJSON(async () => {
      calls++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }, corruptUrl);
    assert.deepEqual(recovered, { ok: true });
    assert.equal(deletes, 1, 'corrupt cache entry evicted');
    assert.equal(calls, 1, 're-fetched after eviction');

    // 3. Offline hit from Cache Storage (fresh URL not yet in memory map).
    const cachedOnlyUrl = 'https://ref.test/cached-offline.json';
    storeMap.set(cachedOnlyUrl, new Response(JSON.stringify({ from: 'cache' }), { headers: { 'x-harplus-fetched': String(Date.now()) } }));
    let offlineCalls = 0;
    const fromCache = await cachedJSON(async () => { offlineCalls++; throw new Error('must not fetch'); }, cachedOnlyUrl, { offline: true });
    assert.deepEqual(fromCache, { from: 'cache' });
    assert.equal(offlineCalls, 0);

    // 4. Offline miss returns null without calling fetch.
    const missed = await cachedJSON(async () => { offlineCalls++; throw new Error('must not fetch'); }, 'https://ref.test/not-cached.json', { offline: true });
    assert.equal(missed, null);
    assert.equal(offlineCalls, 0);

    // 5. Offline corrupt cache entry is evicted and returns null without calling fetch.
    const corruptOfflineUrl = 'https://ref.test/corrupt-offline.json';
    storeMap.set(corruptOfflineUrl, new Response('not-json', { headers: { 'x-harplus-fetched': String(Date.now()) } }));
    const corruptOffline = await cachedJSON(async () => { offlineCalls++; throw new Error('must not fetch'); }, corruptOfflineUrl, { offline: true });
    assert.equal(corruptOffline, null);
    assert.equal(storeMap.has(corruptOfflineUrl), false);
    assert.equal(offlineCalls, 0);
  } finally {
    globalThis.caches = savedCaches;
  }
});

test('kb/fingerprints: pinned ref, body slice caps, wall-clock time budget, and offline loader', async () => {
  assert.doesNotMatch(DEFAULT_SOURCE, /\/main\//, 'not pinned to floating main branch');
  assert.match(DEFAULT_SOURCE, /\/enthec\/webappanalyzer\/[0-9a-f]{7,40}\/src$/);

  const db = compile({
    categories: { 1: { name: 'CMS', priority: 1 } },
    technologies: {
      HtmlNear: { cats: [1], html: 'NEAR_HTML' },
      HtmlFar: { cats: [1], html: 'FAR_HTML' },
      CssFar: { cats: [1], css: 'FAR_CSS' },
      ScriptFar: { cats: [1], scripts: 'FAR_SCRIPT' },
      ScriptSecond: { cats: [1], scripts: 'SECOND_SCRIPT' },
    },
    source: 'test',
  });
  const hits = match(db, {
    html: `NEAR_HTML${'a'.repeat(500)}FAR_HTML`,
    css: `${'b'.repeat(500)}FAR_CSS`,
    scripts: [`${'c'.repeat(500)}FAR_SCRIPT`, 'SECOND_SCRIPT'],
  }, { maxHtmlChars: 100, maxCssChars: 100, maxPerScriptChars: 100, maxScriptChars: 200 });
  const names = hits.map((h) => h.name);
  assert.ok(names.includes('HtmlNear'));
  assert.ok(names.includes('ScriptSecond'), 'per-script cap leaves room for subsequent scripts');
  assert.ok(!names.includes('HtmlFar'), 'html capped');
  assert.ok(!names.includes('CssFar'), 'css capped');
  assert.ok(!names.includes('ScriptFar'), 'per-script capped');

  // Time-budget guard stops matching early without hanging.
  const manyTechs = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`T${i}`, { cats: [1], html: `TOK_${i}` }]));
  const bigDb = compile({ categories: { 1: { name: 'CMS', priority: 1 } }, technologies: manyTechs, source: 'test' });
  const savedNow = Date.now;
  let ticks = 0;
  Date.now = () => 1000 + (ticks++ > 5 ? 50 : 0);
  try {
    const partial = match(bigDb, { html: Array.from({ length: 200 }, (_, i) => `TOK_${i}`).join(' ') }, { maxMs: 10 });
    assert.ok(partial.length < 200, `expected early stop on budget, matched ${partial.length}`);
  } finally {
    Date.now = savedNow;
  }

  // Offline loadFingerprints returns null without calling fetch when uncached.
  let called = 0;
  const none = await loadFingerprints(async () => { called++; throw new Error('no network'); }, 'https://offline.test/wa-uncached', { offline: true });
  assert.equal(none, null);
  assert.equal(called, 0);
});

test('tech: offline mode falls back to built-in signatures without hitting the network (run & probeArgs)', async () => {
  let fetches = 0;
  const failFetch = async () => { fetches++; throw new Error('network forbidden offline'); };
  const reading = createReading({
    entries: [entry(S, 'document'), entry(`${S}js/jquery-3.4.1.min.js`)],
    target: makeTarget(S, 'S', S),
  });
  await runPlugins(reading, [tech], {
    phases: ['analyze'],
    settings: { plugins: { tech: { options: { fingerprintDb: true, offline: true, fingerprintSource: 'https://offline.test/wa-1' } } } },
    fetch: failFetch,
  });
  assert.equal(fetches, 0);
  const r = reading.log._harplus.plugins.tech;
  assert.equal(r.status, 'ok', r.error);
  assert.equal(r.data.fingerprints, null);
  assert.ok(r.data.technologies.some((t) => t.name === 'jQuery' && t.version === '3.4.1'));

  // probe.args also respects offline mode without fetching.
  const args = await tech.probe.args({
    options: { fingerprintDb: true, offline: true, fingerprintSource: 'https://offline.test/wa-2' },
    fetch: failFetch,
  });
  assert.equal(fetches, 0);
  assert.ok(args.globals.includes('jQuery'));

  // settings.phases.enrich === false also stays offline.
  const r2 = await tech.run(reading, {
    target: makeTarget(S, 'S', S),
    options: { fingerprintDb: true, fingerprintSource: 'https://offline.test/wa-3' },
    settings: { phases: { enrich: false } },
    results: {},
    fetch: failFetch,
  });
  assert.equal(fetches, 0);
  assert.equal(r2.data.fingerprints, null);
});
