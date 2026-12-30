# HARgus

HARgus takes a **reading** of any web page. Readings are saved as **HAR-PLUS** files, the open format
behind it, which keeps its name. Point HARgus at a page and it records the full HTTP conversation (HAR),
screenshots, and runs a stack of plugins that read the page, analyze the traffic and look things up —
metadata, Web Vitals, accessibility, tech stack, security headers and TLS, DNS, WHOIS, IP and
hosting, exposure, well-known files and more. Readings are searchable and exportable.

A reading is a valid **HAR 1.2** file with one extra field, `log._harplus`, so it still opens in
Chrome DevTools or any HAR viewer. That is the whole idea: HAR is the conversation; HAR-PLUS is
the conversation plus everything you learned about it.

```
extension/   Chrome extension (MV3): capture, plugins, popup, viewer — no build step, no dependencies
cli/         Node CLI: record live pages via Playwright, turn any HAR into HAR-PLUS, recheck punch lists
examples/    Remote plugin example (Lighthouse over HTTP)
docs/        FORMAT (the file format), PLUGINS (authoring), ARCHITECTURE (how it fits together)
test/        node:test unit tests + Playwright end-to-end test
```

## Install (unpacked)

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → choose the `extension/` folder.
3. Pin **HARgus** to the toolbar.

axe-core is bundled and the **axe-core audit** plugin is on by default (`sh scripts/vendor-axe.sh [version]` upgrades the bundled copy). The full Mozilla Public Suffix List is also bundled offline for accurate registrable-domain and first-party boundaries (`node scripts/update-psl.mjs` refreshes it).

## Take a reading

Open a page, click the toolbar button (or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd>):

| Mode | What happens | Use it for |
|---|---|---|
| **Take reading** | Reloads the page and records everything until the network goes idle, scrolls to trigger lazy content, then captures | The normal case |
| **Record** | Records from now until you press Stop — across navigations | Multi-page flows, SPAs, checkout or login journeys |
| **Snapshot** | No reload; rebuilds approximate traffic from Resource Timing | Pages you cannot reload (posted forms, fragile state) |

Capture options (popup or Options): desktop / mobile / tablet emulation, network + CPU throttling,
cache bypass, multi-run timing (1 / 3 / 5 runs), CDP code coverage, full-page screenshot, extra views
(devices, no JavaScript / no CSS / no images, right-to-left / on-device translations / long text,
vision deficiencies, dark mode / forced colours / high contrast / print, WCAG reflow / text spacing / 200% text,
and CSS breakpoint edges), and which response bodies to keep.

While capturing, Chrome shows a *"HARgus started debugging this browser"* bar — that is the
`chrome.debugger` API at work. It disappears when the reading is done.

## What's in a reading

The reading page groups plugins by purpose. "Leaves your machine?" says what each one sends where.

**How it's built** — for students of site composition

| Plugin | What it reads | Leaves your machine? |
|---|---|---|
| HTML composition | semantic vs. generic markup, landmarks, class conventions (BEM, utility-first, CSS Modules, CSS-in-JS), web components and shadow DOM, media, forms, inline styles/handlers, obsolete markup | no |
| CSS composition | every stylesheet parsed by the browser (incl. cross-origin and shadow roots): layers, nesting, container queries, specificity, `!important`, custom properties, palette, typography, framework signals | no |
| Technology stack | CMS, frameworks, servers, CDN, analytics, ads, marketing, consent and payment vendors — built-in table plus the community Wappalyzer-format database (~7,600 technologies) | downloads a pinned database revision from GitHub (weekly, cached; skipped in offline mode); nothing about the page |
| JavaScript & build | bundler/build fingerprints, modules, minification, legacy transpilation, public source maps, `eval`/`document.write`, compromised CDNs, platform API references | no |
| Platform features (Baseline) | every HTML/CSS/JS/HTTP feature detected, labelled Widely / Newly / Limited available (W3C web-features) | downloads a pinned web-features release from jsDelivr (weekly, cached; skipped in offline mode); nothing about the page |
| Resilience | how much of the page (text and links) survives without JavaScript, CSS or images, from the views measured during capture | no |
| Console | uncaught errors, console errors, CSP and mixed-content violations, deprecations and browser Issues during load | no |
| Layout | layout breakage at the edges of the busiest CSS breakpoints, and `100vw` widths | no |
| `<head>` order | orders the `<head>` by Capo.js weights from the HTML as served and flags elements that delay rendering | no |

