import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, { analyzeStructure } from '../extension/plugins/a11y-structure.js';
import { focusChanges, FOCUS_KINDS, KIND_LABELS } from '../extension/core/focus.js';
import { getPlugins } from '../extension/plugins/index.js';
import { h } from '../extension/ui/render.js';

const none = { count: 0, samples: [] };
const bag = (n) => ({ count: n, samples: Array.from({ length: Math.min(n, 5) }, (_, i) => ({ selector: `x${i}`, text: 't' })) });
const base = (over = {}) => ({
  headings: [{ level: 1, text: 'Home', selector: 'h1' }], hiddenHeadings: [],
  landmarks: { mains: 1, hasMain: true, navs: ['Main'], asides: [], banners: 1, contentinfos: 1 },
  labelInName: none, httpLinks: none, multiText: none, noCurrent: 0, labelRefs: none, ariaRefs: none,
  badAlt: none, badAuto: none, resetButtons: 0, targets24: none, targets44: none, smallText: { count: 0 },
  smallFields: none, focusJumps: none, noRole: none, ...over,
});
const t = (r) => r.findings.map((f) => `${f.severity}:${f.title}`);

test('registered after contrast; page phase, Accessibility', () => {
  const ids = getPlugins().map((p) => p.id);
  assert.equal(ids.indexOf('a11y-structure'), ids.indexOf('contrast') + 1);
  assert.equal(plugin.phase, 'page');
  assert.equal(plugin.area, 'accessibility');
});

test('clean page: no findings', () => {
  assert.deepEqual(t(analyzeStructure(base())), []);
});

test('headings: skipped, empty, duplicates; hidden headings ignored', () => {
  const r = analyzeStructure(base({
    headings: [{ level: 1, text: 'Home' }, { level: 3, text: 'Deep' }, { level: 2, text: '' }, { level: 2, text: 'deep ' }],
    hiddenHeadings: [{ level: 5, text: 'menu' }],
  }));
  assert.deepEqual(t(r), ['low:1 skipped heading levels', 'medium:1 empty headings', 'info:1 duplicate heading texts']);
});

test('landmarks', () => {
  assert.deepEqual(t(analyzeStructure(base({ landmarks: { mains: 0, hasMain: false, navs: [], asides: [], banners: 0, contentinfos: 0 } }))), ['low:No <main> landmark']);
  assert.deepEqual(t(analyzeStructure(base({ landmarks: { mains: 2, hasMain: true, navs: ['', ''], asides: ['a', 'a'], banners: 2, contentinfos: 2 } }))), [
    'medium:2 main landmarks', 'low:2 navigation landmarks without distinct labels', 'low:2 complementary landmarks without distinct labels',
    'low:Multiple banner landmarks', 'low:Multiple contentinfo landmarks',
  ]);
  assert.deepEqual(t(analyzeStructure(base({ landmarks: { mains: 1, hasMain: true, navs: ['Main', 'Footer'], asides: [], banners: 1, contentinfos: 1 } }))), []);
});

test('names, links, references, alt, autocomplete, reset', () => {
  const r = analyzeStructure(base({
    labelInName: bag(2), httpLinks: bag(3), multiText: bag(1), noCurrent: 1, labelRefs: bag(1), ariaRefs: bag(2),
    badAlt: bag(4), badAuto: bag(1), resetButtons: 1,
  }));
  assert.deepEqual(t(r), [
    'medium:2 controls whose accessible name hides their visible label (WCAG 2.5.3)',
    'low:3 links use plain HTTP', 'info:1 URL linked with different text', 'info:Current page link has no aria-current',
    'medium:1 label or description reference points to a missing id', 'low:2 ARIA references point to missing ids',
    'low:4 images with unhelpful alt text', 'low:1 invalid autocomplete value (WCAG 1.3.5)', 'info:Reset button present',
  ]);
  assert.equal(r.findings[0].evidence, 'x0\nx1');
});

