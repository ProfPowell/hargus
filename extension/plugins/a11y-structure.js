// Structure: outline-grade accessibility rules (headings, landmarks, names, links, references, alt,
// autocomplete, target size, small text, focus order) plus focus-style findings from the capture's
// focus probe and keyboard findings from the capture's keyboard walk (core/keyboard.js). collect() runs in the page (self-contained); analyzeStructure() is pure.

import { baseView } from '../core/views.js';
import { KIND_LABELS } from '../core/focus.js';
import { suppressedBy } from '../core/a11y-overlap.js';
import { buildOutline, landmarkLabel } from '../core/outline.js';
import { VAGUE_LINK_WORDS } from '../core/link-text.js';
import { analyzeKeyboard, walkComplete, ENDED_LABELS } from '../core/keyboard.js';
import { KEYPATH_SRC } from '../core/keypath-src.js';
import { PAGE_LEVEL, populationFor, withExtent } from '../core/extent.js';

function collect(args = {}) {
  const $$ = (s) => [...document.querySelectorAll(s)];
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' && !el.closest('[aria-hidden="true"], [hidden]');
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
  // keyPath (core/keypath-src.js, compiled in front of collect through pageDeps): the selector the keyboard walk's
  // stops use too, so the walk's findings and the Page map's structure markers resolve the same way.
  const text = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const byIds = (ids) => String(ids || '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)).filter(Boolean);
  const name = (el) => el.getAttribute('aria-label')?.trim() || byIds(el.getAttribute('aria-labelledby')).map(text).join(' ')
    || text(el) || el.getAttribute('title')?.trim() || [...el.querySelectorAll('img[alt]')].map((i) => i.alt).join(' ').trim();
  const sample = (el, label) => ({ selector: path(el), text: String(label ?? text(el)).slice(0, 80) });
  const bag = (els, f = (e) => sample(e)) => ({ count: els.length, samples: els.slice(0, 5).map(f) });

  const labelOf = (el) => el.getAttribute('aria-label')?.trim() || byIds(el.getAttribute('aria-labelledby')).map(text).join(' ') || '';
  const topLevel = (el) => !el.parentElement?.closest('article, aside, main, nav, section');

  // Landmark of an element (or null): explicit role, else the tag's implicit role. header/footer only count
  // outside article/aside/main/nav/section; section and form only with an accessible name.
  const LM_ROLES = ['banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'form', 'search'];
  const lmRole = (el) => {
    const r = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (LM_ROLES.includes(r)) return r;
    if (r) return null; // an explicit non-landmark role (none, presentation, group...) overrides the tag's implicit one
    switch (el.localName) {
      case 'header': return topLevel(el) ? 'banner' : null;
      case 'footer': return topLevel(el) ? 'contentinfo' : null;
      case 'nav': return 'navigation';
      case 'main': return 'main';
      case 'aside': return 'complementary';
      case 'search': return 'search';
      case 'section': return labelOf(el) ? 'region' : null;
      case 'form': return labelOf(el) ? 'form' : null;
      default: return null;
    }
  };
  // Landmarks get an id by first sight, so two navs with the same path stay distinct. Chains run OUTERMOST first.
  const lmIds = new Map();
  const lmCache = new Map();
  const lmOf = (el) => {
    if (lmCache.has(el)) return lmCache.get(el);
    const role = lmRole(el);
    let lm = null;
    if (role) {
      if (!lmIds.has(el)) lmIds.set(el, lmIds.size + 1);
      lm = { role, label: labelOf(el).slice(0, 80), id: lmIds.get(el), pos: docPos.get(el) };
    }
    lmCache.set(el, lm);
    return lm;
  };
  const chainOf = (el) => {
    const chain = [];
    for (let n = el.parentElement; n; n = n.parentElement) { const lm = lmOf(n); if (lm) chain.unshift(lm); }
    return chain;
  };
  const docPos = new Map($$('h1, h2, h3, h4, h5, h6, [role], header, footer, nav, main, aside, section, form, search').map((el, i) => [el, i]));

  const headings = [];
  const hiddenHeadings = [];
  for (const el of $$('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
    if (headings.length >= 300 && hiddenHeadings.length >= 300) break;
    const level = Number(el.getAttribute('aria-level')) || (/^H[1-6]$/.test(el.tagName) ? Number(el.tagName[1]) : 2);
    const isShown = shown(el);
    const list = isShown ? headings : hiddenHeadings;
    if (list.length < 300) list.push(isShown ? { level, text: name(el).slice(0, 200), selector: path(el), key: keyPath(el), landmarks: chainOf(el), pos: docPos.get(el) } : { level, text: name(el).slice(0, 200), selector: path(el) });
  }
  const landmarkList = [];
  for (const el of $$('[role], header, footer, nav, main, aside, section, form, search')) {
    if (landmarkList.length >= 200) break;
    const lm = lmOf(el);
    if (lm && shown(el)) landmarkList.push({ ...lm, sel: path(el), key: keyPath(el), landmarks: chainOf(el), pos: docPos.get(el) });
  }

  const landmarks = {
    mains: $$('main, [role="main"]').filter(shown).length,
    hasMain: !!document.querySelector('main, [role="main"]'),
    navs: $$('nav, [role="navigation"]').filter(shown).map(labelOf),
    asides: $$('aside, [role="complementary"]').filter(shown).map(labelOf),
    banners: $$('header, [role="banner"]').filter((el) => shown(el) && (el.getAttribute('role') === 'banner' || topLevel(el))).length,
    contentinfos: $$('footer, [role="contentinfo"]').filter((el) => shown(el) && (el.getAttribute('role') === 'contentinfo' || topLevel(el))).length,
  };

  // Visible text: skips aria-hidden decoration (icons, arrows) and screen-reader-only text (clipped, or 1px with overflow hidden); compared letters and digits only.
  const srOnly = (el) => {
    const cs = getComputedStyle(el);
    const clip = cs.clip.replace(/\s/g, '');
    return clip === 'rect(0px,0px,0px,0px)' || clip === 'rect(1px,1px,1px,1px)' || cs.clipPath.startsWith('inset(50%') ||
      (parseFloat(cs.width) <= 1 && parseFloat(cs.height) <= 1 && cs.overflow === 'hidden');
  };
  const visibleText = (el) => {
    let out = '';
    const walk = (n) => {
      for (const k of n.childNodes) {
        if (k.nodeType === 3) out += k.nodeValue;
        else if (k.nodeType === 1 && k.getAttribute('aria-hidden') !== 'true' && !srOnly(k)) walk(k);
      }
    };
    walk(el);
    return out;
  };
  const words = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const labelInName = $$('a, button, [role="button"], [role="link"]').filter((el) => {
    if (!shown(el) || !el.hasAttribute('aria-label')) return false;
    const vis = words(visibleText(el));
    const al = words(el.getAttribute('aria-label'));
    return /[\p{L}\p{N}]{2,}/u.test(vis) && al && !al.includes(vis);
  });

  const https = location.protocol === 'https:';
  const links = $$('a[href]').filter(shown);
  const httpLinks = https ? links.filter((a) => /^http:/i.test(a.getAttribute('href') || '') || a.href.startsWith('http:')) : [];
  const byHref = new Map();
  for (const a of links) {
    if ((a.getAttribute('href') || '').startsWith('#')) continue;
    const u = a.href.split('#')[0];
    const tx = norm(text(a) || a.getAttribute('aria-label'));
    if (!tx) continue;
    if (!byHref.has(u)) byHref.set(u, new Set());
    byHref.get(u).add(tx);
  }
  const multi = [...byHref].filter(([, s]) => s.size > 1);
  const here = location.href.split('#')[0];
  const noCurrent = $$('nav a[href]').filter((a) => shown(a) && !(a.getAttribute('href') || '').startsWith('#') && a.href.split('#')[0] === here && !a.hasAttribute('aria-current')).length;

  const missing = (attr) => $$(`[${attr}]`).filter((el) => String(el.getAttribute(attr) || '').split(/\s+/).filter(Boolean).some((id) => !document.getElementById(id)));
  // A form field with a broken aria-labelledby is a11y-basics' "Form fields without a label"; don't count it twice.
  // aria-describedby (help and error text) is checked only here, so fields stay in.
  const nonField = (el) => !el.matches('input, select, textarea');
  const labelRefs = [...missing('aria-labelledby').filter(nonField), ...missing('aria-describedby'), ...$$('label[for]').filter((l) => l.htmlFor && !document.getElementById(l.htmlFor))];
  const ariaRefs = [...missing('aria-controls'), ...missing('aria-owns'), ...missing('aria-activedescendant')];

  const BAD_ALT = [/^(image|photo|picture|graphic|icon) of\b/i, /^(image|photo|picture|placeholder|img|graphic|logo)$/i, /\.(jpe?g|png|gif|webp|avif|svg)$/i, /^[\w-]*\d{3,}[\w-]*$/];
  const badAlt = $$('img[alt]').filter((i) => { const a = i.getAttribute('alt').trim(); return a && (a.length > 150 || BAD_ALT.some((r) => r.test(a))); });

  const AUTOFILL = new Set(['name', 'honorific-prefix', 'given-name', 'additional-name', 'family-name', 'honorific-suffix', 'nickname', 'username', 'new-password', 'current-password', 'one-time-code', 'organization-title', 'organization', 'street-address', 'address-line1', 'address-line2', 'address-line3', 'address-level4', 'address-level3', 'address-level2', 'address-level1', 'country', 'country-name', 'postal-code', 'cc-name', 'cc-given-name', 'cc-additional-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-type', 'transaction-currency', 'transaction-amount', 'language', 'bday', 'bday-day', 'bday-month', 'bday-year', 'sex', 'url', 'photo', 'tel', 'tel-country-code', 'tel-national', 'tel-area-code', 'tel-local', 'tel-extension', 'email', 'impp', 'webauthn',
    'on', 'off', 'shipping', 'billing', 'home', 'work', 'mobile', 'fax', 'pager']);
  const badAuto = $$('input[autocomplete], select[autocomplete], textarea[autocomplete]').filter((el) => {
    const toks = String(el.getAttribute('autocomplete')).trim().toLowerCase().split(/\s+/).filter(Boolean);
    return toks.length && !toks.every((tk) => AUTOFILL.has(tk) || tk.startsWith('section-'));
  });
  const resetButtons = $$('input[type="reset" i], button[type="reset" i]').length;

  const TARGET = 'a[href], button, input:not([type="hidden" i]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [tabindex]:not([tabindex="-1"])';
  // Not targets: sr-only (as contrast.js), entirely off-screen (skip links), and browser-sized native checkboxes/radios (2.5.8 exception).
  const pointable = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if ((r.width <= 1 && r.height <= 1) || cs.clip === 'rect(0px, 0px, 0px, 0px)' || /^inset\(50%/.test(cs.clipPath)) return false;
    if (r.right + scrollX < 0 || r.bottom + scrollY < 0 || r.left + scrollX > Math.max(innerWidth, document.documentElement.scrollWidth)) return false;
    if (el.matches('input[type="checkbox" i], input[type="radio" i]') && cs.appearance !== 'none') return false;
    return true;
  };
  const targets = $$(TARGET).filter((el) => shown(el) && pointable(el)).slice(0, 1500).map((el) => {
    const r = el.getBoundingClientRect();
    let inline = false;
    if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') {
      let blk = el.parentElement;
      while (blk && ['inline', 'contents'].includes(getComputedStyle(blk).display)) blk = blk.parentElement;
      inline = !!blk && (blk.textContent || '').trim().length > (el.textContent || '').trim().length;
    }
    return { el, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, inline };
  });
  const small24 = targets.filter((tg) => !tg.inline && (tg.w < 24 || tg.h < 24)
    && targets.some((o) => o !== tg && Math.hypot(o.cx - tg.cx, o.cy - tg.cy) < 24)).map((tg) => tg.el);
  const small44 = targets.filter((tg) => !tg.inline && (tg.w < 44 || tg.h < 44)).map((tg) => tg.el);

  // One pass over elements that own text: under 12 px (counted), under 10 px and underlined non-links (listed).
  let smallText = 0;
  let walked = 0;
  const tiny = [];
  const underlined = [];
  for (const el of (document.body || document.documentElement).querySelectorAll('*')) {
    if (++walked > 4000) break;
    if (!/\S/.test([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''))) continue;
    if (!shown(el)) continue;
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize);
    if (fs >= 10 && fs < 12) smallText++; // under 10 px is tinyText, not counted twice
    // Under 3 px is a trick to hide text (font-size: 0), not small text.
    if (fs >= 3 && fs < 10) tiny.push(el);
    if (/underline/.test(cs.textDecorationLine) && !/dotted|dashed/.test(cs.textDecorationStyle) && !el.closest('a[href], area, [role="link"], [role="button"], [onclick], [tabindex]')) underlined.push(el);
  }
  // WAVE-style content heuristics. Each is time-boxed and capped; samples are keyed selectors the Page map can resolve.
  const waveEnd = Date.now() + 1500;
  const inTime = () => Date.now() < waveEnd;
  const kbag = (els) => ({ count: els.length, samples: els.slice(0, 5).map((el) => ({ selector: keyPath(el), text: text(el).slice(0, 80) })) });
  const BLOCKS = 'p, div, ul, ol, li, table, section, article, form, header, footer, nav, aside, blockquote, pre, h1, h2, h3, h4, h5, h6, img, button, input, select, textarea';
  const bodySize = parseFloat(getComputedStyle(document.body || document.documentElement).fontSize) || 16;
  // A p or div of under 50 characters that is bold or at least 1.2x the body size, with content after it, and is not a heading.
  const possibleHeadings = [];
  for (const el of $$('p, div').slice(0, 3000)) {
    if (!inTime() || possibleHeadings.length >= 200) break;
    const t = text(el);
    if (!t || t.length >= 50 || !/\p{L}/u.test(t) || el.querySelector(BLOCKS)) continue;
    if (el.closest('a, button, label, summary, legend, th, nav, h1, h2, h3, h4, h5, h6, [role="heading"], [role="button"], [role="tab"], [role="menuitem"]')) continue;
    const next = el.nextElementSibling;
    if (!next || /^H[1-6]$/.test(next.tagName) || !text(next) || !shown(el)) continue;
    const cs = getComputedStyle(el);
    const kid = el.children.length === 1 && /^(B|STRONG)$/.test(el.children[0].tagName) && text(el.children[0]) === t;
    if (parseInt(cs.fontWeight, 10) >= 700 || kid || parseFloat(cs.fontSize) >= bodySize * 1.2) possibleHeadings.push(el);
  }
  // Three or more lines in a row that start with the same bullet or number, outside a list: as sibling blocks, or
  // lines separated by <br>.
  const markerOf = (line) => {
    const m = /^(?:([•·▪◦‣⁃●○■□*+–—-])|(\d{1,3})([.)]))\s+\S/.exec(String(line).trim());
    return m ? (m[1] || `n${m[3]}`) : null;
  };
  const runOf = (keys) => {
    let run = 0;
    for (let i = 0; i < keys.length; i++) {
      run = keys[i] && keys[i] === keys[i - 1] ? run + 1 : 1;
      if (keys[i] && run >= 3) return i - 2;
    }
    return -1;
  };
  const possibleLists = [];
  for (const el of $$('p, div, td, dd, section, article, main, body, blockquote, form').slice(0, 2500)) {
    if (!inTime() || possibleLists.length >= 100) break;
    if (el.closest('ul, ol, menu, dl, pre, code, textarea, script, style, nav') || !shown(el)) continue;
    if (el.querySelector(':scope > br')) {
      if (el.querySelector(BLOCKS)) continue;
      if (runOf(String(el.innerText || '').split('\n').map(markerOf)) >= 0) possibleLists.push(el);
      continue;
    }
    const kids = [...el.children].filter((c) => /^(P|DIV|SPAN)$/.test(c.tagName) && text(c) && !c.querySelector('p, div, ul, ol, table'));
    const at = runOf(kids.map((c) => markerOf(text(c))));
    // The run must be adjacent siblings: the kids are consecutive when nothing else sits between them.
    if (at >= 0 && kids[at + 2] && kids[at].parentElement === el && kids[at].nextElementSibling === kids[at + 1] && kids[at + 1].nextElementSibling === kids[at + 2]) possibleLists.push(kids[at]);
  }
  // The shared list (core/link-text.js) comes in through collectArgs; without it the check doesn't run and says so.
  const vagueSkipped = !(Array.isArray(args?.vague) && args.vague.length);
  const VAGUE = new Set(vagueSkipped ? [] : args.vague);
  const vagueLinks = vagueSkipped ? [] : $$('a[href]').slice(0, 3000).filter((a) => {
    if (!shown(a)) return false;
    const label = norm(a.getAttribute('aria-label') || text(a) || a.querySelector('img[alt]')?.getAttribute('alt')).replace(/[\s.…:>»›→]+$/, '').replace(/^[\s«‹←<]+/, '');
    return !!label && (VAGUE.has(label) || /\bclick\b/.test(label));
  });
  // Long justified text: a p, div or td of its own text over 500 characters.
  const justified = [];
  for (const el of $$('p, div, td').slice(0, 3000)) {
    if (!inTime() || justified.length >= 100) break;
    if ((el.textContent || '').length <= 500 || el.querySelector('p, div, td, ul, ol, table, li, blockquote, section, article, h1, h2, h3, h4, h5, h6')) continue;
    if (shown(el) && getComputedStyle(el).textAlign === 'justify' && text(el).length > 500) justified.push(el);
  }

  const smallFields = $$('input:not([type="hidden" i]):not([type="checkbox" i]):not([type="radio" i]):not([type="submit" i]):not([type="button" i]), select, textarea')
    .filter((el) => shown(el) && parseFloat(getComputedStyle(el).fontSize) < 16);

  const focusables = $$('a[href], button, input:not([type="hidden" i]), select, textarea, summary, [tabindex], [contenteditable="true"], iframe')
    .filter((el) => shown(el) && !el.matches(':disabled') && el.tabIndex >= 0);
  // The page's focusable elements for the walk's coverage: through open shadow roots, rendered, not disabled, and
  // not inside an inert subtree (aria-hidden does not take an element out of the Tab order, so it is not excluded).
  const FOCUSABLE = 'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, iframe, [tabindex], [contenteditable=""], [contenteditable="true"], audio[controls], video[controls]';
  const upNode = (x) => x.parentElement || x.getRootNode?.()?.host || null;
  let focusableCount = 0;
  let visited = 0;
  const countIn = (rootNode) => {
    for (const el of rootNode.querySelectorAll('*')) {
      if (++visited > 60000) return;
      if (el.shadowRoot) countIn(el.shadowRoot);
      if (!el.matches(FOCUSABLE) || el.tabIndex < 0 || el.matches(':disabled') || !el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') continue;
      let inert = false;
      for (let x = el; x && !inert; x = upNode(x)) inert = !!x.hasAttribute?.('inert');
      if (!inert) focusableCount++;
    }
  };
  if (document.body) countIn(document.body);
  const pinned = (el) => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) { if (['fixed', 'sticky'].includes(getComputedStyle(n).position)) return true; } return false; };
  const order = [...focusables.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex), ...focusables.filter((el) => el.tabIndex === 0)].filter((el) => !pinned(el));
  const jumps = [];
  for (let i = 1; i < order.length; i++) {
    const a = order[i - 1].getBoundingClientRect();
    const b = order[i].getBoundingClientRect();
    if (b.top < a.top - 200 && b.left < a.right && b.right > a.left) jumps.push(order[i]);
  }
  // Scroll containers take tabindex so keyboards can scroll them; they need no role.
  const scroller = (el) => { const cs = getComputedStyle(el); return [cs.overflow, cs.overflowX, cs.overflowY].some((v) => /\b(auto|scroll)\b/.test(v)); };
  const noRole = $$('div[tabindex], span[tabindex]').filter((el) => el.tabIndex >= 0 && !el.getAttribute('role') && shown(el) && !scroller(el));

  // Clickable but not in the tab order: an onclick attribute or a button/link role, not disabled, not inside a
  // focusable control or a label (the click lands there). Listeners added by script can't be seen from here.
  const clickables = $$('[onclick], [role="button"], [role="link"]').filter((el) => el !== document.body && el !== document.documentElement
    // Chromium reports tabIndex 0 for <a> without href, yet it is not focusable without a tabindex attribute.
    && (el.tabIndex < 0 || (el.localName === 'a' && !el.hasAttribute('href') && !el.hasAttribute('tabindex'))) && !el.matches(':disabled') && shown(el)
    && !el.parentElement?.closest('a[href], button, summary, label, select, textarea, input, [contenteditable="true"], [tabindex]:not([tabindex="-1"])'))
    .slice(0, 100).map((el) => ({ selector: keyPath(el), text: text(el).slice(0, 80) }));
  const positiveTabindex = $$('[tabindex]').filter((el) => el.tabIndex > 0 && shown(el)).slice(0, 100).map((el) => ({ selector: keyPath(el), tabindex: el.tabIndex }));
  // Unnamed walk stops that axe already reported under a name rule: matched by element, as the selectors differ.
  const find = (sel) => { try { return sel && !sel.includes('>>>') ? document.querySelector(sel) : null; } catch { return null; } };
  const axeEls = new Set((args?.axeNameTargets || []).map(find).filter(Boolean));
  const kbAxeNamed = axeEls.size ? (args?.kbUnnamed || []).filter((sel) => axeEls.has(find(sel))) : [];

  return {
    headings, hiddenHeadings, landmarks, landmarkList,
    labelInName: bag(labelInName, (el) => sample(el, `${text(el)} ≠ ${el.getAttribute('aria-label')}`)),
    httpLinks: bag(httpLinks, (a) => sample(a, a.href)),
    multiText: { count: multi.length, samples: multi.slice(0, 5).map(([u, s]) => ({ selector: u, text: [...s].slice(0, 3).join(' | ') })) },
    noCurrent,
    labelRefs: bag(labelRefs), ariaRefs: bag(ariaRefs),
    badAlt: bag(badAlt, (i) => sample(i, i.getAttribute('alt'))),
    badAuto: bag(badAuto, (el) => sample(el, el.getAttribute('autocomplete'))),
    resetButtons,
    targets24: bag(small24), targets44: bag(small44),
    smallText: { count: smallText },
    tinyText: kbag(tiny), underlined: kbag(underlined),
    possibleHeadings: kbag(possibleHeadings), possibleLists: kbag(possibleLists), vagueLinks: kbag(vagueLinks), vagueSkipped, justified: kbag(justified),
    smallFields: bag(smallFields),
    focusJumps: bag(jumps), noRole: bag(noRole),
    clickables, positiveTabindex, kbAxeNamed, focusableCount,
  };
}