**Quality, performance & accessibility**

| Plugin | What it reads | Leaves your machine? |
|---|---|---|
| Page metadata | title, description, canonical, OG/Twitter, JSON-LD organization, outline, links, forms, social profiles, contacts | no |
| Content | reading level, heading structure, navigation and links on the page | no |
| Web vitals | LCP, CLS, FCP, TTFB, blocking time, render-blocking resources | no |
| Images | sizes, formats, loading hints and savings measured by re-encoding the largest raster images as WebP and AVIF | re-downloads up to 20 images from their own hosts (cache-first, no cookies; skips private-network URLs when the page is public; no page data sent elsewhere) |
| Images & alt text | every image with its alt text, a WAVE-style verdict and a thumbnail from the page screenshot | no |
| Accessibility basics | alt text, labels, names, title, lang, zoom, duplicate IDs, tabindex, autoplay, hidden focusables | no |
| Contrast | WCAG 2 contrast for every visible text element against its real background, with APCA as advice | no |
| Structure | headings, landmarks, label-in-name, links, ARIA references, alt text, autocomplete, target size, focus order, focus styles and the keyboard walk | no |
| axe-core audit | full WCAG audit with Deque axe-core (bundled; includes needs-review results) | no |
| Accessibility views | reflow (320 px), text spacing, 200% text, dark mode, forced colours, contrast preference and print, from the views measured during capture | no |
| Network | page weight, request mix, hosts, protocols, compression, caching, errors, redirects | no |
| Code coverage | JavaScript and CSS not used during load (via CDP coverage), with estimated transfer cost | no |
| HTML validation *(off)* | W3C Nu Html Checker errors and warnings | page HTML → validator.w3.org (or your own); off by default so authenticated/local pages are never uploaded automatically, and skips private/localhost targets unless a local validator endpoint is configured |
| CSS validation *(off)* | W3C CSS Validation Service on first-party stylesheets | CSS → jigsaw.w3.org (or your own; falls back to URL with query string stripped if CSS was not recorded); off by default, and skips private/localhost targets unless a local validator endpoint is configured |
| Link check | broken links, redirects, HTTPS → HTTP downgrades, Open Graph image size | requests every linked URL, on this site and elsewhere, from its own host (HEAD, then GET if HEAD fails; no cookies) and the Open Graph image; private-network links and redirects to them are skipped |
| PageSpeed Insights | Lighthouse scores + real-user Core Web Vitals (Chrome UX Report); needs a free Google API key | URL (query string stripped) → Google, which loads the page; private/localhost targets are skipped |

The link check covers external links by default. To check only links on the page's own site, turn off
the Link check option "Also check external links". It checks up to 2,500 links by default; set "Most links to check"
to 0 for no limit.

**Security**

| Plugin | What it reads | Leaves your machine? |
|---|---|---|
| Security | HTTPS/HSTS, TLS certificate, security headers, CSP quality, cookie flags, mixed content, version disclosure | no |
| Mozilla Observatory *(off)* | security-header grade from Mozilla's HTTP Observatory | hostname → observatory-api.mdn.mozilla.net, which scans the site |
| Exposure (Shodan) | open ports, CVEs, tags and co-hosted names for first-party IPs | IPs → internetdb.shodan.io |
| Reputation | AbuseIPDB, VirusTotal, GreyNoise verdicts (needs your keys) | IP/domain → those services |

