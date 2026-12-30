import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../extension/plugins/a11y-map.js';
import basics from '../extension/plugins/a11y-basics.js';
import { OVERLAP, suppressedBy } from '../extension/core/a11y-overlap.js';
import { getPlugins } from '../extension/plugins/index.js';
import { cropThumb } from '../extension/ui/report.js';
import { h } from '../extension/ui/render.js';

const im = (over = {}) => ({ sel: 'img', kind: 'img', alt: 'A red tent', name: 'A red tent', inLink: false, adjacentText: '', src: '/a.png', box: { x: 0, y: 0, w: 10, h: 10 }, ...over });
const run = (images, extra = {}, axe) => plugin.run({ log: { _harplus: {} } }, { collected: { images, doc: { w: 1000, h: 4000 }, ...extra }, results: { axe } });
const titles = (r) => r.findings.map((f) => `${f.severity}:${f.title}`);

test('registered first among the accessibility plugins; page phase, isolated, after the others', () => {
  const ids = getPlugins().map((p) => p.id);
  assert.ok(ids.includes('a11y-map'));
  assert.ok(ids.indexOf('a11y-map') < ids.indexOf('a11y-basics'));
  assert.equal(plugin.phase, 'page');
  assert.equal(plugin.area, 'accessibility');
  assert.deepEqual(plugin.after, ['axe', 'a11y-basics', 'a11y-structure', 'contrast']);
  assert.equal(plugin.world, undefined);
});

test('collect is self-contained (serialisable)', () => {
  assert.doesNotMatch(plugin.collect.toString(), /\bimport\b|altVerdict/);
});

test('findings: exact titles and severities', () => {
  const r = run([
    im({ kind: 'svg', alt: null, name: '', src: '/1' }), im({ kind: 'area', alt: null, name: '', src: '/2' }),
    im({ alt: '', name: '', inLink: true, src: '/3' }),
    im({ alt: 'image', name: 'image', src: '/4' }), im({ alt: 'graphic', name: 'graphic', src: '/5' }),
    im({ alt: 'Sale', name: 'Sale', adjacentText: 'Sale', src: '/6' }),
    im({ alt: 'x'.repeat(101), name: 'x', src: '/7' }),
    im({ alt: 'IMG_1234', name: 'x', src: '/8' }),
    im({ alt: 'Fine', name: 'Fine', src: '/9' }),
  ]);
  assert.deepEqual(titles(r), [
    'medium:2 image-like elements have no accessible name',
    'medium:1 linked image has empty alt',
    'low:2 images have suspicious alt text',
    'low:1 image repeats nearby text in its alt',
    'low:1 alt text is longer than 100 characters',
    'low:1 alt text looks like a file name',
  ]);
  assert.equal(r.data.images.length, 9);
  assert.equal(r.data.images[0].verdict, 'missing');
});

test('render: elements without an alt attribute show their name labelled, not as alt', () => {
  const out = String(plugin.render(run([im({ kind: 'svg', alt: null, name: 'Partner' })]), h, {}));
  assert.match(out, /<em>name:<\/em> “Partner”/);
});

test('clean page: no findings', () => assert.deepEqual(titles(run([im()])), []));

test('an <img> without alt is a11y-basics\' finding: with axe absent there is exactly one no-alt finding', () => {
  assert.deepEqual(titles(run([im({ alt: null, name: '' })], {}, undefined)), []);
  assert.equal(run([im({ alt: null, name: '' })]).data.images[0].verdict, 'missing', 'the panel still shows it');
});

test('image-like elements without a name yield to the axe rule for their kind', () => {
  const svg = im({ kind: 'svg', alt: null, name: '' });
  assert.equal(OVERLAP.find((o) => o.ours === 'a11y-map:no-name-svg').mode, 'suppress');
  const axe = { status: 'ok', data: { violations: [], incomplete: [], passedIds: ['svg-img-alt'] } };
  assert.deepEqual(titles(run([svg], {}, axe)), []);
  assert.ok(suppressedBy('a11y-map', 'no-name-svg', axe));
  assert.deepEqual(titles(run([svg], {}, { status: 'error' })), ['medium:1 image-like element has no accessible name']);
  assert.deepEqual(titles(run([svg, im({ kind: 'area', alt: null, name: '' })], {}, axe)), ['medium:1 image-like element has no accessible name']);
});

