// HAR-PLUS document helpers: create, upgrade plain HAR, summarize, export.
// A reading is a valid HAR 1.2 log with one extra custom field: log._harplus (see docs/FORMAT.md).

import {
  registrableDomain, siteOf, hostOf, originOf, mainEntry, transferSize,
  formatBytes, SEVERITY_RANK, SEVERITIES,
} from './har-util.js';
import { scoreReading, resolveProfile } from './score.js';
import { activeFindings } from './supersede.js';
import { interstitialNotice } from './interstitial.js';

export const HARPLUS_VERSION = '0.1';
export const CREATOR = { name: 'HARgus', version: '0.1.0' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function makeTarget(url = '', title = '', finalUrl = url) {
  const host = hostOf(finalUrl);
  return {
    url, finalUrl, host,
    origin: originOf(finalUrl),
    domain: registrableDomain(host),  // ICANN registrable domain (WHOIS/DNS apex)
    site: siteOf(host),               // first-party boundary (treats github.io etc. as suffixes)
    title,
  };
}

export function createReading({ pages = [], entries = [], tls = {}, target, capture = {}, screenshots = [], browser }) {
  return {
    log: {
      version: '1.2',
      creator: { ...CREATOR },
      ...(browser ? { browser } : {}),
      pages,
      entries,
      _harplus: {
        version: HARPLUS_VERSION,
        id: crypto.randomUUID(),
        capturedAt: new Date().toISOString(),
        target,
        capture: { ...capture, tls },
        screenshots,
        plugins: {},
        tags: [],
        notes: '',
      },
    },
  };
}

/**
 * Accept any HAR 1.2 file (DevTools, Firefox, Safari, Playwright…) and add a _harplus block.
 * @param {any} har
 * @param {{ source?: string, fileName?: string }} [opts]
 */
export function ensureHarPlus(har, { source = 'import', fileName } = {}) {
  if (!har?.log || !Array.isArray(har.log.entries)) throw new Error('Not a HAR file (missing log.entries)');
  const log = har.log;
  log.pages ||= [];
  if (log._harplus && typeof log._harplus === 'object' && !Array.isArray(log._harplus) &&
      (log._harplus.id !== undefined || log._harplus.version)) {
    if (typeof log._harplus.id !== 'string' || !UUID_RE.test(log._harplus.id)) {
      log._harplus.id = crypto.randomUUID();
    }
    log._harplus.plugins ||= {};
    log._harplus.screenshots ||= [];
    return har;
  }
  const now = new Date().toISOString();
  const page = log.pages[0];
  const firstDoc = log.entries.find((e) => e._resourceType === 'document' ||
    /html/.test(e.response?.content?.mimeType || '')) || log.entries[0];
  const url = firstDoc?.request?.url || (/^https?:/.test(page?.title || '') ? page.title : '');
  const title = page?.title && !/^https?:/.test(page.title) ? page.title : '';
  log._harplus = {
    version: HARPLUS_VERSION,
    id: crypto.randomUUID(),
    capturedAt: page?.startedDateTime || firstDoc?.startedDateTime || now,
    importedAt: now,
    target: makeTarget(url, title),
    capture: {
      mode: source,
      source: log.creator?.name ? `${log.creator.name} ${log.creator.version || ''}`.trim() : 'unknown',
      ...(fileName ? { fileName } : {}),
      tls: {},
    },
    screenshots: [],
    plugins: {},
    tags: [],
    notes: '',
  };
  const main = mainEntry(har);
  if (main) log._harplus.target = makeTarget(url, title, main.request.url);
  return har;
}

/** All findings across plugins, most severe first. */
export function findings(reading) {
  const out = [];
  const results = reading.log._harplus?.plugins || {};
  for (const r of Object.values(results)) {
    for (const f of activeFindings(r, results)) out.push({ ...f, plugin: r.id, pluginName: r.name });
  }
  return out.sort((a, b) => (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) ||
    a.category.localeCompare(b.category));
}

/** A summary item's display value, with its rating when the plugin rated it. */
export const summaryValue = (s) => (s.rating ? `${s.value} (${s.rating.replace(/-/g, ' ')})` : s.value);

export function severityCounts(reading) {
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const f of findings(reading)) counts[f.severity]++;
  return counts;
}

