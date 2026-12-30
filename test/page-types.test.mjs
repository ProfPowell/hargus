import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pageSignals } from '../extension/core/page-signals.js';
import { similarity, pageSimilarity, groupPages, kindOf, trimSiteName, THRESHOLD } from '../extension/core/page-types.js';

// Signals for a synthetic page; content-kind defaults unless `extra` says otherwise.
function sig(path, skeleton, extra = {}) {
  const segments = path.split('/').filter(Boolean);
  return {
    url: 'https://s.test' + path, path, title: (segments.at(-1) || 'Home') + ' | S', lang: 'en',
    words: 400, linkWords: 40, linkShare: 0.1, formShare: 0, fields: 0,
    depth: segments.length, shape: 'dir', skeleton, outline: skeleton, hreflang: [], links: [], ...extra,
  };
}

test('similarity is Jaccard; two empty skeletons are not alike', () => {
  assert.equal(similarity(['a', 'b'], ['b', 'c']), 1 / 3);
  assert.equal(similarity([], []), 0);
  assert.equal(THRESHOLD, 0.6);
});
test('same skeleton groups; different skeleton is a single; order and example are stable', () => {
  const pages = [sig('/', ['home']), sig('/p/a', ['x','y','z']), sig('/p/b', ['x','y','z','w']), sig('/p/c', ['x','y','z']), sig('/about', ['q','r'])];
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.types.map((t) => [t.id, t.members.length, t.example]), [['/p/a', 3, 'https://s.test/p/a']]);
  assert.deepEqual(g.singles.map((s) => s.id), ['/about']);
  assert.deepEqual(groupPages([...pages].reverse(), { start: 'https://s.test/' }), g);
  assert.equal(g.start.id, '/');
  assert.deepEqual(g.start.members, ['https://s.test/']);
});
test('types order largest first then by id; singles by path', () => {
  const pages = [sig('/', ['home']), sig('/z/1', ['a']), sig('/z/2', ['a']), sig('/b/1', ['b']), sig('/b/2', ['b']),
    sig('/c/1', ['c']), sig('/c/2', ['c']), sig('/c/3', ['c']), sig('/y', ['y']), sig('/x', ['x'])];
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.types.map((t) => t.id), ['/c/1', '/b/1', '/z/1']);
  assert.deepEqual(g.singles.map((s) => s.id), ['/x', '/y']);
});
test('two types that are moderately alike merge; a lone page needs the full threshold', () => {
  // A and B are alike within (1.0) and across at 0.5; the lone page sits at 0.545 to C.
  const a = ['s1', 's2', 's3', 's4', 'a1', 'a2'], b = ['s1', 's2', 's3', 's4', 'b1', 'b2'];
  const c = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'], lone = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'l1', 'l2', 'l3', 'l4', 'l5'];
  const pages = [sig('/', ['home']), sig('/a1', a), sig('/a2', a), sig('/b1', b), sig('/b2', b), sig('/c1', c), sig('/c2', c), sig('/lone', lone)];
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.types.map((t) => [t.id, t.members.length]), [['/a1', 4], ['/c1', 2]]);
  assert.deepEqual(g.singles.map((s) => s.id), ['/lone']);
});
test('language versions fold under the start page', () => {
  const g = groupPages([sig('/', ['h','i','j']), sig('/ja', ['h','i','j'], { lang: 'ja' }), sig('/zh-hans', ['h','i','j'], { lang: 'zh-Hans' }), sig('/blog', ['h','i','j'])], { start: 'https://s.test/' });
  assert.deepEqual(g.start.languageVersions, ['https://s.test/ja', 'https://s.test/zh-hans']);
  assert.deepEqual(g.singles.map((s) => s.id), ['/blog']);   // "blog" is not a language code
});
test('hreflang names a language version; a different layout is never one', () => {
  const start = sig('/', ['h','i','j'], { hreflang: ['https://s.test/deutsch', 'https://s.test/fr'] });
  const g = groupPages([start, sig('/deutsch', ['h','i','j']), sig('/fr', ['q'])], { start: 'https://s.test/' });
  assert.deepEqual(g.start.languageVersions, ['https://s.test/deutsch']);
  assert.deepEqual(g.singles.map((s) => s.id), ['/fr']);
});
test('kindOf uses medians and form share, not field count', () => {
  assert.equal(kindOf([sig('/a', [], { words: 900, linkShare: 0.02, formShare: 0.1, fields: 25 })]), 'content');
  assert.equal(kindOf([sig('/a', [], { words: 120, linkShare: 0.5, formShare: 0 })]), 'section');
  assert.equal(kindOf([sig('/a', [], { words: 80, linkShare: 0.1, formShare: 0.7 })]), 'form');
  assert.equal(kindOf([sig('/a', [], { words: 150, linkShare: 0.25, formShare: 0 })]), null);
  assert.equal(kindOf([sig('/a', [], { linkShare: 0.5 }), sig('/b', [], { linkShare: 0.4 }), sig('/c', [], { linkShare: 0.1 })]), 'section');
});
test('names: shared path for types, trimmed title for singles', () => {
  assert.equal(trimSiteName('Locations | KLA', 'KLA | Leaders in Process Control & Yield Management'), 'Locations');
  assert.equal(trimSiteName('KLA', 'KLA | Leaders'), 'KLA');
  assert.equal(trimSiteName('Etch – Products — KLA', 'KLA'), 'Etch – Products');
  // type of /products/chip-manufacturing/{etch,metrology}, content kind:
  const g2 = groupPages([sig('/', ['home'], { title: 'KLA | Leaders' }), sig('/products/chip-manufacturing/etch', ['x','y','z']),
    sig('/products/chip-manufacturing/metrology', ['x','y','z'])], { start: 'https://s.test/' });
  assert.equal(g2.types[0].name, 'Products › Chip Manufacturing · content pages');
  assert.equal(g2.types[0].kind, 'content');
  const g3 = groupPages([sig('/', ['home'], { title: 'KLA | Leaders' }), sig('/careers/events', ['e'], { words: 150, linkShare: 0.25 }),
    sig('/company/events', ['e'], { words: 150, linkShare: 0.25 }), sig('/company/x', ['e'], { words: 150, linkShare: 0.25 }),
    sig('/locations', ['l'], { title: 'Locations | KLA' }), sig('/vision', ['v'], { title: '' })], { start: 'https://s.test/' });
  assert.equal(g3.types[0].name, 'Company');     // no shared prefix, commonest first segment, no kind
  assert.deepEqual(g3.singles.map((s) => s.name), ['Locations', 'Vision']);
});
test('a site of empty shells is reported, not grouped', () => {
  const g = groupPages([sig('/', ['root']), ...['a','b','c'].map((p) => sig('/' + p, ['root'], { words: 3 }))], { start: 'https://s.test/' });
  assert.deepEqual([g.shell, g.types.length, g.singles.length], [true, 0, 0]);
});