const n = (b) => Number(b?.count) || 0;
/** "1 target", "3 targets": the count with the noun (and verb) that agrees with it. */
const cnt = (b, one, many) => `${n(b)} ${n(b) === 1 ? one : many}`;
const ev = (b) => (b?.samples?.length ? b.samples.map((s) => s.selector).join('\n') : undefined);
/** A bag's sampled elements as places; `as` names the field the sample's text belongs in (text by default). */
const pl = (b, as = 'text') => (b?.samples || []).filter((s) => s?.selector).map((s) => (s.text ? { selector: s.selector, [as]: s.text } : { selector: s.selector }));
/** Selector-list evidence (the keyboard walk's: one selector a line, then "… and N more") as places. */
const linePlaces = (evidence) => (typeof evidence === 'string' ? evidence.split('\n') : [])
  .map((x) => x.trim()).filter((x) => x && !/^… and \d+ more$/.test(x)).map((selector) => ({ selector }));

/**
 * pop: the page's populations ({ links, images, fields, buttons, focusables, headings, text }) that element findings
 * count against (core/extent.js). count: how many elements a finding affects; page-level rules carry none.
 */
export function analyzeStructure(c, { mobile = false, focus, axe, keyboard, pop } = {}) {
  const findings = [];
  // places: the elements the evidence names; by default one place per evidence line (a selector).
  const add = (id, severity, title, evidence, detail, count, places = linePlaces(evidence)) => suppressedBy('a11y-structure', id, axe) || findings.push(withExtent(
    { id, severity, category: 'accessibility', title, ...(evidence ? { evidence } : {}), ...(detail ? { detail } : {}), ...(places.length ? { places } : {}) },
    PAGE_LEVEL.has(id) ? null : count, populationFor(id, pop)));
  const heads = c.headings || [];
  let skipped = 0;
  heads.forEach((x, i) => { if (i && x.level > heads[i - 1].level + 1) skipped++; });
  const empty = heads.filter((x) => !String(x.text || '').trim()).length;
  const seen = new Map();
  for (const x of heads) { const k = String(x.text || '').toLowerCase().replace(/\s+/g, ' ').trim(); if (k) seen.set(k, (seen.get(k) || 0) + 1); }
  const dupes = [...seen.values()].filter((v) => v > 1).length;
  if (skipped) add('headings-skipped', 'low', `${skipped} skipped heading levels`, undefined, undefined, skipped);
  if (empty) add('headings-empty', 'medium', `${empty} empty headings`, undefined, undefined, empty);
  if (dupes) add('headings-duplicate', 'info', `${dupes} duplicate heading texts`);

  const L = c.landmarks || {};
  if (!L.hasMain) add('no-main', 'low', 'No <main> landmark');
  if ((L.mains || 0) > 1) add('multiple-main', 'medium', `${L.mains} main landmarks`);
  const indistinct = (labels = []) => labels.length >= 2 && new Set(labels.filter(Boolean)).size < labels.length;
  if (indistinct(L.navs)) add('nav-indistinct', 'low', `${L.navs.length} navigation landmarks without distinct labels`);
  if (indistinct(L.asides)) add('aside-indistinct', 'low', `${L.asides.length} complementary landmarks without distinct labels`);
  if ((L.banners || 0) > 1) add('banner-multiple', 'low', 'Multiple banner landmarks');
  if ((L.contentinfos || 0) > 1) add('contentinfo-multiple', 'low', 'Multiple contentinfo landmarks');

  if (n(c.labelInName)) add('label-in-name', 'medium', `${cnt(c.labelInName, 'control whose accessible name hides its visible label', 'controls whose accessible name hides their visible label')} (WCAG 2.5.3)`, ev(c.labelInName), undefined, n(c.labelInName), pl(c.labelInName, 'note'));
  if (n(c.httpLinks)) add('http-links', 'low', cnt(c.httpLinks, 'link uses plain HTTP', 'links use plain HTTP'), ev(c.httpLinks), undefined, n(c.httpLinks), pl(c.httpLinks, 'url'));
  if (n(c.multiText)) add('multi-text', 'info', cnt(c.multiText, 'URL linked with different text', 'URLs linked with different text'), ev(c.multiText), undefined, n(c.multiText),
    (c.multiText?.samples || []).filter((x) => x?.selector).map((x) => ({ url: x.selector, ...(x.text ? { text: x.text } : {}) })));
  if (c.noCurrent) add('no-current', 'info', 'Current page link has no aria-current');
  if (n(c.labelRefs)) add('label-refs', 'medium', cnt(c.labelRefs, 'label or description reference points to a missing id', 'label or description references point to missing ids'), ev(c.labelRefs), undefined, n(c.labelRefs), pl(c.labelRefs));
  if (n(c.ariaRefs)) add('aria-refs', 'low', cnt(c.ariaRefs, 'ARIA reference points to a missing id', 'ARIA references point to missing ids'), ev(c.ariaRefs), undefined, n(c.ariaRefs), pl(c.ariaRefs));
  if (n(c.badAlt)) add('bad-alt', 'low', cnt(c.badAlt, 'image with unhelpful alt text', 'images with unhelpful alt text'), ev(c.badAlt), undefined, n(c.badAlt), pl(c.badAlt));
  if (n(c.badAuto)) add('bad-autocomplete', 'low', `${cnt(c.badAuto, 'invalid autocomplete value', 'invalid autocomplete values')} (WCAG 1.3.5)`, ev(c.badAuto), undefined, n(c.badAuto), pl(c.badAuto, 'note'));
  if (c.resetButtons) add('reset-button', 'info', 'Reset button present');

  if (n(c.targets24)) add('targets-24', 'medium', `${cnt(c.targets24, 'target', 'targets')} smaller than 24×24 px (WCAG 2.5.8)`, ev(c.targets24), undefined, n(c.targets24), pl(c.targets24));
  if (mobile && n(c.targets44)) add('targets-44', 'info', `${cnt(c.targets44, 'target', 'targets')} under 44×44 px (advisory)`, ev(c.targets44), undefined, n(c.targets44), pl(c.targets44));
  if (n(c.smallText)) add('small-text', 'low', `${cnt(c.smallText, 'text element', 'text elements')} from 10 to under 12 px`, undefined, undefined, n(c.smallText));
  if (n(c.tinyText)) add('tiny-text', 'low', `${cnt(c.tinyText, 'text element', 'text elements')} under 10 px`, ev(c.tinyText), undefined, n(c.tinyText), pl(c.tinyText));
  if (mobile && n(c.smallFields)) add('small-fields', 'low', `${cnt(c.smallFields, 'form field', 'form fields')} under 16 px (iOS zooms in)`, ev(c.smallFields), undefined, n(c.smallFields), pl(c.smallFields));
  // A full keyboard walk measures the real order, so the DOM-inferred jump finding stays only without one.
  const walked = walkComplete(keyboard);
  if (n(c.focusJumps) && !walked) add('focus-jumps', 'low', `Focus order jumps back up the page ${n(c.focusJumps)} times`, ev(c.focusJumps), undefined, n(c.focusJumps), pl(c.focusJumps));
  if (n(c.possibleHeadings)) add('possible-heading', 'low', `${cnt(c.possibleHeadings, 'possible heading', 'possible headings')} not marked up as headings (WCAG 1.3.1)`, ev(c.possibleHeadings), undefined, n(c.possibleHeadings), pl(c.possibleHeadings));
  if (n(c.possibleLists)) add('possible-list', 'low', `${cnt(c.possibleLists, 'possible list', 'possible lists')} not marked up as lists (WCAG 1.3.1)`, ev(c.possibleLists), undefined, n(c.possibleLists), pl(c.possibleLists));
  if (n(c.vagueLinks)) add('vague-link', 'low', `${cnt(c.vagueLinks, 'link has vague text', 'links have vague text')} (WCAG 2.4.4)`, ev(c.vagueLinks), undefined, n(c.vagueLinks), pl(c.vagueLinks));
  if (n(c.justified)) add('justified-text', 'low', `${cnt(c.justified, 'long paragraph is justified', 'long paragraphs are justified')}`, ev(c.justified), undefined, n(c.justified), pl(c.justified));
  if (n(c.underlined)) add('underline-nonlink', 'low', `${cnt(c.underlined, 'underlined element is not a link', 'underlined elements are not links')}`, ev(c.underlined), undefined, n(c.underlined), pl(c.underlined));
  if (n(c.noRole)) add('no-role', 'low', cnt(c.noRole, 'focusable element without a role', 'focusable elements without a role'), ev(c.noRole), undefined, n(c.noRole), pl(c.noRole));

  const samples = Array.isArray(focus?.samples) ? focus.samples : [];
  const blind = samples.filter((s) => !(s.changed || []).length);
  const outlineDetail = Number(focus?.outlineNone) > 0 ? `Stylesheets remove the focus outline in ${focus.outlineNone} rules without a replacement.` : undefined;
  // A full keyboard walk sees every stop's real focus style, so its finding replaces the probe's sampled ones.
  if (walked) {
    // reported as kb-no-focus-style below
  } else if (samples.length >= 2 && blind.length === samples.length) {
    add('focus-none', 'medium', 'No visible focus indicator on any sampled control (WCAG 2.4.7)', blind.map((s) => s.selector).join('\n'), outlineDetail);
  } else {
    for (const s of blind) add(`focus-${s.kind}`, 'low', `${KIND_LABELS[s.kind] || s.kind} show no visible focus indicator`, s.selector, outlineDetail);
  }

  const axeOk = axe?.status === 'ok';
  const kb = analyzeKeyboard(keyboard, { focusables: c.positiveTabindex || [], clickables: c.clickables || [], focusableCount: c.focusableCount ?? keyboard?.focusableCount, nameCovered: axeOk ? c.kbAxeNamed || [] : [] });
  for (const f of kb.findings) {
    if (suppressedBy('a11y-structure', f.id, axe)) continue;
    const places = linePlaces(f.evidence);
    findings.push({ ...f, category: 'accessibility', ...(f.id === 'kb-no-focus-style' && outlineDetail ? { detail: `${f.detail} ${outlineDetail}` } : {}), ...(places.length ? { places } : {}) });
  }

  const summary = [
    { label: 'Headings', value: `${heads.length}${skipped ? ` · ${skipped} skipped` : ''}` },
    { label: 'Landmarks', value: `main ${L.mains || 0} · nav ${(L.navs || []).length} · aside ${(L.asides || []).length}` },
    { label: 'Targets', value: `${n(c.targets24)} under 24 px` },
  ];
  // The Checks reading: focus when it was probed, else the headings.
  if (!samples.length) summary[0].headline = true;
  if (samples.length) summary.push({ label: 'Focus', value: `${samples.length - blind.length} of ${samples.length} kinds visible`, headline: true, rating: blind.length === 0 ? 'good' : blind.length === samples.length ? 'poor' : 'needs-improvement' });
  if (kb.summary) summary.push(kb.summary);
  const kbData = keyboard && (Array.isArray(keyboard.stops) || keyboard.skipped || keyboard.error) ? keyboard : null;
  return { data: { ...c, mobile, keyboard: kbData, focus: samples.length ? { samples, outlineNone: Number(focus?.outlineNone) || 0 } : null, skipped, empty }, findings, summary };
}