test('targets and small text; mobile-only advisories', () => {
  const c = base({ targets24: bag(3), targets44: bag(9), smallText: { count: 12 }, smallFields: bag(2) });
  assert.deepEqual(t(analyzeStructure(c)), ['medium:3 targets smaller than 24×24 px (WCAG 2.5.8)', 'low:12 text elements from 10 to under 12 px']);
  assert.deepEqual(t(analyzeStructure(c, { mobile: true })), [
    'medium:3 targets smaller than 24×24 px (WCAG 2.5.8)', 'info:9 targets under 44×44 px (advisory)',
    'low:12 text elements from 10 to under 12 px', 'low:2 form fields under 16 px (iOS zooms in)',
  ]);
});

test('focus order and role-less focusables', () => {
  assert.deepEqual(t(analyzeStructure(base({ focusJumps: bag(2), noRole: bag(1) }))), ['low:Focus order jumps back up the page 2 times', 'low:1 focusable element without a role']);
});

test('focus styles: none at all → one medium; some → low per kind; outline-none detail; absent → nothing', () => {
  const s = (kind, changed) => ({ kind, selector: kind, changed });
  const all = analyzeStructure(base(), { focus: { samples: [s('button', []), s('inline-link', [])], outlineNone: 2 } });
  assert.deepEqual(t(all), ['medium:No visible focus indicator on any sampled control (WCAG 2.4.7)']);
  assert.equal(all.findings[0].detail, 'Stylesheets remove the focus outline in 2 rules without a replacement.');
  const some = analyzeStructure(base(), { focus: { samples: [s('button', ['outline']), s('inline-link', [])], outlineNone: 0 } });
  assert.deepEqual(t(some), ['low:Inline links show no visible focus indicator']);
  assert.equal(some.findings[0].detail, undefined);
  assert.deepEqual(t(analyzeStructure(base(), { focus: { samples: [s('button', [])], outlineNone: 0 } })), ['low:Buttons show no visible focus indicator'], 'one kind is not "all"');
  assert.deepEqual(t(analyzeStructure(base(), { focus: undefined })), []);
});

test('focusChanges and kind labels', () => {
  const b = { outlineStyle: 'none', outlineWidth: '0px', outlineColor: 'rgb(0, 0, 0)', boxShadow: 'none', borderColor: 'rgb(0, 0, 0)', borderWidth: '0px', backgroundColor: 'rgba(0, 0, 0, 0)', textDecorationLine: 'none', color: 'rgb(0, 0, 0)' };
  assert.deepEqual(focusChanges(b, { ...b, outlineStyle: 'auto', outlineWidth: '1px' }), ['outline']);
  assert.deepEqual(focusChanges(b, { ...b, outlineColor: 'red' }), [], 'outline colour alone with style none is invisible');
  assert.deepEqual(focusChanges(b, { ...b, boxShadow: '0 0 0 2px blue', textDecorationLine: 'underline' }), ['box-shadow', 'underline']);
  assert.deepEqual(focusChanges(b, b), []);
  assert.deepEqual(focusChanges(undefined, b), []);
  assert.equal(FOCUS_KINDS.length, 8);
  assert.equal(KIND_LABELS.checkbox, 'Checkboxes and radios');
});

test('run(): mobile from the base view, focus from capture; summary and glance without NaN', () => {
  const reading = { log: { entries: [], _harplus: { capture: { device: 'mobile', focus: { samples: [{ kind: 'button', selector: 'button', changed: ['outline'] }], outlineNone: 0 } } } } };
  const out = plugin.run(reading, { collected: base({ targets44: bag(1) }), skip: () => {} });
  assert.ok(out.findings.some((f) => f.title === '1 target under 44×44 px (advisory)'));
  assert.ok(out.summary.some((s) => s.label === 'Focus' && s.value === '1 of 1 kinds visible'));
  const html = String(plugin.glance({ status: 'ok', ...out }, h)) + String(plugin.render({ status: 'ok', ...out }, h));
  assert.doesNotMatch(html, /NaN|undefined/);
  assert.throws(() => plugin.run({ log: { _harplus: {} } }, { collected: undefined, skip: (m) => { throw new Error(m); } }), /no page data/);
});

