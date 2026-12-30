// Page types for one site: pages whose layout skeletons are alike form a type, the rest are one-of-a-kind pages.
// Grouping uses the skeleton (or the outline, for pages without class names) alone; kind, names and the start page's
// language versions are read around it. Every step sorts by path first, so the same pages in any order give the same
// result.

import { isShell } from './page-signals.js';

export const THRESHOLD = 0.6; // pages at least this alike are one type (single-link)
// Two types (2+ pages each) this alike are one: on kla.com the five /solutions pages form 3 + 2 at THRESHOLD and
// link at 0.50 across, while no lone page joins a type below 0.53 by mistake, and other types link at 0.28 or less.
const TYPE_THRESHOLD = 0.45;
const LANGUAGE_SEGMENT = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;
const TITLE_SEPARATORS = / \| | - | – | — | · | : /;

export function similarity(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  const union = A.size + B.size - shared;
  return union ? shared / union : 0;
}

// Pages with almost no class names are compared by their structural outline instead of their class skeleton.
const SPARSE_CLASSES = 5;

export function pageSimilarity(a, b) {
  if (a.skeleton.length < SPARSE_CLASSES && b.skeleton.length < SPARSE_CLASSES) return similarity(a.outline ?? [], b.outline ?? []);
  return similarity(a.skeleton, b.skeleton);
}

function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
}

// One spelling per page: no fragment, no trailing slash.
function urlKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.origin + (u.pathname.replace(/\/+$/, '') || '/') + u.search;
  } catch {
    return String(url ?? '').trim().split('#')[0].replace(/\/+$/, '');
  }
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function kindOf(pages) {
  if (!pages.length) return null;
  const at = (k) => median(pages.map((p) => p[k]));
  if (at('formShare') >= 0.5) return 'form';
  if (at('linkShare') >= 0.35) return 'section';
  if (at('words') >= 300 && at('linkShare') < 0.2) return 'content';
  return null;
}

export function trimSiteName(title, homeTitle) {
  const home = new Set(String(homeTitle || '').split(TITLE_SEPARATORS).map((s) => s.trim()).filter(Boolean));
  const left = String(title || '').split(TITLE_SEPARATORS).map((s) => s.trim()).filter((s) => s && !home.has(s));
  return left.length ? left.join(' – ') : String(title || '');
}

function titleCase(segment) {
  return segment.split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

// "en" of "en-GB"; '' when the page names no language.
const primaryLang = (lang) => String(lang || '').trim().toLowerCase().split(/[-_]/)[0];

function segmentsOf(path) {
  return path.split('/').filter(Boolean);
}

function typeName(members, kind) {
  const all = members.map((p) => segmentsOf(p.path));
  const shared = [];
  for (let i = 0; all.every((s) => i < s.length && s[i] === all[0][i]); i++) shared.push(all[0][i]);
  let base;
  if (shared.length) {
    base = shared.map(titleCase).join(' › ');
  } else {
    const counts = new Map();
    for (const s of all) if (s[0]) counts.set(s[0], (counts.get(s[0]) || 0) + 1);
    const [first] = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] || [''];
    base = titleCase(first);
  }
  return kind ? `${base} · ${kind} pages` : base;
}

// The member most like the rest; ties → shortest path, then alphabetical.
function exampleOf(members) {
  let best = null;
  for (const p of members) {
    const others = members.filter((q) => q !== p);
    const mean = others.length ? others.reduce((n, q) => n + pageSimilarity(p, q), 0) / others.length : 0;
    if (!best || mean > best.mean || (mean === best.mean && (p.path.length < best.p.path.length
      || (p.path.length === best.p.path.length && p.path < best.p.path)))) best = { p, mean };
  }
  return best.p.url;
}

function row(members, name) {
  const kind = kindOf(members);
  return {
    id: members[0].path,
    name: name ?? typeName(members, kind),
    kind,
    members: members.map((p) => p.url),
    example: exampleOf(members),
  };
}

function unionFind(n) {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const join = (i, j) => { const a = find(i), b = find(j); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  return { find, join };
}

// Groups of page indexes (pages sorted by path), each group in path order.
function groupsOf(pages, find) {
  const groups = new Map();
  pages.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) || []), i]); });
  return [...groups.values()];
}

// Single-link at THRESHOLD, then types that link at TYPE_THRESHOLD join each other.
function cluster(pages) {
  const sim = pages.map((a) => pages.map((b) => pageSimilarity(a, b)));
  const pass1 = unionFind(pages.length);
  for (let i = 0; i < pages.length; i++) {
    for (let j = i + 1; j < pages.length; j++) if (sim[i][j] >= THRESHOLD) pass1.join(i, j);
  }
  const types = groupsOf(pages, pass1.find).filter((g) => g.length > 1);
  const pass2 = unionFind(pages.length);
  for (const g of types) for (const i of g) pass2.join(g[0], i);
  for (let a = 0; a < types.length; a++) {
    for (let b = a + 1; b < types.length; b++) {
      if (types[a].some((i) => types[b].some((j) => sim[i][j] >= TYPE_THRESHOLD))) pass2.join(types[a][0], types[b][0]);
    }
  }
  return groupsOf(pages, pass2.find).map((g) => g.map((i) => pages[i]));
}

export function groupPages(pages, { start }) {
  const startKey = urlKey(start);
  const sorted = [...pages].sort(byPath);
  let startPath = '/';
  try { startPath = new URL(start).pathname.replace(/\/+$/, '') || '/'; } catch { /* malformed start URL */ }
  const home = sorted.find((p) => urlKey(p.url) === startKey)
    || { url: start, path: startPath, title: '', words: 0, linkShare: 0, formShare: 0, skeleton: [], hreflang: [] };
  const rest = sorted.filter((p) => p !== home && urlKey(p.url) !== startKey);

  // A language version looks like the start page and shows it is another language: the start page lists it as
  // hreflang, or its path is a language code and its lang differs. /faq or /pro with the start page's lang is a page.
  const hreflang = new Set((home.hreflang || []).map(urlKey));
  const otherLang = (p) => !!primaryLang(p.lang) && !!primaryLang(home.lang) && primaryLang(p.lang) !== primaryLang(home.lang);
  const isLanguageVersion = (p) => pageSimilarity(p, home) >= THRESHOLD
    && (hreflang.has(urlKey(p.url)) || (segmentsOf(p.path).length === 1 && LANGUAGE_SEGMENT.test(segmentsOf(p.path)[0]) && otherLang(p)));
  const languages = rest.filter(isLanguageVersion);
  const startRow = { ...row([home], home.title || titleCase(segmentsOf(home.path).at(-1) || '') || home.path), languageVersions: languages.map((p) => p.url) };

  const shell = rest.filter(isShell).length > rest.length / 2;
  if (shell) return { start: startRow, types: [], singles: [], shell };

  const groups = cluster(rest.filter((p) => !languages.includes(p)));
  const types = groups.filter((g) => g.length > 1).map((g) => row(g))
    .sort((a, b) => b.members.length - a.members.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const singles = groups.filter((g) => g.length === 1)
    .map(([p]) => row([p], trimSiteName(p.title, home.title) || titleCase(segmentsOf(p.path).at(-1) || '')));
  return { start: startRow, types, singles, shell };
}
