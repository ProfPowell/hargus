// Self-contained isolated-world helpers for settling, measuring, and verifying views.
// Each function is serialised with fnSource and run in the captured tab's isolated world,
// so it must remain self-contained with no external closures or module imports.

/** Wait until the page width stops changing after a resize or font change. Runs in the page (main world). */
export async function settleLayout(maxMs) {
  const start = performance.now();
  let last = -1;
  for (;;) {
    await new Promise((r) => setTimeout(r, 250));
    const w = document.documentElement.scrollWidth;
    const elapsed = performance.now() - start;
    if ((w === last && elapsed >= 600) || elapsed >= maxMs) return;
    last = w;
  }
}

/** Wait until the page has painted and stopped changing size. Runs in the page (main world). */
export async function settleRender(maxMs) {
  const start = performance.now();
  // rAF does not fire in hidden tabs; fall back to a 50 ms tick.
  const frame = () => new Promise((r) => { requestAnimationFrame(() => r()); setTimeout(r, 50); });
  await frame();
  await frame();
  await Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, 500))]);
  let last = '';
  let stable = 0;
  while (performance.now() - start < maxMs) {
    await frame();
    const now = `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`;
    stable = now === last ? stable + 1 : 0;
    last = now;
    if (stable >= 2) return;
  }
}

