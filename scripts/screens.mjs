// Screens for a design review: loads the unpacked extension into Chromium (Playwright), takes a reading of each URL,
// and captures every screen of the tool — popup, progress, each report pane, library, options — and its exports,
// light and dark, wide and narrow, then the compare page from local test pages. Rerun after a redesign to compare.
// Usage: node scripts/screens.mjs [--out <dir>] [--runs 1|3|5] [--compare-only | --punchlist-only | --types-only] [url …]   (default: SITES below; the first site gets the full set)
// --compare-only: only the compare shots, from local test pages (numbered from 01; for checking the compare page quickly).
// --punchlist-only: only the Export menu with the punch list entry, from a local test page, added to the set already in
//   the output folder (numbered after its last shot, replacing an earlier one; manifest.json updated, nothing removed).
// --types-only: only the Find page types picker and the library's site card (dark theme), from the local /types/ site,
//   added to the set already in the output folder as --punchlist-only does.
// Output: *.png, manifest.json (file → what it shows), export-print.pdf and brief.md, all in screens/ — or in <dir> with --out (resolved from the working directory).
// Default run: screens/OVERVIEW.md is written by hand and kept; everything else in screens/ is replaced.
// With --out: only the files this script generates (*.png, manifest.json, export-print.pdf, brief.md) are removed from <dir>; directories and other files are never touched.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { cleanOut } from './screens-clean.mjs';
import { startServer } from '../test/e2e/server.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const EXT = resolve(here, '../extension');
const ARGS = process.argv.slice(2);
const outAt = ARGS.indexOf('--out');
if (outAt !== -1 && !ARGS[outAt + 1]) throw new Error('--out needs a folder');
const runsAt = ARGS.indexOf('--runs');
const RUNS = runsAt === -1 ? 1 : Number(ARGS[runsAt + 1]);
if (![1, 3, 5].includes(RUNS)) throw new Error('--runs must be 1, 3 or 5');
const COMPARE_ONLY = ARGS.includes('--compare-only');
const PUNCH_ONLY = ARGS.includes('--punchlist-only');
const TYPES_ONLY = ARGS.includes('--types-only');
if ([COMPARE_ONLY, PUNCH_ONLY, TYPES_ONLY].filter(Boolean).length > 1) throw new Error('--compare-only, --punchlist-only and --types-only do not go together');
const OUT = outAt === -1 ? resolve(here, '../screens') : resolve(process.cwd(), ARGS[outAt + 1]);

const SITES = [
  'https://en.wikipedia.org/wiki/Web_accessibility', // long-form content, many issues, broken links in every group
  'https://www.gov.uk/',                              // a mature site that scores well
];
const PANES = ['overview', 'area-performance', 'area-accessibility', 'area-security', 'area-content', 'area-build',
  'area-infrastructure', 'area-international', 'area-sustainability', 'issues', 'network', 'screens', 'notes'];
const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 390, height: 844 };
const TALLEST = 12_000;

async function loadPlaywright() {
  try { return await import('playwright'); } catch { /* fall back to a global install */ }
  const root = execSync('npm root -g').toString().trim();
  return import(pathToFileURL(join(root, 'playwright', 'index.mjs')).href);
}

const log = (...a) => console.log('·', ...a);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const manifest = [];
let seq = 0;

/**
 * One screenshot, numbered in capture order. full: the whole page, taken by growing the viewport to the page's height
 * (Playwright's fullPage repeats the report, whose sidebar is sticky at 100vh). Restores the viewport afterwards.
 */
async function shot(page, name, about, { full = false, theme = 'light', locator } = {}) {
  const file = `${String(++seq).padStart(2, '0')}-${name}.png`;
  const vp = page.viewportSize();
  if (locator) {
    // A close-up scrolls its element into view, where the sticky app bar would cover its top.
    const style = await page.addStyleTag({ content: '.appbar { position: static !important; }' });
    await locator.screenshot({ path: join(OUT, file) });
    await style.evaluate((s) => s.remove());
  }
  else if (full) {
    const h = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
    await page.setViewportSize({ width: vp.width, height: Math.min(Math.max(h, vp.height), TALLEST) });
    await pause(300);
    await page.screenshot({ path: join(OUT, file) });
    await page.setViewportSize(vp);
  } else await page.screenshot({ path: join(OUT, file) });
  manifest.push({ file, about, width: vp.width, ...(full ? { full: true } : {}), theme });
  log(file);
}

