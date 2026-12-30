// Images: how well each image is encoded and sized. In the page: every image's natural and shown size,
// loading hints and the LCP image. In the extension: the largest raster images are fetched (cache first)
// and re-encoded with the browser's own encoders, so the savings are measured rather than guessed.

import { hostOf, isPrivateHost } from '../core/har-util.js';

let env = globalThis;
/** Test seam: replace createImageBitmap / OffscreenCanvas (defaults to the real ones). */
export function setImageEnv(e) { env = e || globalThis; }

const RASTER = new Set(['jpeg', 'png', 'gif', 'webp', 'bmp']);
const MAX_ENCODE = 20;
const MIN_BYTES = 10 * 1024;
const BUDGET_MS = 8000;
const KB = 1024;

export function formatOf(mime = '', url = '') {
  const m = String(mime).toLowerCase().match(/image\/(x-)?([a-z0-9+.-]+)/);
  let f = m ? m[2] : (String(url).split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  if (f === 'jpg' || f === 'pjpeg') f = 'jpeg';
  if (f === 'svg+xml') f = 'svg';
  return f || 'other';
}

const file = (u) => { const name = String(u).split(/[?#]/)[0].split('/').pop() || String(u); try { return decodeURIComponent(name); } catch { return name; } };
const sum = (xs, k) => xs.reduce((n, x) => n + (x[k] || 0), 0);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

async function collect() {
  let po = null;
  let lcp = null;
  try {
    lcp = await new Promise((resolve) => {
      const mark = performance.getEntriesByName('harplus:scroll-start')[0];
      const cut = mark ? mark.startTime : Infinity;
      let last = null;
      try {
        po = new PerformanceObserver((list) => {
          const xs = list.getEntries().filter((e) => e.startTime < cut);
          if (xs.length) last = xs[xs.length - 1];
        });
        po.observe({ type: 'largest-contentful-paint', buffered: true });
      } catch { /* not supported */ }
      setTimeout(() => resolve(last ? (last.element?.currentSrc || last.element?.src || last.url || null) : null), 60);
    });
  } finally {
    try { po?.disconnect(); } catch { /* ignore */ }
  }
  const images = [...document.images].slice(0, 200).map((img) => {
    const r = img.getBoundingClientRect();
    const ar = getComputedStyle(img).aspectRatio;
    return {
      src: img.currentSrc || img.src,
      naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight,
      displayWidth: Math.round(r.width), displayHeight: Math.round(r.height), dpr: devicePixelRatio,
      loading: img.getAttribute('loading') || '', fetchpriority: img.getAttribute('fetchpriority') || '', decoding: img.getAttribute('decoding') || '',
      sized: (img.hasAttribute('width') && img.hasAttribute('height')) || (!!ar && ar !== 'auto'),
      aboveFold: r.top < innerHeight && r.bottom > 0,
      inPicture: img.parentElement?.tagName === 'PICTURE',
      alt: img.hasAttribute('alt'),
    };
  });
  return { images, lcp };
}

async function run(reading, ctx) {
  const c = ctx.collected;
  if (!c?.images) ctx.skip('no page data');
  const { transferSize, formatBytes } = ctx.util;
  const byUrl = new Map();
  for (const e of reading.log.entries) {
    const bytes = transferSize(e);
    const prev = byUrl.get(e.request.url);
    if (!prev || bytes > prev.bytes) byUrl.set(e.request.url, { bytes, mime: e.response.content?.mimeType || '' });
  }
  const seen = new Set();
  const images = [];
  for (const i of c.images) {
    if (!i.src || i.src.startsWith('data:') || seen.has(i.src)) continue;
    seen.add(i.src);
    const net = byUrl.get(i.src) || { bytes: 0, mime: '' };
    const need = (natural, shown) => (shown > 0 ? Math.min(natural, Math.round(shown * (i.dpr || 1))) : natural);
    images.push({ ...i, bytes: net.bytes, format: formatOf(net.mime, i.src), neededWidth: need(i.naturalWidth, i.displayWidth), neededHeight: need(i.naturalHeight, i.displayHeight), saving: 0, formatSaving: 0, oversized: false });
  }

  const pageUrl = ctx.target?.finalUrl || ctx.target?.url || '';
  const pageIsPrivate = isPrivateHost(hostOf(pageUrl) || ctx.target?.host || '');
  const fetchable = (src) => {
    let u;
    try { u = new URL(src); } catch { return false; }
    if (!/^https?:$/i.test(u.protocol)) return false;
    if (!pageIsPrivate && isPrivateHost(u.hostname)) return false;
    return true;
  };
  const candidates = images.filter((i) =>
    RASTER.has(i.format) && i.bytes > MIN_BYTES &&
    i.naturalWidth > 0 && i.naturalHeight > 0 &&
    i.neededWidth > 0 && i.neededHeight > 0 &&
    fetchable(i.src),
  ).sort((a, b) => b.bytes - a.bytes).slice(0, MAX_ENCODE);
  const deadline = Date.now() + (env.budgetMs ?? BUDGET_MS);
  const left = () => Math.max(500, deadline - Date.now());
  const within = (p, ms) => {
    let timer;
    const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('time budget exceeded')), ms); });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
  };
  let avifSupported = null;
  for (const i of candidates) {
    if (Date.now() > deadline) { i.encodeError = 'time budget exceeded'; continue; }
    let bmp;
    try {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(left())].filter(Boolean));
      const res = await ctx.fetch(i.src, { cache: 'force-cache', signal });
      if (!pageIsPrivate && res.url && isPrivateHost(hostOf(res.url))) {
        res.body?.cancel?.().catch(() => {});
        throw new Error('redirect to private network');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      bmp = await within(env.createImageBitmap(await res.blob()), left());
      const encode = (w, h, type, quality) => {
        const canvas = new env.OffscreenCanvas(w, h);
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        return canvas.convertToBlob({ type, quality });
      };
      await within((async () => {
        i.webpNeeded = (await encode(i.neededWidth, i.neededHeight, 'image/webp', 0.8)).size;
        i.webpNatural = i.neededWidth === i.naturalWidth && i.neededHeight === i.naturalHeight
          ? i.webpNeeded : (await encode(i.naturalWidth, i.naturalHeight, 'image/webp', 0.8)).size;
        i.avifNeeded = null;
        if (avifSupported !== false) {
          const a = await encode(i.neededWidth, i.neededHeight, 'image/avif', 0.6);
          avifSupported = a.type === 'image/avif';
          if (avifSupported) i.avifNeeded = a.size;
        }
      })(), left());
      if (i.format !== 'gif') { // the GIF finding covers GIFs
        i.saving = i.bytes - Math.min(i.bytes, i.webpNeeded, i.avifNeeded ?? Infinity);
        i.oversized = i.naturalWidth * i.naturalHeight > 2 * i.neededWidth * i.neededHeight && i.saving >= 50 * KB;
      }
      i.formatSaving = Math.max(0, i.bytes - i.webpNatural);
    } catch (e) {
      i.encodeError = String(e?.message || e);
      delete i.webpNeeded; delete i.webpNatural; delete i.avifNeeded;
      i.saving = 0; i.formatSaving = 0; i.oversized = false;
    } finally {
      bmp?.close?.();
    }
  }

  const findings = [];
  // places: the images a finding is about (url, plus what is wrong with each as a note), capped at 200.
  const add = (id, severity, title, detail, places, subject) => findings.push({ id, ...(subject ? { subject } : {}), severity, category: 'performance', title, detail, ...(places?.length ? { places: places.slice(0, 200) } : {}) });
  const oversized = images.filter((i) => i.oversized).sort((a, b) => b.saving - a.saving);
  if (oversized.length) {
    const total = sum(oversized, 'saving');
    add('oversized-images', total >= 300 * KB ? 'medium' : 'low', `${count(oversized.length, "image is larger than it's shown", "images are larger than they're shown")}`,
      `${formatBytes(total)} could be saved by serving the size each image is shown at. ${oversized.slice(0, 5).map((i) => `${file(i.src)} ${i.naturalWidth}×${i.naturalHeight} → ${i.neededWidth}×${i.neededHeight}`).join('; ')}`,
      oversized.map((i) => ({ url: i.src, note: `${i.naturalWidth}×${i.naturalHeight} → ${i.neededWidth}×${i.neededHeight}, saves ${formatBytes(i.saving)}` })));
  }
  const legacy = images.filter((i) => (i.format === 'jpeg' || i.format === 'png') && i.formatSaving >= 0.25 * i.bytes && i.formatSaving >= 20 * KB);
  if (legacy.length) {
    const total = sum(legacy, 'formatSaving');
    add('modern-formats', total >= 500 * KB ? 'medium' : 'low', `Modern formats would save ${formatBytes(total)}`,
      `${count(legacy.length, 'JPEG/PNG image', 'JPEG/PNG images')} would be smaller as WebP${avifSupported ? ' or AVIF' : ''}.`,
      [...legacy].sort((a, b) => b.formatSaving - a.formatSaving).map((i) => ({ url: i.src, note: `${i.format} ${formatBytes(i.bytes)}, saves ${formatBytes(i.formatSaving)} as WebP` })));
  }
  const lcp = images.find((i) => i.src === c.lcp);
  const lcpPlace = lcp ? [{ url: lcp.src }] : [];
  if (lcp?.loading === 'lazy') add('lcp-image-lazy', 'medium', 'The largest image (LCP) is lazy-loaded', 'Lazy loading delays the most important image — remove loading="lazy" from it.', lcpPlace);
  if (lcp?.aboveFold && lcp.fetchpriority !== 'high') add('lcp-image-no-priority', 'info', 'The LCP image has no fetchpriority=high', 'fetchpriority="high" lets the browser fetch it before other images.', lcpPlace);
  for (const g of images.filter((i) => i.format === 'gif' && i.bytes >= 200 * KB)) {
    add('animated-gif', 'low', `Animated GIF of ${formatBytes(g.bytes)} — use a video`, `${file(g.src)}: an MP4 or WebM is usually a fraction of the size.`, [{ url: g.src }], g.src.split(/[?#]/)[0]);
  }

  const bytes = sum(images, 'bytes');
  const saving = sum(images, 'saving');
  const measured = images.filter((i) => i.webpNeeded != null).length;
  const unsized = images.filter((i) => i.sized === false).length;
  const share = bytes ? saving / bytes : 0;
  const rating = share < 0.1 ? 'good' : share < 0.4 ? 'needs-improvement' : 'poor';
  const formats = {};
  for (const i of images) formats[i.format] = (formats[i.format] || 0) + 1;
  return {
    data: { images, lcp: c.lcp, avifSupported, totals: { bytes, saving, measured, unsized, share, rating } },
    findings,
    summary: [
      { label: 'Images', value: `${images.length} · ${formatBytes(bytes)}`, headline: true },
      measured === 0
        ? { label: 'Potential savings', value: 'not measured' }
        : { label: 'Potential savings', value: `${formatBytes(saving)} (${Math.round(share * 100)}%)`, rating },
      { label: 'Formats', value: Object.entries(formats).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') },
    ],
  };
}

const bestOf = (i) => Math.min(i.bytes, i.webpNeeded ?? Infinity, i.avifNeeded ?? Infinity);

function glance(r, h) {
  const d = r.data;
  const t = d.totals;
  const byFormat = {};
  for (const i of d.images) byFormat[i.format] = (byFormat[i.format] || 0) + i.bytes;
  const top = d.images.filter((i) => i.saving > 0).sort((a, b) => b.saving - a.saving).slice(0, 8);
  return h.html`<div class="tiles">
    ${h.stat({ label: 'Image weight', value: h.bytes(t.bytes), note: `${d.images.length} images` })}
    ${h.stat({ label: 'Potential savings', value: h.bytes(t.saving), rating: t.measured ? t.rating : undefined, note: `${t.measured} re-encoded` })}
    ${h.stat({ label: 'Oversized', value: d.images.filter((i) => i.oversized).length, note: 'more than 2× the pixels needed' })}
  </div>
  <div class="glance-grid">
    <section class="card"><h4>Bytes by format</h4>${h.stackBar({ segments: Object.entries(byFormat).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v, display: h.bytes(v) })) })}</section>
    ${top.length ? h.html`<section class="card"><h4>Biggest savings</h4>${h.hbars({ label: 'Savings per image', rows: top.map((i) => ({ label: file(i.src), value: i.saving, display: `${h.bytes(i.bytes)} → ${h.bytes(bestOf(i))}` })) })}</section>` : ''}
  </div>`;
}

/**
 * Answer first (images, re-encoded, oversized), then every image, biggest saving first, with its URL as parts.
 * The weight and savings tiles, bytes by format and the top-8 savings bars are the glance's.
 */
function render(r, h) {
  const d = r.data || {};
  const images = Array.isArray(d.images) ? d.images : [];
  const t = d.totals || {};
  const rows = [...images].sort((a, b) => (b.saving || 0) - (a.saving || 0) || (b.bytes || 0) - (a.bytes || 0)).map((i) => ({
    image: h.url(i.src), format: i.format, natural: `${i.naturalWidth}×${i.naturalHeight}`, needed: `${i.neededWidth}×${i.neededHeight}`,
    bytes: h.bytes(i.bytes), webp: i.webpNeeded != null ? h.bytes(i.webpNeeded) : '—', avif: i.avifNeeded != null ? h.bytes(i.avifNeeded) : '—',
    saving: i.encodeError ? `not measured (${i.encodeError})` : h.bytes(i.saving),
  }));
  return h.html`${h.stats([
    h.stat({ label: 'Images', value: images.length }),
    h.stat({ label: 'Re-encoded', value: t.measured ?? 0 }),
    h.stat({ label: 'Oversized', value: images.filter((i) => i.oversized).length }),
    h.stat({ label: 'Without width and height', value: t.unsized ?? 0 }),
  ])}
    ${h.table(rows, [
    { key: 'image', label: 'Image' }, { key: 'format', label: 'Format' }, { key: 'natural', label: 'Natural' }, { key: 'needed', label: 'Needed' },
    { key: 'bytes', label: 'Bytes' }, { key: 'webp', label: 'WebP' }, { key: 'avif', label: 'AVIF' }, { key: 'saving', label: 'Saving' },
  ])}`;
}

export default {
  id: 'images',
  name: 'Images',
  version: '0.1.0',
  phase: 'page',
  timeoutMs: 30_000,
  world: 'main',
  area: 'performance',
  group: 'quality',
  description: 'Every image\'s size, format and loading hints, with savings measured by re-encoding the largest ones as WebP and AVIF.',
  tags: ['performance', 'images'],
  collect,
  run,
  render,
  glance,
};
