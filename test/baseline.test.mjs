import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import baseline, { DEFAULT_DATA } from '../extension/plugins/baseline.js';
import { h } from '../extension/ui/render.js';
import { createReading, makeTarget } from '../extension/core/harplus.js';
import { runPlugins } from '../extension/core/plugin-host.js';
import { mockFetch } from './helpers.mjs';

const S = 'https://s.test/';
const WF = readFileSync(new URL('./fixtures/web-features-subset.json', import.meta.url), 'utf8');

async function analyze() {
  const reading = createReading({ entries: [], target: makeTarget(S, 'S', S) });
  const hp = reading.log._harplus;
  hp.plugins.css = { id: 'css', status: 'ok', data: {
    usage: { properties: { display: 3, 'anchor-name': 1 }, values: { display: ['grid'] }, functions: { 'light-dark': 1 }, units: {}, pseudoClasses: { has: 1 }, pseudoElements: {} },
    atRules: { container: 1 }, mediaFeatures: {}, stats: { nested: 0 },
  } };
  hp.plugins.javascript = { id: 'javascript', status: 'ok', data: { apis: { 'api.IntersectionObserver': [`${S}a.js`] } } };
  await runPlugins(reading, [baseline], { phases: ['analyze'], fetch: mockFetch([[/web-features/, { body: WF }]]) });
  const r = hp.plugins.baseline;
  assert.equal(r.status, 'ok', r.error);
  return r;
}

test('findings: feature lists stay evidence (names, not locations); no places', async () => {
  const r = await analyze();
  assert.ok(r.findings.length, 'the subset yields at least one finding');
  for (const f of r.findings) {
    assert.equal(f.places, undefined, f.title);
    assert.match(f.evidence, /^.+ \((css|html|http|since [\d-]+)[^)]*\)(\n.+ \(.+\))*$/);
  }
});

test('render: stats first count what the findings count; limited and newly open; widely closed and not folded twice', async () => {
  const r0 = await analyze();
  const extra = Array.from({ length: 9 }, (_, i) => ({ id: `w${i}`, name: `W${i}`, baseline: 'widely', since: '2020-01-01', group: '', sources: ['css'], keys: [`css.properties.w${i}`] }));
  const r = { ...r0, data: { ...r0.data, features: [...r0.data.features, ...extra] } };
  const widely = r.data.features.filter((x) => x.baseline === 'widely');
  const s = String(baseline.render(r, h));
  assert.ok(s.indexOf('class="stats"') < s.indexOf('<table'), 'stats first');
  // The fixture's CSS uses anchor-name: Anchor positioning is limited and used (not only referenced).
  const limited = r.findings.find((x) => /limited browser availability/.test(x.title));
  assert.ok(limited, 'the fixture has a limited feature in use');
  assert.match(limited.evidence, /^Anchor positioning \(css\)$/m);
  const n = limited.title.match(/^(\d+) /)[1];
  assert.ok(Number(n) >= 1);
  assert.match(s, new RegExp(`Limited, in use</span><div class="stat-value">${n}<`));
  assert.match(s, /Referenced in scripts only<\/span><div class="stat-value">1</);
  assert.ok(widely.length > 8, 'enough widely features to fold');
  assert.match(s, new RegExp(`<details class="disclosure"><summary>Widely available<span class="disclosure-meta">${widely.length} features</span>`));
  const inside = s.slice(s.indexOf('<summary>Widely available'));
  assert.doesNotMatch(inside, /<summary>\d+ more<\/summary>/, 'one fold, not two');
  assert.match(s, /Baseline data: <a href="https:\/\/cdn\.jsdelivr\.net\/npm\/web-features@3\.50\.0\/data\.json"[^>]*><span class="url"/);
});

test('headline: Features detected reads on its own', async () => {
  const head = (await analyze()).summary.filter((x) => x.headline);
  assert.equal(head.length, 1);
  assert.match(`${head[0].label} ${head[0].value}`, /^Features detected \d+ \(\d+ widely · \d+ newly · \d+ limited\)$/);
});

test('rule ids: limited-availability and newly-available (info)', async () => {
  const r = await analyze();
  for (const f of r.findings) assert.ok(['limited-availability', 'newly-available'].includes(f.id), f.id);
});

test('DEFAULT_DATA is pinned to an immutable semver version', () => {
  assert.match(DEFAULT_DATA, /\/web-features@\d+\.\d+\.\d+\/data\.json$/);
});

test('offline mode skips cleanly without hitting the network when uncached, and uses cached data when present', async () => {
  const mkReading = () => {
    const reading = createReading({ entries: [], target: makeTarget(S, 'S', S) });
    reading.log._harplus.plugins.javascript = { id: 'javascript', status: 'ok', data: { apis: { 'api.IntersectionObserver': [`${S}a.js`] } } };
    return reading;
  };
  let fetches = 0;
  const failFetch = async () => { fetches++; throw new Error('network must not be called offline'); };

  // Uncached URL + options.offline: skips cleanly without calling fetch.
  const r1 = mkReading();
  await runPlugins(r1, [baseline], {
    phases: ['analyze'],
    settings: { plugins: { baseline: { options: { offline: true, dataUrl: 'https://offline.test/wf-uncached-1.json' } } } },
    fetch: failFetch,
  });
  assert.equal(fetches, 0);
  assert.equal(r1.log._harplus.plugins.baseline.status, 'skipped');
  assert.match(r1.log._harplus.plugins.baseline.error, /offline/i);

  // Direct ctx.settings.phases.enrich === false also stays offline.
  let skippedMsg = null;
  await assert.rejects(
    baseline.run(mkReading(), {
      results: { javascript: { status: 'ok', data: { apis: {} } } },
      options: { dataUrl: 'https://offline.test/wf-uncached-2.json' },
      settings: { phases: { enrich: false } },
      fetch: failFetch,
      skip(m) { skippedMsg = m; throw new Error(m); },
    }),
    /offline/i,
  );
  assert.equal(fetches, 0);
  assert.match(skippedMsg, /offline/i);

  // Warm cache for a dedicated URL, then run offline without calling fetch.
  const cachedUrl = 'https://offline.test/wf-cached.json';
  const warm = mkReading();
  await runPlugins(warm, [baseline], {
    phases: ['analyze'],
    settings: { plugins: { baseline: { options: { dataUrl: cachedUrl } } } },
    fetch: mockFetch([[/wf-cached\.json/, { body: WF }]]),
  });
  assert.equal(warm.log._harplus.plugins.baseline.status, 'ok');

  const r2 = mkReading();
  await runPlugins(r2, [baseline], {
    phases: ['analyze'],
    settings: { plugins: { baseline: { options: { offline: true, dataUrl: cachedUrl } } } },
    fetch: failFetch,
  });
  assert.equal(fetches, 0);
  assert.equal(r2.log._harplus.plugins.baseline.status, 'ok');
});