async function showPane(page, pane) {
  await page.evaluate((p) => { location.hash = p; window.scrollTo(0, 0); }, pane);
  await page.waitForFunction((p) => getComputedStyle(document.getElementById(p)).display !== 'none', pane);
  await pause(400);
}

/**
 * Comparing sites: six local pages on <name>.localhost (Chromium resolves these to this machine), served by the e2e
 * test server, recorded as one set by the list recorder; three of those readings saved as a second set, which is
 * recorded again after the server switches to its "after" pages. Views are off here so the rounds stay quick.
 */
async function compareShots(context, ext) {
  const site = await startServer();
  const at = (name) => `http://${name}.localhost:${site.port}/cmp.html`;
  try {
    const p = await context.newPage();
    await p.setViewportSize(WIDE);
    await p.goto(ext('ui/library.html'));
    await p.evaluate(async () => {
      const { DEFAULTS } = await import('/browser/settings.js');
      const { settings = {} } = await chrome.storage.local.get('settings');
      const views = Object.fromEntries(Object.keys(DEFAULTS.capture.views).map((k) => [k, false]));
      await chrome.storage.local.set({ settings: { ...settings, capture: { ...(settings.capture || {}), views, coverage: false, keyboardWalk: false, focusCheck: false } } });
    });
    const getSet = (id) => p.evaluate(async (sid) => (await import('/browser/store.js')).getSet(sid), id);
    const record = async (id) => {
      const reply = await p.evaluate((sid) => chrome.runtime.sendMessage({ type: 'harplus:record-set', setId: sid }), id);
      if (reply?.error) throw new Error(`record-set: ${reply.error}`);
      for (const start = Date.now(); ;) {
        await pause(1000);
        const last = (await getSet(id)).rounds.at(-1);
        const { running } = await p.evaluate(() => chrome.runtime.sendMessage({ type: 'harplus:set-status' }));
        if (last.state !== 'running' && running == null) return last;
        if (Date.now() - start > 600_000) throw new Error('the round did not finish in 10 minutes');
      }
    };
    const six = await p.evaluate(async (urls) => {
      const { saveSet } = await import('/browser/store.js');
      const { newSet } = await import('/core/sets.js');
      const set = newSet({ name: 'Six local shops', urls, settings: { device: 'desktop', throttle: 'none', runs: 1 } });
      await saveSet(set);
      return set.id;
    }, ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map(at));
    const round = await record(six);
    const ids = round.readings.map((e) => e.id).filter(Boolean);
    if (ids.length < 6) throw new Error(`six-site round: ${JSON.stringify(round.readings)}`);
    log('six-site set recorded');
    const three = await p.evaluate(async (rids) => {
      const { saveSet, getReading } = await import('/browser/store.js');
      const { setFromReadings } = await import('/core/sets.js');
      const set = setFromReadings('Three local shops', await Promise.all(rids.map(getReading)));
      await saveSet(set);
      return set.id;
    }, ids.slice(0, 3));
    for (const pg of context.pages()) if (pg !== p && pg.url().includes('/ui/compare.html')) await pg.close().catch(() => {});

    const open = async (query) => {
      await p.goto(ext(`ui/compare.html?${query}`));
      await p.waitForSelector('.compare-view .cmp-verdict');
      await pause(600);
    };
    await open(`set=${three}`);
    await shot(p, 'compare-3-sites', 'Compare page, 3 sites: verdict, site columns (thumbnail, score, two strengths and weaknesses), area table, metric face-off', { full: true });
    await open(`set=${six}`);
    await shot(p, 'compare-6-sites-strip', 'Compare page, 6 sites: the header becomes a strip of chips, strengths and weaknesses move to their own table', { full: true });
    await open(`set=${three}`);
    await p.emulateMedia({ colorScheme: 'dark' });
    await pause(300);
    await shot(p, 'compare-dark', 'Compare page, 3 sites, dark theme', { full: true, theme: 'dark' });
    await p.emulateMedia({ colorScheme: 'light' });
    await p.setViewportSize(NARROW);
    await open(`set=${three}`); // reloaded at phone width: a resize straight after a full-length shot can leave stale paint
    await shot(p, 'compare-narrow', 'Compare page, 3 sites, at phone width, first screen');
    await p.setViewportSize(WIDE);

    site.compare.after = true; // the "after" pages: alpha fixes its alt text and drops its big image, beta slows down
    await record(three);
    log('three-site set recorded again');
    for (const pg of context.pages()) if (pg !== p && pg.url().includes('/ui/compare.html')) await pg.close().catch(() => {});
    await open(`set=${three}`);
    await shot(p, 'compare-before-after', 'Compare page, before and after: round picker, the change verdict, grade and rank changes, ▲/▼ per area, then → now in the face-off', { full: true });
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#export')]);
    const file = join(await mkdtemp(join(tmpdir(), 'harplus-compare-')), 'compare.html');
    await dl.saveAs(file);
    const exp = await context.newPage();
    await exp.setViewportSize(WIDE);
    await exp.goto(pathToFileURL(file).href);
    await pause(600);
    await shot(exp, 'compare-export', 'Exported comparison (one file, no script; round picker as a plain line, hosts as plain text)', { full: true });
    await exp.close();
    await rm(dirname(file), { recursive: true, force: true });

    await p.goto(ext('ui/library.html'));
    await p.click('#tab-sets');
    await p.waitForSelector('#set-list .set-card');
    await pause(400);
    await shot(p, 'library-sets', 'Readings library, Sets tab: one card per set (name, site initials, rounds) with Compare, Record again and Delete');
    await p.close();
  } finally {
    await site.close();
  }
}

