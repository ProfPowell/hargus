// Environment-neutral helpers for HAR / HAR-PLUS data.
// Used by the extension, the viewer, plugins and the Node CLI — no browser or chrome.* APIs here.

import { registrableDomain, publicSuffix, parseDomain } from './psl.js';

export const SEVERITIES = ['high', 'medium', 'low', 'info'];
export const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 };
export const CATEGORIES = [
  'security', 'performance', 'accessibility', 'seo', 'privacy', 'quality', 'infrastructure', 'intel',
  'international', 'sustainability',
];

/* ------------------------------------------------------------------ hosts */

export function isIP(host = '') {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

export function isPrivateIP(ip = '') {
  if (ip.includes(':')) {
    const l = ip.toLowerCase();
    return l === '::1' || l === '::' || /^f[cd]/.test(l) || l.startsWith('fe80') || l.startsWith('::ffff:127.');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * The registrable domain ("eTLD+1") of a host, backed by the bundled Public Suffix List.
 * includePrivate: treat Private PSL suffixes (github.io, vercel.app…) as public — right for
 * first/third-party decisions, wrong for WHOIS/DNS apex (which needs the ICANN-level domain).
 */
export { registrableDomain, publicSuffix, parseDomain };

export const siteOf = (host) => registrableDomain(host, { includePrivate: true });
export const isThirdParty = (host, site) => siteOf(host) !== site;

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}
export function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

/* ---------------------------------------------------------------- headers */

export function header(headers, name) {
  const n = name.toLowerCase();
  const h = headers?.find((x) => x.name.toLowerCase() === n);
  return h ? h.value : undefined;
}
export function headerAll(headers, name) {
  const n = name.toLowerCase();
  return (headers || []).filter((x) => x.name.toLowerCase() === n).map((x) => x.value);
}
export const reqHeader = (entry, name) => header(entry?.request?.headers, name);
export const resHeader = (entry, name) => header(entry?.response?.headers, name);

/* ---------------------------------------------------------------- entries */

const isRedirect = (e) => e?.response?.status >= 300 && e?.response?.status < 400;

export function resourceType(entry) {
  const t = entry._resourceType;
  if (t) {
    if (t === 'fetch' || t === 'xhr') return 'xhr';
    if (['document', 'script', 'stylesheet', 'image', 'font', 'media'].includes(t)) return t;
    return 'other';
  }
  const m = entry.response?.content?.mimeType || '';
  if (/html/.test(m)) return 'document';
  if (/javascript|ecmascript/.test(m)) return 'script';
  if (/css/.test(m)) return 'stylesheet';
  if (/^image\//.test(m)) return 'image';
  if (/font|woff/.test(m)) return 'font';
  if (/^(audio|video)\//.test(m)) return 'media';
  if (/json|xml/.test(m)) return 'xhr';
  return 'other';
}

/** The response that delivered the page being read (end of the redirect chain). */
export function mainEntry(har) {
  const entries = har?.log?.entries || [];
  const finalUrl = har?.log?._harplus?.target?.finalUrl;
  const docs = entries.filter((e) => resourceType(e) === 'document');
  if (finalUrl) {
    const m = docs.filter((e) => e.request.url === finalUrl && !isRedirect(e));
    if (m.length) return m[m.length - 1];
  }
  return docs.find((e) => !isRedirect(e) && e.response.status > 0) || docs[0] || entries[0];
}

/** Entries that redirected to the main document, oldest first, ending with the main entry. */
export function redirectChain(har, final = mainEntry(har)) {
  if (!final) return [];
  const entries = har.log.entries;
  const chain = [final];
  let url = final.request.url;
  for (let i = 0; i < 10; i++) {
    const prev = entries.find((e) => isRedirect(e) && !chain.includes(e) &&
      resolveUrl(e.response.redirectURL || header(e.response.headers, 'location'), e.request.url) === url);
    if (!prev) break;
    chain.unshift(prev);
    url = prev.request.url;
  }
  return chain;
}

export function resolveUrl(href, base) {
  try { return new URL(href, base).href; } catch { return ''; }
}

export function transferSize(entry) {
  const r = entry.response || {};
  if (typeof r._transferSize === 'number' && r._transferSize >= 0) return r._transferSize;
  const body = r.bodySize > 0 ? r.bodySize : 0;
  const head = r.headersSize > 0 ? r.headersSize : 0;
  return body + head;
}
export const decodedSize = (entry) => Math.max(0, entry.response?.content?.size || 0);

/** Unique server IPs with the hosts they served. */
export function serverIPs(har) {
  const main = mainEntry(har);
  const map = new Map();
  for (const e of har.log.entries) {
    const ip = (e.serverIPAddress || '').replace(/^\[|\]$/g, '');
    if (!ip) continue;
    const rec = map.get(ip) || { ip, hosts: new Set(), requests: 0, bytes: 0, main: false };
    rec.hosts.add(hostOf(e.request.url));
    rec.requests++;
    rec.bytes += transferSize(e);
    if (e === main) rec.main = true;
    map.set(ip, rec);
  }
  return [...map.values()]
    .map((r) => ({ ...r, hosts: [...r.hosts] }))
    .sort((a, b) => (b.main - a.main) || (b.requests - a.requests));
}

export function cookieNames(har) {
  const names = new Set();
  for (const e of har.log.entries) {
    for (const c of e.request?.cookies || []) names.add(c.name);
    for (const c of e.response?.cookies || []) names.add(c.name);
  }
  return names;
}

/* ------------------------------------------------------------- formatting */

export function formatBytes(n) {
  if (n == null || isNaN(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
export function formatMs(ms) {
  if (ms == null || isNaN(ms) || ms < 0) return '—';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}
export function daysBetween(a, b = Date.now()) {
  return Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86_400_000);
}
export function truncate(s = '', n = 120) {
  s = String(s);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Response body as text (decodes base64 bodies); '' when not captured. */
export function bodyText(entry) {
  const c = entry?.response?.content;
  if (!c?.text) return '';
  if (c.encoding !== 'base64') return c.text;
  try { return new TextDecoder().decode(Uint8Array.from(atob(c.text), (ch) => ch.charCodeAt(0))); } catch { return ''; }
}
