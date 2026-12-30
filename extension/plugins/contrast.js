// Contrast: every visible text element's colour against its real (composited) background.
// WCAG 2 AA is scored; APCA-W3 Lc is advisory. collect() runs in the page (self-contained).

import { parseRgb, wcagRatio, apcaLc } from '../core/color.js';

const HEX = /^#[0-9a-f]{6}$/i;

function collect() {
  const t0 = performance.now();
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => {
    g.clearRect(0, 0, 1, 1);
    g.fillStyle = 'rgba(0, 0, 0, 0)';
    g.fillStyle = c;
    g.fillRect(0, 0, 1, 1);
    const [r, gg, b, a] = g.getImageData(0, 0, 1, 1).data;
    return { r, g: gg, b, a: a / 255 };
  };
  const over = (t, b) => ({ r: t.r * t.a + b.r * (1 - t.a), g: t.g * t.a + b.g * (1 - t.a), b: t.b * t.a + b.b * (1 - t.a), a: 1 });
  const hex = (c) => `#${[c.r, c.g, c.b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
  const esc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(s) : String(s));
  const path = (el) => {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && parts.length < 4; n = n.parentElement) {
      let p = n.localName;
      if (n.id) { parts.unshift(`${p}#${esc(n.id)}`); break; }
      if (n.classList.length) p += `.${[...n.classList].slice(0, 2).map(esc).join('.')}`;
      parts.unshift(p);
    }
    return parts.join(' > ');
  };
  const schemeMeta = document.querySelector('meta[name="color-scheme" i]')?.getAttribute('content') || '';
  const rootScheme = getComputedStyle(document.documentElement).colorScheme || '';
  const scheme = `${rootScheme} ${schemeMeta}`;
  const hasDark = /\bdark\b/i.test(scheme);
  const hasLight = /\blight\b/i.test(scheme);
  const prefersDark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  // No opaque background up to html: the canvas shows, dark when dark color-scheme is active.
  const canvasBase = hasDark && (prefersDark || !hasLight) ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
  const pseudoImage = (n) => ['::before', '::after'].some((p) => {
    const s = getComputedStyle(n, p);
    // Only an out-of-flow pseudo-element can sit over the text; in-flow bullets and icons sit beside it.
    return /^(absolute|fixed)$/.test(s.position) && s.backgroundImage && s.backgroundImage !== 'none' && s.content !== 'none' && s.content !== 'normal';
  });
  const background = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if ((cs.backgroundImage && cs.backgroundImage !== 'none') || pseudoImage(n)) return null;
      const c = rgba(cs.backgroundColor);
      if (c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let base = { ...canvasBase };
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return base;
  };
  const overMedia = (el) => {
    const r = el.getBoundingClientRect();
    const positioned = (x) => /absolute|fixed/.test(getComputedStyle(x).position);
    for (let p = el.parentElement, d = 0; p && d < 3; p = p.parentElement, d++) {
      for (const m of p.querySelectorAll(':scope > img, :scope > video, :scope > canvas, :scope > svg, :scope > picture')) {
        if (m === el || el.contains(m) || m.contains(el)) continue;
        if (!positioned(m) && !positioned(el)) continue;
        const q = m.getBoundingClientRect();
        if (q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top) return true;
      }
    }
    return false;
  };
  const elements = [];
  let truncated = false;
  const root = document.body || document.documentElement;
  for (const el of root.querySelectorAll('*')) {
    if (elements.length >= 4000 || performance.now() - t0 > 2000) { truncated = true; break; }
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
    if (![...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) continue;
    if (!el.getClientRects().length) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility !== 'visible') continue;
    if (el.closest('[aria-hidden="true"], [hidden]')) continue;
    if (el.closest(':disabled, [aria-disabled="true"]') || el.closest('label')?.control?.disabled) continue;
    const box = el.getBoundingClientRect();
    if ((box.width <= 1 && box.height <= 1) || cs.clip === 'rect(0px, 0px, 0px, 0px)' || /^inset\(50%/.test(cs.clipPath)) continue; // sr-only
    const fg = rgba(cs.color);
    let op = 1;
    for (let n = el; n; n = n.parentElement) {
      const o = parseFloat(getComputedStyle(n).opacity);
      op *= Number.isFinite(o) ? o : 1;
    }
    const alpha = fg.a * op;
    if (alpha <= 0) continue;
    const size = parseFloat(cs.fontSize) || 16;
    const weight = parseInt(cs.fontWeight, 10) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    const bg = background(el);
    if (!bg || overMedia(el)) { elements.push({ unknown: true, large, selector: path(el) }); continue; }
    elements.push({ fg: hex(over({ ...fg, a: alpha }, bg)), bg: hex(bg), large, selector: path(el) });
  }
  return { elements, truncated };
}

