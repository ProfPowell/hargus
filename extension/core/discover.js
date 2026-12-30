// Discovery for a site audit: the links on a starting page, normalised, then read one at a time at a polite pace.
// Same host only, one click from the start page; nothing here grades a page, it only collects signals.

import { pageSignals, isShell } from './page-signals.js';
import { isPrivateHost } from './har-util.js';
import { SKIP } from '../plugins/links.js';

export const MAX_PAGES = 100;
export const GAP_MS = 500;
// Reading in a tab: a page that has not loaded in TAB_LOAD_MS cannot be read; once loaded, TAB_SETTLE_MS for its scripts.
export const TAB_LOAD_MS = 20_000;
export const TAB_SETTLE_MS = 1_000;
// A plain request that has not answered in PLAIN_TIMEOUT_MS is given up, so one hanging page cannot stall discovery.
export const PLAIN_TIMEOUT_MS = 20_000;
export const LATE = 'did not finish loading';
export const OFF_SITE = 'redirected to another site';
const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const cancel = (res) => res?.body?.cancel?.().catch?.(() => {});

const NOT_HTML = /\.(?:pdf|jpe?g|png|gif|webp|svg|zip|mp4|mp3|docx?|xlsx?|pptx?|css|js|json|xml|ico)$/i;
const BOT_TITLE = /just a moment|attention required|access denied|verify you are human|sign in|log in/i;
const PASSWORD = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
const THIN = 150; // a sign-in or bot-check page has fewer words than this