/**
 * The Export menu of a reading of a local test page (faint text, images without alt), open, with its Punch list entry.
 * Views are off so the reading is quick.
 */
async function punchListShot(context, ext, sw) {
  const site = await startServer();
  try {
    const p = await context.newPage();
    await p.setViewportSize(WIDE);
    await p.goto(ext('ui/library.html'));
    await p.evaluate(async () => {
      const { DEFAULTS } = await import('/browser/settings.js');
      const { settings = {} } = await chrome.storage.local.get('settings');
      const views = Object.fromEntries(Object.keys(DEFAULTS.capture.views).map((k) => [k, false]));
      await chrome.storage.local.set({ settings: { ...settings, capture: { ...(settings.capture || {}), views, keyboardWalk: false, focusCheck: false } } });
    });
    const page = await context.newPage();
    const url = `http://127.0.0.1:${site.port}/cmp.html?site=kappa`;
    await page.goto(url);
    await page.waitForLoadState('load');
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, page.url());
    if (!tabId) throw new Error(`no tab for ${url}`);
    const id = await sw.evaluate((t) => globalThis.harplus.capture(t, { mode: 'reload' }), tabId);
    for (const start = Date.now(); ;) {
      const r = await p.evaluate(async (rid) => (await import('/browser/store.js')).getReading(rid), id);
      if (r?.log._harplus.analysis === 'done') break;
      if (Date.now() - start > 300_000) throw new Error(`${url}: analysis not done after 300 s`);
      await pause(500);
    }
    for (const pg of context.pages()) if (pg !== p && pg.url().includes('/ui/reading.html')) await pg.close().catch(() => {});
    await page.close();
    await p.goto(ext(`ui/reading.html?id=${id}`));
    await p.waitForSelector('#export-punchlist[aria-disabled="false"]', { state: 'attached' });
    await pause(600);
    await p.click('button[popovertarget="export-menu"]');
    await pause(300);
    await shot(p, 'export-punchlist', 'Export menu open on a reading: “Punch list for fixing (.md)”, the Markdown checklist that hargus recheck reads back, below Markdown brief');
    await p.close();
  } finally {
    await site.close();
  }
}

/**
 * Find page types on the local /types/ site, dark theme: the picker after discovery, then the library's site card once
 * the picked pages are recorded. Views are off so the readings are quick.
 */
