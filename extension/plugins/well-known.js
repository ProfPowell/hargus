// Well-known files on the site itself: robots.txt (incl. AI-crawler policy), security.txt,
// sitemap, ads.txt, llms.txt, humans.txt, mobile app associations, web app manifest, favicon.

import { plural, hostOf, siteOf, isIP, isPrivateHost } from '../core/har-util.js';

const AI_BOTS = ['GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'anthropic-ai',
  'CCBot', 'Google-Extended', 'PerplexityBot', 'Perplexity-User', 'Bytespider', 'Applebot-Extended',
  'Meta-ExternalAgent', 'Amazonbot', 'cohere-ai', 'Diffbot', 'DuckAssistBot', 'MistralAI-User'];

const MAX_ROBOTS_RULES = 2000;
const MAX_ROBOTS_GROUPS = 500;
const MAX_ROBOTS_SITEMAPS = 100;
const MAX_ROBOTS_PATTERN_LEN = 2048;

async function readTextCapped(r, maxBytes) {
  if (!r.body?.getReader) {
    const raw = await r.text();
    return { text: raw.slice(0, maxBytes), truncated: raw.length > maxBytes };
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  let bytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (bytes + value.byteLength > maxBytes) {
        const keep = Math.max(0, maxBytes - bytes);
        if (keep > 0) text += dec.decode(value.subarray(0, keep), { stream: false });
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      bytes += value.byteLength;
      text += dec.decode(value, { stream: true });
    }
    if (!truncated) text += dec.decode();
  } finally {
    reader.releaseLock?.();
  }
  return { text, truncated };
}

async function get(ctx, url, maxBytes = 200_000, { blockPrivate = false } = {}) {
  try {
    const r = await ctx.fetch(url, { redirect: 'follow', headers: { accept: '*/*' } });
    if (blockPrivate && r.url && isPrivateHost(hostOf(r.url))) {
      r.body?.cancel?.().catch(() => {});
      return { url, error: 'redirect to private network', ok: false };
    }
    const type = r.headers?.get?.('content-type') || '';
    let text = '';
    let truncated = false;
    if (r.ok && !/^image\//.test(type)) {
      ({ text, truncated } = await readTextCapped(r, maxBytes));
    } else {
      r.body?.cancel?.().catch(() => {});
    }
    return { url, finalUrl: r.url, status: r.status, ok: r.ok, type, text, truncated, size: Number(r.headers?.get?.('content-length')) || text.length };
  } catch (e) {
    return { url, error: String(e.message || e), ok: false };
  }
}

/** Validate a manifest or sitemap URL before fetching: http(s) only, same-origin or same-site, and non-private for public pages. */
function resolveAllowedUrl(raw, origin, targetSite, pageIsPrivate) {
  if (!raw || typeof raw !== 'string') return null;
  let u;
  try { u = new URL(raw.trim(), origin); } catch { return null; }
  if (!/^https?:$/i.test(u.protocol)) return null;
  if (!pageIsPrivate && isPrivateHost(u.hostname)) return null;
  const sameOrigin = u.origin === origin;
  const sameSite = !isIP(u.hostname) && Boolean(targetSite) && siteOf(u.hostname) === targetSite;
  if (!sameOrigin && !sameSite) return null;
  return u.href;
}

// Treat HTML answers to text/xml/json requests as "soft 404s".
const isText = (res) => res.ok && !/html/i.test(res.type) && !/^\s*</.test(res.text);
const isXml = (res) => res.ok && (/xml/i.test(res.type) || /^\s*<\?xml|<(urlset|sitemapindex)/i.test(res.text));
const json = (res) => {
  if (!res.ok || /html/i.test(res.type)) return null;
  try { return JSON.parse(res.text); } catch { return null; }
};

export const CRAWLERS = [['Googlebot', 'googlebot'], ['Bingbot', 'bingbot'], ['GPTBot', 'gptbot'], ['ClaudeBot', 'claudebot'],
  ['Google-Extended', 'google-extended'], ['CCBot', 'ccbot'], ['PerplexityBot', 'perplexitybot'], ['Applebot-Extended', 'applebot-extended']];
