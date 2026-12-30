// Measured signals for one page's HTML: layout skeleton and outline, link and form share, depth and shape, plus the links a
// crawl would follow. Later steps group pages into types from these. A regex tag scanner is enough here; this is
// not a parser, and a malformed page just yields rougher numbers.

const tagRe = () => /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR_RE = new Map();
const SKELETON_TAGS = new Set(['section', 'div', 'article', 'aside', 'form', 'ul', 'table']);
const OUTLINE_TAGS = new Set(['section', 'article', 'aside', 'form', 'ul', 'ol', 'dl', 'table', 'figure', 'blockquote',
  'details', 'nav', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'img']);
const FIELD_WORDS = 5; // a visible field counts as this many words of form

// Scripts, styles and comments go before anything is measured.
function clean(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
}

function attr(attrs, name) {
  let re = ATTR_RE.get(name);
  if (!re) {
    const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|\\s)${esc}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    ATTR_RE.set(name, re);
  }
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

// Text of a fragment: tags become spaces, entities count as a space.
function textOf(fragment) {
  return fragment.replace(/<[^>]*>/g, ' ').replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi, ' ');
}

function countWords(fragment) {
  const t = textOf(fragment).trim();
  return t ? t.split(/\s+/).length : 0;
}

// Drop whole elements by name, tracking nesting of the same name.
function removeElements(html, names) {
  let out = '';
  let last = 0;
  let depth = 0;
  const tag = tagRe();
  for (let m; (m = tag.exec(html));) {
    if (!names.has(m[2].toLowerCase())) continue;
    if (!m[1]) {
      if (depth++ === 0) out += html.slice(last, m.index);
    } else if (depth > 0 && --depth === 0) {
      last = m.index + m[0].length;
    }
  }
  if (depth > 0) return out + ' '; // unclosed: the rest belongs to the element
  return out + html.slice(last);
}

// From the first <name> to the last </name>. The tag name is matched whole: <main-nav> is not <main>.
function innerOf(html, name) {
  const open = new RegExp(`<${name}(?![a-z0-9-])[^>]*>`, 'i').exec(html);
  if (!open) return null;
  const from = open.index + open[0].length;
  let close = -1;
  for (const m of html.matchAll(new RegExp(`</${name}(?![a-z0-9-])`, 'gi'))) close = m.index;
  return html.slice(from, close > from ? close : undefined);
}

// <main> if present, else <body> (or the whole page) minus header, nav and footer.
export function mainRegion(html) {
  const doc = clean(html);
  const main = innerOf(doc, 'main');
  if (main != null) return main;
  const body = innerOf(doc, 'body');
  const rest = body != null ? body : removeElements(doc, new Set(['head', 'title']));
  return removeElements(rest, new Set(['header', 'nav', 'footer']));
}

// Contents of every <name> element in a fragment (outermost only).
function elementsOf(fragment, name) {
  const parts = [];
  let depth = 0;
  let from = 0;
  const tag = tagRe();
  for (let m; (m = tag.exec(fragment));) {
    if (m[2].toLowerCase() !== name) continue;
    if (!m[1]) { if (depth++ === 0) from = m.index + m[0].length; }
    else if (depth > 0 && --depth === 0) parts.push(fragment.slice(from, m.index));
  }
  if (depth > 0) parts.push(fragment.slice(from));
  return parts;
}

function visibleFields(fragment) {
  let n = 0;
  const re = tagRe();
  for (let m; (m = re.exec(fragment));) {
    if (m[1]) continue;
    const tag = m[2].toLowerCase();
    if (tag === 'select' || tag === 'textarea') n++;
    else if (tag === 'input') {
      const type = (attr(m[3], 'type') || 'text').toLowerCase();
      if (!/^(hidden|submit|button|search)$/.test(type)) n++;
    }
  }
  return n;
}

function skeletonOf(fragment) {
  const tokens = new Set();
  const re = tagRe();
  for (let m; (m = re.exec(fragment));) {
    if (m[1] || !SKELETON_TAGS.has(m[2].toLowerCase())) continue;
    for (const t of (attr(m[3], 'class') || '').split(/\s+/)) {
      if (!t || /\d{3,}/.test(t)) continue;
      tokens.add(t.replace(/\d+/g, '#'));
    }
  }
  return [...tokens].sort();
}

