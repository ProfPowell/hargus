// Self-contained page-world mutators for extra views (media freeze, no-CSS, inline images,
// RTL, WCAG text spacing, and pseudo-localization). Each function is serialised with fnSource
// and run in the captured tab's main world, so it must stay completely self-contained.

/**
 * Pause playing media and running animations (on) so every view shows the same frame; resume exactly those (off).
 * Running CSS transitions are finished rather than paused, so the page is shown in its settled state.
 * A second `on` adds to what the first paused. `off` resumes only what is still paused and live: an animation a
 * view cancelled (no CSS, a media change) has been replaced by the page's own, and a removed <audio>/<video> stays quiet.
 */
export function freezeMedia(on) {
  if (on) {
    const f = (window.__harplusFrozen ||= { media: [], anims: [] });
    const walk = (root) => {
      for (const m of root.querySelectorAll('video, audio')) if (!m.paused) { m.pause(); if (!f.media.includes(m)) f.media.push(m); }
      for (const el of root.querySelectorAll ? root.querySelectorAll('*') : []) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(document);
    const anims = (document.getAnimations ? document.getAnimations() : []).filter((a) => a.playState === 'running');
    for (const a of anims) {
      // A CSS transition is the page moving to a settled state (often one a view's restore just set off): finish it,
      // or it would be held at its start in every later view. Animations are paused, and resumed by `off`.
      if (a.transitionProperty != null) { try { a.finish(); continue; } catch { /* fall through to pause */ } }
      a.pause(); if (!f.anims.includes(a)) f.anims.push(a);
    }
    return true;
  }
  const f = window.__harplusFrozen;
  if (!f) return true;
  for (const m of f.media) if (m.isConnected && m.paused) m.play?.()?.catch?.(() => {});
  for (const a of f.anims) if (a.playState === 'paused') a.play();
  delete window.__harplusFrozen;
  return true;
}

/** Turn every stylesheet, adopted sheet and style attribute off (on=true) or back on (on=false). */
export function stripStyles(on) {
  const roots = [document];
  const walk = (root) => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } };
  walk(document);
  const store = (window.__harplusStyles ||= { sheets: [], adopted: [] });
  if (on) {
    window.__harplusKeep?.observer?.disconnect(); // an earlier view's keeper, if its restore failed
    for (const root of roots) {
      for (const sheet of root.styleSheets) if (!sheet.disabled) { sheet.disabled = true; store.sheets.push(sheet); }
      // adoptedStyleSheets is a live array: copy it before clearing, or the saved reference empties too.
      if (root.adoptedStyleSheets?.length) { store.adopted.push([root, [...root.adoptedStyleSheets]]); root.adoptedStyleSheets = []; }
      for (const el of root.querySelectorAll('[style]')) { el.setAttribute('data-harplus-style', el.getAttribute('style')); el.removeAttribute('style'); }
    }
    // Keeper: page scripts that add sheets or inline styles afterwards are switched off too.
    // It gives up after 200 re-applications, so a page that fights back cannot livelock the tab.
    const keep = (window.__harplusKeep = { count: 0 });
    const tired = () => { if (keep.count < 200) return false; keep.observer.disconnect(); keep.gaveUp = true; return true; };
    const offSheet = (node) => {
      const off = () => { if (node.sheet && !node.sheet.disabled) { node.sheet.disabled = true; store.sheets.push(node.sheet); return true; } return false; };
      if (node.localName === 'link' && !node.sheet) node.addEventListener('load', () => { if (window.__harplusKeep === keep && !tired() && off()) keep.count++; }, { once: true });
      return off();
    };
    // A script writing el.style.x after the strip leaves only that declaration: merge it into the saved style, don't replace it.
    const scratch = document.createElement('div');
    const offStyle = (el) => {
      if (!el.hasAttribute?.('style')) return false;
      const before = el.getAttribute('data-harplus-style');
      let css = el.getAttribute('style');
      if (before != null && el.style) {
        scratch.setAttribute('style', before);
        for (const prop of el.style) scratch.style.setProperty(prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop));
        css = scratch.getAttribute('style') || '';
      }
      el.setAttribute('data-harplus-style', css);
      el.removeAttribute('style');
      return true;
    };
    const SHEET = 'style, link[rel~="stylesheet" i]';
    keep.observer = new MutationObserver((records) => {
      if (tired()) return;
      let hit = false;
      for (const m of records) {
        if (m.type === 'attributes') { hit = offStyle(m.target) || hit; continue; }
        // Rewriting a <style>'s text gives it a new, enabled sheet.
        const owner = m.type === 'characterData' ? m.target.parentElement : m.target;
        if (owner?.matches?.(SHEET)) hit = offSheet(owner) || hit;
        if (m.type === 'characterData') continue;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          for (const el of [n, ...n.querySelectorAll('*')]) {
            if (el.matches(SHEET)) hit = offSheet(el) || hit;
            hit = offStyle(el) || hit;
          }
        }
      }
      if (hit) keep.count++;
    });
    for (const root of roots) keep.observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style'] });
  } else {
    window.__harplusKeep?.observer?.disconnect();
    delete window.__harplusKeep;
    for (const sheet of store.sheets) sheet.disabled = false;
    for (const [root, sheets] of store.adopted) root.adoptedStyleSheets = sheets;
    for (const root of roots) {
      for (const el of root.querySelectorAll('[data-harplus-style]')) { el.setAttribute('style', el.getAttribute('data-harplus-style')); el.removeAttribute('data-harplus-style'); }
    }
    delete window.__harplusStyles;
  }
  return true;
}