**Infrastructure & intel**

| Plugin | What it reads | Leaves your machine? |
|---|---|---|
| DNS | A/AAAA, CNAME chain, NS, MX, TXT, CAA, DNSSEC, SPF/DMARC/DKIM/MTA-STS/BIMI, verified SaaS | hostname/domain → DoH resolver |
| WHOIS (RDAP) | registrar, dates, status, nameservers, registrant — RDAP, falling back to WHOIS for TLDs without it (e.g. `.edu`) | domain → rdap.org / registries; who-dat.as93.net fallback (CLI uses port 43) |
| IP & hosting | reverse DNS, ASN, netblock owner, location, hosting/CDN provider | IPs → DoH (Team Cymru), rdap.org, ipinfo.io |
| Well-known files | robots.txt + AI-crawler policy, security.txt, sitemap, ads.txt, llms.txt, app links, manifest | the site itself only (no cookies) |
| History & popularity | Wayback Machine first/last capture and change frequency, Tranco rank | hostname → web.archive.org; domain → tranco-list.eu |
| CT subdomains *(off)* | hostnames from Certificate Transparency logs | domain → crt.sh |

**Sustainability**

| Plugin | What it reads | Leaves your machine? |
|---|---|---|
| Carbon | CO₂ per visit, estimated with the Sustainable Web Design Model v4, with green-hosting check | hostnames → api.thegreenwebfoundation.org |

**International**

| Plugin | What it reads | Leaves your machine? |
|---|---|---|
| International | translation and right-to-left readiness: longer text, mirrored layout, text direction, logical CSS, `lang` and `hreflang` | no |
| Language & text | declared vs. detected language (on-device via Chrome or script check), untagged passages, untranslated labels, character encoding, garbled text and hard-coded date/price formats | no |

Every plugin returns three things: **data** (facts), a **summary** (the readout lines shown on the
dashboard) and **findings** (`high` / `medium` / `low` / `info`, tagged security, performance,
accessibility, content, seo, privacy, quality, infrastructure, intel, international or sustainability). Each result also records which
hosts it contacted.

### The report

The reading page opens on an **Overview**: a screenshot, a one-line summary, an overall score and a
card per area — Performance, Accessibility, Security, Content, Build, Infrastructure,
International and Sustainability — each with a 0–100 score, a grade, key numbers and its worst
finding. Each area has its own page with charts
(Web Vitals meters, page-weight donut, header checklists, request path, domain lifetime…),
its findings and every plugin's detail. "How is this scored?" on each area page shows the arithmetic.

The **Screens** page lines the desktop, tablet and phone shots up at true relative size. Next to the
original it puts the page without JavaScript, without CSS and without images, with how much text and
how many links survive; the **Resilience** plugin turns that into findings, so a page that shows
almost nothing without JavaScript is flagged. An International section adds right-to-left, on-device
translated (German, Arabic, Japanese) and long-text (pseudo-localized) views, which the **International**
plugin checks for clipped text and sideways scrolling; additional views cover vision deficiencies,
display preferences (dark mode, forced colours, high contrast, print), WCAG layout checks (320 px
reflow, text spacing, 200% text) and CSS breakpoint edges.

**Export → Print or save as PDF** prints every page in order. **Export → Standalone HTML report**
saves a single `.html` file that opens anywhere without the extension — with no scripts, an explicit
strict Content Security Policy (`default-src 'none'`), embedded `data:` screenshots/fonts only, and
social/search previews that never fetch external `<img>` URLs. From the CLI:
`hargus summary reading.har --report report.html`.

## Review readings

The **Readings** page lists everything you captured (search, sort by date, host or issues, and import
HAR files). Switch between **By date** and **By site** to group readings under collapsible site
sections; sites with two or more scored readings show a score trend sparkline and delta alongside the
latest score and grade. Select readings to **Compare** side by side (up to 8 at once) or save them
into **Sets** under the Sets tab to record repeated rounds over time.

