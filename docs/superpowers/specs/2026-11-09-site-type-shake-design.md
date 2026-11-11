# Site type shake — design

Date: 2026-11-09. Phase 2 of the site audit. Phase 1 (single-page punch list and `hargus recheck`) shipped on 2026-11-03 (`2026-11-03-punch-list-design.md`). The full section or site shakedown is a later project that builds on this one.

Everything marked **(call)** is my decision, not something the user said.

## Why

The user sees three levels of audit:

1. **Single page shake** — one page, one punch list. Phase 1.
2. **Site type shake** — "you get the main types of pages in the site". This project.
3. **Full section or site shakedown** — "you really try to get everything revealed". Later.

Their words on types: "typical sites are composed of types of pages like sub-section pages, content pages, form pages, and the like. If we could crawl and identify types of pages and then offer those up for a type crawl".

Sites are built from templates. A problem on one product page is usually on every product page, so recording one example of each type finds most of what a full crawl would, in about ten recordings instead of hundreds, and each fix lands on every page of the type. (My reading of why the middle level matters; the user did not contradict it.)

How the user tells types apart: "pattern of layout and navigation or purpose"; form-driven pages differ from content pages and from section pages ("like a home page for a section"); the first pages off the home page tend to be section pages; URL structure gives it away (a directory index tends to be a section page); link density.

## Evidence: the kla.com spike (2026-11-09)

A throwaway script read kla.com's home page and 69 pages linked from it and grouped them by layout skeleton alone (the set of class names on block elements in the main content, compared pairwise). The user judged the result "about right".

- 28 product category pages formed one group, their 7 section pages another, the home page and its 4 language versions a third, 5 careers pages a fourth. The grouping matched URL depth without looking at it.
- 18 of 70 pages were one of a kind (`/vision`, `/locations`, `/videos` …).
- One real type (solutions pages) split in two groups (3 + 2).
- Counting form fields did not identify form pages: every product page embeds a 13–33 field form.
- Nearly all home-page links were navigation; 362 more same-site URLs sat one click further and were not read.
- Plain requests got real pages, but `robots.txt` got a bot-check page.

The spike script is throwaway. The builder writes the grouping fresh, with tests.

## Goals

1. **Find page types.** From a starting page, read the same-site pages it links to, and group them into types by measured signals — the same result every time for the same pages.
2. **Offer the types.** Show the types and the one-of-a-kind pages, named, with counts and example URLs; the user ticks what to record.
3. **Record the examples** with the existing list recording, same settings for all.
4. **Site punch list.** One Markdown file: problems found on every recorded page listed once as site-wide, the rest grouped by page type, each type naming the other pages it stands for.
5. **Recheck** the site punch list with `hargus recheck`, as phase 1 does for one page.

## Non-goals

- Recording every page of a section or site (level 3).
- Following links more than one click from the starting page **(call)**. Level 3 owns depth.
- Reading sitemaps **(call)** — a natural input for level 3.
- Pages on other hosts, including other subdomains **(call)**.
- A site-level report page or site score, and any change to the compare page. The new output is the punch list only **(call)**.
- CI drift monitoring.

## Anti-goals

- **A bot.** Discovery that reads hundreds of pages, hammers a server, or keeps going unattended.
- **Types that change between runs** of an unchanged site. That would make every recheck look like "all fixed, all new".
- **Depending on the AI model.** Nothing may break, and no ID or grouping may change, when Chrome's built-in model is absent.
- **A type shake that claims coverage it does not have.** The list must say how many pages were read, how many were recorded, and that pages further than one click were not looked at.

## Finding types (discovery)

Runs inside the extension, in the user's own Chrome **(call — the spike met a bot check on plain requests; whether in-extension requests avoid it is untested, see "Left to the builder")**.