/**
 * A data URL for a screenshot, or '' when it is not a plain base64 image. The URL ends up inside CSS (url(...)) and
 * HTML attributes of the standalone export, so a mimeType or data that could break out of either is refused.
 */
export function screenshotURL(shot) {
  if (!shot || !/^image\/(png|jpeg|webp)$/.test(String(shot.mimeType)) || !/^[A-Za-z0-9+/=]+$/.test(String(shot.data))) return '';
  return `data:${shot.mimeType};base64,${shot.data}`;
}

/**
 * Lightweight record for the readings library list.
 * @param {any} reading
 * @param {any[]} [plugins]
 * @param {{ profile?: string }} [opts]
 */
export function indexRecord(reading, plugins = [], { profile } = {}) {
  const hp = reading.log._harplus;
  const shots = hp.screenshots || [];
  const overall = scoreReading(reading, plugins, { profile }).overall;
  const thumb = shots.find((s) => s.kind === 'thumbnail') || shots.find((s) => s.kind === 'viewport');
  return {
    id: hp.id,
    url: hp.target?.finalUrl || hp.target?.url || '',
    host: hp.target?.host || '',
    title: hp.target?.title || hp.target?.host || '(untitled)',
    capturedAt: hp.capturedAt,
    mode: hp.capture?.mode,
    runs: hp.capture?.runs ?? 1,
    device: hp.capture?.device,
    thumb: screenshotURL(thumb),
    counts: severityCounts(reading),
    score: overall.score,
    grade: overall.grade,
    status: overall.status,
    entries: reading.log.entries.length,
    bytes: reading.log.entries.reduce((s, e) => s + transferSize(e), 0),
    tags: hp.tags || [],
    notes: hp.notes || '',
    pending: hp.analysis === 'pending',
    profile: resolveProfile(profile).id,
  };
}

const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|token|secret|auth|api[-_]?key|session/i;
const SENSITIVE_PARAM = /^(?:key|code|sig|pwd)$|(?:^|[_-])(?:key|code|sig|pwd)(?:$|[_-])|token|secret|auth|signature|password|passwd|session|jwt|api[-_]?key/i;

function redactSearchParams(sp) {
  let changed = false;
  const next = new URLSearchParams();
  for (const [k, v] of sp.entries()) {
    if (SENSITIVE_PARAM.test(k)) { next.append(k, 'REDACTED'); changed = true; }
    else next.append(k, v);
  }
  return changed ? next : null;
}

function redactUrl(raw) {
  if (typeof raw !== 'string' || !raw) return raw;
  try {
    const u = new URL(raw);
    let changed = false;
    if (u.username || u.password) { u.username = ''; u.password = ''; changed = true; }
    const next = redactSearchParams(u.searchParams);
    if (next) { u.search = next.toString(); changed = true; }
    return changed ? u.href : raw;
  } catch {
    const q = raw.indexOf('?');
    if (q < 0) return raw;
    const hashIdx = raw.indexOf('#', q);
    const qs = hashIdx < 0 ? raw.slice(q + 1) : raw.slice(q + 1, hashIdx);
    const next = redactSearchParams(new URLSearchParams(qs));
    if (!next) return raw;
    return `${raw.slice(0, q + 1)}${next.toString()}${hashIdx < 0 ? '' : raw.slice(hashIdx)}`;
  }
}

function redactHeaders(headers) {
  if (!Array.isArray(headers)) return;
  for (const h of headers) {
    if (!h || typeof h !== 'object') continue;
    const name = String(h.name || '');
    if (SENSITIVE_HEADER.test(name)) h.value = '[REDACTED]';
    else if (/^(?:location|referer|referrer)$/i.test(name) && typeof h.value === 'string') h.value = redactUrl(h.value);
  }
}

function clearCookies(cookies) {
  if (!Array.isArray(cookies)) return;
  for (const c of cookies) {
    if (c && typeof c === 'object' && 'value' in c) c.value = '';
  }
}

