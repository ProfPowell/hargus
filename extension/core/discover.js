// Discovery for a site audit: the links on a starting page, normalised, then read one at a time at a polite pace.
// Same host only, one click from the start page; nothing here grades a page, it only collects signals.

import { pageSignals } from './page-signals.js';
import { SKIP } from '../plugins/links.js';

export const MAX_PAGES = 100;
export const GAP_MS = 500;

const NOT_HTML = /\.(?:pdf|jpe?g|png|gif|webp|svg|zip|mp4|mp3|docx?|xlsx?|pptx?|css|js|json|xml|ico)$/i;
const BOT_TITLE = /just a moment|attention required|access denied|verify you are human|sign in|log in/i;
const PASSWORD = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
const THIN = 150; // a sign-in or bot-check page has fewer words than this

/** One URL for every way a page is linked, or null when it is not a page to read on the base's site. */
export function normalizeLink(href, base) {
  let u;
  let b;
  try { b = new URL(base); u = new URL(String(href).trim(), b); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.host !== b.host) return null;
  if (SKIP.test(u.pathname + u.search) || NOT_HTML.test(u.pathname)) return null;
  const path = u.pathname.replace(/\/index\.(?:html?|php|aspx?)$/i, '/').replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path || '/'}`;
}

/** The links of the start page to read: unique, the page itself removed, navigation links first, then document order. */
export function candidates(startSignals) {
  const self = normalizeLink(startSignals.url, startSignals.url);
  const found = new Map();
  for (const l of startSignals.links) {
    const url = normalizeLink(l.url, startSignals.url);
    if (!url || url === self) continue;
    const prev = found.get(url);
    if (prev) prev.nav ||= l.nav;
    else found.set(url, { url, nav: !!l.nav });
  }
  const all = [...found.values()];
  return [...all.filter((c) => c.nav), ...all.filter((c) => !c.nav)];
}

/** Why a fetched page cannot be read, or null when it can. */
export function unreadableReason(result, requestedUrl) {
  if (!(result.status >= 200 && result.status < 300)) return `answered ${result.status}`;
  if (result.html == null) return 'not an HTML page';
  try {
    if (new URL(result.url).host !== new URL(requestedUrl).host) return 'redirected to another site';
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

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reads the start page's candidates one at a time, `gapMs` apart, and returns what was read and what was not. */
export async function discover({ startUrl, startHtml, fetchPage, sleep = defaultSleep, stopped = () => false, onProgress, max = MAX_PAGES, gapMs = GAP_MS }) {
  const start = pageSignals(startHtml, startUrl);
  const cands = candidates(start);
  const self = normalizeLink(start.url, start.url);
  const known = new Set([self, ...cands.map((c) => c.url)]);
  const seen = new Set([self]);
  const pages = [];
  const unreadable = [];
  const beyond = new Set();
  const total = Math.min(cands.length, max);
  let requested = 0;
  let stoppedBy = null;

  for (const c of cands.slice(0, max)) {
    if (stopped()) { stoppedBy = 'user'; break; }
    if (requested) await sleep(gapMs);
    requested++;
    let result;
    try { result = await fetchPage(c.url); } catch { result = null; }
    onProgress?.({ done: requested, total, url: c.url });
    if (result?.status === 429) {
      unreadable.push({ url: c.url, reason: 'answered 429' });
      stoppedBy = 'rate-limit';
      break;
    }
    const reason = result ? unreadableReason(result, c.url) : 'request failed';
    if (reason) { unreadable.push({ url: c.url, reason }); continue; }
    const final = normalizeLink(result.url, result.url) || c.url;
    if (seen.has(final)) continue;
    seen.add(final);
    const signals = pageSignals(result.html, result.url);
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