const AI_TOKENS = new Set(CRAWLERS.slice(2).map((c) => c[1]));
const KNOWN_DIRECTIVES = new Set(['user-agent', 'allow', 'disallow', 'sitemap', 'crawl-delay', 'host', 'noindex']);

/** Google-compatible robots.txt parse: groups (agents + rules), sitemaps, and directives Google ignores. */
export function parseRobotsFile(text = '') {
  const groups = [];
  let cur = null;
  const unknown = new Set();
  const sitemaps = [];
  let crawlDelay = null;
  let noindex = 0;
  let totalRules = 0;
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (!KNOWN_DIRECTIVES.has(key)) { unknown.add(m[1]); continue; }
    if (key === 'user-agent') {
      if (!cur || cur.rules.length) {
        if (groups.length >= MAX_ROBOTS_GROUPS) { cur = null; continue; }
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase().replace(/\/.*$/, '').trim());
    } else if (key === 'allow' || key === 'disallow') {
      if (cur && totalRules < MAX_ROBOTS_RULES && value.length <= MAX_ROBOTS_PATTERN_LEN) {
        cur.rules.push({ type: key, path: value });
        totalRules++;
      }
    } else if (key === 'sitemap') {
      if (sitemaps.length < MAX_ROBOTS_SITEMAPS) sitemaps.push(value);
    } else if (key === 'crawl-delay') crawlDelay = value;
    else if (key === 'noindex') noindex++;
  }
  const seen = new Map();
  for (const g of groups) for (const a of new Set(g.agents)) seen.set(a, (seen.get(a) || 0) + 1);
  return { groups, sitemaps, unknown: [...unknown], crawlDelay, noindex, duplicates: [...seen].filter(([, n]) => n > 1).map(([a]) => a) };
}

/** The rules that apply to a crawler token: the longest matching agent token (groups merged), else '*', else null. */
export function groupFor(groups = [], token = '') {
  const t = String(token).toLowerCase();
  const pick = groups.some((g) => g.agents.includes(t)) ? t : groups.some((g) => g.agents.includes('*')) ? '*' : null;
  if (pick == null) return null;
  return { agents: [pick], rules: groups.filter((g) => g.agents.includes(pick)).flatMap((g) => g.rules) };
}

function summarizeRobots(file) {
  const { groups, sitemaps } = file;
  const statusFor = (ua) => {
    const g = groupFor(groups, ua);
    if (!g) return 'allowed';
    const blockAll = g.rules.some((r) => r.type === 'disallow' && r.path === '/');
    const allowRoot = g.rules.some((r) => r.type === 'allow' && r.path === '/');
    if (blockAll && !allowRoot) return 'blocked';
    return g.rules.some((r) => r.type === 'disallow' && r.path) ? 'partial' : 'allowed';
  };
  return {
    groups: groups.length,
    rules: groups.reduce((n, g) => n + g.rules.length, 0),
    sitemaps,
    everyone: statusFor('*'),
    aiBots: Object.fromEntries(AI_BOTS.map((b) => [b, { status: statusFor(b), explicit: groups.some((g) => g.agents.includes(b.toLowerCase())) }])),
  };
}

export function parseRobots(text = '') {
  return summarizeRobots(parseRobotsFile(text));
}

/** Normalise percent-encoding so rules and paths compare equal: upper-case escapes, UTF-8 encode non-ASCII, decode unreserved. */
function normPath(s) {
  return String(s).replace(/%[0-9a-f]{2}|[^\x00-\x7f]/gi, (m) => {
    if (m[0] !== '%') { try { return encodeURIComponent(m); } catch { return m; } }
    const c = String.fromCharCode(parseInt(m.slice(1), 16));
    return /[A-Za-z0-9\-._~]/.test(c) ? c : m.toUpperCase();
  });
}

/**
 * Linear-time / O(N*M) worst-case robots.txt glob matcher (no RegExp compilation, zero catastrophic backtracking).
 * Collapses consecutive '*', anchors start, anchors end only when pattern ends with '$'.
 */