/** The walk's unnamed stops and axe's name-rule targets, so collect() can tell which axe already reported. */
const NAME_RULES = ['button-name', 'link-name', 'input-button-name', 'aria-command-name'];
function collectArgs(ctx) {
  const axe = ctx.results?.axe;
  const kb = ctx.har?.log?._harplus?.capture?.keyboard;
  const stops = Array.isArray(kb?.stops) ? kb.stops : [];
  const bannerStops = Array.isArray(kb?.banner?.stops) ? kb.banner.stops : [];
  const allStops = [...bannerStops, ...stops];
  const base = { vague: VAGUE_LINK_WORDS };
  if (axe?.status !== 'ok' || !allStops.length) return base;
  const kbUnnamed = [...new Set(allStops.filter((s) => !s.none && !String(s.name || '').trim()).map((s) => s.sel).filter(Boolean))];
  const axeNameTargets = (axe.data?.violations || []).filter((v) => NAME_RULES.includes(v.id)).flatMap((v) => v.targets || v.samples?.map((x) => x.target) || []);
  return kbUnnamed.length && axeNameTargets.length ? { ...base, kbUnnamed, axeNameTargets } : base;
}

function run(reading, ctx) {
  if (!ctx.collected) ctx.skip('no page data');
  const hp = reading.log?._harplus || {};
  const c = ctx.collected;
  const s = ctx.results?.['a11y-basics']?.data?.stats || {};
  const pop = {
    links: s.links, images: s.images, fields: s.formFields, buttons: s.buttons,
    focusables: c.focusableCount, headings: (c.headings || []).length, text: ctx.results?.contrast?.data?.totals?.checked,
  };
  return analyzeStructure(c, { mobile: baseView(reading) === 'mobile', focus: hp.capture?.focus, axe: ctx.results?.axe, keyboard: hp.capture?.keyboard, pop });
}