test('kla.com groups as the user judged', () => {
  const { origin, pages, expected } = JSON.parse(readFileSync(new URL('./fixtures/site-types-kla.json', import.meta.url)));
  const g = groupPages(pages, { start: origin + '/' });
  const paths = (row) => row.members.map((u) => new URL(u).pathname.replace(/\/$/, '') || '/');
  assert.deepEqual(g.start.languageVersions.map((u) => new URL(u).pathname), expected.languageVersions);
  for (const want of expected.types) {
    const row = g.types.find((t) => want.includes.every((p) => paths(t).includes(p)));
    assert.ok(row, `one type holds ${want.includes[0]} …`);
    assert.equal(row.members.length, want.size);
  }
  assert.equal(g.types.length, expected.types.length);
  assert.equal(g.singles.length, expected.singles);
  for (const p of expected.singlesInclude) assert.ok(g.singles.some((s) => s.id === p), p);
  assert.equal(g.shell, false);
  const shuffled = [...pages].sort((a, b) => (a.words * 7919 % 101) - (b.words * 7919 % 101));
  assert.deepEqual(groupPages(shuffled, { start: origin + '/' }), g);
});

test('class-less pages with the same layout form a type', () => {
  const article = (t) => `<html><head><title>${t}</title></head><body><header><nav><a href="/">Home</a></nav></header><main><article><h1>${t}</h1>${'<p>' + 'word '.repeat(120) + '</p>'.repeat(3)}</article></main></body></html>`;
  const listing = '<html><head><title>Blog</title></head><body><main><h1>Blog</h1><ul><li><a href="/blog/a">A</a></li><li><a href="/blog/b">B</a></li><li><a href="/blog/c">C</a></li></ul></main></body></html>';
  const home = '<html><head><title>Home</title></head><body><main><section><h2>Welcome</h2><p>hello there</p></section><section><h2>More</h2><img src="x.png" alt=""></section></main></body></html>';
  const pages = [pageSignals(home, 'https://s.test/'), pageSignals(listing, 'https://s.test/blog'), ...['a', 'b', 'c'].map((p) => pageSignals(article(p), `https://s.test/blog/${p}`))];
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.types.map((t) => [t.id, t.members.length]), [['/blog/a', 3]]);
  assert.deepEqual(g.singles.map((s) => s.id), ['/blog']);
});