test('glance and render tolerate focus samples without a changed list', () => {
  const out = analyzeStructure(base(), { focus: { samples: [{ kind: 'button', selector: 'button' }], outlineNone: 0 } });
  const r = { status: 'ok', ...out };
  assert.doesNotMatch(String(plugin.glance(r, h)) + String(plugin.render(r, h)), /NaN|undefined/);
});

import a11yBasics from '../extension/plugins/a11y-basics.js';

test('duplicates removed from a11y-basics; a11y-structure keeps the only copy', () => {
  const src = String(a11yBasics.collect);
  assert.doesNotMatch(src, /heading-order|empty-heading|landmark-main/);
  const r = analyzeStructure({ ...base(), headings: [{ level: 1, text: 'A' }, { level: 3, text: '' }], landmarks: { mains: 0, hasMain: false, navs: [], asides: [], banners: 0, contentinfos: 0 } });
  assert.deepEqual(r.findings.map((f) => f.title), ['1 skipped heading levels', '1 empty headings', 'No <main> landmark']);
});

test('collect has no vague-word list of its own: without args.vague the check is skipped', () => {
  const src = plugin.collect.toString();
  assert.match(src, /vagueSkipped/);
  assert.doesNotMatch(src, /'click here'|'read more'/);
  assert.doesNotMatch(src, /\bimport\b/);
});

test('extent: bag findings carry count/of/unit; guesses get a count only; page-level rules get none', () => {
  const r = analyzeStructure(base({ vagueLinks: bag(5), possibleHeadings: bag(3), landmarks: { hasMain: false, mains: 0, navs: [], asides: [] }, headings: [{ level: 1, text: 'A' }, { level: 3, text: '' }] }), { pop: { links: 200, headings: 2 } });
  const f = (id) => r.findings.find((x) => x.id === id);
  assert.deepEqual([f('vague-link').count, f('vague-link').of, f('vague-link').unit], [5, 200, 'links']);
  assert.equal(f('possible-heading').count, 3);
  assert.equal(f('possible-heading').of, undefined);
  assert.equal(f('no-main').count, undefined);
  assert.deepEqual([f('headings-skipped').count, f('headings-skipped').of, f('headings-skipped').unit], [1, 2, 'headings']);
  assert.deepEqual([f('headings-empty').count, f('headings-empty').of], [1, 2]);
});

test('extent: run() builds the population from a11y-basics stats, the focusable count, headings and contrast', () => {
  const r = plugin.run({ log: { _harplus: {} } }, {
    collected: base({ httpLinks: bag(4), badAuto: bag(2), smallText: bag(3), focusableCount: 50 }),
    results: { 'a11y-basics': { data: { stats: { links: 80, images: 9, formFields: 6, buttons: 7 } } }, contrast: { data: { totals: { checked: 120 } } } },
  });
  const f = (id) => r.findings.find((x) => x.id === id);
  assert.deepEqual([f('http-links').count, f('http-links').of, f('http-links').unit], [4, 80, 'links']);
  assert.deepEqual([f('bad-autocomplete').count, f('bad-autocomplete').of, f('bad-autocomplete').unit], [2, 6, 'form fields']);
  assert.deepEqual([f('small-text').count, f('small-text').of, f('small-text').unit], [3, 120, 'text elements']);
});

test('extent: runs after axe, a11y-basics and contrast', () => {
  assert.deepEqual(plugin.after, ['axe', 'a11y-basics', 'contrast']);
});