/** @returns {Record<string, any>} */
function omitKeys(obj, drop) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const k of Object.keys(obj)) if (!drop.includes(k)) out[k] = obj[k];
  return out;
}

/**
 * Copy for sharing: drop large screenshots and/or response bodies, and strip credentials, cookies, POST bodies,
 * sensitive query parameters, and personal notes by default. Avoids cloning dropped screenshots/bodies/postData.
 * @param {any} reading
 * @param {{ screenshots?: string, bodies?: boolean, console?: string, credentials?: boolean, notes?: boolean }} [opts]
 */
export function stripForSharing(reading, {
  screenshots = 'thumbnail',
  bodies = false,
  console: cons = 'counts',
  credentials = true,
  notes = false,
} = {}) {
  const origLog = reading?.log || {};
  const origHp = origLog._harplus || {};
  const origShots = Array.isArray(origHp.screenshots) ? origHp.screenshots : [];
  const keptShots = screenshots === 'none'
    ? []
    : screenshots === 'thumbnail'
      ? origShots.filter((s) => s?.kind === 'thumbnail')
      : origShots;
  const hp = structuredClone(omitKeys(origHp, ['screenshots']));
  hp.screenshots = structuredClone(keptShots);

  const origEntries = Array.isArray(origLog.entries) ? origLog.entries : [];
  const entries = origEntries.map((e) => {
    if (!e || typeof e !== 'object') return e;
    let src = e;
    if (!bodies && e.response?.content && ('text' in e.response.content || 'encoding' in e.response.content)) {
      src = { ...src, response: { ...src.response, content: omitKeys(e.response.content, ['text', 'encoding']) } };
    }
    if (credentials && src.request && 'postData' in src.request) {
      src = { ...src, request: omitKeys(src.request, ['postData']) };
    }
    const clone = structuredClone(src);
    if (credentials) {
      if (clone.request) {
        redactHeaders(clone.request.headers);
        clearCookies(clone.request.cookies);
        if (typeof clone.request.url === 'string') clone.request.url = redactUrl(clone.request.url);
        if (Array.isArray(clone.request.queryString)) {
          for (const q of clone.request.queryString) {
            if (q && typeof q === 'object' && SENSITIVE_PARAM.test(String(q.name || ''))) q.value = 'REDACTED';
          }
        }
      }
      if (clone.response) {
        redactHeaders(clone.response.headers);
        clearCookies(clone.response.cookies);
        if (typeof clone.response.redirectURL === 'string') clone.response.redirectURL = redactUrl(clone.response.redirectURL);
      }
      if (typeof clone._initiator?.url === 'string') clone._initiator.url = redactUrl(clone._initiator.url);
    }
    return clone;
  });

  /** @type {any} */
  const log = {
    ...structuredClone(omitKeys(origLog, ['entries', '_harplus'])),
    entries,
    _harplus: hp,
  };
  /** @type {any} */
  const copy = {
    ...structuredClone(omitKeys(reading || {}, ['log'])),
    log,
  };

  if (credentials && Array.isArray(copy.log.pages)) {
    for (const p of copy.log.pages) {
      if (typeof p?.title === 'string' && /^https?:\/\//i.test(p.title)) p.title = redactUrl(p.title);
    }
  }

  if (credentials && hp.target) {
    if (typeof hp.target.url === 'string') hp.target.url = redactUrl(hp.target.url);
    if (typeof hp.target.finalUrl === 'string') hp.target.finalUrl = redactUrl(hp.target.finalUrl);
  }
  if (!notes && 'notes' in hp) hp.notes = '';
  if (cons === 'counts') {
    for (const e of hp.capture?.console?.entries || []) {
      e.text = '';
      if (credentials && typeof e.url === 'string') e.url = redactUrl(e.url);
    }
    const pr = hp.plugins?.console;
    if (pr) {
      for (const f of pr.findings || []) delete f.detail;
      for (const e of pr.data?.entries || []) {
        e.text = '';
        if (credentials && typeof e.url === 'string') e.url = redactUrl(e.url);
      }
    }
  } else if (credentials) {
    for (const e of hp.capture?.console?.entries || []) if (typeof e.url === 'string') e.url = redactUrl(e.url);
    for (const e of hp.plugins?.console?.data?.entries || []) if (typeof e.url === 'string') e.url = redactUrl(e.url);
  }
  if (hp.analysis === 'pending') hp.analysis = 'done';
  if (hp.capture) delete hp.capture.viewsPending; // the patch lives in this browser's store, never in the export
  hp.stripped = { screenshots, bodies, console: cons, credentials: Boolean(credentials), notes: !notes };
  return copy;
}

/** Markdown brief: readout + findings. Handy for notes, tickets, CRM entries. Places shown per finding in Markdown. */
export const MD_PLACES = 10;

const oneLine = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : s);
/** Page-derived text as inert single-line Markdown: escapes backslash, "<", backtick, "*", "[" and "]". */
const mdText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/[\\<`*[\]]/g, '\\$&');
/** A URL safe inside a Markdown autolink: whitespace, "<", ">", backticks, brackets and parens percent-encoded. */
const mdUrl = (u) => String(u ?? '').trim().replace(/[\s<>`[\]()]/g, (ch) => (ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch)));

