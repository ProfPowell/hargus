# HARgus architecture

## Flow of a reading

```
 popup / shortcut / harplus.capture()
            │
            ▼
 background.js (service worker)
            │  takeReading(tabId, options)
            ▼
 browser/capture.js — CaptureSession ──── chrome.debugger (DevTools protocol) ──── the tab
   attach → emulate (device, throttle, cache) → optional extra timing runs → load coverage
   → reload → wait for network idle → scroll → screenshots → probes + page-phase plugins
            │  events                              ▲
            ▼                                      │ evaluate(fn, args, world)
 core/recorder.js — CDP events → HAR pages/entries, TLS per origin
            │
            ▼
 core/harplus.js — createReading() → save immediately (analysis: 'pending')
            │
            ├─── deferred extra views (devices, resilience, i18n, a11y, breakpoints)
            │       ── detach ── → browser/store.js (`patches` store)
            ▼
 ui/reading.html — core/plugin-host.js (phases: analyze, enrich; waits for views patch if `needs: ['views']`)
            │       ctx.fetch / ctx.dns (DoH) / ctx.results …
            ▼
 browser/store.js — IndexedDB v3 { readings, index, patches, sets }
            │
            ▼
 ui/library.html · ui/reading.html · ui/compare.html · ui/types.html
```

The CLI (`cli/harplus.mjs`) starts at `core/harplus.js` (`ensureHarPlus` on any HAR file) and runs
the same `plugin-host` + plugins in Node for `analyze`, `summary` and `punchlist`. For `record` and
`recheck`, `cli/record.mjs` launches Chromium with the unpacked extension via Playwright to capture
live pages end to end.

## Layers

| Layer | Files | Depends on |
|---|---|---|
| Core (environment-neutral) | `core/har-util.js`, `core/psl.js`, `core/recorder.js`, `core/harplus.js`, `core/plugin-host.js`, `core/doh.js`, `core/score.js`, `core/views.js`, `core/compare.js`, `core/sets.js`, `core/library-groups.js`, `core/discover.js`, `core/page-types.js`, `core/punchlist.js`, `core/site-punchlist.js`, … | nothing but `fetch`, `crypto`, `structuredClone` |
| Plugins | `plugins/*.js`, `plugins/kb/*`, `plugins/tech-signatures.js`, `plugins/vendor/axe.min.js` | core |
| Browser | `browser/capture.js`, `browser/capture-*.js`, `browser/keyboard-walk.js`, `browser/translate-view.js`, `browser/tab-reader.js`, `browser/store.js`, `browser/settings.js` | core, `chrome.*`, IndexedDB |
| Shells | `background.js`, `ui/*` (`popup`, `options`, `library`, `reading`, `compare`, `types`), `cli/harplus.mjs`, `cli/record.mjs`, `cli/whois.mjs` | everything above |

Things likely to change — what to check, which services to call, how results look — live in
plugins and knowledge-base tables. Things that should stay put — the format, the recorder, the
plugin contract — live in core. Adding a check never touches capture code.

## Decisions and trade-offs

**`chrome.debugger` for capture.** The alternatives were `chrome.devtools.network.getHAR()` (needs
DevTools open, only sees what happened after it opened) and `webRequest` (no bodies, no detailed
timings, no TLS details, no screenshots). The debugger gives a complete, DevTools-grade record —
redirect hops, raw headers including cookies, TLS certificates, response bodies, cross-site
iframes and workers via flat sessions — plus screenshots, coverage and device emulation. Cost: the
"started debugging this browser" bar during capture and a strong permission.

**Modular capture layer.** Capture is split across focused sibling modules under `extension/browser/`
with `capture.js` as the slim coordinator (`CaptureSession` lifecycle, CDP event dispatch and public
API):

- `capture-cdp.js` — device/throttle presets, CDP emulation, child-target handling, body fetching, script injection and page evaluation (defaults to isolated worlds via `Page.createIsolatedWorld` for main and cross-origin frames, and honours `userGesture` only in isolated worlds).
- `capture-screenshots.js` — viewport, thumbnail and full-page screenshot capture plus pixel stats decoding.
- `capture-views.js`, `capture-view-probes.js`, `capture-view-mutators.js` — extra-views orchestration, isolated-world layout/measurement/self-check probes and reversible DOM mutators (paired with `translate-view.js` for on-device Chrome translation, which falls back to the main world without `userGesture` only when isolated `Translator` is unavailable).
- `capture-focus.js` — focus-ring probe and keyboard Tab walk (paired with `keyboard-walk.js`).
- `capture-coverage.js` — CDP V8 JavaScript and CSS rule load coverage.
- `capture-runs.js` — multi-run timing orchestration (1 / 3 / 5 runs).

