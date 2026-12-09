// Link check: requests every link on the page, on this site and elsewhere (HEAD, then GET if HEAD fails; no cookies;
// private-network links skipped unless the page is on one), and the page's Open Graph image.

import { siteOf, isIP, isPrivateIP } from '../core/har-util.js';
import { groupBroken, groupFinding } from '../core/broken.js';

export const SKIP = /log-?out|sign-?out|logoff|delete|remove|unsubscribe/i;
const CONTENT_LIMIT = 5000; // Content's per-list cap on link targets (MAX_LINK_TARGETS in content.js)
const DEFAULT_MAX = 2500; // links checked unless the user raises (or removes, with 0) the limit
const CONCURRENCY = 12;
const PER_HOST = 4;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RATE_LIMITED = 'rate limited (429)';
const BUDGET_MS = 150_000; // stop starting new requests well inside the plugin's 180 s timeoutMs
const MAX_OG_BYTES = 10 * 1024 * 1024;
const THUMB_WIDTH = 600;
const MAX_SHARE_BYTES = 5_242_880; // X's limit for share images
const cancel = (res) => res?.body?.cancel?.().catch(() => {});

const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

/** True for a URL hostname on the local machine or a private network: loopback, RFC 1918, 0.0.0.0/8, CGNAT, link-local, ULA, IPv4-mapped IPv6, localhost, .local, .internal. */
export function isPrivateHost(hostname = '') {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':')) {
    const ip = h.split('%')[0];
    return isPrivateIP(ip) || /^fe[89ab][0-9a-f]:/.test(ip) || ip.startsWith('::ffff:') || /^(0+:){5}ffff:/.test(ip) || /^(0+:){7}0*[01]$/.test(ip);
  }
  if (isIP(h)) return isPrivateIP(h);
  return false;
}

function blockedError(message) {
  return Object.assign(new Error(message), { noRetry: true });
}

async function request(ctx, url, method, { blockPrivate = false } = {}) {
  let currentUrl = url;
  let hops = 0;
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)].filter(Boolean));
  for (;;) {
    let res = await ctx.fetch(currentUrl, { method, credentials: 'omit', redirect: 'manual', signal, headers: { Accept: ACCEPT } });
    let wasOpaque = false;
    if (res.type === 'opaqueredirect') {
      // Chromium Fetch spec hides Location for redirect:'manual' even with <all_urls>: fall back to redirect:'follow'
      // and enforce the private-host post-check below (cancelling any private response body immediately).
      cancel(res);
      wasOpaque = true;
      res = await ctx.fetch(currentUrl, { method, credentials: 'omit', redirect: 'follow', signal, headers: { Accept: ACCEPT } });
    } else if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers?.get?.('location');
      if (location) {
        cancel(res);
        if (hops >= MAX_REDIRECTS) throw blockedError('too many redirects');
        let next;
        try { next = new URL(location, currentUrl); } catch { throw blockedError('invalid redirect URL'); }
        if (!/^https?:$/i.test(next.protocol)) throw blockedError('redirect to non-http(s) URL');
        if (blockPrivate && isPrivateHost(next.hostname)) throw blockedError('redirect to private network');
        currentUrl = next.href;
        hops++;
        continue;
      }
    }
    const finalUrl = res.url || currentUrl;
    const redirected = hops > 0 || wasOpaque || !!res.redirected;
    if (blockPrivate && redirected) {
      let parsed;
      try { parsed = new URL(finalUrl); } catch { parsed = null; }
      if (!parsed || !/^https?:$/i.test(parsed.protocol) || isPrivateHost(parsed.hostname)) {
        cancel(res);
        throw blockedError('redirect to private network');
      }
    }
    return { res, finalUrl, redirected };
  }
}