function glance(r, h) {
  const d = r.data;
  const z = (b) => !(Number(b?.count) > 0);
  return h.html`<div class="glance-grid">
    <section class="card"><h4>Structure</h4>${h.checklist([
      { label: 'Heading levels in order', ok: !d.skipped },
      { label: '<main> landmark', ok: !!d.landmarks?.hasMain },
      { label: 'Labels match accessible names', ok: z(d.labelInName) },
      { label: 'References resolve', ok: z(d.labelRefs) && z(d.ariaRefs) },
      { label: 'Targets at least 24 px', ok: z(d.targets24) },
      { label: 'Focus visible', ok: !d.focus || d.focus.samples.every((s) => (s.changed || []).length) },
    ])}</section>
    ${d.focus ? h.html`<section class="card"><h4>Focus styles (forced :focus-visible)</h4>${h.table(d.focus.samples.map((s) => ({
      kind: s.kind, sample: h.html`<code>${s.selector}</code>`, changed: (s.changed || []).length ? s.changed.join(', ') : 'nothing',
    })), [{ key: 'kind', label: 'Kind' }, { key: 'sample', label: 'Sample' }, { key: 'changed', label: 'Changes on focus' }])}</section>` : ''}
  </div>`;
}

/** The walk's stops in order: number, role, name, selector and what is wrong with each; a banner's stops first (B1…). */
function keyboardOrder(k, h) {
  if (!k) return '';
  if (k.skipped) return h.sub('Keyboard order', h.html`<p class="muted">Keyboard walk: ${k.skipped}.</p>`);
  if (k.error && !Array.isArray(k.stops)) return h.sub('Keyboard order', h.html`<p class="muted">Keyboard walk failed: ${k.error}</p>`);
  const stops = k.stops || [];
  const banner = k.banner && Array.isArray(k.banner.stops) && k.banner.stops.length ? k.banner : null;
  const chip = (rating, label) => h.html`<span class="chip-r rating-${rating}">${label}</span>`;
  const rowsOf = (list, prefix = '') => list.map((s, i) => {
    const n = `${prefix}${i + 1}`;
    if (s.none && s.left) return { n, role: '', name: h.html`<em class="muted">focus left the page, then returned to stop ${prefix}1</em>`, sel: '', flags: '' };
    if (s.none) return { n, role: '', name: h.html`<em class="muted">focus lost (on the page body)</em>`, sel: '', flags: chip('needs-improvement', 'focus lost') };
    const flags = [];
    if (!s.visible) flags.push('hidden');
    else if (!s.onScreen) flags.push('off-screen');
    if (s.changed === false) flags.push('no visible focus');
    if (s.changedOn) flags.push(`focus style ${{ self: 'on its own', parent: 'on its parent', child: 'on its child' }[s.changedOn] || 'on an ancestor'}${s.changedPseudo ? ` ${s.changedPseudo}` : ''}`);
    if (Number(s.tabindex) > 0) flags.push(`positive tabindex (${s.tabindex})`);
    if (s.frame) flags.push(`inside a frame${s.focusNotChecked ? ' \u2014 not checked' : ''}${s.presses > 1 ? ` (${s.presses} presses${s.skipped ? ', then walked past' : ''})` : ''}`);
    const named = String(s.name || '').trim();
    return {
      n,
      role: s.role || s.tag || '',
      name: named ? named.slice(0, 120) : chip('poor', 'no accessible name'),
      sel: h.html`<code>${s.sel || ''}</code>`,
      flags: flags.length ? h.html`${flags.map((f) => h.html`${chip('needs-improvement', f)} `)}` : '',
    };
  });
  const cols = [{ key: 'n', label: '#' }, { key: 'role', label: 'Role' }, { key: 'name', label: 'Name' }, { key: 'sel', label: 'Element' }, { key: 'flags', label: 'Flags' }];
  const table = (rows) => h.html`<div class="kb-order">${h.table(rows, cols)}</div>`;
  const rows = rowsOf(stops);
  const secs = Number.isFinite(k.ms) ? ` ${(k.ms / 1000).toFixed(1)} s.` : '';
  const real = stops.filter((s) => !s.none).length;
  const what = banner?.consent === false ? 'Dialog open on load' : 'Cookie banner';
  const confined = k.confined && typeof k.confined === 'object' ? k.confined : null;
  return h.sub('Keyboard order', h.html`
    <p class="muted">${real} stops by pressing Tab from the top${banner ? ' of the page behind the banner' : ''}. ${ENDED_LABELS[k.ended] || ''}${k.ended === 'error' && k.error ? ` ${k.error}.` : ''}${secs}</p>
    ${confined ? h.html`<p class="muted">The walk was confined to <code>${confined.sel || ''}</code>, open on load, and could not set it aside: ${Math.max(0, (Number(confined.total) || 0) - (Number(confined.reached) || 0))} of ${Number(confined.total) || 0} focusable elements were not reached.</p>` : ''}
    ${stops.some((s) => s.frame) || banner?.stops.some((s) => s.frame) ? h.html`<p class="muted">A frame keeps focus while Tab moves through the elements inside it, so each frame is one row; the presses it took are in its flag.</p>` : ''}
    ${banner ? h.html`<h5>${what}</h5>
      <p class="muted">Focus stayed inside <code>${banner.sel || ''}</code>${banner.tool ? ` (${banner.tool})` : ''}${banner.modal ? ', a modal dialog' : ''}: ${banner.stops.filter((s) => !s.none).length} stops, numbered B1… on the Page map. ${banner.setAside ? 'HARgus set it aside for the walk below, without choosing anything, and put it back afterwards.' : 'It could not be set aside.'}</p>
      ${table(rowsOf(banner.stops, 'B'))}
      <h5>Page</h5>` : ''}
    ${rows.length ? table(rows) : h.html`<p class="muted">Tab reached no element.</p>`}`);
}
function outlineNodes(nodes, h) {
  return h.html`<ul class="outline tree">${nodes.map((n) => {
    const marks = n.issues.map((i) => h.html` <span class="chip-r rating-poor">${i === 'skipped' ? 'skipped level' : 'empty'}</span>`);
    return n.kind === 'landmark'
      ? h.html`<li class="lm"><span class="chip-r">${landmarkLabel(n)}</span>${n.children.length ? outlineNodes(n.children, h) : ''}</li>`
      : h.html`<li><span class="lvl">h${n.level}</span>${n.text || h.html`<em>(empty)</em>`}${marks}${n.children.length ? outlineNodes(n.children, h) : ''}</li>`;
  })}</ul>`;
}