**Reload by default.** A HAR is only complete if recording starts before the document request.
Reload mode gives repeatable readings; Record handles flows; Snapshot covers pages that cannot be
reloaded, at reduced fidelity.

**Sensing vs. interpreting.** Page-phase plugins and probes collect raw data while the page is
live; analysis is pure functions over the stored reading. That is what makes **Re-run analysis**
and the CLI possible, and it keeps most plugin code testable in Node with fixtures.

**Plugins are bundled, or remote.** Manifest V3 forbids loading remote code into an extension.
Plugins therefore ship in the package (one module + one line in `plugins/index.js`) or run outside
it as HTTP endpoints. Remote plugins are the escape hatch for heavy or non-JS tools; endpoints must
use `https://` except loopback (`localhost`, `127.0.0.1`, `[::1]`), enforced in both
`ui/options.js` and `plugins/remote.js`, with `redirect: 'error'` when sending a Bearer token.

**Public, keyless lookups first — with unified private-network guards.** DNS over HTTPS instead of a
DNS library; RDAP instead of WHOIS (port 43 is not reachable from a browser, and RDAP is structured
JSON); Team Cymru's DNS interface for IP→ASN; Shodan InternetDB for exposure. Keyed services (ipinfo
token, AbuseIPDB, VirusTotal, GreyNoise) are optional upgrades. Every result lists the hosts
contacted. Canonical `isPrivateHost` / `isPrivateIP` helpers in `core/har-util.js` (covering IPv4,
IPv6, IPv4-mapped IPv6, `localhost`, `*.localhost`, `*.local`, `*.internal` and `home.arpa`) guard
enrich plugins and CLI WHOIS so private/local targets are never leaked to public lookup services.
Upload validators (`html-validate`, `css-validate`) are opt-in (`defaultEnabled: false`) and skip
private/localhost targets unless a local validator endpoint is configured.

**One JSON file per reading.** Screenshots are embedded as base64 so a reading is a single
portable file that any HAR tool accepts. That costs about a third more space than binary; the
shareable `.lite.har` export (`stripForSharing` in `core/harplus.js`) drops response bodies, large
screenshots and console message text, and by default redacts sensitive credentials (`Authorization`,
`Cookie`, `Set-Cookie`, cookie values, `postData`, sensitive query parameters and user notes),
recording `stripped.credentials: true`.

**Bundled Public Suffix List (`core/psl.js`).** `core/psl.js` embeds the full official Mozilla
Public Suffix List (separate ICANN and Private sections as compact reversed-label tries, decoded
lazily on first use with zero runtime dependencies). `core/har-util.js` delegates `registrableDomain`,
`publicSuffix` and `parseDomain` to it, supporting exact, wildcard and exception rules plus
Unicode/Punycode parity: `target.domain` uses ICANN rules for WHOIS/DNS apex lookups while
`target.site` (`siteOf()`) includes Private suffixes (`github.io`, `vercel.app`, `s3.amazonaws.com`…)
for first-party boundaries. `scripts/update-psl.mjs` refreshes the bundled tries from
`publicsuffix.org` (or a local `public_suffix_list.dat`).

**Library grouping and trends (`core/library-groups.js`).** Pure grouping and trend logic powers the
Library's **By site** view (`ui/library.html`, `ui/library.js`, `ui/library-card.js`,
`ui/library-groups.css`), clustering index records by site and rendering accessible inline SVG score
sparklines and deltas when a site has two or more scored readings.