/** A place as one line of text, or null. Console places keep only status and line: console text and URLs can carry user data. */
export function placeText(raw, consoleOnly = false) {
  const p = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, oneLine(v)]));
  const parts = consoleOnly
    ? [p.status, p.line != null ? `line ${p.line}` : '']
    : [
      [p.status, p.url].filter((x) => x != null && x !== '').join(' '),
      p.text ? `“${p.text}”` : '',
      p.region,
      p.line != null ? `line ${p.line}` : '',
      p.selector, p.file, p.note,
    ];
  const kept = parts.filter((x) => x != null && x !== '');
  return kept.length ? kept.join(' · ') : null;
}

/** A place as a sub-bullet. */
function placeLine(raw, consoleOnly = false) {
  const text = placeText(raw, consoleOnly);
  return text == null ? null : `  - ${mdText(text)}`;
}

/** One finding as a Markdown bullet, with its places as indented sub-bullets (the brief and Copy as Markdown share it). */
export function issueMarkdown(f) {
  // Console details quote the page's own messages, which can carry user data: the brief keeps the titles only.
  const detail = f.plugin === 'console' ? '' : f.detail;
  const lines = [`- **${mdText(String(f.severity || '').toUpperCase())}** · ${mdText(f.category)} · ${mdText(f.title)}` +
    `${detail ? ` — ${mdText(detail)}` : ''} _(${mdText(f.pluginName)})_`];
  const places = (f.places || []).map((p) => placeLine(p, f.plugin === 'console')).filter(Boolean);
  lines.push(...places.slice(0, MD_PLACES));
  const more = places.length - MD_PLACES;
  if (more > 0) lines.push(`  - …and ${more} more place${more === 1 ? '' : 's'}`);
  return lines.join('\n');
}

export function toMarkdown(reading) {
  const hp = reading.log._harplus;
  const t = hp.target || {};
  const bytes = reading.log.entries.reduce((s, e) => s + transferSize(e), 0);
  const rawUrl = String(t.finalUrl || t.url || '');
  const urlLine = /^https?:\/\//i.test(rawUrl.trim()) ? `<${mdUrl(rawUrl)}>` : mdText(rawUrl);
  const lines = [
    `# ${mdText(t.title || t.host)}`,
    '',
    urlLine,
    '',
    `Captured ${new Date(hp.capturedAt).toLocaleString()} · ${mdText(hp.capture?.mode || 'reading')} · ` +
      `${reading.log.entries.length} requests · ${formatBytes(bytes)}`,
    '',
  ];
  const notice = interstitialNotice(reading);
  if (notice) lines.push(`> ${mdText(notice)}`, '');
  lines.push('## Readout');
  for (const r of Object.values(hp.plugins || {})) {
    if (!r.summary?.length) continue;
    lines.push('', `### ${mdText(r.name)}`, ...r.summary.map((s) => `- **${mdText(s.label)}:** ${mdText(summaryValue(s))}`));
  }
  const all = findings(reading);
  lines.push('', `## Findings (${all.length})`, '');
  for (const f of all) {
    lines.push(issueMarkdown(f));
  }
  if (hp.notes) lines.push('', '## Notes', '', String(hp.notes).replace(/</g, '\\<'));
  if (hp.tags?.length) lines.push('', `Tags: ${hp.tags.map(mdText).join(', ')}`);
  return `${lines.join('\n')}\n`;
}