test('render: table with quoted alt, chips, escaping, filter summary', () => {
  const r = run([im({ alt: '<b>Sale</b> “50%”', name: 'x', src: '/s' }), im({ alt: null, name: '', src: '/m' }), im({ alt: '', name: '', src: '/e' }), im({ src: '/ok' })]);
  const out = String(plugin.render(r, h, { crop: { style: '', thumb: () => h.raw('<span class="crop"></span>') } }));
  assert.match(out, /&lt;b&gt;Sale&lt;\/b&gt; “50%”/);
  assert.doesNotMatch(out, /<b>Sale<\/b>/);
  assert.match(out, /no alt/);
  assert.match(out, /empty \(decorative\)/);
  assert.match(out, /Images &amp; alt text/);
  assert.match(out, /2 ok · 1 missing · 1 decorative/);
  assert.match(out, /<span class="crop">/);
});

test('render: cap note at 1,000, and without a screenshot there are no thumbnails', () => {
  const r = run([im()], { imagesTruncated: 37 });
  const out = String(plugin.render(r, h, {}));
  assert.doesNotMatch(out, /Thumbnail/, 'no thumbnail column without a screenshot');
  assert.match(out, /37 more images not listed/);
  assert.doesNotMatch(out, /class="crop"/);
  assert.match(out, /A red tent/);
});

const shot = (over = {}) => ({ kind: 'fullpage', mimeType: 'image/webp', data: 'QUJD', cssWidth: 1000, cssHeight: 4000, scale: 0.5, ...over });
const reading = (shots) => ({ log: { _harplus: { capture: { device: 'desktop' }, screenshots: shots } } });

test('cropThumb: placement maths on a 1000x4000 shot at scale 0.5', () => {
  const out = String(cropThumb(reading([shot()]), { x: 100, y: 200, w: 50, h: 50 }));
  const k = 96 / 50;
  assert.match(out, /^<span class="crop"/);
  assert.match(out, /background-image:url\(data:image\/webp;base64,QUJD\)/);
  assert.ok(out.includes(`background-size:${1000 * k}px ${4000 * k}px`), out);
  assert.ok(out.includes(`background-position:-${100 * k}px -${200 * k}px`), out);
  assert.match(out, /width:96px;height:96px/);
});

test('cropThumb: non-square boxes keep their aspect; outside the shot gives a placeholder', () => {
  assert.match(String(cropThumb(reading([shot()]), { x: 0, y: 0, w: 200, h: 100 })), /width:96px;height:48px/);
  const out = String(cropThumb(reading([shot({ truncated: true })]), { x: 10, y: 5000, w: 50, h: 50 }));
  assert.match(out, /below the captured height/);
  assert.doesNotMatch(out, /background-image/);
  assert.match(String(cropThumb(reading([shot()]), { x: 5000, y: 10, w: 50, h: 50 })), /outside the captured width \(carousel or scroller\)/);
  assert.match(String(cropThumb(reading([]), { x: 0, y: 0, w: 5, h: 5 })), /not in screenshot/);
  assert.match(String(cropThumb(reading([shot()]), { x: 0, y: 0, w: 0, h: 0 })), /not in screenshot/);
});

test('axe absent: one <img> without alt gives exactly one no-alt finding across a11y-basics and a11y-map', () => {
  const b = basics.run({ log: { _harplus: {} } }, { collected: { rules: [{ id: 'image-alt', impact: 'critical', help: 'Images without an alt attribute', count: 1, samples: [] }], stats: {} }, results: {} });
  const m = run([im({ alt: null, name: '' })]);
  const noAlt = [...b.findings, ...m.findings].filter((f) => /alt|accessible name/i.test(f.title));
  assert.equal(noAlt.length, 1, noAlt.map((f) => f.title).join(' | '));
});