A reading page has: the overview and per-area dashboards, screenshots and extra views, all findings
with filters, each plugin's detail, a network waterfall with request inspector, and notes/tags.
Export as a full HAR-PLUS file, a lighter shareable `.lite.har` file (no bodies, thumbnail only,
with sensitive credentials — `Authorization`, `Cookie`, `Set-Cookie`, cookie values, `postData`,
sensitive query parameters and notes — redacted and marked `stripped.credentials: true`), a
standalone HTML report, a punch list, or a Markdown brief for tickets and CRM notes. **Re-run
analysis** applies newer plugins or settings to old readings without the live page.

## Command line

```sh
node cli/harplus.mjs record https://example.com  # record a live page (Playwright + extension) → example.com.plus.har
node cli/harplus.mjs record https://example.com --device mobile --throttle slow-4g --no-views --report report.html
node cli/harplus.mjs analyze site.har            # any HAR (DevTools, Firefox, Safari, Playwright…) → site.plus.har
node cli/harplus.mjs analyze site.har --no-lookups --enable html-validate
node cli/harplus.mjs summary site.plus.har --md  # readout + findings as Markdown
node cli/harplus.mjs summary site.plus.har --report report.html  # standalone HTML report
node cli/harplus.mjs plugins
```

`hargus record <url>` launches headless Chromium with the unpacked extension (install once with
`npm install && npx playwright install chromium`), runs the full capture including page-phase plugins,
and writes `<host-path>.plus.har` (or `-o <file>`). Options: `--device <desktop|mobile|tablet>`,
`--throttle <none|slow-4g|3g>`, `--runs <1|3|5>`, `--no-views` (skip extra views for faster capture),
`--no-lookups` (offline only), `--settings <file>`, `--profile <general|content|commerce|webapp|public>`,
`--timeout <S>` (seconds per timing run, default 300), `--report <file>`, `--md`, `--headed` (visible
Chromium) and `-q` / `--quiet`.

Keys come from `PAGESPEED_API_KEY`, `HARPLUS_IPINFO_TOKEN`, `ABUSEIPDB_KEY`, `VT_API_KEY`, `GREYNOISE_KEY`.
For `analyze`, page-phase plugins need the live page, so they only run in the extension or via `record`.
The CLI queries WHOIS over port 43 directly; `--no-lookups` enforces strict offline mode (skips all
enrich plugins and blocks network downloads for both the `webappanalyzer` fingerprint database and the
`web-features` Baseline dataset).

## Punch list and recheck

A punch list is a reading's high, medium and low findings as a Markdown checklist, for you or a coding
agent to work through. Export it from a single-page reading (**Export → Punch list for fixing**) or from the CLI:
`node cli/harplus.mjs punchlist site.plus.har` (writes `site.punchlist.md`). Each item has a stable
`HG-` ID and a tag: **Page** (fix it in the code and recheck locally), **Deploy** or **Timing**
(depends on the real server or measured speed: verify after you deploy). Findings from remote plugins
are counted but not tracked.

`hargus recheck` records the page again (headless Chromium with the extension) and marks each item
fixed, still there, verify after deploy, or can't check (with the reason), adding anything new:

```sh
npm install && npx playwright install chromium   # once, in the HARgus folder
node cli/harplus.mjs recheck site.punchlist.md --url http://localhost:4173/pricing?plan=pro
```