async function typesShots(context, ext, sw) {
  const site = await startServer();
  try {
    const p = await context.newPage();
    await p.setViewportSize(WIDE);
    await p.goto(ext('ui/library.html'));
    await p.evaluate(async () => {
      const { DEFAULTS } = await import('/browser/settings.js');
      const { settings = {} } = await chrome.storage.local.get('settings');
      const views = Object.fromEntries(Object.keys(DEFAULTS.capture.views).map((k) => [k, false]));
      await chrome.storage.local.set({ settings: { ...settings, capture: { ...(settings.capture || {}), views, keyboardWalk: false, focusCheck: false } } });
    });
    const page = await context.newPage();
    const url = `http://127.0.0.1:${site.port}/types/`;
    await page.goto(url);
    await page.waitForLoadState('load');
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, page.url());
    if (!tabId) throw new Error(`no tab for ${url}`);
    const id = await sw.evaluate((t) => globalThis.harplus.capture(t, { mode: 'reload' }), tabId);
    for (const start = Date.now(); ;) {
      const r = await p.evaluate(async (rid) => (await import('/browser/store.js')).getReading(rid), id);
      if (r?.log._harplus.analysis === 'done') break;
      if (Date.now() - start > 300_000) throw new Error(`${url}: analysis not done after 300 s`);
      await pause(500);
    }
    for (const pg of context.pages()) if (pg !== p && pg.url().includes('/ui/reading.html')) await pg.close().catch(() => {});
    await page.close();
    await p.emulateMedia({ colorScheme: 'dark' });
    await p.goto(ext(`ui/types.html?reading=${id}`));
    await p.waitForSelector('#record', { timeout: 60_000 });
    await p.evaluate(() => document.activeElement?.blur());
    await pause(400);
    await shot(p, 'find-types-picker', 'Find page types, dark theme: coverage line, the starting page with its language version folded in, one type (two articles, one example), the one-of-a-kind pages unticked, Could not read, and the bar with the pages to record', { full: true, theme: 'dark' });
    await p.click('#record');
    await p.waitForURL(/library\.html#sets$/);
    for (const start = Date.now(); ;) {
      await pause(1000);
      const { running } = await p.evaluate(() => chrome.runtime.sendMessage({ type: 'harplus:set-status' }));
      const set = await p.evaluate(async (u) => (await (await import('/browser/store.js')).listSets()).find((s) => s.site?.startUrl === u), url);
      const last = set?.rounds.at(-1);
      if (last && last.state !== 'running' && running == null) break;
      if (Date.now() - start > 600_000) throw new Error('the site round did not finish in 10 minutes');
    }
    for (const pg of context.pages()) if (pg !== p && pg.url().includes('/ui/reading.html')) await pg.close().catch(() => {});
    await p.goto(ext('ui/library.html#sets'));
    await p.waitForSelector('.site-card');
    await pause(400);
    await shot(p, 'site-card', 'Readings library, Sets tab, dark theme: the site card for the recorded pages (kind pills, page links), with Site punch list, Record again and Delete', { theme: 'dark' });
    await p.close();
  } finally {
    await site.close();
  }
}