function decodeSafe(s) {
  let cur = String(s || '');
  for (let i = 0; i < 2; i++) {
    let next;
    try { next = decodeURIComponent(cur); } catch {
      next = cur.replace(/%[0-9a-f]{2}/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
    }
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** One URL for every way a page is linked, or null when it is not a page to read on the base's site. */
export function normalizeLink(href, base) {
  let u;
  let b;
  try { b = new URL(base); u = new URL(String(href).trim(), b); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.host !== b.host) return null;
  const raw = u.pathname + u.search;
  const decoded = decodeSafe(raw);
  if (SKIP.test(raw) || SKIP.test(decoded) || NOT_HTML.test(u.pathname) || NOT_HTML.test(decodeSafe(u.pathname))) return null;
  const path = u.pathname.replace(/\/index\.(?:html?|php|aspx?)$/i, '/').replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path || '/'}`;
}

// A link's address as written (scheme, host and path, trailing slash kept), without its query string and fragment:
// tracking parameters and pagination are not part of which page it is, and must not reach a recorded path.
function asLinked(href, base) {
  const u = new URL(String(href).trim(), base);
  u.hash = '';
  u.search = '';
  return u.href;
}

/**
 * The links of the start page to read: unique, the page itself removed, navigation links first, then document order.
 * `url` is the page as the site links to it, trailing slash kept, query string and fragment dropped: the address
 * requested, and so the one recorded and rechecked. `key` is its normalised form, one per page; of two spellings of
 * one page the first linked is kept.
 */
export function candidates(startSignals) {
  const self = normalizeLink(startSignals.url, startSignals.url);
  const found = new Map();
  for (const l of startSignals.links) {
    const key = normalizeLink(l.url, startSignals.url);
    if (!key || key === self) continue;
    const prev = found.get(key);
    if (prev) prev.nav ||= l.nav;
    else found.set(key, { url: asLinked(l.url, startSignals.url), key, nav: !!l.nav });
  }
  const all = [...found.values()];
  return [...all.filter((c) => c.nav), ...all.filter((c) => !c.nav)];
}

/** Why a fetched page cannot be read, or null when it can. */
export function unreadableReason(result, requestedUrl) {
  if (!(result.status >= 200 && result.status < 300)) return `answered ${result.status}`;
  if (result.html == null) return 'not an HTML page';
  try {
    if (new URL(result.url).host !== new URL(requestedUrl).host) return OFF_SITE;
  } catch { /* an unparsable final URL is read as it was requested */ }
  const s = pageSignals(result.html, result.url || requestedUrl);
  if ((PASSWORD.test(result.html) || BOT_TITLE.test(s.title)) && s.words < THIN) return 'sign-in or bot check';
  return null;
}

/** The one line saying how much of the site was looked at. */
export function coverageLine(d) {
  let line = `Read ${d.read} of ${d.linked} pages linked from the starting page.`;
  if (d.further) line += ` ${d.further} more pages are one click further and were not looked at.`;
  if (d.stoppedBy === 'rate-limit') line += ' Stopped early: the site asked HARgus to slow down.';
  else if (d.stoppedBy === 'user') line += ' Stopped early.';
  return line;
}

/**
 * Why plain requests could not find this site's pages from its start page's HTML, or null: 'shell' when the start page
 * is an empty app shell, 'no-links' when its HTML links to no other page (either way it is likely built in the browser).
 */
export function startProblem(discovery) {
  if (discovery?.start && isShell(discovery.start)) return 'shell';
  return discovery?.linked === 0 ? 'no-links' : null;
}

/** Whether to offer reading the pages in tabs: only after plain requests, when they could not read the site. */
export function shouldOfferTabs({ startFailed, discovery, grouping, via }) {
  return via === 'fetch' && !!(startFailed || discovery?.blocked || grouping?.shell || startProblem(discovery));
}

/**
 * How discovery reads a page by plain request: no cookies, same-host redirects followed manually up to 10 hops
 * (blocking redirects off-host or to private networks when starting from a public host), HTML only. Each request ends
 * after `timeoutMs` as "did not finish loading"; `signal` (Stop) ends the request under way, which discovery counts as
 * not read.
 * @param {{ fetch?: typeof globalThis.fetch, signal?: AbortSignal, timeoutMs?: number }} [opts]
 */
export function plainFetcher({ fetch = globalThis.fetch, signal, timeoutMs = PLAIN_TIMEOUT_MS } = {}) {
  return async (url) => {
    let start;
    try { start = new URL(url); } catch { throw Object.assign(new Error('invalid URL'), { reason: 'request failed' }); }
    if (!/^https?:$/i.test(start.protocol)) throw Object.assign(new Error('unsupported URL scheme'), { reason: 'request failed' });
    const blockPrivate = !isPrivateHost(start.hostname);
    const timeout = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const assertAllowedTarget = (targetUrl) => {
      let next;
      try { next = new URL(targetUrl); } catch { throw Object.assign(new Error('invalid redirect URL'), { reason: 'invalid redirect URL' }); }
      if (!/^https?:$/i.test(next.protocol)) throw Object.assign(new Error(OFF_SITE), { reason: OFF_SITE });
      if (blockPrivate && isPrivateHost(next.hostname)) {
        throw Object.assign(new Error('redirect to private network'), { reason: 'redirect to private network' });
      }
      if (next.host !== start.host) throw Object.assign(new Error(OFF_SITE), { reason: OFF_SITE });
      return next;
    };
    try {
      let currentUrl = start.href;
      for (let hops = 0; ; hops++) {
        const res = await fetch(currentUrl, {
          credentials: 'omit', redirect: 'manual', headers: { Accept: ACCEPT }, signal: reqSignal,
        });
        if (res.type === 'opaqueredirect') {
          cancel(res);
          // In Chromium, redirect:'manual' hides Location as opaqueredirect: never fall back to redirect:'follow'
          // from a public host, as doing so would connect to private/off-host targets before inspection.
          if (blockPrivate) {
            throw Object.assign(new Error('redirect could not be verified'), { reason: 'redirect could not be verified' });
          }
          const followed = await fetch(currentUrl, {
            credentials: 'omit', redirect: 'follow', headers: { Accept: ACCEPT }, signal: reqSignal,
          });
          const finalUrl = followed.url || currentUrl;
          try { assertAllowedTarget(finalUrl); } catch (e) { cancel(followed); throw e; }
          const html = /html/i.test(followed.headers?.get?.('content-type') || '') ? await followed.text() : null;
          if (html == null) cancel(followed);
          return { status: followed.status, url: finalUrl, html };
        }
        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers?.get?.('location');
          if (!location) {
            cancel(res);
            return { status: res.status, url: res.url || currentUrl, html: null };
          }
          cancel(res);
          if (hops >= MAX_REDIRECTS) throw Object.assign(new Error('too many redirects'), { reason: 'too many redirects' });
          let resolved;
          try { resolved = new URL(location, currentUrl).href; } catch {
            throw Object.assign(new Error('invalid redirect URL'), { reason: 'invalid redirect URL' });
          }
          currentUrl = assertAllowedTarget(resolved).href;
          continue;
        }
        const finalUrl = res.url || currentUrl;
        try { assertAllowedTarget(finalUrl); } catch (e) { cancel(res); throw e; }
        const html = /html/i.test(res.headers?.get?.('content-type') || '') ? await res.text() : null;
        if (html == null) cancel(res);
        return { status: res.status, url: finalUrl, html };
      }
    } catch (e) {
      if (timeout.aborted && !signal?.aborted) throw Object.assign(new Error(LATE), { reason: LATE });
      throw e;
    }
  };
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One page through fetchPage: its result, or why it cannot be read (a thrown error may carry its own reason).
async function readPage(fetchPage, url) {
  let result;
  try { result = await fetchPage(url); } catch (e) { return { result: null, reason: e?.reason || 'request failed' }; }
  return { result, reason: unreadableReason(result, url) };
}

/**
 * Reads the start page's candidates one at a time, `gapMs` apart, and returns what was read and what was not.
 * With `startViaFetchPage` the start page is read through `fetchPage` too (so every page comes one way); when it cannot
 * be read, nothing else is requested and the result is blocked.
 */
export async function discover({ startUrl, startHtml, startViaFetchPage = false, fetchPage, sleep = defaultSleep, stopped = () => false, onProgress, max = MAX_PAGES, gapMs = GAP_MS }) {
  let start;
  if (startViaFetchPage) {
    const { result, reason } = await readPage(fetchPage, startUrl);
    if (reason) {
      const user = !result && stopped();
      return {
        start: pageSignals('', startUrl), pages: [], unreadable: user ? [] : [{ url: startUrl, reason }],
        linked: 0, read: 0, notRead: 0, further: 0, stoppedBy: user ? 'user' : reason === 'answered 429' ? 'rate-limit' : null, blocked: true,
      };
    }
    start = pageSignals(result.html, result.url || startUrl);
  } else {
    start = pageSignals(startHtml, startUrl);
  }
  const cands = candidates(start);
  const self = normalizeLink(start.url, start.url);
  const known = new Set([self, ...cands.map((c) => c.key)]);
  const seen = new Set([self]);
  const pages = [];
  const unreadable = [];
  const beyond = new Set();
  const total = Math.min(cands.length, max);
  let requested = 0;
  let stoppedBy = null;

  for (const c of cands.slice(0, max)) {
    if (stopped()) { stoppedBy = 'user'; break; }
    if (requested || startViaFetchPage) await sleep(gapMs);
    requested++;
    const { result, reason } = await readPage(fetchPage, c.url);
    // Stop can end the page being read (the tab route closes its tab): that page was not read, not unreadable.
    if (!result && stopped()) { requested--; stoppedBy = 'user'; break; }
    onProgress?.({ done: requested, total, url: c.url });
    if (result?.status === 429) {
      unreadable.push({ url: c.url, reason: 'answered 429' });
      stoppedBy = 'rate-limit';
      break;
    }
    if (reason) { unreadable.push({ url: c.url, reason }); continue; }
    const final = normalizeLink(result.url, result.url) || c.key;
    if (seen.has(final)) continue;
    seen.add(final);
    const signals = pageSignals(result.html, result.url || c.url);
    pages.push(signals);
    for (const l of signals.links) {
      const n = normalizeLink(l.url, signals.url);
      if (n && !known.has(n)) beyond.add(n);
    }
  }

  return {
    start,
    pages,
    unreadable,
    linked: cands.length,
    read: pages.length,
    notRead: cands.length - requested,
    further: beyond.size,
    stoppedBy,
    blocked: requested >= 5 && unreadable.length > requested / 2,
  };
}