/** What a reader can see in this view. Runs in the page (main world). */
export function measureView() {
  const t0 = performance.now();
  let truncated = false;
  const shown = (el) => el.getClientRects().length > 0;
  const imgs = [...document.querySelectorAll('img')].filter(shown);
  const root = document.body || document.documentElement;
  let clipped = 0;
  let walked = 0;
  let forcedNone = 0;
  const fixed = [];
  const vpArea = innerWidth * innerHeight;
  for (const el of root.querySelectorAll('*')) {
    if (++walked > 3000 || performance.now() - t0 > 1500) { truncated = true; break; }
    const cs = getComputedStyle(el);
    // Count opt-out roots only: forced-color-adjust is inherited, so descendants of a root repeat it.
    if (cs.forcedColorAdjust === 'none' && (!el.parentElement || getComputedStyle(el.parentElement).forcedColorAdjust !== 'none')) forcedNone++;
    // Sticky elements stay in flow in print; only fixed ones repeat over the content.
    if (cs.position === 'fixed' && fixed.length < 20 && cs.visibility === 'visible' && Number(cs.opacity) !== 0) {
      const r = el.getBoundingClientRect();
      if (r.width * r.height >= 0.1 * vpArea) fixed.push({ tag: el.tagName.toLowerCase(), w: Math.round(r.width), h: Math.round(r.height) });
    }
    if (![...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) continue;
    const x = el.scrollWidth > el.clientWidth + 1 && (/hidden|clip/.test(cs.overflowX) || cs.textOverflow === 'ellipsis');
    const y = el.scrollHeight > el.clientHeight + 1 && /hidden|clip/.test(cs.overflowY);
    if (x || y) clipped++;
  }
  // Any computed colour (rgb(), oklch(), color(), lab() …) resolved to sRGB by painting it on a 1×1 canvas.
  let paint = null;
  const lum = (c) => {
    paint ||= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = 'rgba(0, 0, 0, 0)';
    paint.fillStyle = c;
    paint.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
    if (!a) return null;
    const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return Math.round((0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)) * 1000) / 1000;
  };
  let bg = null;
  try {
    for (let el = document.body || document.documentElement; el && bg == null; el = el.parentElement) bg = lum(getComputedStyle(el).backgroundColor);
    if (bg == null) {
      // No opaque background up to html: the canvas shows, dark only for a dark-scheme page on a dark-preferring browser.
      const meta = document.querySelector('meta[name="color-scheme" i]')?.getAttribute('content') || '';
      const darkScheme = /dark/.test(getComputedStyle(document.documentElement).colorScheme || '') || /dark/i.test(meta);
      bg = matchMedia('(prefers-color-scheme: dark)').matches && darkScheme ? 0 : 1;
    }
  } catch { bg = null; }
  // Site-wide chrome only: a header or footer inside a sectioning element belongs to that section.
  const chromeEl = [...document.querySelectorAll('nav, [role=navigation], header, footer, [role=banner], [role=contentinfo]')]
    .some((el) => shown(el) && (el.matches('nav, [role=navigation], [role=banner], [role=contentinfo]') || !el.parentElement?.closest('article, aside, main, nav, section')));
  let iconOnly = 0;
  let seenControls = 0;
  for (const el of document.querySelectorAll('a, button')) {
    if (++seenControls > 2000 || performance.now() - t0 > 1500) { truncated = true; break; }
    if (el.textContent.trim() || el.getAttribute('aria-label') || el.querySelector('img, svg')) continue;
    if (shown(el) && getComputedStyle(el).backgroundImage !== 'none') iconOnly++;
  }
  const RTL = /(?=\p{L})[\p{Script=Hebrew}\p{Script=Arabic}]/gu;
  const LETTER = /\p{L}/u;
  let letters = 0;
  let rtl = 0;
  let unmarked = 0;
  let nodesSeen = 0;
  const dirOf = new Map();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (++nodesSeen > 20000 || performance.now() - t0 > 1500) { truncated = true; break; }
    const p = n.parentElement;
    if (p && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.tagName)) continue;
    const text = n.textContent;
    let l = 0;
    for (const ch of text) if (LETTER.test(ch)) l++;
    if (!l) continue;
    letters += l;
    let r = 0;
    for (const _ of text.matchAll(RTL)) r++;
    if (!r) continue;
    rtl += r;
    if (p) {
      if (!dirOf.has(p)) dirOf.set(p, getComputedStyle(p).direction);
      if (dirOf.get(p) !== 'rtl') unmarked += r;
    }
  }
  const share = (x) => (letters ? Math.round((x / letters) * 1000) / 1000 : 0);
  const vpath = (el) => {
    const parts = [];
    const esc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(s) : s);
    for (let n = el; n && n.nodeType === 1 && parts.length < 3; n = n.parentElement) {
      let p = n.localName;
      if (n.id) { parts.unshift(`${p}#${esc(n.id)}`); break; }
      if (n.classList.length) p += `.${[...n.classList].slice(0, 2).map(esc).join('.')}`;
      parts.unshift(p);
    }
    return parts.join(' > ');
  };
  const overflowers = [];
  let overflowTruncated = false;
  if (document.documentElement.scrollWidth > innerWidth + 1) {
    const cands = [];
    let seen = 0;
    const w0 = performance.now();
    // Content clipped by an ancestor, or position: fixed, does not add to scrollWidth.
    // The viewport takes its direction from <body> (CSS Writing Modes), so <body dir="rtl"> is a right-to-left page.
    const rtlDoc = getComputedStyle(document.body ?? document.documentElement).direction === 'rtl';
    const clipped = (el, side) => {
      if (getComputedStyle(el).position === 'fixed') return true;
      for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        if (a === document.body) break;
        if (getComputedStyle(a).overflowX === 'visible') continue;
        const ar = a.getBoundingClientRect();
        if (side === 'right' ? ar.right <= innerWidth + 1 : ar.left >= -1) return true;
      }
      return false;
    };
    for (const el of root.querySelectorAll('*')) {
      if (++seen > 3000 || cands.length >= 300 || performance.now() - w0 > 800) { overflowTruncated = true; break; }
      const r = el.getBoundingClientRect();
      if (r.width <= 0) continue;
      const side = rtlDoc ? (r.left < -1 ? 'left' : null) : (r.right > innerWidth + 1 ? 'right' : null);
      if (side && !clipped(el, side)) cands.push({ el, r, side });
    }
    const inner = cands.filter((c) => !cands.some((o) => o !== c && c.el.contains(o.el)));
    inner.sort((a, b) => (b.side === 'left' ? -b.r.left : b.r.right - innerWidth) - (a.side === 'left' ? -a.r.left : a.r.right - innerWidth));
    for (const c of inner.slice(0, 5)) overflowers.push({
      selector: vpath(c.el), width: Math.round(c.r.width),
      over: Math.round(c.side === 'left' ? -c.r.left : c.r.right - innerWidth),
      side: c.side, offscreen: c.r.right <= 0 || c.r.left >= innerWidth,
    });
  }
  // Confirm the page really scrolls sideways: a stale scrollWidth from before a resize can over-report.
  let scrollsX = false;
  const sw = document.documentElement.scrollWidth;
  if (sw > innerWidth) {
    const x0 = scrollX;
    const y0 = scrollY;
    // RTL overflow extends leftwards, so scrollX goes negative: try the positive direction, then the negative one.
    scrollTo({ left: sw, top: y0, behavior: 'instant' });
    let moved = scrollX !== x0;
    if (!moved) {
      scrollTo({ left: -sw, top: y0, behavior: 'instant' });
      moved = scrollX !== x0;
    }
    scrollsX = moved;
    scrollTo({ left: x0, top: y0, behavior: 'instant' });
  }
  return {
    cssWidth: innerWidth,
    cssHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().length,
    links: [...document.querySelectorAll('a[href]')].filter(shown).length,
    images: imgs.length,
    imagesWithAlt: imgs.filter((i) => i.hasAttribute('alt')).length,
    noscript: [...document.querySelectorAll('noscript')].reduce((n, e) => n + (e.innerText || '').replace(/\s+/g, ' ').trim().length, 0) >= 200,
    overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
    // html or body hides horizontal overflow, so the page cannot scroll sideways whatever overflowX says.
    rootClipX: [document.documentElement, document.body].some((el) => el && /hidden|clip/.test(getComputedStyle(el).overflowX)),
    scrollsX,
    clipped,
    truncated,
    overflowers,
    overflowTruncated,
    rtlChars: share(rtl),
    rtlUnmarked: share(unmarked),
    dir: document.documentElement.getAttribute('dir') || getComputedStyle(document.documentElement).direction,
    bodyFont: parseFloat(getComputedStyle(document.body || document.documentElement).fontSize) || 0,
    bg,
    fixed,
    chrome: chromeEl,
    forcedNone,
    iconOnly,
  };
}