test('places: element findings name their samples; the text goes where it belongs; evidence unchanged', () => {
  const s = (selector, text) => ({ selector, text });
  const r = analyzeStructure(base({
    vagueLinks: { count: 2, samples: [s('a#more', 'Read more'), s('a#here', '')] },
    labelInName: { count: 1, samples: [s('button#buy', 'Buy ≠ Purchase now')] },
    httpLinks: { count: 1, samples: [s('a#old', 'http://old.test/x')] },
    multiText: { count: 1, samples: [s('https://s.test/a', 'Home | Start')] },
    badAuto: { count: 1, samples: [s('input#e', 'emial')] },
  }));
  const f = (id) => r.findings.find((x) => x.id === id);
  assert.equal(f('vague-link').evidence, 'a#more\na#here');
  assert.deepEqual(f('vague-link').places, [{ selector: 'a#more', text: 'Read more' }, { selector: 'a#here' }]);
  assert.deepEqual(f('label-in-name').places, [{ selector: 'button#buy', note: 'Buy ≠ Purchase now' }]);
  assert.deepEqual(f('http-links').places, [{ selector: 'a#old', url: 'http://old.test/x' }]);
  assert.deepEqual(f('multi-text').places, [{ url: 'https://s.test/a', text: 'Home | Start' }]);
  assert.deepEqual(f('bad-autocomplete').places, [{ selector: 'input#e', note: 'emial' }]);
  assert.equal(f('no-current'), undefined);
  const heads = analyzeStructure(base({ headings: [{ level: 1, text: 'A' }, { level: 3, text: 'B' }] })).findings[0];
  assert.equal(heads.places, undefined, 'no places without evidence');
});

test('places: focus probe and keyboard walk findings, one per selector line, without the "… and N more" line', () => {
  const blind = analyzeStructure(base(), { focus: { samples: [{ kind: 'button', selector: 'button.go', changed: [] }, { kind: 'link', selector: 'a.x', changed: [] }] } });
  assert.deepEqual(blind.findings.find((x) => x.id === 'focus-none').places, [{ selector: 'button.go' }, { selector: 'a.x' }]);
  const some = analyzeStructure(base(), { focus: { samples: [{ kind: 'button', selector: 'button.go', changed: [] }, { kind: 'link', selector: 'a.x', changed: ['outline'] }] } });
  const kind = some.findings.find((x) => x.id === 'focus-button');
  assert.equal(kind.evidence, 'button.go');
  assert.deepEqual(kind.places, [{ selector: 'button.go' }], 'focus-<kind>: its one sampled element');
  assert.equal(some.findings.find((x) => x.id === 'focus-link'), undefined);
  const stops = Array.from({ length: 12 }, (_, i) => ({ sel: `button.b${i}`, role: 'button', name: '', tag: 'button', box: { x: 0, y: i * 40, w: 50, h: 20 }, visible: true, onScreen: true, tabindex: 0, changed: true }));
  const kb = analyzeStructure(base(), { keyboard: { stops, ended: 'cycle', ms: 900 } }).findings.find((x) => x.id === 'kb-no-name');
  assert.match(kb.evidence, /\n… and 2 more$/);
  assert.equal(kb.places.length, 10);
  assert.deepEqual(kb.places[0], { selector: 'button.b0' });
  assert.ok(kb.places.every((p) => !p.selector.startsWith('…')));
});

test('odd values: a very long selector and text with "<" stay whole in places, escaped when drawn', () => {
  const long = `html > body > ${'div.wrap > '.repeat(80)}a`;
  const r = analyzeStructure(base({ vagueLinks: { count: 1, samples: [{ selector: long, text: '<img src=x onerror=alert(1)> more' }] } }));
  const [p] = r.findings.find((x) => x.id === 'vague-link').places;
  assert.equal(p.selector, long);
  assert.equal(p.text, '<img src=x onerror=alert(1)> more');
  const drawn = String(h.places([p]));
  assert.doesNotMatch(drawn, /<img/);
  assert.match(drawn, /&lt;img src=x/);
});