/**
 * The no-images view's second half: images that never touch the network. Hides (on) every <img> showing a data: or blob:
 * source, and data:/blob: CSS backgrounds and pseudo-element images, or puts them back (off). Returns how many it hid.
 * Gradients are left alone (they are not images), so only inline url() backgrounds go, element by element.
 */
export function hideInlineImages(on) {
  const INLINE = /^\s*(data|blob):/i;
  const URL_INLINE = /url\(\s*["']?\s*(data|blob):/i;
  const OFF = 'about:invalid#harplus';
  const roots = [];
  const walk = (root) => { roots.push(root); for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot); };
  walk(document);
  const state = window.__harplusInline;
  if (!on) {
    if (window.__harplusKeep === state?.keep) { state.keep.observer.disconnect(); delete window.__harplusKeep; }
    if (state) window.removeEventListener('error', state.quiet, true);
    const put = (el, attr, saved) => {
      if (!el.hasAttribute(saved)) return;
      el.setAttribute(attr, el.getAttribute(saved));
      el.removeAttribute(saved);
    };
    for (const root of roots) {
      for (const img of root.querySelectorAll(`img[src="${OFF}"]`)) {
        if (!img.hasAttribute('data-harplus-src')) img.removeAttribute('src');
        put(img, 'src', 'data-harplus-src');
        put(img, 'srcset', 'data-harplus-srcset');
      }
      for (const src of root.querySelectorAll('source[data-harplus-srcset]')) put(src, 'srcset', 'data-harplus-srcset');
      for (const el of root.querySelectorAll('[data-harplus-bg]')) {
        const [value, priority] = JSON.parse(el.getAttribute('data-harplus-bg'));
        if (value) el.style.setProperty('background-image', value, priority); else el.style.removeProperty('background-image');
        el.removeAttribute('data-harplus-bg');
      }
      for (const el of root.querySelectorAll('[data-harplus-pseudo]')) el.removeAttribute('data-harplus-pseudo');
      if (state && root.adoptedStyleSheets) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== state.sheet);
    }
    delete window.__harplusInline;
    return 0;
  }
  window.__harplusKeep?.observer?.disconnect(); // an earlier view's keeper, if its restore failed
  // A constructed sheet, not a <style> (a strict CSP blocks that): it hides the pseudo-element images marked below.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(['before', 'after'].map((p) => `[data-harplus-pseudo~="${p}-bg"]::${p} { background-image: none !important; }
    [data-harplus-pseudo~="${p}-content"]::${p} { content: none !important; }`).join('\n'));
  const keep = { count: 0 };
  // The page must not see our break as its own error: an onerror that puts the placeholder back would fight the keeper.
  // Capture phase on window runs before the image's own handlers.
  const quiet = (e) => { if (e.target?.localName === 'img' && e.target.getAttribute('src') === OFF) e.stopImmediatePropagation(); };
  window.addEventListener('error', quiet, true);
  const store = (window.__harplusInline = { sheet, keep, quiet, hidden: 0 });
  const adopt = (root) => { if (root.adoptedStyleSheets && !root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]; };
  const hideImg = (img) => {
    const src = img.getAttribute('src') || '';
    if (src === OFF) return false;
    const srcset = img.getAttribute('srcset') || '';
    // A <picture> picks its <source> before the <img> (and currentSrc can lag a new node): its sources count, and move aside too.
    const sources = img.parentElement?.localName === 'picture' ? [...img.parentElement.querySelectorAll('source[srcset]')] : [];
    if (![img.currentSrc || '', src, srcset, ...sources.map((s) => s.getAttribute('srcset'))].some((u) => INLINE.test(u))) return false;
    if (img.hasAttribute('src')) img.setAttribute('data-harplus-src', src);
    if (img.hasAttribute('srcset')) { img.setAttribute('data-harplus-srcset', srcset); img.removeAttribute('srcset'); }
    for (const s of sources) { s.setAttribute('data-harplus-srcset', s.getAttribute('srcset')); s.removeAttribute('srcset'); }
    img.setAttribute('src', OFF);
    return true;
  };
  const hideBg = (el) => {
    let hit = false;
    const cs = getComputedStyle(el);
    if (URL_INLINE.test(cs.backgroundImage) && !el.hasAttribute('data-harplus-bg')) {
      el.setAttribute('data-harplus-bg', JSON.stringify([el.style.getPropertyValue('background-image'), el.style.getPropertyPriority('background-image')]));
      el.style.setProperty('background-image', 'none', 'important');
      hit = true;
    }
    const marks = new Set((el.getAttribute('data-harplus-pseudo') || '').split(' ').filter(Boolean));
    const before = marks.size;
    for (const p of ['before', 'after']) {
      const ps = getComputedStyle(el, `::${p}`);
      if (URL_INLINE.test(ps.backgroundImage)) marks.add(`${p}-bg`);
      if (URL_INLINE.test(ps.content)) marks.add(`${p}-content`);
    }
    if (marks.size > before) { el.setAttribute('data-harplus-pseudo', [...marks].join(' ')); hit = true; }
    return hit;
  };
  const hide = (el) => (el.localName === 'img' ? hideImg(el) : false) + (hideBg(el) ? 1 : 0);
  for (const root of roots) {
    adopt(root);
    for (const el of root.querySelectorAll('*')) store.hidden += hide(el);
  }
  // Keeper: inline images the page adds or re-sets later are hidden too — up to 200 times, so a page that fights back cannot livelock the tab.
  window.__harplusKeep = keep;
  keep.observer = new MutationObserver((records) => {
    if (keep.count >= 200) { keep.observer.disconnect(); keep.gaveUp = true; return; }
    let hit = 0;
    for (const m of records) {
      if (m.type === 'attributes') {
        const el = m.target;
        // The page swapped a hidden placeholder for a real (network, so blocked) image: that image is the page's now.
        if (el.localName === 'img' && m.attributeName === 'src' && el.getAttribute('src') !== OFF && !INLINE.test(el.getAttribute('src') || '')) el.removeAttribute('data-harplus-src');
        hit += hide(el);
        continue;
      }
      for (const n of m.addedNodes) if (n.nodeType === 1) for (const el of [n, ...n.querySelectorAll('*')]) hit += hide(el);
    }
    keep.observer.takeRecords(); // drop the records our own writes queued
    if (hit) { keep.count++; store.hidden += hit; }
  });
  for (const root of roots) keep.observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset', 'style', 'class'] });
  return store.hidden;
}

/** Set dir="rtl" on <html> (on) or put the original dir back (off). */
export function flipDir(on) {
  const root = document.documentElement;
  if (on) {
    window.__harplusKeep?.observer?.disconnect(); // an earlier view's keeper, if its restore failed
    window.__harplusDir = root.getAttribute('dir');
    root.setAttribute('dir', 'rtl');
    // Keeper: a page script that resets dir on <html> gets rtl back — up to 200 times, so a page that fights back cannot livelock the tab.
    const keep = (window.__harplusKeep = { count: 0 });
    keep.observer = new MutationObserver(() => {
      if (keep.count >= 200) { keep.observer.disconnect(); keep.gaveUp = true; return; }
      const html = document.documentElement;
      if (html.getAttribute('dir') !== 'rtl') { html.setAttribute('dir', 'rtl'); keep.count++; }
    });
    keep.observer.observe(root, { attributes: true, attributeFilter: ['dir'] });
  } else {
    window.__harplusKeep?.observer?.disconnect();
    delete window.__harplusKeep;
    if (!('__harplusDir' in window)) return true;
    const d = window.__harplusDir;
    if (d == null) root.removeAttribute('dir'); else root.setAttribute('dir', d);
    delete window.__harplusDir;
  }
  return true;
}

/**
 * Apply the WCAG 1.4.12 text-spacing stylesheet (css given) or remove it (css null). A constructed sheet, not a <style>:
 * a strict style-src CSP blocks an injected <style> but not document.adoptedStyleSheets. window.__harplusSpacing is that sheet.
 */
export function textSpacing(css) {
  const old = window.__harplusSpacing;
  if (old) {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== old);
    delete window.__harplusSpacing;
  }
  if (css == null) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  window.__harplusSpacing = sheet;
}

/** Pseudo-localize visible text — accented and ~40% longer (on) — or restore every original (off). */
export function pseudoText(on) {
  if (!on) {
    window.__harplusKeep?.observer?.disconnect();
    delete window.__harplusKeep;
    for (const [node, text] of window.__harplusPseudo || []) node.textContent = text;
    delete window.__harplusPseudo;
    return true;
  }
  window.__harplusKeep?.observer?.disconnect(); // an earlier view's keeper, if its restore failed
  const MAP = {
    a: 'á', b: 'ƀ', c: 'ć', d: 'đ', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'í', j: 'ĵ', k: 'ķ', l: 'ĺ', m: 'ḿ', n: 'ń', o: 'ó', p: 'ṕ',
    r: 'ŕ', s: 'ś', t: 'ţ', u: 'ú', w: 'ẃ', y: 'ý', z: 'ź', A: 'Á', C: 'Ć', E: 'É', I: 'Í', N: 'Ń', O: 'Ó', S: 'Ś', U: 'Ú', Y: 'Ý', Z: 'Ź',
  };
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|CODE|PRE|SVG)$/i;
  const keep = (n) => {
    if (!n.textContent.trim()) return false;
    for (let el = n.parentElement; el; el = el.parentElement) {
      if (SKIP.test(el.tagName) || el.getAttribute('translate') === 'no') return false;
    }
    return true;
  };
  const pseudo = (text) => {
    const core = text.trim();
    const dots = Math.ceil(core.length * 0.4);
    const pad = core.length >= 3 ? ' ' + Array.from({ length: Math.ceil(dots / 5) }, (_, k) => '·'.repeat(Math.min(5, dots - k * 5))).join(' ') : '';
    return text.replace(/[A-Za-z]/g, (ch) => MAP[ch] || ch).replace(/\s*$/, (ws) => pad + ws);
  };
  const top = document.body || document.documentElement;
  const nodes = [];
  const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n && nodes.length < 5000; n = walker.nextNode()) if (keep(n)) nodes.push(n);
  const saved = (window.__harplusPseudo = []);
  const entries = new Map(); // node → its [node, original] entry in saved
  const written = new Map(); // node → the pseudo text we wrote
  // Text pseudo-localisation leaves unchanged (digits, symbols) is not saved: it has nothing to restore.
  const apply = (n) => {
    const text = n.textContent;
    const fake = pseudo(text);
    if (fake === text) return false;
    let entry = entries.get(n);
    if (!entry) { entry = [n, text]; saved.push(entry); entries.set(n, entry); }
    entry[1] = text; // the page's latest text is what pseudoText(false) puts back
    n.textContent = fake;
    written.set(n, fake);
    return true;
  };
  for (const n of nodes) apply(n);
  // Keeper: text the page writes or adds afterwards is pseudo-localised too — up to 200 times, so a page that fights back cannot livelock the tab.
  const keepState = (window.__harplusKeep = { count: 0 });
  const redo = (n) => {
    if (n.nodeType !== 3 || n.textContent === written.get(n)) return false;
    // A saved node the page rewrote: whatever happens next, pseudoText(false) must put back this latest text.
    const entry = entries.get(n);
    if (entry) entry[1] = n.textContent;
    else if (saved.length >= 20000) return false;
    return keep(n) && apply(n);
  };
  keepState.observer = new MutationObserver((records) => {
    if (keepState.count >= 200) { keepState.observer.disconnect(); keepState.gaveUp = true; return; }
    // A `writing` flag cannot work here (records arrive after the write), so drop the records our own writes queue instead.
    let hit = false;
    for (const m of records) {
      if (m.type === 'characterData') { hit = redo(m.target) || hit; continue; }
      for (const n of m.addedNodes) {
        if (n.nodeType === 3) { hit = redo(n) || hit; continue; }
        if (n.nodeType !== 1) continue;
        const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
        for (let t = w.nextNode(); t; t = w.nextNode()) hit = redo(t) || hit;
      }
    }
    keepState.observer.takeRecords();
    if (hit) keepState.count++;
  });
  keepState.observer.observe(top, { subtree: true, childList: true, characterData: true });
  return true;
}