export function analyzeContrast(c) {
  const els = c?.elements || [];
  const map = new Map();
  for (const e of els) {
    if (e.unknown || !HEX.test(e.fg) || !HEX.test(e.bg)) continue;
    const fg = e.fg.toLowerCase();
    const bg = e.bg.toLowerCase();
    const k = `${fg}|${bg}|${e.large ? 1 : 0}`;
    let p = map.get(k);
    if (!p) {
      const f = parseRgb(fg);
      const b = parseRgb(bg);
      p = { fg, bg, large: !!e.large, ratio: wcagRatio(f, b), lc: apcaLc(f, b), count: 0, samples: [] };
      map.set(k, p);
    }
    p.count++;
    if (p.samples.length < 3) p.samples.push(e.selector);
  }
  // A ratio this close to 1 means the text sits over something we cannot see (an image, canvas or another layer).
  const all = [...map.values()];
  const same = all.filter((p) => p.ratio < 1.1);
  const unknown = els.filter((e) => e.unknown).length + same.reduce((n, p) => n + p.count, 0);
  const pairs = all.filter((p) => p.ratio >= 1.1).map((p) => ({ ...p, pass: p.ratio >= (p.large ? 3 : 4.5), apcaPass: Math.abs(p.lc) >= (p.large ? 60 : 75) }));
  const failing = pairs.filter((p) => !p.pass).sort((a, b) => a.ratio - b.ratio);
  const apcaOnly = pairs.filter((p) => p.pass && !p.apcaPass).sort((a, b) => Math.abs(a.lc) - Math.abs(b.lc));
  const checked = pairs.reduce((n, p) => n + p.count, 0);
  const failingEls = failing.reduce((n, p) => n + p.count, 0);
  // Near misses (≥ 4.0 normal, ≥ 2.5 large) and pairs on at most 2 elements are low; the rest medium.
  const severity = (p) => (p.ratio >= (p.large ? 2.5 : 4) || p.count <= 2 ? 'low' : 'medium');
  const ratioText = (p) => (Math.floor(p.ratio * 10) / 10).toFixed(1); // floor: a fail never reads 4.5
  const findings = [];
  if (failing.length) {
    findings.push({
      id: 'contrast-pair', severity: failing.some((p) => severity(p) === 'medium') ? 'medium' : 'low', category: 'accessibility',
      title: `${failingEls.toLocaleString('en-US')} text ${failingEls === 1 ? 'element fails' : 'elements fail'} contrast (${failing.length} colour ${failing.length === 1 ? 'pair' : 'pairs'})`,
      detail: failing.slice(0, 3).map((p) => `${p.fg} on ${p.bg} ${ratioText(p)}:1 (${p.count.toLocaleString('en-US')} ${p.count === 1 ? 'element' : 'elements'})`).join('; '),
      evidence: failing.slice(0, 10).flatMap((p) => p.samples).join('\n'),
      // The same sampled elements, each with its pair and ratio.
      places: failing.slice(0, 10).flatMap((p) => p.samples.map((selector) => ({ selector, note: `${p.fg} on ${p.bg} ${ratioText(p)}:1${p.large ? ' (large)' : ''}` }))),
      count: failingEls, of: checked, unit: 'text elements',
    });
  }
  if (unknown) findings.push({ id: 'contrast-unknown', severity: 'info', category: 'accessibility', title: `${unknown} text elements could not be checked (over images, gradients or layered backgrounds)` });
  if (apcaOnly.length) findings.push({ id: 'contrast-apca', severity: 'info', category: 'accessibility', title: `${apcaOnly.length} colour pairs below APCA thresholds (advisory)` });
  const share = checked ? failingEls / checked : 0;
  return {
    data: { pairs: [...failing, ...apcaOnly].slice(0, 20), totals: { checked, failing: failingEls, unknown, truncated: !!c?.truncated } },
    findings,
    summary: [checked
      ? { label: 'Contrast', value: `${failingEls} of ${checked} text elements fail (AA)`, rating: failingEls === 0 ? 'good' : share < 0.1 ? 'needs-improvement' : 'poor', headline: true }
      : { label: 'Contrast', value: unknown ? 'no text could be checked' : 'no text found', headline: true }],
  };
}