async function main() {
  const urls = ARGS.filter((a, i) => !a.startsWith('--') && !(outAt !== -1 && i === outAt + 1) && !(runsAt !== -1 && i === runsAt + 1));
  const sites = COMPARE_ONLY || PUNCH_ONLY || TYPES_ONLY ? [] : urls.length ? urls : SITES;
  const { chromium } = await loadPlaywright();
  await mkdir(OUT, { recursive: true });
  // --punchlist-only and --types-only add to the set already there: keep it, number after its last shot, drop an
  // earlier copy of their own shots.
  let kept = [];
  if (PUNCH_ONLY || TYPES_ONLY) {
    try { kept = JSON.parse(await readFile(join(OUT, 'manifest.json'), 'utf8')); } catch { kept = []; }
    const own = PUNCH_ONLY ? /^\d+-export-punchlist\.png$/ : /^\d+-(find-types-picker|site-card)\.png$/;
    const old = kept.filter((m) => own.test(m.file));
    for (const m of old) await rm(join(OUT, m.file), { force: true });
    kept = kept.filter((m) => !old.includes(m));
    seq = Math.max(0, ...kept.map((m) => Number(/^(\d+)-/.exec(m.file)?.[1]) || 0));
  } else await cleanOut(OUT, { custom: outAt !== -1 });
  const profile = await mkdtemp(join(tmpdir(), 'harplus-screens-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: WIDE, acceptDownloads: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  try {
    const ours = (w) => w.url().endsWith('/background.js');
    let sw = context.serviceWorkers().find(ours);
    sw ||= await context.waitForEvent('serviceworker', { predicate: ours });
    for (let i = 0; i < 50 && !(await sw.evaluate(() => !!(globalThis.harplus && chrome.tabs)).catch(() => false)); i++) await pause(100);
    const extId = new URL(sw.url()).host;
    const ext = (p) => `chrome-extension://${extId}/${p}`;
    // Load coverage is off by default; it is turned on here so the Performance pane shows the coverage panel.
    await sw.evaluate(async (runs) => {
      const { settings = {} } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, capture: { ...(settings.capture || {}), coverage: true, runs }, ui: { openWhenDone: false }, plugins:{ ...(settings.plugins || {}), history: { enabled: false } } } });
    }, RUNS);
    const viewer = await context.newPage();
    await viewer.goto(ext('ui/library.html'));
    const getReading = (id) => viewer.evaluate(async (rid) => (await import('/browser/store.js')).getReading(rid), id);

    const ids = [];
    for (const [i, url] of sites.entries()) {
      const first = i === 0;
      const page = await context.newPage();
      // A slow first load times out once; retry before failing the site.
      try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }); } catch (e) {
        if (e.name !== 'TimeoutError') throw e;
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      }
      await pause(2000);
      const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, page.url());
      if (!tabId) throw new Error(`no tab for ${page.url()}`);

      if (first) {
        const popup = await context.newPage();
        await popup.setViewportSize({ width: 360, height: 640 });
        await popup.goto(ext(`ui/popup.html?tab=${tabId}`));
        await pause(600);
        await shot(popup, 'popup', 'Toolbar popup: the page to read, Take reading / Record / Snapshot, and the Capture options and Plugins disclosures (closed)');
        const sum = (text) => popup.locator('summary', { hasText: text }).first();
        await sum('Capture options').click().catch(() => {});
        await pause(300);
        await shot(popup, 'popup-capture-options', 'Toolbar popup with the Capture options disclosure open: device, network, bodies, and the views to capture', { full: true });
        await sum('Capture options').click().catch(() => {});
        await sum('Plugins').click().catch(() => {});
        await pause(300);
        await shot(popup, 'popup-plugins', 'Toolbar popup with the Plugins disclosure open: every plugin by phase, each with a checkbox', { full: true });
        await sum('Plugins').click().catch(() => {});
        await popup.emulateMedia({ colorScheme: 'dark' });
        await pause(300); // let the disclosure chevron finish turning
        await shot(popup, 'popup-dark', 'Toolbar popup, dark theme, both disclosures closed', { theme: 'dark' });
        await popup.close();
      }

      // The reading tab opens beside the page and shows progress while the capture runs, then becomes the report.
      let captured = false;
      const capture = sw.evaluate((t) => globalThis.harplus.capture(t, { mode: 'reload' }), tabId).finally(() => { captured = true; });
      let progress = null;
      if (first) {
        const texts = new Set();
        for (let last = 0; !captured && texts.size < 4;) {
          progress ||= context.pages().find((p) => p.url().includes('/ui/reading.html'));
          const text = progress && await progress.evaluate(() => [...document.querySelectorAll('.prog-text')].map((x) => x.textContent).join(' | ')).catch(() => '');
          if (text && !texts.has(text) && Date.now() - last > 2500) {
            texts.add(text);
            last = Date.now();
            await progress.setViewportSize(WIDE).catch(() => {});
            await shot(progress, `progress-${texts.size}`, `Reading tab while the capture runs (finished steps marked done, the running one by the accent dot): “${text.slice(0, 80)}”`).catch(() => {});
          }
          await pause(300);
        }
      }
      const id = await capture;
      ids.push(id);
      for (const start = Date.now(); ;) {
        const reading = await getReading(id);
        if (reading?.log._harplus.analysis === 'done') break;
        if (Date.now() - start > 300_000 * RUNS) throw new Error(`${url}: analysis not done after ${300 * RUNS} s`);
        progress ||= context.pages().find((p) => p.url().includes('/ui/reading.html'));
        if (first && progress && reading?.log._harplus.analysis !== 'done' && !manifest.some((m) => m.file.includes('progress-analysing'))) {
          await progress.setViewportSize(WIDE).catch(() => {});
          await shot(progress, 'progress-analysing', 'Reading tab after capture, while lookups and analysis finish').catch(() => {});
        }
        // Poll fast until the analysing shot is taken: with several runs the window is short.
        await pause(first && !manifest.some((m) => m.file.includes('progress-analysing')) ? 150 : 1000);
      }
      log(url, 'read');
      if (progress) await progress.close().catch(() => {});
      await page.close().catch(() => {});

      const r = await context.newPage();
      await r.setViewportSize(WIDE);
      await r.goto(ext(`ui/reading.html?id=${id}`));
      await r.waitForSelector('#overview table.areas');
      await pause(800);
      const host = new URL(url).host.replace(/^www\./, '');
      if (!first) {
        await shot(r, `${host}-overview`, `Report overview for ${host}, a site that scores well`, { full: true });
        await r.setViewportSize(NARROW);
        await shot(r, `${host}-overview-narrow`, `Report overview for ${host} at phone width`);
        await r.close();
        continue;
      }

      await shot(r, 'report-overview-fold', 'Report overview, first screen: app bar, sidebar of areas by issue count, verdict and status strip, Fix first and the Areas table');
      // The Help overlay, the report's one explanatory surface.
      const help = async (page, name, about, theme = 'light') => {
        await page.click('button.help-btn');
        await page.waitForSelector('#help:popover-open');
        await pause(300);
        await shot(page, name, about, { theme });
        await page.keyboard.press('Escape');
        await page.evaluate(() => document.activeElement?.blur());
      };
      await help(r, 'report-help', 'Help overlay open over the overview: how to read the report, scores, severities, the eight areas, reading health');
      const paneAbout = (pane) => (pane.startsWith('area-')
        ? `Report area pane “${pane}”, whole length: header (ring, grade, verdict word, summary), jump bar, Checks table, Issues, Measurements and Plugin data (closed but for Images & alt text and the Page map)`
        : `Report pane “${pane}”, whole length`);
      for (const pane of PANES) {
        await showPane(r, pane);
        await shot(r, `report-${pane}`, paneAbout(pane), { full: true });
      }
      // Area panes with every Plugin data panel (details.plugin) open: what the detail looks like.
      for (const pane of ['area-content', 'area-accessibility', 'area-performance']) {
        await showPane(r, pane);
        await r.evaluate((p) => { for (const d of document.querySelectorAll(`#${p} details.plugin`)) d.open = true; }, pane);
        await pause(500);
        await shot(r, `report-${pane}-expanded`, `Report area pane “${pane}” with every Plugin data panel open`, { full: true });
      }
      await showPane(r, 'area-content');
      const linkCheck = r.locator('#area-content details.plugin', { has: r.locator('details.broken-item') }).first();
      if (await linkCheck.count()) {
        await linkCheck.evaluate((d) => { d.open = true; d.querySelector('details.broken-item').open = true; });
        const broken = linkCheck.locator('section.sub', { has: r.locator('h4', { hasText: 'Broken' }) }).first();
        await shot(r, 'report-link-check-broken', 'Link check panel, Broken section: links grouped on this page / internal / external, the first opened to show where it is used', { locator: broken });
      }
      // An issue with places opened: the broken internal links, or else the first issue that lists places.
      await showPane(r, 'issues');
      const target = await r.evaluate(() => (document.getElementById('issue-links-broken-internal')
        || document.querySelector('#issues article.issue-detail:has(ul.places)'))?.id);
      if (target) {
        await r.evaluate((id) => { location.hash = id; }, target);
        await r.waitForFunction((id) => getComputedStyle(document.getElementById(id)).display !== 'none', target);
        await r.evaluate(() => window.scrollTo(0, 0));
        await pause(400);
        await shot(r, 'report-issue-detail', `Issues: the list beside one issue opened (${target.slice(6)}), with its places and the closed Reference`, { full: true });
        await r.setViewportSize(NARROW);
        await r.evaluate((id) => document.getElementById(id).scrollIntoView(), target);
        await pause(300);
        await shot(r, 'report-issue-detail-narrow', 'Issues at phone width: the opened issue’s detail below the list');
        await r.setViewportSize(WIDE);
      }
      // A request opened in the network table.
      await showPane(r, 'network');
      const disc = r.locator('#net-table tr[data-entry="0"] button.disclose');
      if (await disc.count()) {
        await disc.click();
        await r.waitForSelector('#ed-0 .req-detail');
        await shot(r, 'report-network-request', 'Network: pane head with filters, the first request opened in place, with its tabs');
      }
      // Export menu, then the exports themselves.
      await showPane(r, 'overview');
      await r.click('button[popovertarget="export-menu"]');
      await pause(300);
      await shot(r, 'report-export-menu', 'Export menu open');
      // The standalone report embeds every screenshot (tens of MB), so it is opened from the profile, not kept.
      const [report] = await Promise.all([r.waitForEvent('download'), r.click('[data-export="report"]')]);
      const reportFile = join(profile, 'report.html');
      await report.saveAs(reportFile);
      await r.click('button[popovertarget="export-menu"]');
      const [md] = await Promise.all([r.waitForEvent('download'), r.click('[data-export="markdown"]')]).catch(() => [null]);
      if (md) {
        await md.saveAs(join(OUT, 'brief.md'));
        manifest.push({ file: 'brief.md', about: 'The Markdown brief export, as downloaded' });
      }
      await r.keyboard.press('Escape');
      const exp = await context.newPage();
      await exp.setViewportSize(WIDE);
      await exp.goto(pathToFileURL(reportFile).href);
      await pause(800);
      await shot(exp, 'export-report-overview', 'Exported standalone HTML report (no script; Instrument Sans inlined), overview', { full: true });
      await help(exp, 'export-report-help', 'Exported standalone HTML report with Help open (a popover, no script)');
      await exp.goto(`${pathToFileURL(reportFile).href}#area-content`);
      await pause(600);
      await shot(exp, 'export-report-content', 'Exported standalone HTML report, Content area pane (no script; jump bar of plain anchors)', { full: true });
      await exp.goto(`${pathToFileURL(reportFile).href}#issues`);
      await pause(600);
      await shot(exp, 'export-report-issues', 'Exported standalone HTML report, Issues pane (no Copy buttons; details by :target)', { full: true });
      await exp.emulateMedia({ media: 'print' });
      await exp.pdf({ path: join(OUT, 'export-print.pdf'), format: 'A4', printBackground: true, pageRanges: '1-8' });
      manifest.push({ file: 'export-print.pdf', about: 'The standalone report as printed (Print or save as PDF), A4, first 8 pages' });
      await exp.close();

      // Dark theme and phone width.
      await r.emulateMedia({ colorScheme: 'dark' });
      for (const pane of ['overview', 'area-content', 'issues', 'network']) {
        await showPane(r, pane);
        await shot(r, `report-${pane}-dark`, `Report pane “${pane}”, dark theme${pane.startsWith('area-') ? ', whole length' : ''}`, { full: pane === 'overview' || pane.startsWith('area-'), theme: 'dark' });
      }
      await showPane(r, 'overview');
      await help(r, 'report-help-dark', 'Help overlay, dark theme', 'dark');
      await r.emulateMedia({ colorScheme: 'light' });
      await r.setViewportSize(NARROW);
      for (const pane of ['overview', 'area-accessibility', 'issues']) {
        await showPane(r, pane);
        await shot(r, `report-${pane}-narrow`, `Report pane “${pane}” at phone width, first screen (one-row app bar: Re-run, Help, Export, Delete)`);
      }
      await showPane(r, 'area-accessibility');
      await shot(r, 'report-area-accessibility-checks-narrow', 'Accessibility Checks table at phone width: each check one block (name and result, reading, issues and Data links)', { locator: r.locator('#accessibility-checks') });
      await showPane(r, 'overview');
      await shot(r, 'report-overview-narrow-full', 'Report overview at phone width, whole length', { full: true });
      await help(r, 'report-help-narrow', 'Help overlay at phone width');
      await r.close();
    }

    if (!COMPARE_ONLY && !PUNCH_ONLY && !TYPES_ONLY) {
      const lib = await context.newPage();
      await lib.setViewportSize(WIDE);
      await lib.goto(ext('ui/library.html'));
      await lib.waitForSelector('.reading-card');
      await pause(500);
      await shot(lib, 'library', 'Readings library: one card per saved reading, a score ring with its grade and verdict word, severity chips with glyphs');
      await lib.emulateMedia({ colorScheme: 'dark' });
      await shot(lib, 'library-dark', 'Readings library, dark theme', { theme: 'dark' });
      await lib.emulateMedia({ colorScheme: 'light' });
      await lib.goto(ext('ui/options.html'));
      await lib.waitForSelector('#plugins input');
      await pause(500);
      await shot(lib, 'options', 'Options page, first screen');
      await shot(lib, 'options-full', 'Options page, whole length: capture settings and every plugin’s options', { full: true });
      await lib.close();
    }
    if (!PUNCH_ONLY && !TYPES_ONLY) await compareShots(context, ext);
    if (!TYPES_ONLY) await punchListShot(context, ext, sw);
    if (TYPES_ONLY || (!COMPARE_ONLY && !PUNCH_ONLY)) await typesShots(context, ext, sw);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
  const all = [...kept, ...manifest];
  await writeFile(join(OUT, 'manifest.json'), JSON.stringify(all, null, 2));
  log(`${all.length} files in ${OUT}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