test('render: truncation says why, and "at least" when the hidden ones were not all checked', () => {
  const t = (extra) => String(plugin.render(run([im()], extra), h, {}));
  assert.match(t({ imagesTruncated: 5, truncatedReason: 'cap' }), /5 more images not listed: the page has more than 1,000 images/);
  assert.match(t({ imagesTruncated: 5, truncatedReason: 'time', truncatedExact: false }), /At least 5 more images not listed: the image scan stopped after 1\.5 s/);
});

test('render: alt "" with a name shows both', () => {
  assert.match(String(plugin.render(run([im({ alt: '', name: 'Logo' })]), h, {})), /alt "" · name:<\/em> “Logo”/);
});

test('extent: each finding counts its images out of every image on the page', () => {
  const long = 'A very long description '.repeat(6);
  const imgs = Array.from({ length: 30 }, (_, i) => im({ sel: `img.i${i}`, src: `/${i}.png`, alt: i < 4 ? long : `Photo ${i} of a red tent`, name: i < 4 ? long : `Photo ${i} of a red tent` }));
  const f = run(imgs).findings.find((x) => x.id === 'long-alt');
  assert.deepEqual([f.count, f.of, f.unit], [4, 30, 'images']);
});

test('places: every flagged image (not only the 5 in evidence) with its alt text or name', () => {
  const imgs = Array.from({ length: 7 }, (_, i) => im({ sel: `img.s${i}`, src: `/${i}.png`, alt: 'image', name: 'image' }));
  const svg = im({ sel: 'svg.logo', kind: 'svg', alt: null, name: '' });
  const r = run([...imgs, svg]);
  const susp = r.findings.find((x) => x.id === 'suspicious-alt');
  assert.equal(susp.evidence, 'img.s0\nimg.s1\nimg.s2\nimg.s3\nimg.s4');
  assert.equal(susp.places.length, 7);
  assert.deepEqual(susp.places[6], { selector: 'img.s6', text: 'image' });
  assert.deepEqual(r.findings.find((x) => x.id === 'no-name').places, [{ selector: 'svg.logo' }], 'no text when there is none');
  const many = Array.from({ length: 250 }, (_, i) => im({ sel: `img.m${i}`, src: `/m${i}.png`, alt: 'photo', name: 'photo' }));
  assert.equal(run(many).findings.find((x) => x.id === 'suspicious-alt').places.length, 200, 'capped at 200');
  const noSel = run([im({ sel: '', alt: 'image', name: 'image', src: '/n1' }), im({ sel: 'img.k', alt: 'image', name: 'image', src: '/n2' })]).findings[0];
  assert.deepEqual(noSel.places, [{ selector: 'img.k', text: 'image' }], 'an image without a selector is no place');
  assert.equal(run([im({ sel: '', alt: 'image', name: 'image' })]).findings[0].places, undefined, 'none at all: no places field');
});

test('odd values: alt text with "<" and a very long selector stay as they are in places, escaped when drawn', () => {
  const sel = `body > ${'div.c > '.repeat(80)}img`;
  const alt = `<script>x</script> ${'word '.repeat(30)}`;
  const f = run([im({ sel, alt, name: alt })]).findings.find((x) => x.id === 'long-alt');
  assert.deepEqual(f.places, [{ selector: sel, text: alt }]);
  const drawn = String(h.places(f.places));
  assert.doesNotMatch(drawn, /<script>/);
  assert.match(drawn, /&lt;script&gt;/);
});

test('render: the answer first (images, to check); headline reads on its own', () => {
  const r = run([im({ alt: 'image', name: 'image' }), im({ src: '/ok' }), im({ alt: '', name: '', src: '/e' })]);
  const out = String(plugin.render(r, h, {}));
  assert.ok(out.indexOf('class="stats"') < out.indexOf('Images &amp; alt text'));
  assert.match(out, /Images<\/span><div class="stat-value">3/);
  assert.match(out, /To check<\/span><div class="stat-value">1/);
  const head = r.summary.find((s) => s.headline);
  assert.equal(`${head.label} ${head.value}`, 'Images 3 · 1 to check');
  assert.doesNotMatch(String(plugin.render(run([]), h, {})), /class="stats"/, 'no stats without images');
});

