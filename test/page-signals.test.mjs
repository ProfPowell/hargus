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