- **Start:** a single-page reading the user has open. Entry is a new action on the reading page, "Find page types on this site" **(call)**. The starting page is always included and always recorded.
- **Candidates:** same-host `http(s)` links in the starting page's DOM, fragments and query strings dropped, non-HTML extensions skipped, de-duplicated. Use the links the reading already holds where it holds them.
- **Reading a candidate:** one GET for the HTML, as the links plugin already does from the background. Not a recording: no scripts run, no subresources fetched.
- **No cookies (call):** requests are sent without credentials, as the links plugin's are, and its skip list for sign-out and destructive-looking URLs applies. Discovery therefore sees the public site. Pages behind a login are out of scope for this project; a site that answers most candidates with a login page gets the "could not tell types apart" message below.
- **Sites drawn by script (call):** when the fetched HTML of most candidates has almost no main content (near-empty skeletons, a few words), discovery stops and says so plainly: "HARgus could not tell page types apart on this site: its pages are built in the browser." It never offers one giant type. It offers the tab route below.
- **Limits (call):** at most 100 pages read; one request at a time; at least 500 ms between requests; stop on the first 429 from the host, as the links plugin does; a visible Stop. If more than 100 candidates exist, read navigation links first, then the rest in document order, and say how many were not read.
- **robots.txt (call):** not consulted. Discovery is a person-initiated, capped, paced read of pages one click from a page they are looking at — what a browser's link prefetch does — not a crawl.
- **Pages that fail** (non-200, non-HTML, an interstitial by `detectInterstitial`): listed as "could not read", never grouped.

### Signals, per page

- **Layout skeleton:** the set of class tokens on block-level elements in the main content (`<main>` if present, else body minus header, nav and footer), numbers normalised. The grouping signal.
- **Link share** (words inside links ÷ words), **word count**, **form share** (see below), **URL depth and shape** (directory-style vs file-style), **where it was linked from** (navigation or body). These describe and name a group; they do not form it **(call — the spike grouped well on skeleton alone)**.
- **Language version:** a page whose skeleton matches the starting page's and whose path is a language prefix of it (or is linked by `hreflang`) is a language version of that page, folded under it, not a type **(call)**.

### Grouping

- Two pages are the same type when their skeletons are similar enough (the spike used Jaccard ≥ 0.6, single-link; the builder tunes against saved fixtures and must fix the kla.com solutions split if it can do so without merging the product category and product section groups).
- Deterministic: same input pages → same groups, same order, same examples, regardless of fetch order.
- A group of one is a **one-of-a-kind page**.
- **Kind** of each group, from its median signals — *section page* (link-led), *content page* (prose-led), *form page* (the form is most of the main content, by share of content, not field count), else no kind. Shown as a hint; nothing depends on it.

### Names