test('rule ids: one finding per verdict, each a reference key, no subject', async () => {
  const { REFERENCE } = await import('../extension/core/a11y-reference.js');
  const { assertRuleIds } = await import('./helpers.mjs');
  const r = run([
    im({ kind: 'svg', alt: null, name: '', src: '/1' }), im({ kind: 'area', alt: null, name: '', src: '/2' }),
    im({ alt: '', name: '', inLink: true, src: '/3' }), im({ alt: 'image', name: 'image', src: '/4' }),
    im({ alt: 'Sale', name: 'Sale', adjacentText: 'Sale', src: '/6' }), im({ alt: 'x'.repeat(101), name: 'x', src: '/7' }),
    im({ alt: 'IMG_1234', name: 'x', src: '/8' }),
  ]);
  assert.deepEqual(r.findings.map((f) => f.id), ['no-name', 'linked-empty-alt', 'suspicious-alt', 'redundant-alt', 'long-alt', 'filename-alt']);
  assertRuleIds(r.findings, 'a11y-map');
  for (const f of r.findings) assert.ok(Object.hasOwn(REFERENCE, f.id), f.id);
});

test('supersedes a11y-structure:bad-alt without mutating ctx.results and omits bad-alt from marks', () => {
  const st = { id: 'a11y-structure', status: 'ok', findings: [{ id: 'bad-alt', severity: 'low', title: '1 image with unhelpful alt text', evidence: 'img.a' }, { id: 'no-main', severity: 'low', title: 'No <main> landmark' }] };
  const results = { 'a11y-structure': st };
  const r = plugin.run({ log: { _harplus: {} } }, { collected: { images: [im({ sel: 'img.a' })], doc: { w: 1000, h: 4000 }, boxes: [['img.a', { x: 0, y: 0, w: 10, h: 10 }]] }, results });
  assert.deepEqual(r.supersedes, ['a11y-structure:bad-alt']);
  assert.deepEqual(st.findings.map((f) => f.id), ['bad-alt', 'no-main'], 'a11y-structure findings are not mutated');
  assert.ok(!r.data.marks.some((m) => m.ruleId === 'bad-alt'), 'bad-alt does not leak into Page map marks');
});

test('collect: path() escapes React useId() ids and Tailwind class tokens with CSS.escape', () => {
  const esc = (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  const mkEl = (tag, { id = '', classes = [], parent = null, alt = 'Photo' } = {}) => ({
    nodeType: 1, localName: tag, tagName: tag.toUpperCase(), id, classList: classes, parentElement: parent,
    currentSrc: '/a.png', childNodes: [],
    getAttribute: (k) => (k === 'alt' ? alt : k === 'src' ? '/a.png' : null),
    hasAttribute: (k) => k === 'alt',
    closest: () => null, querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 40 }),
  });
  const wrap = mkEl('div', { classes: ['hover:opacity-80', 'w-1/2'] });
  const img1 = mkEl('img', { id: ':r0:', parent: wrap });
  const img2 = mkEl('img', { classes: ['aspect-[4/3]'], parent: wrap });
  const saved = { document: globalThis.document, CSS: globalThis.CSS, refBoxes: globalThis.refBoxes, scrollX: globalThis.scrollX, scrollY: globalThis.scrollY };
  globalThis.CSS = { escape: esc };
  globalThis.refBoxes = () => [];
  globalThis.scrollX = 0; globalThis.scrollY = 0;
  globalThis.document = {
    documentElement: { scrollWidth: 1000, scrollHeight: 1000 },
    body: { scrollWidth: 1000, scrollHeight: 1000 },
    getElementById: () => null, querySelector: () => null,
    querySelectorAll: (s) => (s.startsWith('img,') ? [img1, img2] : []),
  };
  try {
    const c = plugin.collect({ sels: [] });
    assert.equal(c.images[0].sel, 'img#\\:r0\\:');
    assert.equal(c.images[1].sel, 'div.hover\\:opacity-80.w-1\\/2 > img.aspect-\\[4\\/3\\]');
  } finally {
    Object.assign(globalThis, saved);
  }
});