// Tag paths of the structural elements ("article>h1"): the layout of a page whose markup carries no class names.
// Other elements are transparent, so wrappers neither show nor break the chain.
function outlineOf(fragment) {
  const tokens = new Set();
  const open = []; // structural ancestors, nearest last
  const re = tagRe();
  for (let m; (m = re.exec(fragment));) {
    const tag = m[2].toLowerCase();
    if (!OUTLINE_TAGS.has(tag)) continue;
    if (m[1]) {
      const at = open.lastIndexOf(tag);
      if (at >= 0) open.length = at; // a stray close tag matches nothing and is ignored
      continue;
    }
    if (tag === 'p' && open.at(-1) === 'p') open.pop(); // <p> is closed by the next <p>
    tokens.add(open.length ? `${open.at(-1)}>${tag}` : tag);
    if (tag !== 'img') open.push(tag);
  }
  return [...tokens].sort();
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function linksOf(doc, base) {
  const links = [];
  let navDepth = 0;
  const re = tagRe();
  for (let m; (m = re.exec(doc));) {
    const tag = m[2].toLowerCase();
    if (tag === 'header' || tag === 'nav') {
      navDepth = Math.max(0, navDepth + (m[1] ? -1 : 1));
    } else if (tag === 'a' && !m[1]) {
      const href = attr(m[3], 'href');
      if (href == null) continue;
      let u;
      try { u = new URL(href.trim(), base); } catch { continue; }
      if (!/^https?:$/.test(u.protocol) || u.host !== base.host) continue;
      u.hash = '';
      links.push({ url: u.href, nav: navDepth > 0 });
    }
  }
  return links;
}

function hreflangsOf(doc, base) {
  const out = [];
  const re = tagRe();
  for (let m; (m = re.exec(doc));) {
    if (m[1] || m[2].toLowerCase() !== 'link') continue;
    if (!/\balternate\b/i.test(attr(m[3], 'rel') || '') || !attr(m[3], 'hreflang')) continue;
    const href = attr(m[3], 'href');
    if (href == null) continue;
    try { out.push(new URL(href.trim(), base).href); } catch { /* skip */ }
  }
  return out;
}

export function pageSignals(html, url) {
  const doc = clean(html);
  const base = new URL(url);
  const region = mainRegion(html);

  const path = base.pathname.replace(/\/+$/, '') || '/';
  const segments = path.split('/').filter(Boolean);
  const last = segments[segments.length - 1] || '';
  const shape = last.includes('.') && !/^index\./i.test(last) ? 'file' : 'dir';

  const words = countWords(region);
  const linkWords = elementsOf(region, 'a').reduce((n, f) => n + countWords(f), 0);
  const forms = elementsOf(region, 'form');
  const formWords = forms.reduce((n, f) => n + countWords(f), 0);
  const formFields = forms.reduce((n, f) => n + visibleFields(f), 0);
  const fields = visibleFields(region);
  const total = words + fields * FIELD_WORDS;

  const titleRaw = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(doc);
  const title = titleRaw ? textOf(titleRaw[1].replace(/&amp;/gi, '&')).replace(/\s+/g, ' ').trim() : '';
  const htmlTag = /<html\b([^>]*)>/i.exec(doc);

  return {
    url: base.href,
    path,
    title,
    lang: (htmlTag && attr(htmlTag[1], 'lang')) || '',
    words,
    linkWords,
    linkShare: words ? round2(linkWords / words) : 0,
    formShare: total ? round2((formWords + formFields * FIELD_WORDS) / total) : 0,
    fields,
    depth: segments.length,
    shape,
    skeleton: skeletonOf(region),
    outline: outlineOf(region),
    hreflang: hreflangsOf(doc, base),
    links: linksOf(doc, base),
  };
}

// An empty app shell: almost no words and almost no layout structure, by class names and by outline alike (a
// class-less page with real structure is a page).
export function isShell(signals) {
  return signals.words < 40 && signals.skeleton.length < 5 && (signals.outline ?? []).length < 5;
}
