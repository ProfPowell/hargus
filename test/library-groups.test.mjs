import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  siteKeyOf,
  readingHost,
  computeTrend,
  groupReadingsBySite,
  trendSparklineSvg,
  formatDelta,
  formatShortDate,
  timestampOf,
} from '../extension/core/library-groups.js';

const rec = (overrides = {}) => ({
  id: 'r1',
  title: 'Example',
  host: 'www.example.com',
  url: 'https://www.example.com/',
  capturedAt: '2026-03-01T12:00:00Z',
  entries: 12,
  bytes: 4096,
  mode: 'load',
  counts: { high: 0, medium: 0, low: 0, info: 0 },
  ...overrides,
});

test('siteKeyOf: prefers target.site, then site, then eTLD+1 from host/url, preserving platform suffixes and IPs', () => {
  assert.equal(siteKeyOf({ target: { site: 'custom.example' }, host: 'other.org' }), 'custom.example');
  assert.equal(siteKeyOf({ site: 'Example.COM.' }), 'example.com');
  assert.equal(siteKeyOf({ host: 'www.example.com' }), 'example.com');
  assert.equal(siteKeyOf({ host: 'blog.example.com' }), 'example.com');
  assert.equal(siteKeyOf({ host: 'docs.example.co.uk' }), 'example.co.uk');
  assert.equal(siteKeyOf({ host: 'alpha.github.io' }), 'alpha.github.io');
  assert.equal(siteKeyOf({ host: 'beta.github.io' }), 'beta.github.io');
  assert.equal(siteKeyOf({ url: 'https://shop.example.org/items' }), 'example.org');
  assert.equal(siteKeyOf({ host: 'localhost:3000' }), 'localhost');
  assert.equal(siteKeyOf({ host: '127.0.0.1:8080' }), '127.0.0.1');
  assert.equal(siteKeyOf({ host: '[::1]:8080' }), '::1');
  assert.equal(siteKeyOf({}), '(unknown site)');
});

test('readingHost strips www., port, and trailing dot', () => {
  assert.equal(readingHost({ host: 'WWW.Example.com.:443' }), 'example.com');
  assert.equal(readingHost({ url: 'https://www.docs.example.com/guide' }), 'docs.example.com');
});

test('computeTrend: null when fewer than 2 scored readings exist', () => {
  assert.equal(computeTrend([]), null);
  assert.equal(computeTrend([rec({ id: 'a', score: 80 })]), null);
  assert.equal(computeTrend([
    rec({ id: 'a', score: 80 }),
    rec({ id: 'b', score: null }),
    rec({ id: 'c', score: undefined }),
  ]), null);
});

test('computeTrend: orders oldest to newest and computes up/down/flat deltas', () => {
  const up = computeTrend([
    rec({ id: 'r3', capturedAt: '2026-04-01T10:00:00Z', score: 86, url: 'https://example.com/v3' }),
    rec({ id: 'r1', capturedAt: '2026-03-01T10:00:00Z', score: 68, url: 'https://example.com/v1' }),
    rec({ id: 'r2', capturedAt: '2026-03-15T10:00:00Z', score: 77, url: 'https://example.com/v2' }),
    rec({ id: 'r0', capturedAt: '2026-02-01T10:00:00Z', score: null }),
  ]);
  assert.equal(up.series.length, 3);
  assert.deepEqual(up.series.map((p) => p.id), ['r1', 'r2', 'r3']);
  assert.deepEqual(up.series.map((p) => p.score), [68, 77, 86]);
  assert.equal(up.series[0].grade, 'D+');
  assert.equal(up.series[0].status, 'serious');
  assert.equal(up.series[2].grade, 'B');
  assert.equal(up.series[2].status, 'good');
  assert.equal(up.series[2].url, 'https://example.com/v3');
  assert.equal(up.first, 68);
  assert.equal(up.latest, 86);
  assert.equal(up.delta, 18);
  assert.equal(up.direction, 'up');
  assert.equal(up.min, 68);
  assert.equal(up.max, 86);

  const down = computeTrend([
    rec({ id: 'a', capturedAt: 1000, score: 91 }),
    rec({ id: 'b', capturedAt: 2000, score: 79 }),
  ]);
  assert.equal(down.delta, -12);
  assert.equal(down.direction, 'down');
  assert.equal(down.min, 79);
  assert.equal(down.max, 91);

  const flat = computeTrend([
    rec({ id: 'a', capturedAt: 1000, score: 82 }),
    rec({ id: 'b', capturedAt: 2000, score: 82 }),
  ]);
  assert.equal(flat.delta, 0);
  assert.equal(flat.direction, 'flat');
  assert.equal(flat.min, 82);
  assert.equal(flat.max, 82);
});