/** After an images-off load: what still paints an image? */
export function imagesProbe() {
  const shown = (el) => el.getClientRects().length > 0;
  let imgPainted = 0, mediaPlaying = 0;
  const walk = (root) => {
    for (const img of root.querySelectorAll('img')) if (shown(img) && img.complete && img.naturalWidth > 0) imgPainted++;
    for (const v of root.querySelectorAll('video')) if (shown(v) && v.readyState >= 2) mediaPlaying++;
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(document);
  const IMG = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)(\?|#|$)/i;
  const bgPainted = performance.getEntriesByType('resource')
    .filter((e) => (e.initiatorType === 'img' || (e.initiatorType === 'css' && IMG.test(e.name))) && (e.decodedBodySize > 0 || e.transferSize > 0)).length;
  // hideInlineImages' keeper gave up: a page that kept putting inline images back.
  const inlineGaveUp = !!window.__harplusInline?.keep?.gaveUp;
  return { imgPainted, bgPainted, mediaPlaying, inlineGaveUp };
}

/** The page's own colour-scheme and print/media-feature styles (readable stylesheets only). */
export function prefsProbe() {
  const meta = document.querySelector('meta[name="color-scheme" i]')?.getAttribute('content') || '';
  const colorScheme = `${meta} ${getComputedStyle(document.documentElement).colorScheme || ''}`.trim();
  const mediaFeatures = {};
  let mediaPrint = !!document.querySelector('link[media*="print" i], style[media*="print" i]');
  const walk = (rules, depth) => {
    for (const r of rules || []) {
      const text = r.conditionText || r.media?.mediaText || '';
      if (text) {
        if (/\bprint\b/i.test(text)) mediaPrint = true;
        for (const m of text.matchAll(/\(\s*(?:not\s+)?([a-z-]+)\s*[:)]/gi)) {
          const k = m[1].toLowerCase();
          mediaFeatures[k] = (mediaFeatures[k] || 0) + 1;
        }
      }
      if (r.cssRules && depth < 4) walk(r.cssRules, depth + 1);
    }
  };
  let unreadableSheets = 0;
  for (const s of document.styleSheets) { try { walk(s.cssRules, 0); } catch { unreadableSheets++; /* cross-origin sheet */ } }
  return { colorScheme, mediaPrint, mediaFeatures, unreadableSheets };
}

/** The browser's real default font sizes (px), read from `font: medium`, so they can be restored exactly. */
export function defaultFontSizes() {
  const probe = (family) => {
    const s = document.createElement('span');
    s.style.cssText = `font: medium ${family} !important; position: absolute !important; visibility: hidden !important`;
    (document.body || document.documentElement).append(s);
    const px = parseFloat(getComputedStyle(s).fontSize);
    s.remove();
    return px;
  };
  // No fallback: guessed sizes would overwrite the user's real settings on restore. The caller checks these.
  return { standard: probe('sans-serif'), fixed: probe('monospace') };
}

/** What a restored tab should look like, for the reading's diagnostics. */
export function restoreProbe() {
  return {
    print: matchMedia('print').matches,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    spacing: !!window.__harplusSpacing,
    width: innerWidth,
    rootFont: getComputedStyle(document.documentElement).fontSize,
  };
}

/**
 * Is the view's change in effect right now? Runs in the page just before the shot.
 * evaluate() passes one argument, so [kind, arg] is accepted as well as (kind, arg).
 */
export function viewProbe(kind, arg) {
  if (Array.isArray(kind)) [kind, arg] = kind;
  const k = window.__harplusKeep;
  const kept = k?.count ? ` (re-applied ${k.count} times)` : '';
  const gaveUp = k?.gaveUp ? ` (the page fought back; stopped after ${k.count} re-applications)` : '';
  if (kind === 'nocss') {
    const live = [...document.styleSheets].filter((s) => !s.disabled).length + (document.adoptedStyleSheets?.length || 0);
    const styled = document.querySelectorAll('[style]').length;
    return live || styled ? { ok: false, detail: `${live} style sheets and ${styled} style attributes still active${gaveUp}` } : { ok: true, detail: `all styles off${kept}` };
  }
  if (kind === 'rtl') {
    const ok = document.documentElement.getAttribute('dir') === 'rtl' && getComputedStyle(document.body || document.documentElement).direction === 'rtl';
    return ok ? { ok: true, detail: `right-to-left${kept}` } : { ok: false, detail: `the page removed the RTL direction${gaveUp}` };
  }
  if (kind === 'translated') {
    const t = window.__harplusTranslateKeep;
    const tKept = t?.count ? ` (re-applied ${t.count} times)` : '';
    const tGaveUp = t?.gaveUp ? ` (the page fought back; stopped after ${t.count} re-applications)` : '';
    const capped = t?.capped ? ` (page too long: only the first ${t.cap.toLocaleString('en')} text blocks were translated)` : '';
    // The Arabic view (arg 'ar') is right-to-left as well: the page may have reset dir.
    if (arg === 'ar' && document.documentElement.getAttribute('dir') !== 'rtl') return { ok: false, detail: `the page removed the RTL direction${gaveUp}` };
    const saved = (window.__harplusTranslated || []).filter(([n]) => n.isConnected);
    const live = saved.filter(([n, , tr]) => n.textContent === tr).length;
    const share = saved.length ? live / saved.length : 1;
    if (share >= 0.9) return { ok: true, detail: `${Math.round(share * 100)}% of text translated${tKept}${capped}` };
    // Not shown translated: text the translator never translated (out of time, or errors), or text the page put back.
    const why = { budget: 0, error: 0 };
    for (const [n, , tr] of saved) if (tr == null) { const m = t?.untranslated?.get(n); if (m in why) why[m]++; }
    const pct = (k) => Math.round((k / saved.length) * 100);
    const restored = saved.length - live - why.budget - why.error;
    const top = Math.max(why.budget, why.error, restored);
    const detail = top === why.budget ? `${pct(why.budget)}% not translated in time`
      : top === why.error ? `${pct(why.error)}% could not be translated`
      : `the page restored ${pct(restored)}% of the text${tGaveUp}`;
    return { ok: false, detail: `${detail}${capped}` };
  }
  if (kind === 'pseudo') {
    // Only text still in the page counts: nodes the page re-rendered away are neither shown nor restored.
    const saved = (window.__harplusPseudo || []).filter(([n]) => n.isConnected);
    const live = saved.filter(([n, orig]) => n.textContent !== orig).length;
    const share = saved.length ? live / saved.length : 1;
    return share >= 0.9 ? { ok: true, detail: `${Math.round(share * 100)}% of text pseudo-localised${kept}` } : { ok: false, detail: `the page restored ${Math.round((1 - share) * 100)}% of the text${gaveUp}` };
  }
  if (kind === 'media') return matchMedia(arg).matches ? { ok: true, detail: `${arg} active` } : { ok: false, detail: `${arg} not active in the page` };
  if (kind === 'spacing') {
    const ok = !!window.__harplusSpacing && getComputedStyle(document.body || document.documentElement).letterSpacing !== 'normal';
    return ok ? { ok: true, detail: 'text spacing applied' } : { ok: false, detail: 'text spacing not applied' };
  }
  if (kind === 'width') return Math.abs(innerWidth - arg) <= 1 ? { ok: true, detail: `${innerWidth} px wide` } : { ok: false, detail: `viewport is ${innerWidth} px, expected ${arg}` };
  // Device emulation sets the screen; the layout width is the page's own business (no viewport meta → 980 px).
  if (kind === 'device') {
    const lays = innerWidth !== screen.width ? ` (page lays out at ${innerWidth} px)` : '';
    return screen.width === arg ? { ok: true, detail: `${screen.width} px screen${lays}` } : { ok: false, detail: `screen is ${screen.width} px, expected ${arg}` };
  }
  // The browser's default text size (arg: its minimum in px). Media-query ems use that default, whatever the page sets on <html>.
  if (kind === 'fontSetting') {
    const ok = matchMedia(`(max-width: ${innerWidth / arg}em)`).matches;
    const root = `(page root font ${parseFloat(getComputedStyle(document.documentElement).fontSize)} px)`;
    return ok ? { ok: true, detail: `browser text size at least ${arg} px ${root}` } : { ok: false, detail: `browser text size below ${arg} px ${root}` };
  }
  return { ok: true, detail: 'not measured' };
}