test('render: the answer first; headline is the focus, else the headings', () => {
  const out = analyzeStructure(base({ vagueLinks: bag(2), headings: [{ level: 1, text: 'A' }, { level: 3, text: 'B' }], landmarkList: [{ role: 'main' }] }));
  const s = String(plugin.render({ status: 'ok', ...out }, h));
  assert.ok(s.indexOf('class="stats"') < s.indexOf('Structure outline'));
  assert.match(s, /Headings<\/span><div class="stat-value">2<\/div><span class="stat-note">1 skipped/);
  assert.match(s, /Landmarks<\/span><div class="stat-value">1/);
  assert.match(s, /Element checks failing<\/span><div class="stat-value">1/);
  assert.doesNotMatch(s, /Keyboard stops/, 'no walk, no stops tile');
  const urls = String(plugin.render({ status: 'ok', ...analyzeStructure(base({
    httpLinks: { count: 1, samples: [{ selector: 'a#old', text: 'http://old.test/x?y=1' }] },
    multiText: { count: 1, samples: [{ selector: 'https://s.test/a', text: 'Home | Start' }] },
  })) }, h));
  assert.match(urls, /<code>a#old<\/code> <span class="url" title="http:\/\/old\.test\/x\?y=1"><span class="url-host">old\.test<\/span><span class="url-path">\/x<\/span><span class="url-query">\?y=1/);
  assert.match(urls, /<span class="url-host">s\.test<\/span><span class="url-path">\/a<\/span><\/span> Home \| Start/);
  const head = (o) => o.summary.filter((x) => x.headline).map((x) => `${x.label} ${x.value}`);
  assert.deepEqual(head(out), ['Headings 2 · 1 skipped']);
  assert.deepEqual(head(analyzeStructure(base(), { focus: { samples: [{ kind: 'button', selector: 'b', changed: ['outline'] }] } })), ['Focus 1 of 1 kinds visible']);
});

test('render: the outline folds whole past 8 headings, with its count; 8 or fewer stay open', () => {
  const main = { role: 'main', label: '', id: 1 };
  const heads = (n) => Array.from({ length: n }, (_, i) => ({ level: i ? 2 : 1, text: `H${i}`, landmarks: [main] }));
  const lms = [{ ...main, landmarks: [] }];
  const big = String(plugin.render({ status: 'ok', ...analyzeStructure(base({ headings: heads(9), landmarkList: lms })) }, h));
  const out = big.slice(big.indexOf('Structure outline'));
  assert.match(out, /<details class="disclosure"><summary>Structure outline<span class="disclosure-meta">9 headings<\/span><\/summary><div class="disclosure-body"><ul class="outline tree">/);
  assert.equal((out.match(/<details class="disclosure">/g) || []).length, 1, 'one fold for the whole tree');
  assert.match(out, /<li class="lm"><span class="chip-r">main<\/span><ul class="outline tree"><li><span class="lvl">h1<\/span>H0/, 'headings stay inside their landmark');
  assert.match(out, /H8/);
  const small = String(plugin.render({ status: 'ok', ...analyzeStructure(base({ headings: heads(8), landmarkList: lms })) }, h));
  assert.doesNotMatch(small, /<summary>Structure outline/);
  assert.match(small, /<h4>Structure outline<\/h4>[\s\S]*<ul class="outline tree">/);
});

test('rule ids: every finding a full page can trip has an id, a reference entry and no subject; focus kinds one each', async () => {
  const { referenceFor } = await import('../extension/core/a11y-reference.js');
  const { assertRuleIds } = await import('./helpers.mjs');
  const c = base({
    headings: [{ level: 1, text: 'A' }, { level: 3, text: '' }, { level: 3, text: 'A' }, { level: 3, text: 'a' }],
    landmarks: { mains: 2, hasMain: true, navs: ['', ''], asides: ['', ''], banners: 2, contentinfos: 2 },
    labelInName: bag(1), httpLinks: bag(1), multiText: bag(1), noCurrent: 1, labelRefs: bag(1), ariaRefs: bag(1), badAlt: bag(1), badAuto: bag(1),
    resetButtons: 1, targets24: bag(1), targets44: bag(1), smallText: { count: 1 }, tinyText: bag(1), smallFields: bag(1), focusJumps: bag(1), noRole: bag(1),
    possibleHeadings: bag(1), possibleLists: bag(1), vagueLinks: bag(1), justified: bag(1), underlined: bag(1),
  });
  const kinds = Object.keys(KIND_LABELS);
  const focus = { samples: [{ kind: kinds[0], selector: 'a', changed: ['outline'] }, ...kinds.slice(1).map((kind) => ({ kind, selector: kind, changed: [] }))], outlineNone: 0 };
  const r = analyzeStructure(c, { mobile: true, focus });
  assert.ok(r.findings.length > 30, `${r.findings.length} findings`);
  assertRuleIds(r.findings, 'a11y-structure');
  for (const f of r.findings) {
    assert.ok(referenceFor('a11y-structure', f.id), `no reference: ${f.id}`);
    assert.equal(f.subject, undefined, f.id);
  }
});

test('collectArgs: includes unnamed keyboard.banner.stops alongside keyboard.stops for axe deduplication', () => {
  const axe = { status: 'ok', data: { violations: [{ id: 'button-name', targets: ['button#banner-close', 'button#page-icon'] }] } };
  const har = {
    log: {
      _harplus: {
        capture: {
          keyboard: {
            banner: { stops: [{ sel: 'button#banner-close', name: '' }, { sel: 'button#banner-accept', name: 'Accept' }, { none: true }] },
            stops: [{ sel: 'button#page-icon', name: '  ' }, { sel: 'a#ok', name: 'Home' }],
          },
        },
      },
    },
  };
  const args = plugin.collectArgs({ results: { axe }, har });
  assert.deepEqual(args.kbUnnamed, ['button#banner-close', 'button#page-icon']);
  assert.deepEqual(args.axeNameTargets, ['button#banner-close', 'button#page-icon']);

  // Banner stops alone (even when page stops is empty) still pass kbUnnamed.
  const bannerOnly = plugin.collectArgs({
    results: { axe },
    har: { log: { _harplus: { capture: { keyboard: { banner: { stops: [{ sel: 'button#banner-close', name: '' }] }, stops: [] } } } } },
  });
  assert.deepEqual(bannerOnly.kbUnnamed, ['button#banner-close']);
});

test('collect: path() escapes special characters in ids and class names using CSS.escape', () => {
  const esc = (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  const mkEl = (tag, { id = '', classes = [], parent = null, text = '' } = {}) => ({
    nodeType: 1, localName: tag, tagName: tag.toUpperCase(), id, classList: classes, parentElement: parent,
    textContent: text, innerText: text, childNodes: [], children: [],
    getAttribute: () => null, hasAttribute: () => false, closest: () => null, matches: () => false,
    querySelector: () => null, querySelectorAll: () => [],
    getClientRects: () => [{ width: 100, height: 20 }], getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }),
  });
  const wrap = mkEl('div', { classes: ['hover:text-lg', 'w-1/2'] });
  const h1 = mkEl('h1', { id: ':r1:', text: 'Hello', parent: wrap });
  const h2 = mkEl('h2', { classes: ['sm:mt-[10px]'], text: 'Sub', parent: wrap });
  const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, location: globalThis.location, CSS: globalThis.CSS, keyPath: globalThis.keyPath, innerWidth: globalThis.innerWidth, scrollX: globalThis.scrollX, scrollY: globalThis.scrollY };
  globalThis.CSS = { escape: esc };
  globalThis.keyPath = (el) => el.localName;
  globalThis.location = { protocol: 'https:', href: 'https://s.test/' };
  globalThis.innerWidth = 1280; globalThis.scrollX = 0; globalThis.scrollY = 0;
  globalThis.getComputedStyle = () => ({ visibility: 'visible', fontSize: '16px', clip: 'auto', clipPath: 'none', width: '100px', height: '20px', overflow: 'visible', position: 'static', display: 'block', textDecorationLine: 'none', textDecorationStyle: 'solid', fontWeight: '400', textAlign: 'left', appearance: 'auto' });
  globalThis.document = {
    body: { querySelectorAll: () => [] },
    documentElement: { scrollWidth: 1280, querySelectorAll: () => [] },
    querySelector: () => null, getElementById: () => null,
    querySelectorAll: (s) => (s.includes('h1, h2') ? [h1, h2] : []),
  };
  try {
    const c = plugin.collect({ vague: ['click here'] });
    assert.equal(c.headings[0].selector, 'h1#\\:r1\\:');
    assert.equal(c.headings[1].selector, 'div.hover\\:text-lg.w-1\\/2 > h2.sm\\:mt-\\[10px\\]');
  } finally {
    Object.assign(globalThis, saved);
  }
});