export function matchRobotsPattern(pattern, path) {
  if (!pattern || pattern.length > MAX_ROBOTS_PATTERN_LEN * 3) return false;
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/\*+/g, '*');
  const parts = body.split('*');
  if (parts.length === 1) return anchored ? path === parts[0] : path.startsWith(parts[0]);
  if (!path.startsWith(parts[0])) return false;
  let pos = parts[0].length;
  let end = path.length;
  let midEnd = parts.length;
  if (anchored) {
    const last = parts[parts.length - 1];
    if (end - pos < last.length || !path.endsWith(last)) return false;
    end -= last.length;
    midEnd = parts.length - 1;
  }
  for (let i = 1; i < midEnd; i++) {
    const seg = parts[i];
    if (!seg) continue;
    const idx = path.indexOf(seg, pos);
    if (idx === -1 || idx + seg.length > end) return false;
    pos = idx + seg.length;
  }
  return true;
}

/** Google's rule: longest matching pattern wins; allow wins ties; empty disallow matches nothing. */
export function robotsAllowed(group, path) {
  if (!group) return { allowed: true, rule: null };
  path = normPath(path);
  let best = null;
  const rules = (group.rules || []).slice(0, MAX_ROBOTS_RULES);
  for (const r of rules) {
    if (!r.path || r.path.length > MAX_ROBOTS_PATTERN_LEN) continue;
    if (!matchRobotsPattern(normPath(r.path), path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.type === 'allow')) best = r;
  }
  return { allowed: !best || best.type === 'allow', rule: best ? `${best.type === 'allow' ? 'Allow' : 'Disallow'}: ${best.path}` : null };
}

const XR_DIRECTIVE = /^(noindex|nofollow|none|all|noarchive|nocache|nosnippet|max-snippet|max-image-preview|max-video-preview|unavailable_after|noimageindex|notranslate|indexifembedded)$/i;
/** X-Robots-Tag header values → directives for everyone, and per named user agent. */
export function xRobots(values = []) {
  const out = { all: [], byAgent: {} };
  const split = (s) => String(s).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const v of values) {
    const m = String(v).match(/^\s*([a-z][\w-]*)\s*:\s*(.+)$/i);
    if (m && !XR_DIRECTIVE.test(m[1])) (out.byAgent[m[1].toLowerCase()] ||= []).push(...split(m[2]));
    else out.all.push(...split(v));
  }
  return out;
}

function parseSecurityTxt(text) {
  const fields = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([\w-]+):\s*(.+)$/);
    if (m) (fields[m[1].toLowerCase()] ||= []).push(m[2].trim());
  }
  return {
    contact: fields.contact || [], expires: fields.expires?.[0], policy: fields.policy?.[0],
    encryption: fields.encryption?.[0], hiring: fields.hiring?.[0], languages: fields['preferred-languages']?.[0],
    signed: /BEGIN PGP SIGNED MESSAGE/.test(text),
  };
}

function parseAdsTxt(text) {
  const systems = new Map();
  let direct = 0; let reseller = 0;
  const vars = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const v = line.match(/^(\w+)=(.+)$/);
    if (v) { vars[v[1].toLowerCase()] = v[2].trim(); continue; }
    const [system, , rel] = line.split(',').map((s) => s.trim());
    if (!system) continue;
    systems.set(system.toLowerCase(), (systems.get(system.toLowerCase()) || 0) + 1);
    if (/direct/i.test(rel)) direct++; else if (/reseller/i.test(rel)) reseller++;
  }
  return { systems: [...systems].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })), direct, reseller, vars };
}

