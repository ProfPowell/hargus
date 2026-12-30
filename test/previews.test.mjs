import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewModel, renderPreviews } from '../extension/ui/previews.js';
import { h } from '../extension/ui/render.js';
import meta from '../extension/plugins/meta.js';

const target = { finalUrl: 'https://www.s.test/shop/tents?x=1', host: 'www.s.test' };
const full = {
  title: 'Tents for every trail and every weather condition you might face', description: 'D'.repeat(200), canonical: 'https://www.s.test/shop/tents',
  og: { 'og:title': 'OG title', 'og:description': 'OG description', 'og:image': '/img/og.jpg', 'og:site_name': 'Terra' },
  twitter: { 'twitter:card': 'summary_large_image', 'twitter:title': 'TW title' }, themeColor: '#2a7',
};

test('model: platform fallbacks and image choice', () => {
  const m = previewModel(full, { target, ogImage: { thumb: 'data:image/webp;base64,AAAA' }, interactive: true });
  assert.equal(m.siteName, 'Terra');
  assert.equal(m.google.title, full.title);
  assert.equal(m.og.title, 'OG title');
  assert.equal(m.x.title, 'TW title');
  assert.equal(m.x.description, 'OG description');
  assert.equal(m.x.card, 'summary_large_image');
  assert.equal(m.og.image, 'data:image/webp;base64,AAAA');
  assert.equal(m.themeColor, '#2a7');
  const bare = previewModel({ og: {}, twitter: {} }, { target, interactive: false });
  assert.equal(bare.og.title, 'www.s.test');
  assert.equal(bare.x.card, 'summary');
  assert.equal(bare.og.image, '');
  assert.equal(previewModel({ ...full, themeColor: 'red;}' }, { target }).themeColor, '');
  const remote = previewModel({ ...full, og: { ...full.og, 'og:image': 'https://cdn.s.test/og.jpg' } }, { target, interactive: true });
  assert.equal(remote.og.image, '', 'never emits raw external http(s) URL into img src');
  assert.equal(remote.og.imageUrl, 'https://cdn.s.test/og.jpg', 'keeps clean URL text for placeholder');
  assert.equal(previewModel({ ...full, og: { ...full.og, 'og:image': 'https://cdn.s.test/og.jpg' } }, { target, interactive: false }).og.image, '', 'export never loads remote images');
  for (const mime of ['webp', 'png', 'jpeg', 'gif', 'avif']) {
    const dataUrl = `data:image/${mime};base64,AAAA`;
    assert.equal(previewModel(full, { target, ogImage: { thumb: dataUrl } }).og.image, dataUrl, `accepts ${mime} thumb`);
    assert.equal(previewModel({ ...full, og: { ...full.og, 'og:image': dataUrl } }, { target }).og.image, dataUrl, `accepts direct ${mime} data URL`);
  }
});

test('render: seven cards, truncation, escaping, no undefined', () => {
  const out = String(renderPreviews(previewModel({ ...full, title: '<b>x</b> ' + 'y'.repeat(80) }, { target, ogImage: null, interactive: false }), h));
  assert.equal((out.match(/class="pv-card /g) || []).length, 7);
  for (const name of ['Google', 'X', 'Facebook', 'LinkedIn', 'Slack', 'Discord', 'Bluesky']) assert.match(out, new RegExp(`<figcaption>${name}</figcaption>`));
  assert.match(out, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(out, /D{154}…/, 'Google description cut to 155 with an ellipsis');
  assert.match(out, /WWW\.S\.TEST/, 'Facebook domain upper-cased');
  assert.match(out, /border-left-color:#2a7/);
  assert.match(out, /pv-noimg/);
  assert.match(out, /https:\/\/www\.s\.test\/img\/og\.jpg/, 'shows clean URL placeholder when no captured thumbnail');
  assert.doesNotMatch(out, /<img\b/, 'never emits external img load without captured thumbnail');
  assert.doesNotMatch(out, /undefined|NaN/);
});

test('meta glance renders the previews from ctx', () => {
  const out = String(meta.glance({ status: 'ok', data: { ...full, url: target.finalUrl } }, h, { target, results: { links: { data: { ogImage: { thumb: 'data:image/webp;base64,AAAA' } } } }, interactive: true }));
  assert.match(out, /Share previews/);
  assert.match(out, /src="data:image\/webp;base64,AAAA"/);
});

test('images fail closed: unsafe og:image, non-image thumb, svg+xml, external URLs never reach img src', () => {
  const js = previewModel({ ...full, og: { ...full.og, 'og:image': 'javascript:alert(1)' } }, { target, interactive: true });
  assert.equal(js.og.image, '');
  assert.equal(js.og.imageUrl, '');
  const svg = previewModel({ ...full, og: { ...full.og, 'og:image': 'data:image/svg+xml;base64,PHN2Zz4=' } }, { target, interactive: true });
  assert.equal(svg.og.image, '', 'svg+xml blocked in direct og:image');
  assert.equal(previewModel(full, { target, ogImage: { thumb: 'data:image/svg+xml;base64,PHN2Zz4=' }, interactive: true }).og.image, '', 'svg+xml thumb blocked');
  assert.equal(previewModel(full, { target, ogImage: { thumb: 'data:image/png;base64,"><script>' }, interactive: true }).og.image, '', 'invalid base64 thumb blocked');
  const badThumb = previewModel(full, { target, ogImage: { thumb: 'data:text/html;base64,AAAA' }, interactive: false });
  assert.equal(badThumb.og.image, '');
  assert.equal(previewModel(full, { target, ogImage: { thumb: 'data:text/html;base64,AAAA' }, interactive: true }).og.image, '', 'bad thumb never falls back to external URL');
  const remoteThumb = previewModel(full, { target, ogImage: { thumb: 'https://evil.test/x.webp' }, interactive: true });
  assert.equal(remoteThumb.og.image, '');
  const d = { ...full, og: { ...full.og, 'og:image': 'https://cdn.s.test/og.jpg' } };
  const out = String(meta.glance({ status: 'ok', data: d }, h, { target, results: {}, interactive: true }));
  assert.doesNotMatch(out, /<img\b/, 'interactive glance never emits external img tag');
  // renderPreviews re-validates image src even on hand-built models
  const m = previewModel(full, { target });
  const forced = String(renderPreviews({ ...m, og: { ...m.og, image: 'https://evil.test/track.png' }, x: { ...m.x, image: 'data:image/svg+xml;base64,PHN2Zz4=' } }, h));
  assert.doesNotMatch(forced, /<img\b/);
  assert.match(forced, /pv-noimg/);
});

test('render: re-validates themeColor', () => {
  const m = previewModel(full, { target });
  const out = String(renderPreviews({ ...m, themeColor: 'red;}"' }, h));
  assert.doesNotMatch(out, /border-left-color/);
});

test('cut never leaves a lone surrogate', () => {
  const out = String(renderPreviews(previewModel({ ...full, title: '😀'.repeat(100) }, { target }), h));
  assert.doesNotMatch(out, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  assert.match(out, /(?:😀){59}…/);
});

test('relative canonical resolves against the page for host and breadcrumb', () => {
  const m = previewModel({ ...full, canonical: '/shop/tents' }, { target });
  assert.equal(m.host, 'www.s.test');
  assert.equal(m.path, 'shop › tents');
  assert.equal(m.url, 'https://www.s.test/shop/tents');
});