**Reference data at runtime (pinned & offline-safe).** The community `webappanalyzer` fingerprint
database (GPL-3.0, pinned to commit `9c3181f`) and the W3C `web-features` dataset (Apache-2.0,
pinned to `3.50.0`) are downloaded when first needed and cached for a week via `plugins/kb/reference.js`.
HARgus ships only the matchers, which keeps the repository's licence independent of the data's while
avoiding floating upstream URLs. Under strict offline mode (`ctx.offline`, set whenever
`phases.enrich === false` or CLI `--no-lookups` is passed, or via a plugin's `offline` option), both
use cached data if present and never hit the network: built-in tech signatures still run and
Baseline skips cleanly when uncached.

**Explicit CSPs and zero external fetches in UI/exports.** `extension/manifest.json` declares an
explicit extension-page CSP (`script-src 'self'; object-src 'none'; img-src 'self' data:; base-uri 'none'; frame-src 'none';`),
and standalone HTML reports (`ui/report.js`) and comparison exports (`ui/compare-view.js`) embed a
strict `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none';`).
Social/search share previews (`ui/previews.js`) render only captured `data:` thumbnails and fall
back to a text placeholder rather than issuing external `<img>` requests.

**Let the browser parse.** The CSS plugin hands every stylesheet — including cross-origin ones,
from recorded bodies, via constructable stylesheets — to the browser's own CSS parser instead of
shipping a parser. What it counts is exactly what the browser understood.

**IndexedDB, no wrapper.** Schema version 3 uses four object stores:

- `readings` — full HAR-PLUS documents (`{ id, har }`).
- `index` — lightweight summary records for the library list (title, host, thumbnail, score/grade, finding counts, indexed by `capturedAt`), keeping the list fast with hundreds of readings.
- `patches` — deferred extra-view results (`{ id, screenshots, capture, warnings, timing }`) written when views finish after the core reading is already saved, then merged by the reading tab.
- `sets` — named compare sets and site page sets (`core/sets.js`), holding URL lists, capture settings and recorded rounds while referencing individual readings by ID.

**Site discovery and `browser/tab-reader.js`.** To audit a whole site rather than one page,
`core/discover.js` normalizes same-host links one click from a starting reading and fetches them
politely (`GAP_MS`, up to 100 pages, per-page timeout), extracting layout skeletons and structural
outlines via `core/page-signals.js`. `core/page-types.js` clusters pages into templates/types and
`core/picks.js` selects representatives into a site set (`ui/types.html`, `core/sets.js`), which
`background.js` records sequentially via `core/round.js`. When a site blocks plain requests or
renders client-side shells, `browser/tab-reader.js` opens a single background tab with
`chrome.debugger` attached (`Fetch.requestPaused`) to read rendered HTML as the user in an isolated
execution world (`Page.createIsolatedWorld`) — failing sign-out/destructive `SKIP` URLs (including
percent-encoded variants), off-site main-frame redirects, non-`http(s):` subframes and downloads
before they proceed, closing popup tabs opened by the reader tab, auto-dismissing JS dialogs, and
bounding each page with a shared deadline.

**Punch lists and recheck.** `core/punchlist.js` converts high, medium and low findings into a
Markdown checklist with stable `HG-` IDs (FNV-1a 32-bit of `plugin|rule|path+query|subject`) and an
embedded machine-readable `hargus-punchlist` block. `core/site-punchlist.js` aggregates a site set's
recorded pages and promotes findings shared by every recorded page into a `Site-wide` (`*`) section.
`cli/harplus.mjs recheck` uses `cli/record.mjs` (Playwright + unpacked extension) to re-record the
page or site locally or live and update each item's status (`fixed`, `still there`, `verify after
deploy`, or `can't check`).

**No build, zero runtime dependencies.** ES modules load directly in the service worker, extension
pages and Node. The UI is HTML, CSS (`@layer`, `light-dark()`, popover, `<dialog>`) and small
modules. `axe-core` is bundled in-repo at `extension/plugins/vendor/axe.min.js` (alongside
`LICENSE-axe-core.txt`, updated via `npm run vendor:axe` / `sh scripts/vendor-axe.sh`), so full WCAG
audits work offline without runtime downloads. Dev dependencies are used only for E2E tests, CLI
recording/recheck, and static typechecking.

## Known limits

- Full-page screenshots of very tall pages are truncated at 20,000 CSS px; sticky headers repeat.
- In-page metrics are a single local load (lab data), not field data.
- WebSocket frames, EventSource streams and service-worker-internal fetches are not recorded yet.
- In Record mode, page titles for pages you leave within a fraction of a second may fall back to the URL.
- JavaScript API references are string matches in script source, not observed calls.
- The W3C CSS validator lags the newest CSS; some modern syntax is reported as errors.
- Closed shadow roots are invisible to the HTML and CSS plugins.