async function run(reading, ctx) {
  const origin = ctx.target.origin;
  if (!/^https?:/.test(origin || '')) ctx.skip('target has no http(s) origin');
  const originHost = hostOf(origin);
  const targetSite = ctx.target.site || siteOf(originHost);
  const pageIsPrivate = isPrivateHost(originHost);
  const getOpts = { blockPrivate: !pageIsPrivate };
  const at = (p) => `${origin}${p}`;
  const manifestUrl = resolveAllowedUrl(ctx.results?.meta?.data?.manifest, origin, targetSite, pageIsPrivate);
  const [robotsR, secR, secAltR, sitemapR, adsR, llmsR, humansR, aasaR, assetR, faviconR, manifestR, aiR] = await Promise.all([
    get(ctx, at('/robots.txt'), 200_000, getOpts), get(ctx, at('/.well-known/security.txt'), 200_000, getOpts), get(ctx, at('/security.txt'), 200_000, getOpts),
    get(ctx, at('/sitemap.xml'), 500_000, getOpts), get(ctx, at('/ads.txt'), 200_000, getOpts), get(ctx, at('/llms.txt'), 200_000, getOpts),
    get(ctx, at('/humans.txt'), 200_000, getOpts), get(ctx, at('/.well-known/apple-app-site-association'), 200_000, getOpts),
    get(ctx, at('/.well-known/assetlinks.json'), 200_000, getOpts), get(ctx, at('/favicon.ico'), 200_000, getOpts),
    manifestUrl ? get(ctx, manifestUrl, 200_000, getOpts) : Promise.resolve(null),
    get(ctx, at('/ai.txt'), 200_000, getOpts),
  ]);
  if ([robotsR, secR, sitemapR, faviconR].every((r) => r.error)) throw new Error(`site unreachable — ${robotsR.error}`);

  const file = isText(robotsR) ? parseRobotsFile(robotsR.text) : null;
  const robots = file ? summarizeRobots(file) : null;
  const aiTxt = isText(aiR) ? { bytes: aiR.text.length } : null;
  let path = '/';
  try { const u = new URL(ctx.target.finalUrl || ctx.target.url || origin); path = u.pathname + u.search; } catch { /* keep / */ }
  const doc = ctx.util?.mainEntry?.(reading);
  const headerVals = (doc?.response?.headers || []).filter((x) => /^x-robots-tag$/i.test(x.name)).map((x) => x.value);
  const xr = xRobots(headerVals);
  const metaD = ctx.results?.meta?.data || {};
  const noindexIn = (list = []) => list.some((d) => d === 'noindex' || d === 'none');
  const metaNoindex = (v) => noindexIn(String(v || '').toLowerCase().split(/[\s,]+/));
  const indexing = CRAWLERS.map(([name, token]) => {
    const v = file ? robotsAllowed(groupFor(file.groups, token), path) : { allowed: true, rule: null };
    let indexSource = null;
    if (metaNoindex(metaD.robots)) indexSource = 'meta robots';
    else if (token === 'googlebot' && metaNoindex(metaD.googlebot)) indexSource = 'meta googlebot';
    else if (noindexIn(xr.all) || noindexIn(xr.byAgent[token])) indexSource = 'X-Robots-Tag';
    return { name, token, crawl: v.allowed, rule: v.rule, index: !indexSource, indexSource };
  });
  // The generic (*) verdict for this page decides the site-wide finding, whatever named crawlers are allowed.
  const generic = file ? robotsAllowed(groupFor(file.groups, '*'), path) : { allowed: true, rule: null };
  const secSrc = isText(secR) ? secR : isText(secAltR) ? secAltR : null;
  const security = secSrc ? { ...parseSecurityTxt(secSrc.text), url: secSrc.finalUrl } : null;

  let sitemapRes = isXml(sitemapR) ? sitemapR : null;
  if (!sitemapRes && robots?.sitemaps[0] && !/\.gz$/i.test(robots.sitemaps[0])) {
    const sitemapUrl = resolveAllowedUrl(robots.sitemaps[0], origin, targetSite, pageIsPrivate);
    if (sitemapUrl) {
      const alt = await get(ctx, sitemapUrl, 500_000, getOpts);
      if (isXml(alt)) sitemapRes = alt;
    }
  }
  const sitemap = sitemapRes ? {
    url: sitemapRes.finalUrl,
    urls: (sitemapRes.text.match(/<url>/gi) || []).length,
    sitemaps: (sitemapRes.text.match(/<sitemap>/gi) || []).length,
    truncated: Boolean(sitemapRes.truncated || sitemapRes.text.length >= 500_000),
  } : null;

  const ads = isText(adsR) ? parseAdsTxt(adsR.text) : null;
  const llms = isText(llmsR) ? {
    bytes: llmsR.text.length,
    title: (llmsR.text.match(/^#\s+(.+)$/m) || [])[1],
    links: (llmsR.text.match(/\]\(https?:[^)]+\)/g) || []).length,
  } : null;
  const humans = isText(humansR) ? humansR.text.slice(0, 600) : null;
  const aasa = json(aasaR);
  const iosApps = aasa ? [...new Set([
    ...(aasa.applinks?.details || []).flatMap((d) => [].concat(d.appIDs || d.appID || [])),
    ...(aasa.webcredentials?.apps || []),
  ])] : [];
  const assetlinks = json(assetR);
  const androidApps = Array.isArray(assetlinks) ? [...new Set(assetlinks.map((x) => x.target?.package_name).filter(Boolean))] : [];
  const favicon = faviconR.ok && /image|icon|octet/i.test(faviconR.type) ? { type: faviconR.type, url: faviconR.finalUrl } : null;
  const mj = manifestR && json(manifestR);
  const manifest = mj ? {
    url: manifestUrl, name: mj.name, shortName: mj.short_name, display: mj.display, startUrl: mj.start_url,
    themeColor: mj.theme_color, icons: (mj.icons || []).length, id: mj.id,
  } : null;

  const findings = [];
  const add = (id, severity, category, title, detail, subject) => findings.push({ id, severity, category, title, detail, ...(subject ? { subject } : {}) });
  if (!robots) add('missing-robots', 'low', 'seo', 'No robots.txt');
  else if (robots.everyone === 'blocked') {
    // A more specific Allow (e.g. Allow: /$ for the homepage) can still let crawlers reach this page.
    if (generic.allowed) add('robots-allows-only-this-page', 'low', 'seo', 'robots.txt blocks crawlers from most of the site (Disallow: /), but allows this page', generic.rule);
    else add('robots-blocks-all', 'medium', 'seo', 'robots.txt blocks all crawlers (Disallow: /)');
  }
  if (!security) add('missing-security-txt', 'low', 'security', 'No security.txt (RFC 9116) — no published vulnerability contact');
  else if (security.expires && new Date(security.expires) < new Date()) add('security-txt-expired', 'low', 'security', 'security.txt has expired', security.expires);
  if (!sitemap) add('missing-sitemap', 'low', 'seo', 'No XML sitemap found');
  // Only a page blocked for every crawler (*) folds the per-crawler Disallow: / rows into the site-wide finding.
  const siteBlocked = robots?.everyone === 'blocked' && !generic.allowed;
  for (const r of indexing.filter((x) => (x.token === 'googlebot' || x.token === 'bingbot') && !x.crawl && !(siteBlocked && x.rule === 'Disallow: /'))) add('robots-blocks-crawler', 'medium', 'seo', `This page is blocked for ${r.name} by robots.txt`, r.rule, r.token);
  const metaSaysNoindex = metaNoindex(metaD.robots) || metaNoindex(metaD.googlebot);
  if (!metaSaysNoindex && (noindexIn(xr.all) || noindexIn(xr.byAgent.googlebot))) add('x-robots-noindex', 'medium', 'seo', 'X-Robots-Tag header asks search engines not to index this page');
  if (file?.noindex) add('robots-noindex', 'low', 'seo', 'robots.txt uses noindex, which search engines ignore');
  if (file?.crawlDelay != null) add('robots-crawl-delay', 'info', 'seo', 'robots.txt sets crawl-delay (Google ignores it)');
  if (file?.unknown.length) add('robots-unknown-directives', 'info', 'seo', `robots.txt has ${file.unknown.length} unrecognised directives`, file.unknown.join(', '));
  if (file?.duplicates.length) add('robots-duplicate-groups', 'info', 'seo', `robots.txt lists ${file.duplicates.join(', ')} in more than one group`);
  const aiBlocked = indexing.filter((r) => AI_TOKENS.has(r.token) && !r.crawl);
  const aiRow = robots || file ? `${aiBlocked.length} of ${AI_TOKENS.size} blocked from this page` : '';
  if (aiBlocked.length) add('robots-blocks-ai', 'info', 'intel', `robots.txt blocks ${aiBlocked.length} AI crawlers from this page`, aiBlocked.map((r) => r.name).join(', '));
  if (aiTxt) add('has-ai-txt', 'info', 'intel', 'Publishes ai.txt');
  if (llms) add('has-llms-txt', 'info', 'intel', 'Publishes llms.txt for AI agents');
  if (iosApps.length || androidApps.length) add('mobile-apps', 'info', 'intel', 'Associated mobile apps', [...iosApps, ...androidApps].join(', '));
  if (ads?.systems.length) add('ads-txt', 'info', 'intel', `Sells ads programmatically through ${ads.systems.length} ad systems (ads.txt)`);

  const yes = (v, extra = '') => (v ? `yes${extra}` : 'no');
  return {
    data: { origin, robots, security, sitemap, ads, llms, humans, iosApps, androidApps, favicon, manifest, indexing, aiTxt },
    findings,
    summary: [
      { label: 'robots.txt', headline: true, value: robots ? `${plural(robots.rules, 'rule')} · ${plural(robots.sitemaps.length, 'sitemap')} · crawlers ${robots.everyone}` : 'missing' },
      { label: 'AI crawlers', value: aiRow },
      { label: 'security.txt', value: security ? `${security.contact[0] || 'present'}${security.expires ? ` · expires ${security.expires.slice(0, 10)}` : ''}` : 'missing' },
      { label: 'Sitemap', value: sitemap ? `${sitemap.urls || sitemap.sitemaps} ${sitemap.urls ? 'URLs' : 'child sitemaps'}` : 'missing' },
      { label: 'llms.txt', value: yes(llms, llms?.title ? ` — ${llms.title}` : '') },
      { label: 'ads.txt', value: ads ? `${ads.systems.length} ad systems (${ads.direct} direct, ${ads.reseller} reseller)` : 'none' },
      { label: 'Mobile apps', value: iosApps.length || androidApps.length ? `${iosApps.length} iOS · ${androidApps.length} Android` : '' },
      { label: 'Web app manifest', value: manifest ? `${manifest.name || manifest.shortName || 'unnamed'} · ${manifest.display || 'browser'}` : '' },
    ],
  };
}