test('pageSimilarity: outline only when both pages are sparse in classes', () => {
  const a = { skeleton: [], outline: ['article', 'article>h1'] };
  const b = { skeleton: ['x'], outline: ['article', 'article>h1'] };
  const c = { skeleton: ['a', 'b', 'c', 'd', 'e'], outline: ['article', 'article>h1'] };
  assert.equal(pageSimilarity(a, b), 1);
  assert.equal(pageSimilarity(a, c), 0);
  assert.equal(pageSimilarity({ skeleton: [] }, { skeleton: [] }), 0);
});

// ---- Template-heavy sites (final review, I6) ----

const words = (n) => 'word '.repeat(n);
const doc = (title, body, lang = 'en') => `<html lang="${lang}"><head><title>${title}</title></head><body>${body}</body></html>`;
const typesOf = (g) => g.types.map((t) => t.members.map((u) => new URL(u).pathname));

test('a path that looks like a language code is a language version only with another lang, or hreflang', () => {
  const layout = (lang) => doc('Acme', `<main><div class="hero wide"><h1>Acme</h1><p>${words(60)}</p></div><div class="features grid"><section class="feature">${words(30)}</section></div><div class="cta band">${words(10)}</div></main>`, lang);
  const pages = [['/', 'en'], ['/faq', 'en'], ['/pro', 'en'], ['/ja', 'ja'], ['/de', 'en-US'], ['/fr', '']].map(([path, lang]) => pageSignals(layout(lang), `https://s.test${path}`));
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.start.languageVersions, ['https://s.test/ja']);
  assert.deepEqual(typesOf(g), [['/de', '/faq', '/fr', '/pro']], 'the same lang (or none) is an ordinary page');
  // en-GB against en is one language: the primary subtag decides.
  const gb = groupPages([pageSignals(layout('en'), 'https://s.test/'), pageSignals(layout('en-GB'), 'https://s.test/uk')], { start: 'https://s.test/' });
  assert.deepEqual(gb.start.languageVersions, []);
});

test('class-less pages with real structure are not empty shells, however few their words', () => {
  const gallery = (t) => doc(t, `<main><h1>${t}</h1><figure><img src="a.jpg" alt=""><figcaption>One</figcaption></figure><figure><img src="b.jpg" alt=""></figure><h2>More</h2><p>See also</p><ul><li><a href="/">Home</a></li></ul></main>`);
  const article = (t) => doc(t, `<main><article><h1>${t}</h1><p>${words(200)}</p></article></main>`);
  const pages = [pageSignals(doc('Home', `<main><h1>Home</h1><p>${words(50)}</p></main>`), 'https://s.test/'),
    ...['a', 'b', 'c'].map((p) => pageSignals(gallery(p), `https://s.test/gallery/${p}`)),
    ...['x', 'y'].map((p) => pageSignals(article(p), `https://s.test/posts/${p}`))];
  assert.ok(pages[1].words < 40 && pages[1].skeleton.length === 0, 'a gallery page is short and class-less');
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.equal(g.shell, false);
  assert.deepEqual(typesOf(g), [['/gallery/a', '/gallery/b', '/gallery/c'], ['/posts/x', '/posts/y']]);
});

test('groupPages handles malformed hreflang and page URLs without throwing', () => {
  const start = sig('/', ['h', 'i', 'j'], { hreflang: ['not a valid url', '', 'https://s.test/de'] });
  const pages = [start, sig('/de', ['h', 'i', 'j']), { ...sig('/bad', ['q', 'r']), url: '::not-a-url::' }];
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.start.languageVersions, ['https://s.test/de']);
  assert.deepEqual(g.singles.map((s) => s.id), ['/bad']);
  // Malformed start URL also does not throw
  const g2 = groupPages([], { start: 'not a valid start url' });
  assert.equal(g2.start.id, '/');
});