function run(reading, ctx) {
  if (!ctx.collected) ctx.skip('no page data');
  return analyzeContrast(ctx.collected);
}

const swatch = (h, p) => (HEX.test(p.fg) && HEX.test(p.bg)
  ? h.html`<span class="contrast-swatch" style="color:${p.fg};background:${p.bg}">Aa</span>` : '');

function glance(r, h) {
  const t = r.data.totals;
  const rows = r.data.pairs.slice(0, 8);
  return h.html`<section class="card"><h4>Text contrast · ${t.failing} of ${t.checked} fail</h4>
    ${rows.length ? h.html`<ul class="contrast-pairs">${rows.map((p) => h.html`<li>${swatch(h, p)}<span>${p.ratio.toFixed(2)}:1 · Lc ${Math.round(p.lc)}</span><span class="muted">${p.count} ×</span>${p.pass ? h.status('fair', 'below APCA') : h.status('poor', 'fails AA')}</li>`)}</ul>`
      : h.html`<p class="muted">Every checked text element passes AA.</p>`}
    ${t.unknown ? h.html`<p class="note">${t.unknown} could not be checked</p>` : ''}
    ${t.truncated ? h.html`<p class="note">page partly checked (element or time limit)</p>` : ''}</section>`;
}

/**
 * Answer first (checked, failing, unchecked), then every listed pair (up to 20) by its hex colours and ratio, with
 * what the glance leaves out: size and sampled elements. Swatch, APCA Lc, element count and result are the glance's.
 */
function render(r, h) {
  const t = r.data.totals || {};
  const pairs = r.data.pairs || [];
  return h.html`${h.stats([
    h.stat({ label: 'Text checked', value: t.checked ?? 0 }),
    h.stat({ label: 'Fail AA', value: t.failing ?? 0 }),
    h.stat({ label: 'Not checked', value: t.unknown ?? 0, note: t.truncated ? 'page partly checked' : '' }),
  ])}
    ${pairs.length ? h.table(pairs.map((p) => ({
    pair: `${p.fg} on ${p.bg}`, ratio: `${p.ratio.toFixed(2)}:1`, size: p.large ? 'large' : 'normal',
    samples: h.list(p.samples.map((s) => h.html`<code>${s}</code>`)),
  })), [{ key: 'pair', label: 'Text on background' }, { key: 'ratio', label: 'WCAG' }, { key: 'size', label: 'Size' }, { key: 'samples', label: 'Sample elements' }]) : h.html`<p class="muted">No failing colour pairs.</p>`}`;
}

export default {
  id: 'contrast',
  name: 'Contrast',
  version: '0.1.0',
  phase: 'page',
  group: 'quality',
  area: 'accessibility',
  description: 'WCAG 2 contrast for every visible text element against its real background, with APCA as advice.',
  tags: ['accessibility'],
  timeoutMs: 15_000,
  collect,
  run,
  glance,
  render,
};
