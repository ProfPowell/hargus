// Library grouping by site and score trend series / inline SVG sparkline.
// Pure module (no DOM, no chrome.*): shared by the Library UI and Node tests.

import { hostOf, siteOf } from './har-util.js';
import { grade, status } from './score.js';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escXml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const n1 = (x) => Math.round(x * 10) / 10;

const DATE_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
});

/** Parse a reading's capturedAt (ISO string, epoch ms, or Date) to epoch ms, or 0 when missing/invalid. */
export function timestampOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

/** Format a capturedAt value as a short UTC date ("Mar 1, 2026"), or "" if unparseable. */
export function formatShortDate(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'number' && !Number.isFinite(value)) return '';
  const t = typeof value === 'number' ? value : value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(t)) return '';
  return DATE_FMT.format(new Date(t));
}

function stripPort(host) {
  const s = String(host || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return (end > 0 ? s.slice(1, end) : s).replace(/\.$/, '');
  }
  // Single colon indicates host:port; multiple colons indicate a bare IPv6 literal.
  const first = s.indexOf(':');
  const bare = first !== -1 && s.indexOf(':', first + 1) === -1 ? s.slice(0, first) : s;
  return bare.replace(/\.$/, '');
}

/** Normalized host string for a reading record (no leading www., lowercase). */
export function readingHost(record) {
  const raw = record?.target?.host || record?.host || hostOf(record?.target?.finalUrl || record?.target?.url || record?.url || '');
  return stripPort(raw).replace(/^www\./, '');
}

/**
 * Site grouping key for a library index record.
 * Uses target.site (or record.site) when present, otherwise derives the first-party site
 * from the host/URL (falling back to stripped host, or '(unknown site)').
 */
export function siteKeyOf(record) {
  const explicit = stripPort(record?.target?.site || record?.site || '');
  if (explicit) return explicit.replace(/^www\./, '');
  const host = readingHost(record);
  if (!host) return '(unknown site)';
  return siteOf(host) || host;
}

const issueWeight = (r) => (r?.counts?.high || 0) * 100 + (r?.counts?.medium || 0);

/**
 * Compute an ordered score trend series (oldest -> newest) and summary delta for readings
 * with 2+ numeric scores. Returns null when fewer than 2 scored readings exist.
 */
export function computeTrend(readings = []) {
  const scored = [];
  for (let i = 0; i < readings.length; i++) {
    const r = readings[i];
    if (r?.score == null || r.score === '') continue;
    const score = Number(r.score);
    if (!Number.isFinite(score)) continue;
    scored.push({ r, score, ts: timestampOf(r.capturedAt), idx: i });
  }
  if (scored.length < 2) return null;

  scored.sort((a, b) => (a.ts - b.ts) || String(a.r.id ?? '').localeCompare(String(b.r.id ?? '')) || (a.idx - b.idx));

  const series = scored.map(({ r, score }) => ({
    id: r.id,
    capturedAt: r.capturedAt,
    score,
    grade: r.grade ?? grade(score),
    status: r.status && r.status !== 'none' ? r.status : status(score),
    url: r.url || r.target?.finalUrl || r.target?.url || '',
  }));

  const first = series[0].score;
  const latest = series[series.length - 1].score;
  const delta = Math.round((latest - first) * 10) / 10;
  const direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  const scores = series.map((p) => p.score);
  const min = Math.min(...scores);
  const max = Math.max(...scores);

  return { series, first, latest, delta, direction, min, max };
}

/** Format a numeric delta with an explicit sign ("+12", "−8", "0"). */
export function formatDelta(delta) {
  const n = Number(delta);
  if (!Number.isFinite(n) || n === 0) return '0';
  const abs = Math.abs(Math.round(n * 10) / 10);
  return n > 0 ? `+${abs}` : `\u2212${abs}`;
}

/**
 * Group library index records by site, ordering readings within each group and groups themselves
 * according to the active Library sort option ('new' | 'old' | 'host' | 'issues').
 */
export function groupReadingsBySite(readings = [], { sort = 'new' } = {}) {
  const buckets = new Map();
  for (const r of readings) {
    if (!r) continue;
    const site = siteKeyOf(r);
    let list = buckets.get(site);
    if (!list) { list = []; buckets.set(site, list); }
    list.push(r);
  }

  const groups = [];
  for (const [site, rawList] of buckets) {
    const byNewest = [...rawList].sort((a, b) => (timestampOf(b.capturedAt) - timestampOf(a.capturedAt)) ||
      String(a.id ?? '').localeCompare(String(b.id ?? '')));
    const latest = byNewest[0];
    const oldest = byNewest[byNewest.length - 1];
    const latestScored = byNewest.find((r) => r.score != null && r.score !== '' && Number.isFinite(Number(r.score))) || null;

    let ordered;
    if (sort === 'old') {
      ordered = [...byNewest].reverse();
    } else if (sort === 'issues') {
      ordered = [...byNewest].sort((a, b) => (issueWeight(b) - issueWeight(a)) || (timestampOf(b.capturedAt) - timestampOf(a.capturedAt)));
    } else if (sort === 'host') {
      ordered = [...byNewest].sort((a, b) => readingHost(a).localeCompare(readingHost(b)) || (timestampOf(b.capturedAt) - timestampOf(a.capturedAt)));
    } else {
      ordered = byNewest;
    }

    const hosts = [...new Set(byNewest.map(readingHost).filter(Boolean))].sort();
    const latestScore = latestScored ? Number(latestScored.score) : null;
    const latestGrade = latestScored ? (latestScored.grade ?? grade(latestScore)) : null;
    const latestStatus = latestScored
      ? (latestScored.status && latestScored.status !== 'none' ? latestScored.status : status(latestScore))
      : 'none';

    groups.push({
      site,
      hosts,
      count: ordered.length,
      readings: ordered,
      latest,
      latestAt: timestampOf(latest.capturedAt),
      oldestAt: timestampOf(oldest.capturedAt),
      latestScore,
      latestGrade,
      latestStatus,
      issues: Math.max(0, ...rawList.map(issueWeight)),
      trend: computeTrend(rawList),
    });
  }

  if (sort === 'old') {
    groups.sort((a, b) => (a.oldestAt - b.oldestAt) || a.site.localeCompare(b.site));
  } else if (sort === 'host') {
    groups.sort((a, b) => a.site.localeCompare(b.site));
  } else if (sort === 'issues') {
    groups.sort((a, b) => (b.issues - a.issues) || (b.latestAt - a.latestAt) || a.site.localeCompare(b.site));
  } else {
    groups.sort((a, b) => (b.latestAt - a.latestAt) || a.site.localeCompare(b.site));
  }

  return groups;
}

