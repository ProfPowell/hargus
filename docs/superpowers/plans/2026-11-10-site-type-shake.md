# Site Type Shake Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From one reading, find the site's page types, let the user pick examples to record, and export one site punch list that `hargus recheck` can re-run.

**Architecture:** Pure modules in `extension/core/` do the work and are tested in node: HTML → page signals, signals → types, picks → site set, readings → site punch list, list + new readings → rechecked list. A new extension page (`ui/types.html`) runs discovery itself (it has `fetch` with host permissions and stays open, so Stop is trivial) and hands the picked pages to the existing round runner as a **site set**. The CLI's `recheck` learns the site list's block (`v: 2`) and loops the existing headless recorder over its pages.

**Tech Stack:** Vanilla ES modules, Chrome MV3, `node --test`, Playwright Chromium for e2e and the CLI recorder. No new dependencies. No DOM parser in core: signals come from a small tag scanner so the same code runs in node, the page and the worker.

**Spec:** `docs/superpowers/specs/2026-11-09-site-type-shake-design.md` — read it; it is the authority. Phase 1's spec is `docs/superpowers/specs/2026-11-03-punch-list-design.md`.

## Global Constraints

- No new `manifest.json` permissions.
- No change to scoring or to single-page punch lists: phase 1 files (`v: 1`) export and recheck exactly as before; `node scripts/score-check.mjs test/e2e/out/calibrate --compare test/e2e/out/score-baseline.json` shows "no differences" (data is gitignored; copy `test/e2e/out/calibrate`, `score-baseline.json` and `score-check-cache` from the main checkout into the worktree before the first run).
- Compare sets stay capped at 8 and the compare page is unchanged.
- Discovery: same host only, one click from the start page, at most **100** pages read, one request at a time, at least **500 ms** between requests, `credentials: 'omit'`, stop on the first **429**, no `robots.txt`, links matching the links plugin's skip pattern (`log-?out|sign-?out|logoff|delete|remove|unsubscribe`) never requested.
- Grouping is deterministic: same pages in any order → same types, names, order and examples.
- Nothing depends on Chrome's built-in AI model; tests stub it.
- No third-party page HTML is committed. kla.com data is committed only as reduced signals.
- Exported Markdown carries no console message text and no response bodies (phase 1 rule).
- Names are labels: no ID, grouping or recheck result depends on a type's name.
- Commit trailer: `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- Match the surrounding code: comment density, naming, `html` tagged templates in `ui/`, pure functions returning new objects in `core/`.

## Review Focus

1. **Most candidates answer with a login page, a bot check or a redirect to another host** → discovery says it could not tell page types apart; it never offers one giant type. (Task 3)
2. **The same page linked several ways** (trailing slash, `#fragment`, `?utm=…`, `index.html`, upper-case host) → one candidate, one row. (Task 3)
3. **A type name containing Markdown or comment syntax** (`` ` ``, `-->`, `<`, a newline) → the exported file still parses and rechecks. (Tasks 6, 7)
4. **One picked page failed to record** → the site punch list still exports, lists that page as not recorded, and computes site-wide items from the pages that did record. (Task 6)
5. **A recheck where one page answers 404 locally** → that page's items read "can't check", the other pages are judged, the file is written, and no site-wide item is marked fixed. (Tasks 7, 8)

---

## File map

| File | Responsibility |
|---|---|
| `extension/core/page-signals.js` (new) | HTML string → one page's signals |
| `extension/core/page-types.js` (new) | signals of many pages → types, kinds, names, examples |
| `extension/core/discover.js` (new) | candidates, the paced read loop, coverage numbers |
| `extension/core/picks.js` (new) | picker state: ticks, names, examples → pages to record |
| `extension/core/type-names.js` (new) | prompt and answer parsing for AI name suggestions |
| `extension/core/sets.js` (modify) | site sets beside compare sets |
| `extension/core/site-punchlist.js` (new) | site items, Markdown, block `v: 2`, parse, recheck merge |
| `extension/core/punchlist.js` (modify) | export the helpers site-punchlist reuses; no behaviour change |
| `extension/ui/types.html`, `types.js`, `types-view.js` (new) | the picker page; `types-view.js` is pure markup |
| `extension/ui/reading.html`, `reading.js`, `library.js`, `library-card.js`, `theme.css`, `help.js` (modify) | entry action, site card, export, styles, help |
| `extension/background.js` (modify) | a site set's round opens the library, not the compare page |
| `cli/harplus.mjs` (modify) | `recheck` for site lists, `--only` |
| `scripts/reduce-pages.mjs` (new) | cached pages → reduced fixture |
| `test/fixtures/site-types-kla.json` (new) | reduced kla.com pages + the judged grouping |
| `test/e2e/server.mjs`, `test/e2e/run.mjs`, `scripts/screens.mjs` (modify) | a small typed site, the e2e loop, screens |

---

### Task 1: Page signals and the reduced kla.com fixture

**Files:**
- Create: `extension/core/page-signals.js`, `scripts/reduce-pages.mjs`, `test/fixtures/site-types-kla.json`
- Test: `test/page-signals.test.mjs`

**Interfaces:**
- Produces:
  - `pageSignals(html: string, url: string) → Signals` where `Signals = { url, path, title, lang, words, linkWords, linkShare, formShare, fields, depth, shape: 'dir'|'file', skeleton: string[] (sorted, unique), hreflang: string[] (absolute URLs), links: { url: string, nav: boolean }[] }`
  - `mainRegion(html) → string` (`<main>` if present, else `<body>` minus `<header>`, `<nav>`, `<footer>`)
  - `isShell(signals) → boolean` — true when `words < 40` and `skeleton.length < 5`
- Definitions the tests pin:
  - `path`: pathname without a trailing slash, `/` for the root; `depth`: number of path segments; `shape`: `'file'` when the last segment contains a dot and is not `index.*`, else `'dir'`.
  - `skeleton`: class tokens on `section|div|article|aside|form|ul|table` elements inside `mainRegion`, each run of digits replaced by `#`, tokens with 3+ consecutive digits dropped.
  - `linkShare`: words inside `<a>` in the main region ÷ `words` (0 when `words` is 0), rounded to 2 places.
  - `formShare`: words and fields inside `<form>` elements of the main region ÷ words and fields of the whole main region, counting each visible field (`input|select|textarea`, not `hidden|submit|button|search`) as 5 words; rounded to 2 places.
  - `links`: same-host `http(s)` links of the whole document, in document order, absolute, with only the fragment removed (Task 3 does the fuller normalising); `nav` is true when the `<a>` sits inside `<header>` or `<nav>`.
  - Scripts, styles and comments are removed before anything is measured. Entities count as a space.

- [ ] **Step 1: Write the failing tests** in `test/page-signals.test.mjs` using small inline HTML strings:

```js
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
```

- [ ] **Step 2: Run** `node --test test/page-signals.test.mjs` — expected: FAIL, module not found.
- [ ] **Step 3: Implement** `extension/core/page-signals.js` with the three exports. A regex tag scanner is enough (the spike's approach, `test/e2e/out/spike-kla/spike-types.mjs` in the main checkout, is a reference only — do not import it).
- [ ] **Step 4: Run** the test — expected: PASS.
- [ ] **Step 5: Write `scripts/reduce-pages.mjs`**: `node scripts/reduce-pages.mjs <cacheDir> <origin> <out.json>` reads every `*.html` in `cacheDir` (file names are `encodeURIComponent(url)`), runs `pageSignals`, and writes `{ origin, fetched: '2026-11-09', pages: Signals[] }` with `links` dropped from every page except the origin's root, sorted by `path`.
- [ ] **Step 6: Make the fixture.** Copy `test/e2e/out/spike-kla/` from the main checkout (`/Users/tpowell/src/har-plus/test/e2e/out/spike-kla/`) into the worktree's `test/e2e/out/`, then run `node scripts/reduce-pages.mjs test/e2e/out/spike-kla/cache-www.kla.com https://www.kla.com test/fixtures/site-types-kla.json`. Expected: 70 pages. Then add by hand a top-level `expected` key — the grouping the user judged "about right" on 2026-11-09, by path:

```json
"expected": {
  "languageVersions": ["/ja", "/ko", "/zh-hans", "/zh-hant"],
  "types": [
    { "size": 28, "includes": ["/products/chip-manufacturing/metrology", "/products/oem/process-control", "/products/software-solutions/pcb"] },
    { "size": 7,  "includes": ["/products/chip-manufacturing", "/products/oem", "/products/other-industries"] },
    { "size": 5,  "includes": ["/careers", "/careers/locations/germany"] },
    { "size": 5,  "includes": ["/solutions/ai", "/solutions/automotive", "/solutions/advancedpackaging", "/solutions/iot", "/solutions/5g"] },
    { "size": 2,  "includes": ["/company/events", "/careers/events"] }
  ],
  "singles": 18,
  "singlesInclude": ["/vision", "/locations", "/videos", "/products", "/products/products-a-z", "/company"]
}
```

  Check the file holds no page text beyond titles and class tokens.
- [ ] **Step 7: Commit** `extension/core/page-signals.js scripts/reduce-pages.mjs test/page-signals.test.mjs test/fixtures/site-types-kla.json` — "Page signals: layout skeleton, link and form share from HTML; reduced kla.com fixture".

---

### Task 2: Grouping pages into types

**Files:**
- Create: `extension/core/page-types.js`
- Test: `test/page-types.test.mjs`

**Interfaces:**
- Consumes: `Signals`, `isShell` (Task 1).
- Produces:
  - `similarity(a: string[], b: string[]) → number` (Jaccard of two skeletons; two empty skeletons → 0)
  - `groupPages(pages: Signals[], { start: string /* url */ }) → Grouping` where
    `Grouping = { start: Row, types: Row[], singles: Row[], shell: boolean }` and
    `Row = { id: string, name: string, kind: 'section'|'content'|'form'|null, members: string[] /* urls, sorted by path */, example: string /* url */, languageVersions?: string[] /* start row only */ }`
  - `kindOf(pages: Signals[]) → 'section'|'content'|'form'|null` from medians: `form` when `formShare ≥ 0.5`; else `section` when `linkShare ≥ 0.35`; else `content` when `words ≥ 300` and `linkShare < 0.2`; else `null`.
  - `trimSiteName(title: string, homeTitle: string) → string`
  - `THRESHOLD` (exported number; start at 0.6 and tune)
- Rules the tests pin:
  - `Row.id` is the path of the member that sorts first by path — stable under renames and fetch order.
  - `types` hold rows with 2+ members, largest first, ties by `id`; `singles` hold rows of one, in path order.
  - The start page is never a member of a type or a single; it is `start`.
  - **Language version:** a page is folded into `start.languageVersions` (and removed from grouping) when its skeleton similarity to the start page is ≥ `THRESHOLD` **and** either the start page's `hreflang` lists it or its path is a single segment matching `/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i`.
  - `example`: the member with the highest mean similarity to the other members; ties → shortest path, then alphabetical.
  - Names: a type → the longest path prefix its members share, segments title-cased and joined with ` › ` (hyphens → spaces), followed by ` · <kind> pages` when kind is known (`Products › Chip Manufacturing · content pages`); no shared prefix → the commonest first segment, title-cased. A single → `trimSiteName(title, start.title)`, falling back to its last path segment title-cased when that is empty.
  - `trimSiteName`: split both titles on ` | `, ` - `, ` – `, ` — `, ` · `, ` : `; drop from the page title every part that also appears in the home title; join what is left with ` – `; if nothing is left return the page title.
  - `shell` is true when more than half of the pages (start excluded) satisfy `isShell`; then `types` and `singles` are empty.
  - Deterministic: shuffling `pages` gives a deep-equal result.

- [ ] **Step 1: Write the failing tests.** Synthetic cases build `Signals` with a helper `sig(path, skeleton, extra)`:

```js
test('same skeleton groups; different skeleton is a single; order and example are stable', () => {
  const pages = [sig('/', ['home']), sig('/p/a', ['x','y','z']), sig('/p/b', ['x','y','z','w']), sig('/p/c', ['x','y','z']), sig('/about', ['q','r'])];
  const g = groupPages(pages, { start: 'https://s.test/' });
  assert.deepEqual(g.types.map((t) => [t.id, t.members.length, t.example]), [['/p/a', 3, 'https://s.test/p/a']]);
  assert.deepEqual(g.singles.map((s) => s.id), ['/about']);
  assert.deepEqual(groupPages([...pages].reverse(), { start: 'https://s.test/' }), g);
});
test('language versions fold under the start page', () => {
  const g = groupPages([sig('/', ['h','i','j']), sig('/ja', ['h','i','j']), sig('/zh-hans', ['h','i','j']), sig('/blog', ['h','i','j'])], { start: 'https://s.test/' });
  assert.deepEqual(g.start.languageVersions, ['https://s.test/ja', 'https://s.test/zh-hans']);
  assert.deepEqual(g.singles.map((s) => s.id), ['/blog']);   // "blog" is not a language code
});
test('kindOf uses medians and form share, not field count', () => {
  assert.equal(kindOf([sig('/a', [], { words: 900, linkShare: 0.02, formShare: 0.1, fields: 25 })]), 'content');
  assert.equal(kindOf([sig('/a', [], { words: 120, linkShare: 0.5, formShare: 0 })]), 'section');
  assert.equal(kindOf([sig('/a', [], { words: 80, linkShare: 0.1, formShare: 0.7 })]), 'form');
  assert.equal(kindOf([sig('/a', [], { words: 150, linkShare: 0.25, formShare: 0 })]), null);
});
test('names: shared path for types, trimmed title for singles', () => {
  assert.equal(trimSiteName('Locations | KLA', 'KLA | Leaders in Process Control & Yield Management'), 'Locations');
  assert.equal(trimSiteName('KLA', 'KLA | Leaders'), 'KLA');
  // type of /products/chip-manufacturing/{etch,metrology}, content kind:
  assert.equal(g2.types[0].name, 'Products › Chip Manufacturing · content pages');
});
test('a site of empty shells is reported, not grouped', () => {
  const g = groupPages([sig('/', ['root']), ...['a','b','c'].map((p) => sig('/' + p, ['root'], { words: 3 }))], { start: 'https://s.test/' });
  assert.deepEqual([g.shell, g.types.length, g.singles.length], [true, 0, 0]);
});
```

  And the fixture test, which is the tuning target:

```js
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
});
```

- [ ] **Step 2: Run** `node --test test/page-types.test.mjs` — expected: FAIL.
- [ ] **Step 3: Implement.** Sort pages by path first, then cluster. The spike used single-link at Jaccard ≥ 0.6 and split the solutions pages 3 + 2; reaching the fixture's expected grouping is the job — try average-link or a lower threshold, and keep the product category (28) and product section (7) groups apart. If the exact expected grouping cannot be reached without merging those two, stop and report which expectation fails and by how much; do not edit the fixture's `expected`.
- [ ] **Step 4: Run** the test — expected: PASS.
- [ ] **Step 5: Commit** — "Page types: deterministic grouping by layout, kinds, names, examples".

---

### Task 3: Discovery — candidates and the paced read

**Files:**
- Create: `extension/core/discover.js`, `scripts/probe-discovery.mjs`
- Modify: `extension/plugins/links.js` (export `SKIP`; no behaviour change)
- Test: `test/discover.test.mjs`

**Interfaces:**
- Consumes: `pageSignals`, `isShell` (Task 1); `SKIP` from `extension/plugins/links.js`.
- Produces:
  - `normalizeLink(href: string, base: string) → string | null` — absolute, lower-case host, fragment and query removed, trailing slash and a final `index.(html?|php|aspx?)` removed (root stays `https://host/`); null when not `http(s)`, another host than `base`, a non-HTML extension (`pdf|jpe?g|png|gif|webp|svg|zip|mp4|mp3|docx?|xlsx?|pptx?|css|js|json|xml|ico`), or matching `SKIP`.
  - `candidates(startSignals: Signals) → { url: string, nav: boolean }[]` — unique normalised links of the start page, the start page itself removed, navigation links first, then document order.
  - `MAX_PAGES = 100`, `GAP_MS = 500`
  - `discover({ startUrl, startHtml, fetchPage, sleep, stopped, onProgress, max = MAX_PAGES, gapMs = GAP_MS }) → Promise<Discovery>` where
    `fetchPage(url) → Promise<{ status: number, url: string /* final */, html: string | null }>` (rejects on a network error),
    `onProgress({ done, total, url })`,
    `Discovery = { start: Signals, pages: Signals[], unreadable: { url, reason }[], linked: number, read: number, notRead: number, further: number, stoppedBy: null | 'user' | 'rate-limit', blocked: boolean }`
  - `unreadableReason(result, requestedUrl) → string | null` — `"answered 404"` for a non-2xx status, `"not an HTML page"` for null html, `"redirected to another site"` when the final URL's host differs, `"sign-in or bot check"` when the page has a password field or its title matches `/just a moment|attention required|access denied|verify you are human|sign in|log in/i` and `words < 150`; else null.
  - `coverageLine(d: Discovery) → string` — e.g. `Read 70 of 94 pages linked from the starting page. 362 more pages are one click further and were not looked at.`; appends ` Stopped early: the site asked HARgus to slow down.` for `rate-limit` and ` Stopped early.` for `user`.
- Rules: `linked` = candidate count; `read` = pages read successfully; `notRead` = candidates never requested; `further` = unique normalised links found on read pages that are neither the start page nor a candidate. `blocked` is true when at least 5 candidates were requested and more than half came back unreadable. A page that redirects to a URL already read is dropped, not listed twice. No request is made before `gapMs` has passed since the previous one finished.

- [ ] **Step 1: Write the failing tests** (fake `fetchPage` from a `{ url: html }` map, `sleep` recording its calls):

```js
test('normalizeLink folds the ways one page is linked', () => {
  const b = 'https://S.test/dir/';
  for (const h of ['/a', '/a/', '/a#x', '/a?utm=1', 'https://s.test/a/index.html', '//S.TEST/a']) assert.equal(normalizeLink(h, b), 'https://s.test/a');
  for (const h of ['mailto:a@b.c', 'https://other.test/a', '/f.pdf', '/account/logout', 'javascript:void(0)']) assert.equal(normalizeLink(h, b), null);
  assert.equal(normalizeLink('/', b), 'https://s.test/');
});
test('candidates: unique, start page removed, nav first', () => { /* start html with body link /b before nav link /a, plus a link to itself → [/a nav, /b] */ });
test('discover reads one at a time with a gap, caps at max, counts coverage', async () => {
  /* 6 candidates, max 4 → read 4, notRead 2, sleep called with 500 between requests, never two fetches in flight */ });
test('discover stops on 429 and on Stop', async () => { /* third fetch answers 429 → stoppedBy 'rate-limit', no fourth request; stopped() true after 2 → 'user' */ });
test('unreadable pages are listed with a reason and never grouped', async () => { /* 404, non-html, cross-host redirect, password page */ });
test('blocked: most candidates are sign-in pages', async () => { /* 6 candidates, 4 with <input type=password> → blocked true */ });
test('further counts links beyond the candidates once', async () => {});
test('coverageLine wording', () => {
  assert.equal(coverageLine({ read: 70, linked: 94, further: 362, stoppedBy: null }), 'Read 70 of 94 pages linked from the starting page. 362 more pages are one click further and were not looked at.');
});
```

  Write every placeholder comment above as a full test with assertions on the named fields.
- [ ] **Step 2: Run** `node --test test/discover.test.mjs` — expected: FAIL.
- [ ] **Step 3: Implement** `discover.js`; export `SKIP` from `links.js`.
- [ ] **Step 4: Run** the test and `node --test test/links.test.mjs` — expected: PASS.
- [ ] **Step 5: Probe a protected site from inside the extension.** Write `scripts/probe-discovery.mjs <url>`: open the recorder's browser (`openRecorder` from `cli/record.mjs`), and from an extension page context run `discover` with `fetchPage` = `fetch(url, { credentials: 'omit', redirect: 'follow', headers: { Accept: 'text/html,…' } })`, `max` 20; print `coverageLine`, `blocked` and the unreadable reasons. Run it on `https://www.kla.com/`. **Expected:** `blocked` false and at least 15 of 20 read. Record the printed output in your report. If `blocked` is true, stop and report: the spec says the fallback (reading candidates in a background tab) changes the cost and must go back to the user.
- [ ] **Step 6: Commit** — "Discovery: candidates, paced read, coverage; probe script".

---

### Task 4: Site sets

**Files:**
- Modify: `extension/core/sets.js`, `extension/ui/library-card.js`, `extension/ui/library.js`, `extension/background.js`, `extension/ui/compare.js`, `extension/ui/theme.css`
- Test: `test/sets.test.mjs`, `test/library.test.mjs`, `test/round.test.mjs`

**Interfaces:**
- Consumes: `Row` (Task 2), `coverageLine`'s inputs (Task 3).
- Produces:
  - `newSiteSet({ name, startUrl, settings, pages, coverage }, now?) → SiteSet` where
    `pages: SitePage[]`, `SitePage = { url, path, name, kind, typeId: string | null, stands: string[] /* other member urls */, start?: true }` and
    `SiteSet = { id, kind: 'site', name, createdAt, urls: string[] /* pages' urls, start first */, settings: { device, throttle, bypassCache, runs, coverage, views }, site: { startUrl, pages, coverage: { read, linked, further } }, rounds: [] }`
  - `isSiteSet(set) → boolean`
  - `siteCardHtml(set, { running }) → markup` in `library-card.js`
- Rules:
  - `settings.views` is the starting reading's `capture.views` object, stored whole; a round of a site set passes it to `capture` so the examples are recorded with the same views (`runRound` already spreads `set.settings`; confirm `capture` honours a `views` override and add it if it does not).
  - No cap on `urls` for site sets. `parseUrlList`, `newSet`, `setFromReadings` and compare sets are unchanged.
  - `addToSet` on a site set returns `{ set, error: 'Page sets are filled by Find page types' }` and the "Add to set" menu leaves site sets out.
  - `compare.html?set=<site set id>` shows the existing "set not found"-style message with the text `This is a set of one site's pages. Open it from the library.`; reading-card set chips for a site set link to `library.html#sets`.
  - During a site set's round the background opens `library.html#sets` in the user's window instead of the compare page.
  - `siteCardHtml`: name; `N page types · M pages recorded · last <date>` (or `not recorded yet`); the progress line while running (reuse `progressLine`, with "page" for "site"); a list of its pages — name, kind pill (`<span class="kind-pill kind-section">section page</span>`; also `kind-content` "content page", `kind-form` "form page", `kind-none` "unclear" — add these to `theme.css` here: one colour per kind from existing theme tokens, readable in light and dark, the text always present), a link to the page's reading when the last round has one, `failed: <error>` when it has not; actions `Site punch list (.md)` (`data-site-punchlist="<id>"`, disabled with `aria-disabled` until a round has at least one done reading), `Record again` (`data-record`), `Delete` (`data-delete-set`).
  - `renderSets` picks `siteCardHtml` for `isSiteSet(set)`.

- [ ] **Step 1: Write failing tests**: `newSiteSet` shape (start page first in `urls`, views kept, 12 pages accepted); `isSiteSet`; `addToSet` refusal leaves the set unchanged; a `runRound` test that the `capture` dep receives `settings.views`; `siteCardHtml` markup — page count line, a failed page's error, the punch list button disabled with no done reading and enabled with one, no `compare.html` link.
- [ ] **Step 2: Run** `node --test test/sets.test.mjs test/library.test.mjs test/round.test.mjs` — expected: FAIL on the new tests only.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` — expected: all pass.
- [ ] **Step 5: Commit** — "Site sets: one site's pages as a set, with views; library site card".

---

### Task 5: The picker page

**Files:**
- Create: `extension/core/picks.js`, `extension/ui/types-view.js`, `extension/ui/types.html`, `extension/ui/types.js`
- Modify: `extension/ui/reading.html`, `extension/ui/reading.js`, `extension/ui/theme.css`
- Test: `test/picks.test.mjs`, `test/types-view.test.mjs`

**Interfaces:**
- Consumes: `discover`, `coverageLine`, `candidates` (Task 3); `groupPages`, `Grouping`, `Row` (Task 2); `newSiteSet` and the kind-pill styles (Task 4).
- Produces:
  - `initialPicks(grouping: Grouping) → Picks` where `Picks = { rows: PickRow[] }`, `PickRow = { id, group: 'start'|'type'|'single', name, kind, members, examples: string[], on: boolean, languageVersions? }` — start row on and locked; types on with one example (`Row.example`); singles off.
  - `toggle(picks, id) → Picks` (no effect on the start row), `rename(picks, id, name) → Picks` (trimmed, collapsed whitespace, max 80 chars; empty restores the generated name), `setExample(picks, id, index, url) → Picks`, `addExample(picks, id, url) → Picks`, `removeExample(picks, id, index) → Picks` (never below one); an example must be one of the row's `members`, and a row never lists the same URL twice.
  - `pagesToRecord(picks) → SitePage[]` — start row first, then ticked rows in display order, one `SitePage` per example; `stands` = the row's members minus that row's examples; `typeId` = row id for types, null otherwise.
  - `estimateMinutes(count, runs) → number` — `Math.max(1, Math.round(count * 20 * runs / 60))`.
  - `pickerHtml({ host, coverage: string, picks, canSuggest: boolean, settingsLine: string, shownSingles: number }) → markup`, `discoveringHtml({ done, total, url })`, `blockedHtml(reason)`.
- Layout: follow the spec's "Layout, agreed with the user from a mockup" list exactly. Reference markup: `.superpowers/brainstorm/41472-1794371569/content/picker-v4.html` in the main checkout (throwaway — copy its structure, not its inline styles). Concretely:
  - Coverage box: coverage text left; `<button id="suggest-names">Suggest friendlier names</button>` right, vertically centred, only when `canSuggest`.
  - A table-like grid with columns checkbox · Name · Kind · Pages (right-aligned) · Page to record; row padding 16px, column gap 28px.
  - Name cell: the name, a rename button (`aria-label="Rename <name>"`), and under it `Stands for N more pages · show all` (a `<details>` listing the members' paths); the start row shows `N language versions folded in (/ja, /ko …)` there instead.
  - Kind pill: Task 4's `kind-pill` markup and styles, unchanged.
  - Page-to-record cell: each example's path on its own line; beneath, `Change` (a `<select>` of the row's members) and `Add another`; singles show the path only.
  - Groups in order with headings: "Starting page", "Types — one example each", "One-of-a-kind pages (N) — tick the ones that matter" (first 6 shown, then a `Show N more…` button), "Could not read (N)" with each URL and its reason.
  - Bottom bar: `N pages to record · about M minutes`; second, quieter line: `Same settings as the starting reading: <settingsLine>`; `<button id="record">Record these pages</button>` right. Above 15 pages the first line gains ` — this will take a while`.
  - Links use the theme's link colour and are clearly readable on the dark background (check the computed contrast ≥ 4.5:1 against the page background in both themes).
- Behaviour of `types.js` (`types.html?reading=<id>`):
  - Load the reading; refuse record-mode readings with "Open a single-page reading to find page types".
  - Get the start page's HTML from the reading's main document entry (`response.content.text`, base64-decoded when `content.encoding` says so) when it is there; otherwise one `fetch(startUrl, { credentials: 'omit' })`; if that fails too, show `blockedHtml` saying the starting page could not be read (Task 11 adds the tab offer to it).
  - Run `discover` with a Stop button and `discoveringHtml` progress; `fetchPage` as in Task 3's probe.
  - `grouping.shell` → `blockedHtml('HARgus could not tell page types apart on this site: its pages are built in the browser.')`; `discovery.blocked` → `blockedHtml('HARgus could not tell page types apart on this site: most pages answered with a sign-in page or a bot check.')`. Neither shows a picker.
  - Record: build `newSiteSet` (name = host without `www.`; settings from the reading's `log._harplus.capture`), `saveSet`, send `harplus:record-set`, then go to `library.html#sets`. A "set already recording" error shows as a toast and leaves the picker as it is.
- Reading page: a button `Find page types on this site` (`id="find-types"`) beside the export menu button, linking to `types.html?reading=<id>`; hidden for record-mode readings.

- [ ] **Step 1: Write failing tests** for `picks.js` (initial ticks; start row cannot be unticked; rename trims and restores; `pagesToRecord` order, `stands` and `typeId`; adding a second example yields two `SitePage`s; `setExample` rejects a non-member; `estimateMinutes(8, 1) === 3`) and for `types-view.js` (the five column headers; a `kind-pill kind-content` with text "content page"; `Stands for 27 more pages`; no Suggest button when `canSuggest` is false; "Could not read (1)" with its reason; `9 pages to record`; a name containing `<b>` is escaped).
- [ ] **Step 2: Run** `node --test test/picks.test.mjs test/types-view.test.mjs` — expected: FAIL.
- [ ] **Step 3: Implement** the four new files, the reading-page button and the CSS.
- [ ] **Step 4: Run** `npm test` — expected: all pass. Load the extension by hand is not possible here; the e2e in Task 9 drives this page.
- [ ] **Step 5: Commit** — "Find page types: discovery page and picker".

---

### Task 6: Site punch list — items, Markdown, export

**Files:**
- Create: `extension/core/site-punchlist.js`
- Modify: `extension/core/punchlist.js` (export `itemMarkdown`, `snapshot`, `blockStatus`, `captureSettings`, `text`, `safeUrl`, `dismissedList`, `BLOCK` and any other helper reused; no behaviour change), `extension/ui/library.js`
- Test: `test/site-punchlist.test.mjs`

**Interfaces:**
- Consumes: `punchItems`, `itemId`, `pathOf`, `hasRuleIds` and the helpers above (`punchlist.js`); `SiteSet`, `SitePage` (Task 4).
- Produces:
  - `SITE_SCOPE = '*'`; `siteItemId(item) → string` = `itemId(item.plugin, item.rule, SITE_SCOPE, item.subject)`
  - `sitePunch(set: SiteSet, readings: { [url]: Reading | null }, { plugins }) → SitePunch` where
    `SitePunch = { pages: PunchPage[], site: SiteItem[], recorded: number, notRecorded: { path, name, reason }[] }`,
    `PunchPage = { path, url, name, kind, typeId, stands: string[] /* paths */, items: Item[] }`,
    `SiteItem = { id /* siteItemId */, item: Item /* from the start page */, pages: string[] /* every recorded path */ }`
  - `sitePunchMarkdown(set, punch, { statuses = {}, siteStatuses = {}, added = [], dismissed = [], dismissedPages = [], checkedAt, summary, baseUrl } = {}) → string`
  - `siteBlocker(set, readings) → string | null` — `"Record these pages before exporting"` when no reading; `"Record these pages again to export a punch list"` when any recorded reading fails `hasRuleIds`.
- Rules:
  - `readings` come from the set's **last round**; a page with no done reading goes to `notRecorded` with its error (`"not recorded"` when none).
  - **Site-wide:** a finding is site-wide when at least two pages were recorded and every recorded page has an item with the same `plugin|rule|subject`, and on each page that key is unique (items that needed a `-2` suffix stay per page). Site-wide items are removed from each page's `items`. Severity and text come from the start page's item (first recorded page if the start page failed).
  - Page order: the set's page order (start, types, singles). Within a page: High, Medium, "When you have time" (phase 1's `SECTIONS`).
  - Markdown, in order: `# Site punch list: <host>`; the start URL; `Recorded <date> · <device> · <throttle> · <runs>`; a coverage line `Read R of L pages linked from the starting page; T page types found; P pages recorded. Pages more than one click from the starting page were not looked at.`; counts `N items (h high / m medium / l low): S site-wide, the rest on P pages`; the recheck line `` Recheck: `node <path-to-hargus>/cli/harplus.mjs recheck <this file> --url <origin>` ``; `## How to use this list` (phase 1's text with: `--url` takes scheme and host only; `--only <path>` rechecks one page; "A fix to a page type's template should clear the item on every page of that type: after it rechecks as fixed on the recorded page, spot-check one of the pages it stands for."; deleting a whole page section stops that page being rechecked); `## Site-wide` with each item as phase 1's `itemMarkdown` plus a line `  - **Seen on:** all N recorded pages` (or, after a recheck, `Still on K of N pages: <paths>`); then per page `## <name>` + a line ``Recorded page: `<path>` `` + (when `stands` is non-empty) `Stands for N more pages: <up to 10 paths>, …and M more`; `## Not recorded` listing pages and reasons; `## New since last check`; `## Dismissed`; the block.
  - The page name in a heading goes through `text()` and has newlines collapsed; the path line, not the name, identifies the section.
  - Block, last line, same escaping as phase 1: `<!-- hargus-punchlist {json} -->` with
    `{ v: 2, kind: 'site', url /* start url */, capturedAt, settings, ran, coverage: { read, linked, further, types }, pages: [{ path, name, kind, typeId, stands }], items: { [id]: { page: path, status, since?, reason?, item } }, site: { [id]: { item, pages: { [path]: { status, since?, reason? } } } }, dismissed: [{ id, title }], dismissedPages: [path] }`.
    Initial status is `open` everywhere. `ran` = plugin ids that finished ok on **every** recorded reading.
  - Library: clicking `[data-site-punchlist]` loads the set's last-round readings and downloads `<host>.site.punchlist.md`; a blocker shows as a toast.

- [ ] **Step 1: Write failing tests** with small synthetic readings (a helper that builds a reading with given findings, as `test/punchlist.test.mjs` does — reuse its helper by moving it to `test/helpers.mjs` if it is local):
  - a finding on all 3 pages → one site item, absent from every page; on 2 of 3 → stays on both pages;
  - a rule that fires twice on one page with the same subject is never site-wide;
  - one recorded page only → `site` is empty;
  - a page whose reading is null → in `notRecorded`, site-wide computed from the rest (Review Focus 4);
  - `siteItemId` equal for the same finding on two different paths, different from both page IDs;
  - Markdown: section order; `Recorded page: \`/products/a\``; `Stands for 27 more pages`; the stands list capped at 10 with a true count; block parses with `JSON.parse` and has `v: 2`, `kind: 'site'`;
  - a page named ``A `b` --> <c>\nd`` (Review Focus 3): the last line still matches phase 1's block-line pattern and round-trips the name;
  - info findings and remote-plugin findings excluded as in phase 1;
  - `siteBlocker` both messages.
- [ ] **Step 2: Run** `node --test test/site-punchlist.test.mjs` — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` — expected: all pass, including every existing `test/punchlist.test.mjs` test unchanged.
- [ ] **Step 5: Commit** — "Site punch list: site-wide items, per-type sections, export from the site card".

---

### Task 7: Site punch list — parse and recheck merge

**Files:**
- Modify: `extension/core/site-punchlist.js`
- Test: `test/site-punchlist.test.mjs`

**Interfaces:**
- Consumes: Task 6; `recheckList`, `parsePunchList`'s line rules, `isLocalRecheck`, `pageError` (`punchlist.js`).
- Produces:
  - `listKind(md) → 'page' | 'site' | null` — from the block's `v`/`kind`.
  - `parseSitePunchList(md) → { meta, visibleIds: Set<string>, visiblePages: Set<string> } | null` — `visiblePages` are the paths on ``Recorded page: `…` `` lines; null when the block is missing, unreadable, or not `v: 2` / `kind: 'site'`.
  - `pagesToCheck(list, { only }) → { paths: string[], error?: string }` — the block's pages minus dismissed ones (previously dismissed, or whose `Recorded page` line is gone); with `only`, that one path, or `error: "no page <only> in this list"`.
  - `recheckSite(list, results: { [path]: { reading } | { error: string } }, { base, local, now, plugins, held }) → { punch, statuses, siteStatuses, added, dismissed, dismissedPages, summary, exitCode }` ready to pass to `sitePunchMarkdown`.
- Rules (spec "IDs" and "Recheck"):
  - Per-page items: run phase 1's `recheckList` on a per-page view of the list (that page's items, `url` = `base` + path, `path` = the page's path) so local/Deploy/Timing, can't-check, dismissal and `since` behave identically. A page with `{ error }` marks all its items `cantcheck` with that reason. A page absent from `results` keeps every stored status.
  - Site items keep one status per page. For a checked page: `still` when the page has an item with the same `plugin|rule|subject`; otherwise what phase 1 would give a missing item (`fixed`, `deploy` or `cantcheck`); `{ error }` → `cantcheck`. Unchecked pages keep their stored status. A site item is **fixed** only when every non-dismissed page's status is `fixed`; `deploy` when every page is `deploy` or `fixed` and at least one is `deploy`; otherwise still there, listing the pages that are not fixed.
  - A site item is never demoted to page items, and a page's `added` never includes an item matching a site key.
  - New findings: with `only` unset and at least two pages checked, a new key present on every checked page becomes one new site item (status `open` on those pages); otherwise new items go under their page.
  - Dismissal: a deleted item line dismisses that ID (phase 1); a deleted `Recorded page` line adds the path to `dismissedPages`, drops its items from the list, and removes it from every site item's pages.
  - `exitCode`: 1 when any per-page status is `still` or `open`, any site item has a page that is `still` or `open`, or anything was added; else 0. (The CLI decides exit 2.)
  - `summary`: `N items on P pages: F fixed, S still there, D verify after deploy[, C can't check]; A new[; X dismissed]`, with ` · rechecked 1 of P pages` appended under `only`.

- [ ] **Step 1: Write failing tests**, each from a list built by Task 6's functions:
  - unchanged readings → nothing fixed, nothing new, exit 1, and re-exporting gives the same IDs;
  - a site item gone from 1 of 3 pages → still there, "Still on 2 of 3 pages" names the two; gone from all 3 → fixed with today's date;
  - `only` one page where the site item is gone → that page `fixed`, the item still not fixed, exit 1 (the false-"fixed" guard);
  - one page `{ error: 'the page answered 404' }` (Review Focus 5) → its items `cantcheck`, others judged, no site item fixed;
  - local `base` → Deploy and Timing items read `deploy` per phase 1;
  - a finding new on every checked page → one site item in `added`; new on one page → under that page; under `only` → under that page;
  - deleting a page's `Recorded page` line → `pagesToCheck` omits it, its items are gone, site items no longer count it;
  - everything fixed → exit 0; a never-rechecked page (`open` statuses) keeps exit 1;
  - `listKind` for a phase 1 file, a site file and plain text; `parseSitePunchList` on a phase 1 file → null, and `parsePunchList` on a site file → null.
- [ ] **Step 2: Run** — expected: FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` — expected: all pass.
- [ ] **Step 5: Commit** — "Site punch list: read back and recheck, per-page status for site-wide items".

---

### Task 8: `hargus recheck` for site lists

**Files:**
- Modify: `cli/harplus.mjs`, `README.md`, `extension/ui/help.js`, `test/report.test.mjs` (help word cap, only if the cap must rise)
- Test: `test/cli.test.mjs`

**Interfaces:**
- Consumes: `listKind`, `parseSitePunchList`, `pagesToCheck`, `recheckSite`, `sitePunchMarkdown` (Tasks 6–7); the existing `recheckReading`, `recheckPlugins`, `writeAtomic`, `extraSettings`, `failure`.
- Produces: `hargus recheck <site-list.md> [--url <base>] [--only <path>] [--out] [--local] [--timeout] [--settings] [--readings <dir>]`.
- Rules:
  - `recheck` reads the file once and branches on `listKind`; `'page'` runs the existing code path untouched.
  - `--url` for a site list is a base: scheme, host and optional port. A base with a path other than `/`, a query or a fragment fails with `--url takes the site's address only (for example http://localhost:4321); pages come from the list` (exit 2). Default: the origin of the list's `url`.
  - `--path` and `--reading` are refused for site lists (exit 2, one line saying why). `--readings <dir>` is the offline route for tests: for each page, a `.har` named by `encodeURIComponent(path)` in that directory; a missing file is that page's `{ error: 'no reading for this page' }`.
  - Pages are recorded one after another with one recorder (open once, close in `finally`); plugin switch-off (`recheckPlugins`) and the localhost validator rule apply as in phase 1, computed once from the block's `ran`.
  - Per page: `pageError(reading)` or a thrown recording error becomes that page's `{ error }`; the run carries on. A line per page goes to stderr: `✓ /products/a` or `✗ /products/a: <reason>`.
  - Exit 2 with the file untouched when the block is unreadable, an option is bad, or **no** page could be checked; otherwise write atomically and exit with `recheckSite`'s code.
  - The usage text gains `--only` and the site meaning of `--url`.
- README: extend "Punch list and recheck" with a short "A whole site" part — find page types, pick, record, export from the site card, `recheck --url http://localhost:4321`, `--only /path`, what site-wide means, and that types are not re-discovered on recheck. Help: two or three sentences on "Find page types on this site"; keep within `test/report.test.mjs`'s word cap or raise the cap by the words added.

- [ ] **Step 1: Write failing CLI tests** using `--readings` with fixture readings written to a temp dir: unchanged site → exit 1 and summary line; all fixed → exit 0; `--only /b` rewrites only that page's statuses; a missing reading for one page → file written, that page can't-check; none readable → exit 2 and the file byte-identical; `--url http://localhost:1/x` → exit 2 with the message; `--path` with a site list → exit 2; a phase 1 list still rechecks (existing tests pass unchanged).
- [ ] **Step 2: Run** `node --test test/cli.test.mjs` — expected: new tests FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` — expected: all pass.
- [ ] **Step 5: Commit** — "hargus recheck: site punch lists, --only; README and Help".

---

### Task 9: AI name suggestions

**Files:**
- Create: `extension/core/type-names.js`
- Modify: `extension/ui/types.js`
- Test: `test/type-names.test.mjs`

**Interfaces:**
- Consumes: `Picks`, `rename` (Task 5).
- Produces:
  - `namePrompt(rows: { id, name, kind, samplePaths: string[], sampleTitles: string[] }[]) → string` — asks for a JSON object `{ "<id>": "<name>" }`, names of at most 4 words, sentence case, no site name; sends only ids, current names, kinds, up to 3 paths and 3 titles per row.
  - `parseNames(answer: string, rows) → { [id]: string }` — tolerant of code fences and prose around the JSON; keeps only known ids; drops names that are empty, longer than 40 characters, or contain a newline, `<`, `>` or a backtick.
  - `suggestNames(picks, model: { prompt(text) → Promise<string> }) → Promise<Picks>` — applies `rename` for each parsed name; on any error or an unparseable answer returns `picks` unchanged.
- Rules: `types.js` sets `canSuggest` from `'LanguageModel' in self && (await LanguageModel.availability()) !== 'unavailable'` (any throw → false) and creates the session on the button's click (a user gesture). While it runs the button reads "Suggesting…" and is disabled; failure shows the toast "Names could not be suggested" and changes nothing. Only rows with 2+ members are sent; singles keep their titles. Never automatic.

- [ ] **Step 1: Write failing tests**: prompt contains each id and no more than 3 paths per row; `parseNames` on clean JSON, fenced JSON, JSON with a sentence before it, an unknown id, a 60-character name, a name with a backtick; `suggestNames` with a stub model applies names; with a throwing model returns the same picks object.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** — "Picker: optional name suggestions from Chrome's built-in model".

---

### Task 10: End-to-end loop and screens

**Files:**
- Modify: `test/e2e/server.mjs`, `test/e2e/run.mjs`, `scripts/screens.mjs`, `screens/after/manifest.json`
- Create: `screens/after/62-find-types-picker.png`, `screens/after/63-site-card.png`

**Interfaces:**
- Consumes: everything above.
- Produces: an e2e site and block.
- Rules:
  - `server.mjs` gains a site at `/types/` (on any host): a home page linking in its `<nav>` to two article pages (`/types/articles/one`, `/types/articles/two`, same layout, 300+ words), a section page (`/types/articles`, link-led), a one-of-a-kind page (`/types/about`), a language version (`/types/ja`, same layout as home) and a link that answers 404 (`/types/gone`). Every page carries one shared defect in the shared template (an `<img>` without `alt` in the header) and the article layout carries one of its own (a low-contrast paragraph). A query flag `?fixed=header`, remembered by the server for the test's duration through a `POST /types/__fix` switch (as the kappa site's `after` does), removes the header defect; `?fixed=article` likewise.
  - e2e block: open a reading of `/types/`, click `#find-types`, wait for the picker; assert one type of 2 pages named from `/types/articles`, `about` among singles and unticked, the language version folded, "Could not read (1)", and the coverage line. Tick nothing else, press Record, wait for the site card to show 3 pages recorded (home, an article, the section page — whichever the grouping makes of it; assert the count the picker showed). Export the site punch list; assert a `## Site-wide` section holding the missing-alt item and the contrast item under the article type only. Run `hargus recheck <file> --url <server origin>` → exit 1, 0 fixed, 0 new. Switch the header fix on; `recheck --only /types/articles/one` → the site-wide item is **not** fixed; full `recheck` → it is fixed. Switch the article fix on; `recheck` → exit 0 unless Deploy items remain (the server is local, so assert the summary's "0 still there" and "0 new").
  - The block runs offline with the same `--settings` mock endpoints the phase 1 block uses, and restores settings in `finally`.
  - `screens.mjs`: `--types-only` shoots the picker (62) and the library site card (63) in the dark theme; add both to the manifest.

- [ ] **Step 1: Add the site and the e2e block** (the block is the failing test).
- [ ] **Step 2: Run** `npm run test:e2e` — expected: the new block passes with every earlier block; fix what it finds in the modules that own it.
- [ ] **Step 3: Run** `node scripts/screens.mjs --types-only`, look at both screens (rows tall, columns apart, pills coloured with text, links readable on dark, the Suggest button absent in headless Chromium).
- [ ] **Step 4: Run** `npm test` and the score check from Global Constraints — expected: all pass, "no differences".
- [ ] **Step 5: Commit** — "Site type shake: e2e loop and screens".

---

### Task 11: Reading in tabs — the fallback

Added 2026-11-10 after Task 3's probe: the user chose plain requests first with an offer to read pages in tabs when that fails. Spec section: "Reading in tabs — the fallback". Runs after Task 10.

**Files:**
- Create: `extension/browser/tab-reader.js`
- Modify: `extension/core/discover.js`, `extension/ui/types.js`, `extension/ui/types-view.js`, `extension/ui/help.js`, `README.md`, `test/e2e/server.mjs`, `test/e2e/run.mjs`
- Test: `test/discover.test.mjs`, `test/types-view.test.mjs`

**Interfaces:**
- Consumes: `discover`, `Discovery` (Task 3); `blockedHtml`, the picker flow (Task 5); `groupPages` (Task 2).
- Produces:
  - `discover` gains an option `startViaFetchPage: boolean` (default false): when true, `startHtml` is ignored and the start page is read through `fetchPage` first (counted against neither `linked` nor `read`); if it is unreadable, `discover` resolves with `pages: []`, `blocked: true` and that reason in `unreadable`.
  - `shouldOfferTabs({ startFailed, discovery, grouping, via }) → boolean` in `discover.js` — true when `via === 'fetch'` and (`startFailed` or `discovery.blocked` or `grouping.shell`); always false when `via === 'tabs'`.
  - `TAB_LOAD_MS = 20_000`, `TAB_SETTLE_MS = 1_000`
  - `openTabReader() → Promise<{ fetchPage(url) → Promise<{ status, url, html }>, close() → Promise<void> }>` in `extension/browser/tab-reader.js` — one background tab (`chrome.tabs.create({ active: false, url: 'about:blank' })`), the debugger attached to it; `fetchPage` navigates, waits for the load event then `TAB_SETTLE_MS`, and returns the main document's final URL, its HTTP status and `document.documentElement.outerHTML`; a load that passes `TAB_LOAD_MS` rejects with `did not finish loading`; `close` detaches and removes the tab and is safe to call twice.
  - `blockedHtml(reason, { offerTabs: boolean })` — with `offerTabs`, adds `<button id="read-in-tabs">Read these pages in tabs instead</button>` and the note `Slower. Each page opens fully in a background tab, as you, signed in if you are.`
- Rules:
  - No new manifest permissions: use `chrome.debugger` as `extension/browser/capture.js` does (read how it attaches, sends commands and listens for events; reuse its helpers where they are exported, do not copy its recording logic).
  - The tab route reads **every** page in the tab, the starting page included (`startViaFetchPage: true`); a discovery never mixes the two sources.
  - Same limits as the plain route: `MAX_PAGES`, one at a time, `GAP_MS` between pages, `SKIP`, stop on 429, Stop. The tab is closed in a `finally` whether discovery finishes, is stopped, fails, or the picker page is closed (`pagehide`).
  - After a tab-route discovery, `shell` or `blocked` shows the plain message with `offerTabs: false`.
  - The progress line says `Reading pages in a tab · 12 of 40` on this route.
  - While a set is recording (`harplus:set-status` reports a running set) the tab button shows the toast "Wait for the recording to finish" and does nothing: one debugger user at a time.
  - Help and README each gain one or two sentences: what the offer means, that it is slower, and that pages load as the user.
- e2e: `server.mjs` gains `/guarded/` — the `/types/` pages again, but any request whose `sec-fetch-dest` header is not `document` gets a 403 — and `/app/`, a home page plus three pages whose `<main>` is empty until an inline script fills it (two sharing one layout, one different). The e2e block: a reading of `/guarded/`, Find page types → the blocked message with the tab button; click it → the picker appears with the article type; no tab is left open afterwards. Then `/app/` → "built in the browser" with the tab button; click → a picker with one type of two pages and one single.

- [ ] **Step 1: Write failing unit tests**: `discover` with `startViaFetchPage` (start read through `fetchPage`; an unreadable start → `blocked` true, `pages` empty, no candidate requested); `shouldOfferTabs` for each of the three reasons and false for `via: 'tabs'`; `blockedHtml` with and without the offer (button id, the note's exact text).
- [ ] **Step 2: Run** `node --test test/discover.test.mjs test/types-view.test.mjs` — expected: FAIL.
- [ ] **Step 3: Implement** the core and view changes, `tab-reader.js`, and the wiring in `types.js`.
- [ ] **Step 4: Add the two e2e sites and the e2e block; run** `npm run test:e2e` — expected: all blocks pass.
- [ ] **Step 5: Run** `npm test` — expected: all pass.
- [ ] **Step 6: Commit** — "Find page types: read pages in tabs when plain requests are refused or the site is built in the browser".