/** Headings nested inside the landmarks they sit in, with empty and skipped levels in red. */
function structureOutline(d, h) {
  const tree = buildOutline(d.headings || [], d.landmarkList || []);
  if (!tree.length) return h.sub('Structure outline', h.html`<p class="muted">No headings or landmarks.</p>`);
  // Past 8 headings the whole tree folds as one, so headings never split from their landmark.
  const count = (d.headings || []).length;
  return h.sub('Structure outline', count > 8 ? h.more('Structure outline', outlineNodes(tree, h), `${count} headings`) : outlineNodes(tree, h));
}

function render(r, h) {
  const d = r.data;
  const rows = [
    ['Label not in name', d.labelInName], ['Plain HTTP links', d.httpLinks], ['URLs with different text', d.multiText],
    ['Broken label/description refs', d.labelRefs], ['Broken ARIA refs', d.ariaRefs], ['Unhelpful alt text', d.badAlt],
    ['Invalid autocomplete', d.badAuto], ['Targets under 24 px', d.targets24], ['Small form fields', d.smallFields],
    ['Focus jumps', d.focusJumps], ['Focusable without role', d.noRole],
    ['Text under 10 px', d.tinyText], ['Possible headings', d.possibleHeadings], ['Possible lists', d.possibleLists],
    ['Vague link text', d.vagueLinks], ['Justified text', d.justified], ['Underlined non-links', d.underlined],
  ].filter(([, b]) => Number(b?.count) > 0);
  // A sample is a selector and its text; plain-HTTP links carry their URL as text, and the "different text" samples are URLs.
  const sampleLine = (b, s) => (b === d.multiText ? h.html`${h.url(s.selector)} ${s.text}`
    : b === d.httpLinks ? h.html`<code>${s.selector}</code> ${h.url(s.text)}` : h.html`<code>${s.selector}</code> ${s.text}`);
  const lm = d.landmarkList || [];
  const stops = Array.isArray(d.keyboard?.stops) ? d.keyboard.stops.filter((x) => !x.none).length : null;
  // Answer first; the checklist and focus styles are the glance's, so this panel is the outline, samples and walk.
  return h.html`
    ${h.stats([
    h.stat({ label: 'Headings', value: (d.headings || []).length, note: d.skipped ? `${d.skipped} skipped` : '' }),
    h.stat({ label: 'Landmarks', value: lm.length }),
    h.stat({ label: 'Element checks failing', value: rows.length }),
    stops != null ? h.stat({ label: 'Keyboard stops', value: stops }) : '',
  ])}
    ${structureOutline(d, h)}
    ${(d.hiddenHeadings || []).length ? h.sub('Hidden headings (not counted)', h.list(d.hiddenHeadings.map((x) => `h${x.level} ${x.text || '(empty)'}`))) : ''}
    ${rows.length ? h.table(rows.map(([rule, b]) => ({ rule, count: String(b.count), samples: h.list(b.samples.map((s) => sampleLine(b, s))) })),
      [{ key: 'rule', label: 'Rule' }, { key: 'count', label: 'Count' }, { key: 'samples', label: 'Samples' }]) : h.html`<p class="muted">No structure issues.</p>`}
    ${Number(d.vagueLinks?.count) > 0 ? h.html`<p class="note">Vague link text: links that are hidden on the page are not checked.</p>` : ''}
    ${keyboardOrder(d.keyboard, h)}`;
}

collect.pageDeps = { keyPath: KEYPATH_SRC };

export default {
  id: 'a11y-structure',
  name: 'Structure',
  version: '0.1.0',
  phase: 'page',
  group: 'quality',
  area: 'accessibility',
  after: ['axe', 'a11y-basics', 'contrast'],
  description: 'Headings, landmarks, label-in-name, links, ARIA references, alt text, autocomplete, target size, focus order, focus styles and the keyboard walk.',
  tags: ['accessibility'],
  timeoutMs: 15_000,
  collect,
  collectArgs,
  run,
  glance,
  render,
};