/* ----------------------------------------------- snapshot-mode fallback */

const TYPE_BY_INITIATOR = {
  navigation: 'document', iframe: 'document', script: 'script', img: 'image', image: 'image',
  fetch: 'fetch', xmlhttprequest: 'xhr', video: 'media', audio: 'media', beacon: 'ping',
};

function guessType(url, initiatorType) {
  if (TYPE_BY_INITIATOR[initiatorType]) return TYPE_BY_INITIATOR[initiatorType];
  const path = url.split(/[?#]/)[0];
  if (/\.css$/i.test(path)) return 'stylesheet';
  if (/\.m?js$/i.test(path)) return 'script';
  if (/\.(woff2?|ttf|otf|eot)$/i.test(path)) return 'font';
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(path)) return 'image';
  return 'other';
}

/**
 * Build approximate HAR entries from Resource Timing (no headers, no bodies).
 * Used when a reading is taken without reloading the page.
 */
export function entriesFromResourceTiming(list, { pageref = 'page_1', timeOrigin }) {
  const span = (a, b) => (a > 0 && b >= a ? Math.round((b - a) * 1000) / 1000 : -1);
  return list.map((e) => {
    let url;
    try { url = new URL(e.name); } catch { return null; }
    const type = guessType(e.name, e.initiatorType);
    return {
      pageref,
      startedDateTime: new Date(timeOrigin + e.startTime).toISOString(),
      time: Math.round(e.duration * 1000) / 1000,
      request: {
        method: 'GET', url: e.name, httpVersion: e.nextHopProtocol || '', cookies: [], headers: [],
        queryString: [...url.searchParams].map(([name, value]) => ({ name, value })),
        headersSize: -1, bodySize: 0,
      },
      response: {
        status: e.responseStatus || 0, statusText: '', httpVersion: e.nextHopProtocol || '',
        cookies: [], headers: [],
        content: { size: e.decodedBodySize || 0, mimeType: e.contentType || 'x-unknown' },
        redirectURL: '', headersSize: -1, bodySize: e.encodedBodySize || 0, _transferSize: e.transferSize || 0,
      },
      cache: {},
      timings: {
        blocked: Math.max(0, (e.domainLookupStart || e.fetchStart) - e.startTime),
        dns: span(e.domainLookupStart, e.domainLookupEnd),
        connect: span(e.connectStart, e.connectEnd),
        ssl: span(e.secureConnectionStart, e.connectEnd),
        send: 0,
        wait: e.requestStart > 0 ? Math.max(0, e.responseStart - e.requestStart) : 0,
        receive: Math.max(0, e.responseEnd - (e.responseStart || e.startTime)),
      },
      _resourceType: type,
      _synthetic: true,
      ...(e.deliveryType === 'cache' || (e.transferSize === 0 && e.decodedBodySize > 0) ? { _fromCache: 'disk' } : {}),
    };
  }).filter(Boolean);
}

/** Fold a views patch (screenshots + capture fields from the views run) into a reading still waiting for it. */
export function mergeViewsPatch(reading, patch) {
  const hp = reading?.log?._harplus;
  if (!hp?.capture?.viewsPending || !patch) return reading;
  hp.screenshots = [...(hp.screenshots || []), ...(patch.screenshots || [])];
  const { warnings: _w, ...capture } = patch.capture || {};
  Object.assign(hp.capture, capture);
  const seen = new Set(hp.capture.warnings || []);
  hp.capture.warnings = [...(hp.capture.warnings || []), ...(patch.warnings || []).filter((w) => !seen.has(w))];
  if (patch.timing) hp.timing = { ...(hp.timing || {}), ...patch.timing };
  delete hp.capture.viewsPending;
  return reading;
}