test('groupReadingsBySite: groups subdomains under one site and sorts groups and readings by sort option', () => {
  const rows = [
    rec({ id: 'a1', host: 'www.alpha.com', capturedAt: '2026-03-01T00:00:00Z', score: 70, counts: { high: 1, medium: 0 } }),
    rec({ id: 'a2', host: 'docs.alpha.com', capturedAt: '2026-03-20T00:00:00Z', score: 88, counts: { high: 0, medium: 1 } }),
    rec({ id: 'b1', host: 'beta.org', capturedAt: '2026-04-05T00:00:00Z', score: 62, counts: { high: 3, medium: 2 } }),
    rec({ id: 'c1', host: 'charlie.net', capturedAt: '2026-02-10T00:00:00Z', score: null, counts: { high: 0, medium: 0 } }),
  ];

  const byNew = groupReadingsBySite(rows, { sort: 'new' });
  assert.deepEqual(byNew.map((g) => g.site), ['beta.org', 'alpha.com', 'charlie.net']);
  const alpha = byNew[1];
  assert.equal(alpha.count, 2);
  assert.deepEqual(alpha.hosts, ['alpha.com', 'docs.alpha.com']);
  assert.deepEqual(alpha.readings.map((r) => r.id), ['a2', 'a1']);
  assert.equal(alpha.latestScore, 88);
  assert.equal(alpha.latestGrade, 'B+');
  assert.equal(alpha.latestStatus, 'good');
  assert.equal(alpha.trend.delta, 18);
  assert.equal(alpha.trend.direction, 'up');

  const charlie = byNew[2];
  assert.equal(charlie.latestScore, null);
  assert.equal(charlie.latestGrade, null);
  assert.equal(charlie.latestStatus, 'none');
  assert.equal(charlie.trend, null);

  const byOld = groupReadingsBySite(rows, { sort: 'old' });
  assert.deepEqual(byOld.map((g) => g.site), ['charlie.net', 'alpha.com', 'beta.org']);
  assert.deepEqual(byOld[1].readings.map((r) => r.id), ['a1', 'a2']);
  // Chronologically latest reading still determines latestScore even in oldest-first sort.
  assert.equal(byOld[1].latestScore, 88);

  const byHost = groupReadingsBySite(rows, { sort: 'host' });
  assert.deepEqual(byHost.map((g) => g.site), ['alpha.com', 'beta.org', 'charlie.net']);

  const byIssues = groupReadingsBySite(rows, { sort: 'issues' });
  assert.deepEqual(byIssues.map((g) => g.site), ['beta.org', 'alpha.com', 'charlie.net']);
  assert.deepEqual(byIssues[1].readings.map((r) => r.id), ['a1', 'a2']);
});

test('trendSparklineSvg: renders accessible SVG with polyline, dots, range labels, and titles', () => {
  assert.equal(trendSparklineSvg(null), '');
  assert.equal(trendSparklineSvg({ series: [{ score: 80 }] }), '');

  const trend = computeTrend([
    rec({ id: 'r1', capturedAt: '2026-03-01T12:00:00Z', score: 64 }),
    rec({ id: 'r2', capturedAt: '2026-03-15T12:00:00Z', score: 75 }),
    rec({ id: 'r3', capturedAt: '2026-04-01T12:00:00Z', score: 84 }),
  ]);
  const svg = trendSparklineSvg(trend, { site: 'example.com' });
  assert.match(svg, /^<svg class="chart trend-spark" data-dir="up"/);
  assert.match(svg, /role="img"/);
  assert.match(svg, /aria-label="Score trend for example\.com: 3 readings from Mar 1, 2026 to Apr 1, 2026, 64 to 84 \(\+20, range 64–84\)"/);
  assert.match(svg, /<title>Score trend for example\.com: 3 readings from Mar 1, 2026 to Apr 1, 2026, 64 to 84 \(\+20, range 64–84\)<\/title>/);
  assert.match(svg, /<polyline class="trend-line" points="[^"]+"/);
  assert.equal((svg.match(/<circle /g) || []).length, 3);
  assert.match(svg, /class="trend-dot trend-dot-latest"/);
  assert.match(svg, /<title>Mar 1, 2026: score 64 \(D\)<\/title>/);
  assert.match(svg, /<title>Apr 1, 2026: score 84 \(B\)<\/title>/);
  assert.match(svg, /<text class="trend-range"[^>]*>84<\/text>/);
  assert.match(svg, /<text class="trend-range"[^>]*>64<\/text>/);

  const noRange = trendSparklineSvg(trend, { showRange: false });
  assert.doesNotMatch(noRange, /class="trend-range"/);
});

test('trendSparklineSvg: flat series draws single steady range label and avoids NaN coordinates', () => {
  const flat = computeTrend([
    rec({ id: 'a', capturedAt: '2026-03-01T00:00:00Z', score: 75 }),
    rec({ id: 'b', capturedAt: '2026-03-08T00:00:00Z', score: 75 }),
  ]);
  const svg = trendSparklineSvg(flat, { site: 'flat.example' });
  assert.match(svg, /data-dir="flat"/);
  assert.doesNotMatch(svg, /NaN/);
  assert.match(svg, /no change, steady at 75/);
  assert.equal((svg.match(/class="trend-range"/g) || []).length, 1);
});

test('trendSparklineSvg: escapes untrusted site names and grades (XSS safety)', () => {
  const trend = computeTrend([
    rec({ id: 'a', capturedAt: '2026-03-01T00:00:00Z', score: 60, grade: '<img src=x onerror=1>' }),
    rec({ id: 'b', capturedAt: '2026-03-02T00:00:00Z', score: 80, grade: 'B' }),
  ]);
  const svg = trendSparklineSvg(trend, { site: '"><script>alert(1)</script>' });
  assert.doesNotMatch(svg, /<script>/);
  assert.doesNotMatch(svg, /<img /);
  assert.match(svg, /&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(svg, /&lt;img src=x onerror=1&gt;/);
});

test('formatDelta, formatShortDate, and timestampOf handle edge cases', () => {
  assert.equal(formatDelta(12), '+12');
  assert.equal(formatDelta(-7), '−7');
  assert.equal(formatDelta(0), '0');
  assert.equal(formatDelta(NaN), '0');
  assert.equal(formatShortDate('2026-04-12T08:00:00Z'), 'Apr 12, 2026');
  assert.equal(formatShortDate('not-a-date'), '');
  assert.equal(formatShortDate(null), '');
  assert.equal(timestampOf('2026-01-01T00:00:00Z'), Date.UTC(2026, 0, 1));
  assert.equal(timestampOf(new Date(Date.UTC(2026, 0, 2))), Date.UTC(2026, 0, 2));
  assert.equal(timestampOf('bad'), 0);
});
