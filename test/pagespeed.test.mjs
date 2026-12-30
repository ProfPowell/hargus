import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../extension/plugins/pagespeed.js';
import { h } from '../extension/ui/render.js';

const lhr = {
  lighthouseVersion: '13.5.0', finalDisplayedUrl: 'https://s.test/page?a=1', fetchTime: '2026-10-30T10:00:00.000Z',
  categories: { performance: { title: 'Performance', score: 0.61, auditRefs: [] }, seo: { title: 'SEO', score: 0.9, auditRefs: [] } },
  audits: {},
};
const exp = { overall_category: 'SLOW', metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4200, category: 'SLOW' }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: 'FAST' }, INTERACTION_TO_NEXT_PAINT: { percentile: 300, category: 'AVERAGE' } } };

const run = (body) => plugin.run({ log: { entries: [], _harplus: {} } }, {
  keys: { pagespeed: 'k' }, options: { strategy: 'mobile' }, target: { finalUrl: 'https://s.test/', host: 's.test' }, util: { isIP: () => false },
  fetch: async () => new Response(JSON.stringify(body), { status: 200 }), skip: (m) => { throw new Error(m); },
});

test('render: real-user p75 first with ratings in words; the Lighthouse scores are the glance\'s', async () => {
  const out = await run({ lighthouseResult: lhr, loadingExperience: exp });
  const s = String(plugin.render({ status: 'ok', ...out }, h));
  assert.ok(s.indexOf('class="stats"') < s.indexOf('<h4>Lab</h4>'), 'field stats before the lab');
  assert.match(s, /LCP<\/span><div class="stat-value">4\.2 s<\/div><span class="stat-note"><span class="status" data-status="poor">Poor/);
  assert.match(s, /INP<\/span><div class="stat-value">300 ms<\/div><span class="stat-note"><span class="status" data-status="fair">Needs improvement/);
  assert.match(s, /CLS<\/span><div class="stat-value">0\.05<\/div><span class="stat-note"><span class="status" data-status="good">Good/);
  assert.match(s, /Overall <span class="status" data-status="poor">Poor/);
  assert.doesNotMatch(s, /class="rating/, 'no colour-only rating chips');
  assert.doesNotMatch(s, /<dt>performance<\/dt>|<dt>seo<\/dt>/, 'scores are not repeated');
  assert.match(s, /<dt>Lighthouse<\/dt><dd>13\.5\.0<\/dd><dt>Device<\/dt><dd>mobile<\/dd>/);
  assert.match(s, /<a href="https:\/\/s\.test\/page\?a=1"[^>]*><span class="url"[^>]*><span class="url-host">s\.test<\/span><span class="url-path">\/page<\/span><span class="url-query">\?a=1/);
});

test('render without field data or lab: one note, nothing broken', () => {
  const s = String(plugin.render({ status: 'ok', data: { strategy: 'mobile', lab: null, field: null } }, h));
  assert.match(s, /No Chrome UX Report data/);
  assert.doesNotMatch(s, /NaN|undefined|<h4>Lab/);
});

test('headline: the Lighthouse performance score, else the real-user line', async () => {
  const both = (await run({ lighthouseResult: lhr, loadingExperience: exp })).summary.filter((x) => x.headline);
  assert.deepEqual(both.map((x) => `${x.label} ${x.value}`), ['Performance 61']);
  const field = (await run({ loadingExperience: exp })).summary.filter((x) => x.headline);
  assert.deepEqual(field.map((x) => `${x.label} ${x.value}`), ['Field (page) LCP 4.2 s · INP 300 ms · CLS 0.05']);
});

test('headline keyed on the performance category id, not its English title (a German Lighthouse run)', async () => {
  const de = {
    ...lhr,
    categories: { performance: { title: 'Leistung', score: 0.61, auditRefs: [{ id: 'largest-contentful-paint' }] }, seo: { title: 'SEO', score: 0.9, auditRefs: [] } },
    audits: { 'largest-contentful-paint': { id: 'largest-contentful-paint', title: 'Largest Contentful Paint (Größter Inhalt)', displayValue: '4,2 s', score: 0.3, scoreDisplayMode: 'numeric' } },
  };
  const rows = (await run({ lighthouseResult: de, loadingExperience: exp })).summary.filter((x) => x.headline);
  assert.deepEqual(rows.map((x) => `${x.label} ${x.value}`), ['Leistung 61'], 'one headline, the performance score');
});

test('rule ids: lab findings keep the Lighthouse audit id; poor field metrics are field-metric-poor with the metric as subject', async () => {
  const { assertRuleIds } = await import('./helpers.mjs');
  const slow = { ...exp, metrics: { ...exp.metrics, INTERACTION_TO_NEXT_PAINT: { percentile: 900, category: 'SLOW' } } };
  const lab = { ...lhr, categories: { performance: { ...lhr.categories.performance, auditRefs: [{ id: 'render-blocking-resources' }] } },
    audits: { 'render-blocking-resources': { id: 'render-blocking-resources', title: 'Eliminate render-blocking resources', score: 0.3, scoreDisplayMode: 'metricSavings' } } };
  const out = await run({ lighthouseResult: lab, loadingExperience: slow });
  assert.deepEqual(out.findings.map((f) => [f.id, f.subject]), [['field-metric-poor', 'inp'], ['field-metric-poor', 'lcp'], ['render-blocking-resources', undefined]]);
  assertRuleIds(out.findings, 'pagespeed');
});

test('pagespeed skips private/local hosts and strips query string and hash before calling Google', async () => {
  for (const badUrl of ['http://localhost:3000/', 'http://127.0.0.1/', 'http://[::1]:8080/', 'https://nas.local/', 'https://app.internal/', 'http://box.home.arpa/', 'file:///etc/passwd']) {
    let fetched = false;
    await assert.rejects(() => plugin.run({ log: { entries: [], _harplus: {} } }, {
      keys: { pagespeed: 'k' },
      options: { strategy: 'mobile' },
      target: { finalUrl: badUrl, host: (() => { try { return new URL(badUrl).hostname; } catch { return ''; } })() },
      util: { isIP: () => false },
      fetch: async () => { fetched = true; return new Response('{}', { status: 200 }); },
      skip: (m) => { const e = new Error(m); e.name = 'SkipError'; throw e; },
    }), /PageSpeed needs a public URL/);
    assert.equal(fetched, false, `must not fetch for ${badUrl}`);
  }

  let requested;
  await plugin.run({ log: { entries: [], _harplus: {} } }, {
    keys: { pagespeed: 'k' },
    options: { strategy: 'desktop' },
    target: { finalUrl: 'https://s.test/account?token=secret123&id=42#section', host: 's.test' },
    util: { isIP: () => false },
    fetch: async (u) => { requested = String(u); return new Response(JSON.stringify({}), { status: 200 }); },
    skip: (m) => { throw new Error(m); },
  });
  assert.equal(new URL(requested).searchParams.get('url'), 'https://s.test/account');
  assert.doesNotMatch(requested, /secret123|id=42|#section/);
});