async function check(ctx, url, { blockPrivate = false } = {}) {
  const t0 = Date.now();
  let got;
  let method = 'HEAD';
  try {
    got = await request(ctx, url, 'HEAD', { blockPrivate });
    // Many servers answer HEAD differently from a browser's GET (GitHub 400, some CDNs 503): let GET decide.
    // A 429 is the host asking us to slow down: never answer it with another request.
    if (got.res.status >= 400 && got.res.status !== 429) {
      cancel(got.res);
      got = null;
    }
  } catch (e) {
    // a timed-out, aborted, or blocked HEAD is not retried; other network errors fall back to GET
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.noRetry) {
      return { url, status: 0, finalUrl: url, redirected: false, ms: Date.now() - t0, method, error: String(e?.message || e) };
    }
    got = null;
  }
  try {
    if (!got) {
      method = 'GET';
      got = await request(ctx, url, 'GET', { blockPrivate });
      cancel(got.res);
    }
    return { url, status: got.res.status, finalUrl: got.finalUrl, redirected: got.redirected, ms: Date.now() - t0, method };
  } catch (e) {
    return { url, status: 0, finalUrl: url, redirected: false, ms: Date.now() - t0, method, error: String(e?.message || e) };
  }
}

/** Bytes → data URL, base64-encoded in 32 KB chunks (no argument-count limits). */
export function toDataUrl(bytes, type) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
}

/** Reads a response body up to max bytes: a Blob, or { tooLarge: true, bytes } once it passes max. */
export async function readCapped(res, max) {
  if (!res.body?.getReader) return res.blob();
  const reader = res.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) { reader.cancel().catch(() => {}); return { tooLarge: true, bytes }; }
    chunks.push(value);
  }
  return new Blob(chunks, { type: res.headers?.get('content-type') || '' });
}

async function thumbnail(bmp) {
  const scale = Math.min(1, THUMB_WIDTH / bmp.width);
  const w = Math.max(1, Math.round(bmp.width * scale));
  const hh = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new globalThis.OffscreenCanvas(w, hh);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, hh);
  const t = await canvas.convertToBlob({ type: 'image/webp', quality: 0.7 });
  return toDataUrl(new Uint8Array(await t.arrayBuffer()), t.type || 'image/webp');
}

async function ogImage(ctx, url, { blockPrivate = false } = {}) {
  try {
    const { res } = await request(ctx, url, 'GET', { blockPrivate });
    if (!res.ok) { cancel(res); return { url, status: res.status }; }
    /** @type {any} */
    const out = { url, status: res.status };
    const declared = Number(res.headers?.get('content-length')) || 0;
    if (declared > MAX_OG_BYTES) { cancel(res); return { ...out, bytes: declared, tooLarge: true }; }
    const canDecode = typeof globalThis.createImageBitmap === 'function';
    if (declared && !canDecode) { cancel(res); return { ...out, bytes: declared }; }
    const body = await readCapped(res, MAX_OG_BYTES);
    if (body.tooLarge) return { ...out, bytes: Math.max(declared, body.bytes), tooLarge: true };
    out.bytes = Math.max(declared, body.size);
    if (!canDecode) return out;
    let bmp;
    try {
      bmp = await globalThis.createImageBitmap(body);
      out.width = bmp.width;
      out.height = bmp.height;
      if (typeof globalThis.OffscreenCanvas === 'function' && bmp.width > 0) {
        try { out.thumb = await thumbnail(bmp); } catch { /* encode failed: keep the size */ }
      }
    } catch { /* SVG or undecodable: no size, no thumbnail */ } finally {
      bmp?.close?.();
    }
    return out;
  } catch (e) {
    return { url, status: 0, error: String(e?.message || e) };
  }
}