/**
 * Accessible inline SVG sparkline / trend chart for a trend object from computeTrend().
 * Shows reference guides, subtle area fill, trend line, per-reading dots with titles,
 * score range labels, and a descriptive <title> and aria-label. Returns "" when < 2 points.
 */
export function trendSparklineSvg(trend, {
  width = 156,
  height = 34,
  site = '',
  showRange = true,
} = {}) {
  const series = trend?.series;
  if (!Array.isArray(series) || series.length < 2) return '';

  const w = Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 156;
  const h = Number.isFinite(Number(height)) && Number(height) > 0 ? Number(height) : 34;
  const rangeW = showRange ? 26 : 0;
  const padL = 6;
  const padR = 6 + rangeW;
  const padY = 6;
  const plotW = Math.max(12, w - padL - padR);
  const plotH = Math.max(8, h - padY * 2);
  const yTop = padY;
  const yBot = h - padY;
  const yMid = n1((yTop + yBot) / 2);

  const scores = series.map((p) => Number(p.score));
  const min = Number.isFinite(trend.min) ? trend.min : Math.min(...scores);
  const max = Number.isFinite(trend.max) ? trend.max : Math.max(...scores);
  const span = max - min;

  const points = series.map((pt, i) => {
    const x = n1(padL + (i / (series.length - 1)) * plotW);
    const y = span === 0 ? yMid : n1(yBot - ((Number(pt.score) - min) / span) * plotH);
    return { ...pt, x, y };
  });

  const linePoints = points.map((p) => `${p.x},${p.y}`).join(' ');
  const areaPoints = `${points[0].x},${yBot} ${linePoints} ${points[points.length - 1].x},${yBot}`;

  const dir = ['up', 'down', 'flat'].includes(trend.direction) ? trend.direction : 'flat';
  const stroke = 'var(--trend-c, var(--accent))';
  const dotR = series.length > 12 ? 2 : 2.5;
  const lastR = series.length > 12 ? 2.8 : 3.2;

  const firstDate = formatShortDate(series[0].capturedAt);
  const lastDate = formatShortDate(series[series.length - 1].capturedAt);
  const dateRange = firstDate && lastDate ? ` from ${firstDate} to ${lastDate}` : '';
  const deltaText = trend.delta === 0 ? 'no change' : formatDelta(trend.delta);
  const rangeText = min === max ? `steady at ${Math.round(min)}` : `range ${Math.round(min)}\u2013${Math.round(max)}`;
  const prefix = site ? `Score trend for ${site}` : 'Score trend';
  const label = `${prefix}: ${series.length} readings${dateRange}, ${Math.round(trend.first)} to ${Math.round(trend.latest)} (${deltaText}, ${rangeText})`;

  const plotRight = n1(padL + plotW);
  const guides = `<line class="trend-guide" x1="${padL}" y1="${yTop}" x2="${plotRight}" y2="${yTop}"/>` +
    `<line class="trend-guide" x1="${padL}" y1="${yBot}" x2="${plotRight}" y2="${yBot}"/>`;

  const dots = points.map((p, i) => {
    const isLast = i === points.length - 1;
    const d = formatShortDate(p.capturedAt);
    const g = p.grade ? ` (${p.grade})` : '';
    const tip = `${d ? `${d}: ` : ''}score ${Math.round(p.score)}${g}`;
    return `<circle class="${isLast ? 'trend-dot trend-dot-latest' : 'trend-dot'}" cx="${p.x}" cy="${p.y}" r="${isLast ? lastR : dotR}" fill="${stroke}"><title>${escXml(tip)}</title></circle>`;
  }).join('');

  let rangeLabels = '';
  if (showRange) {
    const rx = n1(w - 2);
    if (span === 0) {
      rangeLabels = `<text class="trend-range" x="${rx}" y="${n1(yMid + 3.5)}" text-anchor="end" aria-hidden="true">${escXml(Math.round(max))}</text>`;
    } else {
      rangeLabels = `<text class="trend-range" x="${rx}" y="${n1(yTop + 3.5)}" text-anchor="end" aria-hidden="true">${escXml(Math.round(max))}</text>` +
        `<text class="trend-range" x="${rx}" y="${n1(yBot + 3)}" text-anchor="end" aria-hidden="true">${escXml(Math.round(min))}</text>`;
    }
  }

  return `<svg class="chart trend-spark" data-dir="${dir}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escXml(label)}">` +
    `<title>${escXml(label)}</title>` +
    guides +
    `<polygon class="trend-area" points="${areaPoints}" fill="${stroke}"/>` +
    `<polyline class="trend-line" points="${linePoints}" fill="none" stroke="${stroke}"/>` +
    dots +
    rangeLabels +
    `</svg>`;
}
