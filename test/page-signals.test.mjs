import test from 'node:test';
import assert from 'node:assert/strict';
import { pageSignals, isShell } from '../extension/core/page-signals.js';

test('main region prefers <main> and drops header, nav, footer otherwise', () => {
  assert.equal(pageSignals('<body><header><a href="/a">A</a></header><main><p>one two three</p></main><footer>x y</footer></body>', 'https://s.test/').words, 3);
  assert.equal(pageSignals('<body><nav>n n</nav><div class="c"><p>one two</p></div><footer>f</footer></body>', 'https://s.test/').words, 2);
});
test('skeleton normalises digits and drops id-like tokens', () => {
  const s = pageSignals('<main><div class="col-12 hero post-48213"><section class="grid grid"></section></div></main>', 'https://s.test/x');
  assert.deepEqual(s.skeleton, ['col-#', 'grid', 'hero']);
});
test('link share, form share, path, depth and shape', () => {
  const s = pageSignals('<main><p>a b c d</p><a href="/x">e f</a><form><label>g</label><input name="q"><input type="hidden"></form></main>', 'https://s.test/docs/guide.html');
  assert.equal(s.linkShare, 0.29);           // 2 of 7 words
  assert.equal(s.formShare, 0.5);            // (1 word + 5) / (7 words + 5)
  assert.deepEqual([s.path, s.depth, s.shape], ['/docs/guide.html', 2, 'file']);
  assert.equal(pageSignals('<main></main>', 'https://s.test/docs/').shape, 'dir');
  assert.equal(pageSignals('<main></main>', 'https://s.test/docs/index.html').shape, 'dir');
});
test('links are same-host, absolute, fragment-free and marked nav', () => {
  const s = pageSignals('<header><a href="/a#top">A</a></header><main><a href="b">B</a><a href="https://other.test/">O</a><a href="mailto:x@y.z">M</a></main>', 'https://s.test/dir/');
  assert.deepEqual(s.links, [{ url: 'https://s.test/a', nav: true }, { url: 'https://s.test/dir/b', nav: false }]);
});
test('title, lang and hreflang are read; scripts and comments are ignored', () => {
  const s = pageSignals('<html lang="en-GB"><head><title> Locations | KLA </title><link rel="alternate" hreflang="ja" href="/ja"></head><body><main><script>var a="<div class=x>"</script><!-- <div class="y"> --><p>hi</p></main></body></html>', 'https://s.test/');
  assert.deepEqual([s.title, s.lang, s.hreflang, s.skeleton, s.words], ['Locations | KLA', 'en-GB', ['https://s.test/ja'], [], 1]);
});
test('isShell: an empty app shell', () => {
  assert.equal(isShell(pageSignals('<body><div id="root"></div><script src="/app.js"></script></body>', 'https://s.test/')), true);
  assert.equal(isShell(pageSignals('<main><div class="a b c d e"><p>' + 'word '.repeat(50) + '</p></div></main>', 'https://s.test/')), false);
});

test('outline: structural tag paths, wrappers transparent', () => {
  const s = pageSignals('<main><div><article><h1>T</h1><div><p>a</p><p>b</p></div><ul><li><a href="/x">x</a></li></ul></article></div><aside><h2>S</h2></aside></main>', 'https://s.test/a');
  assert.deepEqual(s.outline, ['article', 'article>h1', 'article>p', 'article>ul', 'aside', 'aside>h2']);
  assert.deepEqual(s.skeleton, []);
});

test('<main-nav> and <main-menu> are not <main>', () => {
  const html = '<body><main-nav><a href="/a">menu one two</a></main-nav><main><p>one two three</p></main><main-menu>four five</main-menu><footer>x</footer></body>';
  assert.equal(pageSignals(html, 'https://s.test/').words, 3);
  // No <main> at all: the custom elements are ordinary content of the body.
  assert.equal(pageSignals('<body><main-nav>menu</main-nav><div><p>one two</p></div></body>', 'https://s.test/').words, 3);
  assert.equal(pageSignals('<body><MAIN class="x"><p>one two</p></MAIN ></body>', 'https://s.test/').words, 2);
});

test('isShell: a thin outline too, so a class-less page with structure is not a shell', () => {
  const few = '<main><h1>Gallery</h1><figure><img src="a.jpg" alt=""></figure><h2>More</h2><p>See also</p><ul><li>x</li></ul></main>';
  const s = pageSignals(few, 'https://s.test/g');
  assert.ok(s.words < 40 && s.skeleton.length < 5 && s.outline.length >= 5);
  assert.equal(isShell(s), false);
  assert.equal(isShell(pageSignals('<main><h1>Loading</h1><p>Please wait</p></main>', 'https://s.test/')), true);
  assert.equal(isShell({ words: 3, skeleton: [] }), true, 'signals without an outline (older data) read as before');
});

test('pageSignals repeated scans are stateless across calls and handle mixed quote/attribute formats', () => {
  const html1 = '<html lang="fr"><head><link rel="alternate" hreflang=es href=\'/es\'></head><body><header><nav><a href="/nav">Nav</a></nav></header><main><form><input type=email><input type="hidden"><select></select></form><div class="card-1 wrap"><a href="/body">Body</a></div></main></body></html>';
  const html2 = '<html lang="en"><body><main><article><h1>Hi</h1><p>one two</p></article></main></body></html>';
  const a1 = pageSignals(html1, 'https://s.test/');
  const b1 = pageSignals(html2, 'https://s.test/two');
  const a2 = pageSignals(html1, 'https://s.test/');
  assert.deepEqual(a2, a1);
  assert.equal(a1.lang, 'fr');
  assert.deepEqual(a1.hreflang, ['https://s.test/es']);
  assert.equal(a1.fields, 2);
  assert.deepEqual(a1.skeleton, ['card-#', 'wrap']);
  assert.equal(b1.lang, 'en');
  assert.deepEqual(b1.outline, ['article', 'article>h1', 'article>p']);
});