Recheck a local production build (build, then preview) at the same path and query as the list.
`--url` sets the page (default: the list's URL); `--path <path-and-query>` sets the path the IDs use
when the local route differs; `--local` treats any host as local (localhost, private addresses,
`.local`, `.internal` and `.test` names, and an https list rechecked over http already are);
`--settings <file>` passes extension settings (validator endpoints, API keys, plugin options);
`--reading <file>` uses a saved reading instead of recording; `-o` writes elsewhere instead of in place.
Plugins the original reading did not run stay off, and on a local URL so do the HTML and CSS
validators, which upload the page, unless `--settings` enables them or points them at a local validator.

Exit codes: **0** nothing still there and nothing new; **1** something is; **2** the recheck could
not run (recording failed, a bot check, waiting or error page, nothing matched under another path,
or the list's block is missing) and the list is left unchanged. Deleting an item's line dismisses
it for good; dismissed items are listed at the end of the file.

### A whole site

To fix a whole site, not one page, start from a one-page reading of it: the **Find page types on
this site** button on the reading page reads that page and the pages it links to, and groups them
into types. Pick the types to record, record them, then export **Site punch list (.md)** from the
site's card under **Sets**.

Those pages are read with plain requests, without cookies. When a site refuses them, or builds
its pages in the browser, HARgus offers **Read these pages in tabs instead**: slower, as each
page opens fully in one background tab, and the pages load as you, signed in if you are.

The list has one section for each recorded page, and a **Site-wide** section for findings that
every recorded page has. Fix a site-wide item once, in the shared template or header. Each
site-wide item is marked on every page. A page stands for the pages of its type, so after a fix
clears it, spot-check one of those.

```sh
node cli/harplus.mjs recheck site.punchlist.md --url http://localhost:4321
node cli/harplus.mjs recheck site.punchlist.md --url http://localhost:4321 --only /products/a
```

`--url` takes the site's address only: scheme, host and port. Every page is recorded at its own
path. `--only <path>` rechecks one page; the others keep their marks. `--path` and `--reading`
are for single pages; `--readings <dir>` takes saved readings, one `<encoded path>.har` for each
page. Page types are not found again on a recheck: the list's pages are the pages.

A page that cannot be checked (it answered with an error, or redirected to another path) is
marked can't check, and the list remembers it: the exit code is at least **1** until that page is
checked, with `--only` too. Exit **2** means no page could be checked, the list's block is
unreadable, or an option is wrong; the file is then left unchanged.

A page that failed to record is listed under **Not recorded** and is not rechecked. To include
it, record the set again and export a fresh list.

## Extend it

- **In-repo plugin:** one ES module that default-exports `{ id, name, phase, run() }`, added to
  `extension/plugins/index.js`. It runs in the extension, the viewer and the CLI. See
  [docs/PLUGINS.md](docs/PLUGINS.md).
- **Remote plugin:** any HTTPS endpoint (or `http://` on loopback: `localhost`, `127.0.0.1`, `[::1]`),
  any language. Add it under Options → Remote plugins. The
  [Lighthouse example](examples/remote-lighthouse/) turns a reading's URL into Lighthouse scores
  and findings.

## Privacy and permissions

- `debugger` — records the network conversation and captures screenshots through the DevTools protocol.
- `<all_urls>` — lets lookup plugins call DoH, RDAP and similar services, and fetch the site's
  well-known files. Fetches are made **without your cookies**.
- Readings live in the extension's IndexedDB on your machine. API keys live in extension storage.
- Lookups can be turned off as a group (popup → Plugins) or per plugin.
- **Opt-in upload validators & private-network guards:** **HTML validation** and **CSS validation**
  are off by default so authenticated or local pages are never uploaded to W3C automatically; they
  skip private/localhost targets unless pointed at a local validator endpoint. Unified
  `isPrivateHost` / `isPrivateIP` guards across all enrich plugins prevent private or localhost
  targets from being sent to public lookup services.
- **Shareable `.lite.har` redaction:** `stripForSharing` drops response bodies and full screenshots,
  clears console message text, and redacts sensitive headers (`Authorization`, `Cookie`,
  `Set-Cookie`, etc.), cookie values, `postData`, sensitive query parameters and personal notes by
  default (`stripped.credentials: true`).
- **Strict CSPs & zero external viewer fetches:** extension pages enforce
  `script-src 'self'; object-src 'none'; img-src 'self' data:; base-uri 'none'; frame-src 'none';`,
  and standalone HTML reports/comparisons enforce
  `default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none';`.
  Share and search previews (`previews.js`) render only captured `data:` thumbnails and never fetch
  external `<img>` URLs.
- **Isolated-world execution:** capture probes/mutators (`capture-cdp.js`) and background tab reads
  (`tab-reader.js`) execute in isolated worlds so page scripts cannot tamper with extraction or gain
  user activation.
- **Remote plugin transport:** remote plugin URLs must use `https://` (plain `http://` is allowed
  only for loopback `localhost`, `127.0.0.1`, `[::1]`), and redirects are blocked when sending a
  Bearer token.
- **Pinned reference datasets & strict offline mode:** the `webappanalyzer` fingerprint database and
  W3C `web-features` dataset are fetched from pinned revisions/versions, cached for a week, and make
  zero network calls in offline mode (`--no-lookups` or enrich disabled).

## Writing the name

- Always **HARgus**: capital HAR, lower-case gus, one word.
- Never "Hargus", "HARGUS", "HAR-gus" or "HARGus".
- **HAR-PLUS** is the file format and keeps its name; HARgus is the product that reads and writes it.
- In the wordmark, "HAR" is set in IBM Plex Mono 600 and "gus" in Instrument Sans 700. In running
  text, write the name in the surrounding font. See [docs/brand/README.md](docs/brand/README.md).

## Tests and checks

```sh
npm test            # unit tests: recorder, plugin host, every plugin against mocked services, CLI
npm run typecheck   # TypeScript checkJs static check over extension/core/ (tsconfig.json)
npm run test:e2e    # loads the extension into Chromium via Playwright against a local test site
npm run clean:e2e   # removes test/e2e/out artifacts
```

GitHub Actions (`.github/workflows/ci.yml`) runs `npm test` on Node 20 and 22 and `npm run typecheck` on every push to `main` and pull request.

## Related tools and where the ideas came from

HARgus borrows liberally — use these alongside it, or wrap them as remote plugins:

- [web-check](https://github.com/Lissy93/web-check) — open-source all-in-one site OSINT (MIT); the WHOIS, Wayback and Tranco approaches here follow it.
- [who-dat](https://github.com/Lissy93/who-dat) — WHOIS/RDAP over HTTP, self-hostable; the WHOIS fallback.
- [webappanalyzer](https://github.com/enthec/webappanalyzer) — the community continuation of Wappalyzer's fingerprints (GPL-3.0, downloaded at runtime, not bundled). Commercial cousins: BuiltWith, Wappalyzer, WhatRuns, Netcraft site report.
- [web-features](https://github.com/web-platform-dx/web-features) / [Baseline](https://web.dev/baseline) — feature availability data (Apache-2.0).
- [Nu Html Checker](https://validator.github.io/validator/) and the [W3C CSS Validator](https://jigsaw.w3.org/css-validator/) — both self-hostable for private sites.
- [Project Wallace](https://www.projectwallace.com/) and CSS Stats — CSS analytics that inspired the CSS composition metrics.
- [webhint](https://webhint.io/), [Lighthouse](https://github.com/GoogleChrome/lighthouse), [Yellow Lab Tools](https://yellowlab.tools/), WebPageTest — deeper quality audits; good remote-plugin candidates.
- [Mozilla Observatory](https://developer.mozilla.org/en-US/observatory), SecurityHeaders, SSL Labs, [internet.nl](https://internet.nl/) — security and standards scanners.
- [urlscan.io](https://urlscan.io/), crt.sh, Shodan, DNSDumpster — recon services.

## Ideas

A runtime JavaScript API census (instrument the page before load to see which APIs actually run —
including fingerprinting), WebSocket frames, company enrichment plugins for sales research, SSL Labs
as a remote plugin.