/**
 * Answer first (crawl and index for this page, AI crawlers blocked site-wide, sitemap size), then one row per file
 * (found or missing, and what it holds), folded past 8. The glance's checks show only whether robots.txt, the sitemap
 * and security.txt exist; the rows add what is in them. Then indexing, AI crawler policy and ads.txt systems, each
 * folded; humans.txt is a raw dump, closed.
 */
function render(r, h) {
  const d = r.data || {};
  const indexing = d.indexing || [];
  const ai = d.robots ? Object.entries(d.robots.aiBots || {}).map(([bot, v]) => ({ bot, status: v.status, rule: v.explicit ? 'named' : 'via *' })) : [];
  const ios = d.iosApps || [];
  const android = d.androidApps || [];
  const systems = d.ads?.systems || [];
  const sec = d.security;
  const found = (v) => (v ? 'found' : 'missing');
  const files = [
    { file: 'robots.txt', state: found(d.robots), detail: d.robots ? `${d.robots.groups} groups · ${d.robots.rules} rules · everyone: ${d.robots.everyone}` : '' },
    // The sitemap's size is the Sitemap stat; the row gives where it is.
    { file: 'Sitemap', state: found(d.sitemap), detail: d.sitemap ? h.link(d.sitemap.url) : '' },
    // http(s) contacts and the policy are links (h.link leaves mailto: and anything else as text).
    { file: 'security.txt', state: found(sec), detail: sec ? h.html`${h.link(sec.url)}${sec.signed ? ' (signed)' : ''}${sec.contact?.length ? h.html` · ${sec.contact.map((c, i) => h.html`${i ? ', ' : ''}${h.link(c)}`)}` : ''}${sec.policy ? h.html` · policy ${h.link(sec.policy)}` : ''}` : '' },
    { file: 'llms.txt', state: found(d.llms), detail: d.llms ? `${d.llms.title || 'untitled'} · ${d.llms.links} links · ${h.bytes(d.llms.bytes)}` : '' },
    { file: 'ai.txt', state: found(d.aiTxt), detail: d.aiTxt ? h.bytes(d.aiTxt.bytes) : '' },
    { file: 'ads.txt', state: found(d.ads), detail: d.ads ? `${systems.length} ad systems (${d.ads.direct} direct, ${d.ads.reseller} reseller)` : '' },
    { file: 'Web app manifest', state: found(d.manifest), detail: d.manifest ? `${d.manifest.name || ''} · display ${d.manifest.display || '—'} · ${d.manifest.icons} icons` : '' },
    { file: 'Favicon', state: found(d.favicon), detail: d.favicon?.type || '' },
    { file: 'humans.txt', state: found(d.humans), detail: '' },
    { file: 'App associations', state: ios.length || android.length ? 'found' : 'none', detail: [...ios, ...android].join(', ') },
  ];
  const allowed = (k) => `${indexing.filter((x) => x[k]).length} of ${indexing.length}`;
  return h.html`${h.stats([
    indexing.length ? h.stat({ label: 'Crawl allowed', value: allowed('crawl'), note: 'crawlers, this page' }) : '',
    indexing.length ? h.stat({ label: 'Index allowed', value: allowed('index'), note: 'crawlers, this page' }) : '',
    ai.length ? h.stat({ label: 'AI crawlers blocked', value: `${ai.filter((x) => x.status === 'blocked').length} of ${ai.length}`, note: 'site-wide' }) : '',
    h.stat({ label: 'Sitemap', value: d.sitemap ? d.sitemap.urls || d.sitemap.sitemaps : 'missing', note: !d.sitemap ? '' : !d.sitemap.urls ? 'child sitemaps' : d.sitemap.sitemaps ? `URLs · ${plural(d.sitemap.sitemaps, 'child sitemap')}` : 'URLs' }),
  ])}
    ${h.sub('Files', h.table(files, [{ key: 'file', label: 'File' }, { key: 'state', label: 'Found' }, { key: 'detail', label: 'Detail' }]))}
    ${d.robots?.sitemaps?.length ? h.sub('Sitemaps listed in robots.txt', h.list(d.robots.sitemaps.map((u) => h.link(u)))) : ''}
    ${indexing.length ? h.sub('Indexing (this page)', h.table(indexing.map((x) => ({
    crawler: x.name, crawl: x.crawl ? 'allowed' : `blocked (${x.rule})`, index: x.index ? 'allowed' : `noindex (${x.indexSource})`,
  })), [{ key: 'crawler', label: 'Crawler' }, { key: 'crawl', label: 'Crawl' }, { key: 'index', label: 'Index' }])) : ''}
    ${ai.length ? h.sub('AI crawler policy (site-wide)', h.table(ai, [{ key: 'bot', label: 'Crawler' }, { key: 'status', label: 'Status' }, { key: 'rule', label: 'Rule' }])) : ''}
    ${systems.length ? h.sub('ads.txt systems', h.table(systems, [{ key: 'name', label: 'Ad system' }, { key: 'count', label: 'Entries' }])) : ''}
    ${d.humans ? h.more('humans.txt', h.html`<pre>${d.humans}</pre>`) : ''}
  `;
}

function glance(r, h) {
  const d = r.data || {};
  return h.html`<section class="card"><h4>Well-known files</h4>${h.checklist([
    { label: 'robots.txt', ok: !!d.robots },
    { label: 'Sitemap', ok: !!d.sitemap },
    { label: 'security.txt', ok: !!d.security },
  ])}</section>`;
}

export default {
  id: 'well-known',
  group: 'infrastructure',
  name: 'Well-known files',
  version: '0.1.0',
  phase: 'enrich',
  after: ['meta'],
  description: 'robots.txt and AI-crawler policy, security.txt, sitemap, ads.txt, llms.txt, app associations, manifest.',
  disclosure: 'Makes about a dozen requests to the site itself (no third parties), without your cookies.',
  tags: ['seo', 'intel', 'security'],
  run,
  render,
  glance,
};