async function run(reading, ctx) {
  const targets = ctx.results?.content?.data?.linkTargets;
  if (!targets) ctx.skip('needs the Content plugin’s page data — take a new reading in the extension');
  const withExternal = ctx.options.external !== false;
  const all = [...targets.internal, ...(withExternal ? targets.external : [])];
  // Content lists at most CONTENT_LIMIT targets of each kind; its totals (newer readings) count them all.
  const totals = targets.totals;
  const known = totals ? Math.max(all.length, (totals.internal || 0) + (withExternal ? totals.external || 0 : 0)) : all.length;
  // Only an exact 0 lifts the limit; unset, empty, NaN or negative values mean the default.
  const raw = ctx.options.max;
  const n = raw == null || raw === '' ? DEFAULT_MAX : Number(raw);
  const cap = n === 0 ? Infinity : n > 0 ? n : DEFAULT_MAX;
  const list = all.slice(0, cap);
  const notQueued = known - list.length;
  // max applies first; Content's own cap is the cause only when it truncated the lists (totals exceed the list length).
  const byMax = cap < all.length;
  const limit = byMax ? cap : CONTENT_LIMIT;
  /** @type {any[]} */
  const checked = [];
  const todo = [];
  // Private-network links are not contacted from a public page; a page that is itself on one gets them checked.
  let pageIsPrivate = false;
  try { pageIsPrivate = isPrivateHost(new URL(ctx.target?.finalUrl || ctx.target?.url).hostname); } catch { /* no page URL: public */ }
  for (const url of list) {
    let u;
    try { u = new URL(url); } catch { checked.push({ url, skipped: 'not a valid URL' }); continue; }
    if (!/^https?:$/i.test(u.protocol)) checked.push({ url, skipped: 'not http(s)' });
    else if (!pageIsPrivate && isPrivateHost(u.hostname)) checked.push({ url, skipped: 'private network' });
    else if (SKIP.test(u.pathname + u.search)) checked.push({ url, skipped: 'looks like a sign-out or destructive link' });
    else todo.push(url);
  }
  // budgetMs is an undocumented option used only by tests to shrink the run deadline
  const deadline = Date.now() + (Number(ctx.options.budgetMs) || BUDGET_MS);
  let done = 0;
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
  const busy = new Map();
  // The queue is bucketed by host (host computed once per URL). take() looks only at each host's next URL and
  // returns the earliest one, in page order, whose host is below PER_HOST — without rescanning every URL.
  const queue = new Map(); // host → [{ url, host, i }] in page order
  todo.forEach((url, i) => {
    const host = hostOf(url);
    if (!queue.has(host)) queue.set(host, []);
    queue.get(host).push({ url, host, i });
  });
  let pending = todo.length;
  const take = () => {
    let best = null;
    for (const [host, list] of queue) {
      if ((busy.get(host) || 0) < PER_HOST && (!best || list[0].i < best[0].i)) best = list;
    }
    if (!best) return null;
    const entry = best.shift();
    if (!best.length) queue.delete(entry.host);
    pending--;
    return entry;
  };
  // A host that answers 429 gets no more requests: its queued links are skipped and reported.
  const backOff = (host) => {
    for (const { url } of queue.get(host) || []) checked.push({ url, skipped: RATE_LIMITED });
    pending -= queue.get(host)?.length || 0;
    queue.delete(host);
  };
  // A worker finding only saturated hosts waits here. Every finished request (and every exiting worker)
  // releases all waiters, which then re-check the loop condition (queue, abort, deadline).
  let wake = () => {};
  const wakeAll = () => { const w = wake; wake = () => {}; w(); };
  const worker = async () => {
    try {
      while (pending) {
        if (ctx.signal?.aborted || Date.now() > deadline) break;
        const next = take();
        if (!next) { await new Promise((r) => { const prev = wake; wake = () => { prev(); r(); }; }); continue; }
        const { url, host } = next;
        busy.set(host, (busy.get(host) || 0) + 1);
        try {
          const result = await check(ctx, url, { blockPrivate: !pageIsPrivate });
          checked.push(result);
          if (result.status === 429) backOff(host);
        } finally { busy.set(host, busy.get(host) - 1); wakeAll(); }
        done++;
        if (!ctx.signal?.aborted) ctx.progress?.(`Checking links ${done}/${todo.length}`);
      }
    } finally { wakeAll(); }
  };
  await Promise.all(Array(Math.min(CONCURRENCY, todo.length)).fill(0).map(worker));
  for (const { url } of [...queue.values()].flat().sort((a, b) => a.i - b.i)) checked.push({ url, skipped: 'time budget' });

  const findings = [];
  // places: the links a finding is about, capped at 200 (the detail still names the first 10).
  const add = (id, severity, title, detail, category = 'content', places, subject) => findings.push({ id, ...(subject ? { subject } : {}), severity, category, title, ...(detail ? { detail } : {}), ...(places?.length ? { places: places.slice(0, 200) } : {}) });
  const at = (x) => ({ url: x.url });
  // A link target's origin and path: the query can carry a cache-buster or a token.
  const targetOf = (u) => { try { const t = new URL(u); return t.origin + t.pathname; } catch { return String(u).split(/[?#]/)[0]; } };
  const moved = (x) => ({ url: x.url, note: `redirects to ${x.finalUrl}` });
  const answered = (x) => ({ url: x.url, status: x.status });
  const ran = checked.filter((x) => !x.skipped);
  const refused = ran.filter((x) => [401, 403, 429].includes(x.status));
  const failed = ran.filter((x) => x.status === 0);
  const insecure = ran.filter((x) => x.status && x.status < 400 && x.redirected && x.url.startsWith('https:') && x.finalUrl.startsWith('http:'));
  const redirects = ran.filter((x) => x.status && x.status < 400 && x.redirected && !insecure.includes(x));
  // Broken links and recorded broken assets, one finding per group. The on-page group is a11y-basics' finding too:
  // it is only raised here when that plugin didn't run ok. Content's and Network's own findings step aside.
  const content = ctx.results.content.data;
  const pageUrl = ctx.target?.finalUrl || ctx.target?.url;
  const groups = groupBroken({
    checked, sources: targets.sources || {}, missing: content.links?.missing || [], har: reading,
    pageUrl, siteOf: ctx.util?.siteOf || siteOf,
  });
  // A place's entry is the first recorded request for its URL (hashes ignored), so the report can open it in Network.
  const noHash = (u) => String(u).split('#')[0];
  const entryIndex = new Map();
  (reading?.log?.entries || []).forEach((e, i) => {
    const u = e?.request?.url;
    if (u && !entryIndex.has(noHash(u))) entryIndex.set(noHash(u), i);
  });
  const entryOf = (url) => entryIndex.get(noHash(url));
  for (const g of ['page', 'internal', 'external']) {
    if (g === 'page' && ctx.results['a11y-basics']?.status === 'ok') continue;
    const f = groupFinding(g, groups[g], { pageUrl, missingCount: content.links?.missingCount, entryOf });
    if (f) findings.push(f);
  }
  // A same-site downgrade is the site's own doing; one to another site (often a WAF or bot-check page) is grouped and low.
  const siteOfUrl = (u) => { try { return (ctx.util?.siteOf || siteOf)(new URL(u).hostname); } catch { return ''; } };
  const crossSite = insecure.filter((x) => siteOfUrl(x.finalUrl) !== siteOfUrl(x.url));
  const sameSite = insecure.filter((x) => !crossSite.includes(x));
  for (const x of sameSite.slice(0, 10)) add('insecure-redirect', 'medium', 'Link redirects to insecure HTTP', `${x.url} → ${x.finalUrl}`, undefined, [moved(x)], targetOf(x.url));
  if (sameSite.length > 10) add('insecure-redirect-more', 'medium', `…and ${sameSite.length - 10} more links redirect to insecure HTTP`, undefined, undefined, sameSite.slice(10).map(moved));
  if (crossSite.length) add('cross-site-http-redirect', 'low', `${crossSite.length} links were redirected to another site over HTTP (possibly a bot check)`, crossSite.slice(0, 10).map((x) => `${x.url} → ${x.finalUrl}`).join('; '), undefined, crossSite.map(moved));
  if (redirects.length) add('link-redirects', 'low', `${redirects.length} links redirect — update them to their final URL`, redirects.slice(0, 10).map((x) => `${x.url} → ${x.finalUrl}`).join('; '), undefined, redirects.map(moved));
  if (refused.length) add('links-refused-check', 'info', `${refused.length} links refused the check (401, 403 or 429)`, refused.slice(0, 10).map((x) => x.url).join(', '), undefined, refused.map(answered));
  const budgetSkipped = checked.filter((x) => x.skipped === 'time budget');
  if (budgetSkipped.length) add('links-skipped-budget', 'info', `${budgetSkipped.length} links not checked (time budget)`,
    `They were not tested — check again to test them. ${budgetSkipped.slice(0, 10).map((x) => x.url).join(', ')}`, undefined, budgetSkipped.map(at));
  const rateLimited = checked.filter((x) => x.skipped === RATE_LIMITED);
  if (rateLimited.length) {
    const hosts = [...new Set(rateLimited.map((x) => hostOf(x.url)))].join(', ');
    add('links-rate-limited', 'info', `${rateLimited.length} links not checked (rate limited by ${hosts})`, rateLimited.slice(0, 10).map((x) => x.url).join(', '), undefined, rateLimited.map(at));
  }
  if (notQueued > 0) {
    const examples = all.slice(list.length, list.length + 10).join(', ');
    const detail = byMax ? `Set "Most links to check" to 0 in the Link check options to check every link.${examples ? ` ${examples}` : ''}`
      : `The page reader keeps at most ${CONTENT_LIMIT.toLocaleString('en-US')} links per list.`;
    // Only the URLs Content listed can be named; past its cap they are counted, not kept.
    add('links-over-limit', 'info', `${notQueued} links not checked (over the ${limit.toLocaleString('en-US')} link limit)`, detail, undefined, all.slice(list.length, list.length + 200).map((url) => ({ url })));
  }
  const anchors = targets.anchors;
  if (anchors && anchors.total > anchors.read) add('page-links-unread', 'info', `${anchors.total - anchors.read} more links on the page were not read (the page reader stops at ${anchors.read.toLocaleString('en-US')})`);
  const total = checked.filter((x) => x.skipped !== 'not http(s)' && x.skipped !== 'not a valid URL').length + notQueued;
  if (failed.length) add('links-failed', 'info', `${failed.length} links timed out or failed to load`, failed.slice(0, 10).map((x) => x.url).join(', '), undefined, failed.map((x) => ({ url: x.url, status: 'ERR' })));

  const rawOg = ctx.results?.meta?.data?.og?.['og:image'];
  let ogParsed = null;
  try { ogParsed = rawOg ? new URL(rawOg, ctx.target?.finalUrl || ctx.target?.url || undefined) : null; } catch { ogParsed = null; } // og:image may be relative
  const ogUrl = ogParsed?.href || null;
  const httpOg = !!ogParsed && /^https?:$/.test(ogParsed.protocol);
  const privateOg = httpOg && !pageIsPrivate && isPrivateHost(ogParsed.hostname);
  /** @type {any} */
  const og = !ogUrl ? null
    : !httpOg ? { url: ogUrl, status: 0, error: 'not http(s)' }
    : privateOg ? { url: ogUrl, status: 0, skipped: 'private network' }
    : await ogImage(ctx, ogUrl, { blockPrivate: !pageIsPrivate });
  const ogPlace = og ? [{ url: ogUrl, ...(httpOg && !privateOg ? { status: og.status || 'ERR' } : {}) }] : [];
  if (og && httpOg && !privateOg && !(og.status >= 200 && og.status < 400)) add('og-image-broken', 'medium', 'Open Graph image does not load', ogUrl, undefined, ogPlace);
  else if (og?.width && (og.width < 1200 || og.height < 630)) add('og-image-small', 'low', `Open Graph image is ${og.width}×${og.height} (1200×630 recommended)`, ogUrl, undefined, ogPlace);
  if (og?.bytes > MAX_SHARE_BYTES) add('share-image-heavy', 'low', `Share image is ${(og.bytes / 1_048_576).toFixed(1)} MB (X limits images to 5 MB)`, ogUrl, 'seo', ogPlace);

  const order = (x) => (x.skipped ? 3 : x.status >= 400 || x.status === 0 ? 0 : x.redirected ? 1 : 2);
  checked.sort((a, b) => order(a) - order(b));
  const broken = groups.internal.length + groups.external.length;
  return {
    data: { checked, ogImage: og, broken: groups },
    findings,
    supersedes: ['content:missing-anchors', 'network:asset-errors'],
    summary: [{ label: 'Link check', value: `${ran.length} of ${total} checked · ${broken} broken ${broken === 1 ? 'link or asset' : 'links and assets'} · ${redirects.length + insecure.length} redirects`, headline: true }],
  };
}

// One place a broken URL is used: "/css/site.css line 212", "loaded by /js/x.js line 40",
// "this page line 88 · main › section.hero > img", "“Our team” · nav · line 41 · nav > a" (the selector muted),
// "“Team” · footer · added by a script".
function sourceLine(s, h) {
  if (s.file) {
    // Recorded assets don't carry a region or selector today; kept for when an initiator can name the element.
    const at = [s.region, s.selector].filter(Boolean).join(' › ');
    return [`${s.via === 'script' ? 'loaded by ' : ''}${s.file}${s.line ? ` line ${s.line}` : ''}`, at].filter(Boolean).join(' · ');
  }
  // <bdi> isolates page text and notes, so a right-to-left quote doesn't reorder against the quotes or the dots.
  const parts = [s.text && h.html`“<bdi>${s.text}</bdi>”`, s.region, s.line ? `line ${s.line}` : s.note && h.html`<bdi>${s.note}</bdi>`].filter(Boolean);
  const text = parts.map((p, i) => (i ? h.html` · ${p}` : h.html`${p}`));
  if (!s.selector) return parts.length ? h.html`${text}` : 'source unknown';
  return h.html`${text}${parts.length ? ' · ' : ''}<code class="selector">${s.selector}</code>`;
}

const placesText = (n) => `${n} place${n === 1 ? '' : 's'}`;

const FOLD = 8;

// The summary only toggles: it holds the URL as parts (no link), and the link that opens it sits in the expanded body.
// Past 8 items the rest fold under an "N more" disclosure, like h.table and h.list.
function brokenItems(items, h) {
  if (items.length > FOLD) {
    return h.html`${brokenItems(items.slice(0, FOLD), h)}<details class="disclosure fold"><summary>${items.length - FOLD} more</summary><div class="disclosure-body">${brokenItems(items.slice(FOLD), h)}</div></details>`;
  }
  return items.map((it) => h.html`<details class="broken-item"><summary>${it.status} · ${it.kind} · ${h.url(it.url)} · ${placesText(it.sources.length + it.moreSources)}</summary>
    <p class="broken-url">${h.link(it.url)}</p>
    <ul>${it.sources.map((s) => h.html`<li>${sourceLine(s, h)}</li>`)}${it.moreSources ? h.html`<li class="more">and ${it.moreSources} more ${it.moreSources === 1 ? 'place' : 'places'}</li>` : ''}</ul></details>`);
}

// The groups sit one level below the "Broken" heading (an h4), so they are h5s rather than nested h.sub sections.
function brokenGroup(label, items, h) {
  return items?.length ? h.html`<section class="broken-group"><h5>${label}</h5>${brokenItems(items, h)}</section>` : '';
}

// External assets only other sites' code asked for (an ad network's sync pixels): listed closed, not counted.
function brokenOthers(items, h) {
  if (!items?.length) return '';
  const n = items.length;
  return h.html`<details class="broken-others"><summary>Not counted: ${n} broken request${n === 1 ? '' : 's'} made by other sites’ code</summary>${brokenItems(items, h)}</details>`;
}

function render(r, h) {
  const b = r.data.broken;
  const broken = b ? h.sub('Broken', h.html`${brokenGroup('On this page', b.page, h)}${brokenGroup('Internal', b.internal, h)}${brokenGroup('External', b.external, h)}${brokenOthers(b.others, h)}`) : '';
  return h.html`${broken}${h.table(r.data.checked.map((x) => ({
    status: x.skipped ? `skipped: ${x.skipped}` : x.status || x.error || 'failed',
    method: x.method || '', url: h.link(x.url), final: x.redirected ? h.link(x.finalUrl) : '', ms: x.ms != null ? h.ms(x.ms) : '',
  })), [{ key: 'status', label: 'Status' }, { key: 'method', label: 'Method' }, { key: 'url', label: 'URL' }, { key: 'final', label: 'Final URL' }, { key: 'ms', label: 'Time' }])}
  ${r.data.ogImage ? h.sub('Open Graph image', h.kv([['URL', h.link(r.data.ogImage.url)], ['Status', r.data.ogImage.skipped ? `skipped: ${r.data.ogImage.skipped}` : r.data.ogImage.status || r.data.ogImage.error], ['Size', [r.data.ogImage.width ? `${r.data.ogImage.width}×${r.data.ogImage.height}` : 'not measured', r.data.ogImage.bytes != null ? `${(r.data.ogImage.bytes / 1048576).toFixed(2)} MB` : ''].filter(Boolean).join(' · ')]])) : ''}`;
}

export default {
  id: 'links',
  group: 'quality',
  area: 'content',
  name: 'Link check',
  version: '0.1.0',
  phase: 'enrich',
  after: ['content'],
  timeoutMs: 180_000,
  description: 'Checks the page’s links for broken pages and redirects, and the Open Graph image’s size.',
  disclosure: 'Requests every link on the page, on this site and elsewhere (HEAD, then GET if HEAD fails; no cookies), and the page\'s Open Graph image.',
  tags: ['content'],
  options: [
    { key: 'external', label: 'Also check external links', type: 'checkbox', default: true },
    { key: 'max', label: 'Most links to check (0 = no limit)', type: 'number', default: DEFAULT_MAX },
  ],
  run,
  render,
};