- **Type with several pages:** the path its pages share plus the kind — "Products › Chip manufacturing · content pages (28)". No shared path: the kind and the commonest first segment.
- **One-of-a-kind page:** its `<title>` with the site name trimmed (the part shared with the home page's title) — "Locations". (User: "offer up a name based upon the page title or title + AI assistance".)
- **AI assistance, optional:** when Chrome's built-in model is available, the user may ask it to suggest friendlier names ("Product category pages"). Suggestions fill the same editable name field. Never automatic, never required; absent the model, the control is absent **(call)**.
- The user can rename anything. Names are labels only: no ID, grouping or recheck depends on them.

### Examples

Each type records **one** example by default **(call)**: the page whose skeleton is most similar to the rest of its group (ties → shortest path, then alphabetical). The user may pick a different page or add a second.

### Reading in tabs — the fallback (added 2026-11-10, the user's choice)

During the build, a probe from the headless test browser was refused by kla.com before any linked page was read, so whether plain requests work on a protected site from the user's own Chrome stayed unknown. Offered three ways forward, the user chose **both**: plain requests first, and an offer to read the pages in tabs when that fails.

- **When it is offered:** the starting page could not be read; or most candidates were unreadable (`blocked`); or the site's pages are built by script (`shell`). The message that would have ended discovery gains one button: **Read these pages in tabs instead**, with a plain note beside it: "Slower. Each page opens fully in a background tab, as you, signed in if you are." Never automatic.
- **What it does:** opens one background tab and loads each page in it in turn — the starting page included — waits for the load to finish and settle, and reads the rendered page's HTML. The same grouping then runs on those pages. A discovery is read all one way: either every page by plain request or every page in the tab, never a mix, because raw and rendered HTML give different layout signatures.
- **Limits:** the same 100-page cap, one page at a time, the same pause between pages, the same skip list for sign-out and destructive-looking links, stop on a 429, and Stop. A page that has not finished loading in 20 seconds is listed as could not read. The tab is closed when discovery ends or is stopped.
- **Cookies:** this route is the one exception to "no cookies": a tab loads as the user. That is why it is opt-in each time and says so.
- **No new permissions:** it uses the debugger access HARgus already has for recording.
- If the tab route also finds mostly unreadable or empty pages, discovery ends with the plain message and no further offer.
- **The starting page's HTML** for the plain-request route comes from the reading already recorded (its main document body) when the reading holds it, and is requested again only when it does not **(call)**.

## Offering the types (the picker)

A page listing, in order: the starting page; types with several pages, largest first; one-of-a-kind pages; could-not-read pages.

- **Pre-ticked (call):** the starting page and every type with two or more pages. One-of-a-kind pages start unticked.
- A running count: "9 pages to record". Above 15 **(call)**, a plain note that this will take a while; no hard cap.
- A line stating coverage: "Read 70 of 94 pages linked from the home page. 362 more pages are one click further and were not looked at."
- **Record** starts a list recording of the ticked examples as a new **site set** named after the site, using the starting reading's capture settings. The discovery result (types, names, members, examples) is saved with the set.
- **Site sets are their own kind of set (call).** Compare sets stay capped at 8 sites and unchanged. A site set has no cap, stores the full capture settings including views (compare sets do not), shows in the library as a site card (types and pages recorded, open any page's reading, export the site punch list, record again), and does not open the compare page. Comparing pages of one site against each other is not what it is for.

**Layout, agreed with the user from a mockup on 2026-11-10** (kept at `.superpowers/brainstorm/41472-1794371569/content/picker-v4.html`, gitignored; the description here is the record):

- **Coverage box** at the top: the coverage sentence on the left, the "Suggest friendlier names" button vertically centred on the right, on the same right edge as the Record button.
- **Columns:** checkbox · Name · Kind · Pages (right-aligned) · Page to record. Rows are tall with generous space between columns; nothing is crammed onto the name line (user: the name row was "a bit cluttered").
- **Name cell:** the name alone on its line with a small rename control; beneath it one quiet line, "Stands for 27 more pages · show all". No example paths in the row.
- **Kind pill, colour-coded (user's request):** one colour per kind — section page, content page, form page — and a muted "unclear" pill otherwise. The pill always carries the kind as text, so colour is never the only signal; colours come from the existing theme tokens and must pass contrast in light and dark.
- **Page to record cell:** the path on its own line; beneath it "Change · Add another".
- **Language versions:** one note under the starting page ("4 language versions folded in (/ja, /ko …)").
- **One-of-a-kind pages:** the first few shown, then "Show N more…".
- **Links** ("show all", "Change", "Add another", "Show N more…") use the theme's link colour and must be clearly readable on the dark background (user: the mockup's links were "a bit dark on dark background").
- **Bottom bar:** "8 pages to record · about 3 minutes", the capture settings on a quieter second line, and the Record button on the right.

## Site punch list

Exported from the site set's library card: "Site punch list (.md)" **(call)**. Built by a pure function in `extension/core/`, shared with the CLI.

### Layout

1. **Header:** site, date, capture settings, what was covered (pages read, types found, pages recorded, what was not looked at), counts.
2. **How to use this list** — phase 1's section, adapted: recheck command, and that a fix to a type's template should clear the item on every page of that type.
3. **Site-wide** — items found on **every** recorded page (same plugin, rule and subject), listed once, with "Seen on all 9 recorded pages". Needs at least two recorded pages.
4. **One section per type**, in picker order — "Products › Chip manufacturing · content pages — recorded `/products/chip-manufacturing/metrology`; stands for 27 more pages" with those pages listed (capped, with a true count). Its items are phase 1 items for that page, minus the site-wide ones.
5. **One-of-a-kind pages**, each its own section.
6. The hidden machine-readable block.

Within a section: High, Medium, When you have time; info excluded; item layout, tags (Page / Deploy / Timing) and wording exactly as phase 1.

An item on several but not all recorded pages stays under each type it was found on **(call)** — no "seen on 4 of 9" merging.

### IDs

- Per-type items: phase 1's `itemId` unchanged (plugin, rule, the recorded page's path and query, subject).
- Site-wide items: the same hash with the fixed scope `*` in place of the path **(call)**, so the ID is the same whichever pages were recorded.
- **Site-wide items keep a status per recorded page (call)** in the hidden block. The item stays in the Site-wide section for the life of the file:
  - gone from some pages but not all → still there, "Still on 3 of 9 pages:" with those pages listed;
  - **fixed** only when its latest status is fixed on every recorded page — a page not rechecked this run keeps its earlier status, so `--only` can never mark a site-wide item fixed by itself;
  - can't check on a page counts as not fixed.
- New findings: on a full recheck, a finding new on every checked page (at least two) is one new site-wide item; otherwise it is a new item under each page that has it. Under `--only` it is always a new item for that page.

### Recheck

`hargus recheck <site-list.md> --url <base>`

- `--url` is a base (scheme and host, optional port); each recorded page's path and query is appended. Default: the original site.
- Records every page in the list in turn, headlessly, same settings; phase 1's rules for local URLs, Deploy and Timing items, can't-check, interstitials, 4xx/5xx and path mismatch apply per page.
- A page that could not be checked marks its own items "can't check"; the others proceed. Site-wide items are judged only on pages that were checked, and read "can't check" if none was.
- `--only <path>` rechecks one page of the list **(call)** — the fast loop while fixing one template.
- Exit codes as phase 1, judged on the whole file after the run, including pages not rechecked this time (their stored statuses count): 0 nothing still there or new, 1 something is, 2 nothing could be checked or the block is unreadable. So `--only` exits 0 only when the rest of the list is already clear.
- Deleting an item line dismisses it; deleting a whole type section dismisses the type and its page is no longer recorded on recheck **(call)**.
- Discovery is **not** repeated on recheck. The types are the ones in the file.

## Constraints

- No new `manifest.json` permissions (`<all_urls>` and background fetch already exist).
- No change to scoring or to single-page punch lists: phase 1 files export and recheck exactly as before; score-check shows no differences.
- Discovery makes only the requests described above — nothing to third parties, and nothing to the AI model beyond page titles, paths and kinds of the user's own picking **(call)**; the built-in model runs on the device.
- Unit tests stub the AI model (as the translation tests do); it does not exist in headless Chromium.
- Discovery and grouping are pure functions over fetched HTML. Signal extraction is tested on small hand-written HTML fixtures; grouping is tested on **reduced fixtures** — per page: path, title, skeleton token set and the other signals, no page HTML — so no third-party markup is committed **(call)**. The kla.com reduced fixture is made once from the spike's page cache (70 pages fetched 2026-11-09, kept, with the throwaway spike script, under the gitignored `test/e2e/out/spike-kla/`; the plan's first task reduces it), with the user's judged grouping as the expected result. Also the e2e server gains a small site with at least two types, a one-of-a-kind page and a language version.

## Success

- On kla.com, discovery from the home page offers the types the spike found, with names the user recognises, in under two minutes.
- The user ticks types, records, and exports one file they can hand to Claude Code in the site's repo; Claude fixes a template and `hargus recheck --only` shows that type's items fixed.
- Running discovery twice on an unchanged site gives the same types, names and examples.
- A recheck of an unchanged site reports nothing fixed and nothing new.

## Left to the builder

- Whether candidate pages are fetched from the background (as links does) or another in-extension route, and what to tell the user when a site answers discovery with a bot check for most pages. **Check early** on a protected site: if in-extension GETs are blocked where the user's tabs are not, report back before building the picker — the fallback (loading candidates in a background tab) changes the cost.
- The similarity measure and threshold, tuned on fixtures; the form-share measure.
- Where discovery results live (with the set, IndexedDB), module and function names, the hidden block's shape for several pages (version it; phase 1 blocks keep working).
- Progress display for discovery (reuse the progress view).
