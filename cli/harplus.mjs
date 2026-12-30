#!/usr/bin/env node
// HARgus command line: upgrade any HAR file to HAR-PLUS with the same analyze/enrich plugins
// the extension uses, and print readouts. No dependencies (Node 20+).

import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureHarPlus, findings, severityCounts, summaryValue, toMarkdown } from '../extension/core/harplus.js';
import { interstitialNotice } from '../extension/core/interstitial.js';
import { punchItems, punchMarkdown, punchListBlocker, parsePunchList, recheckList, recheckPlugins, isLocalRecheck, pageError, pathOf, unappliedSettings } from '../extension/core/punchlist.js';
import { listKind, parseSitePunchList, pagesToCheck, recheckSite, redirectedTo, sitePunchMarkdown } from '../extension/core/site-punchlist.js';
import { runPlugins, pluginEnabled } from '../extension/core/plugin-host.js';
import { getPlugins, PHASE_LABELS } from '../extension/plugins/index.js';
import { PROFILES, AREAS, scoreReading, profileFromSettings } from '../extension/core/score.js';
import { standaloneDocument } from '../extension/ui/report.js';
import { whois } from './whois.mjs';
import { openRecorder, nearestRuns, RUNS, validateRecordUrl, defaultRecordOut, recordTimeout, recordOptionsToSettings } from './record.mjs';

const USAGE = `HARgus — take a reading of any web page (files are saved as HAR-PLUS)

Usage:
  hargus record <url> [options]         record a live page in Chromium, write a HAR-PLUS file
  hargus analyze <file.har> [options]   add analysis + lookups, write a HAR-PLUS file
  hargus summary <file.har> [--md] [--report <out.html>]   print the readout and findings
  hargus punchlist <file.har> [-o out.md]   write the reading's punch list (default <name>.punchlist.md)
  hargus recheck <list.md> [options]    record the page (or every page of a site list) again and mark each item
  hargus plugins                        list plugins
  (the older name "harplus" still works)

Options for record:
  -o, --out <file>        output path (default: derived from URL host/path + .plus.har)
      --report <file>     also write a standalone HTML report
      --md                print Markdown summary to stdout
      --device <name>     emulate device: desktop | mobile | tablet
      --throttle <name>   network/CPU throttling: none | slow-4g | 3g
      --runs <1|3|5>      number of timing runs (default: 1)
      --no-views          disable extra views for faster capture
      --no-lookups        offline analysis only (skip the enrich phase)
      --settings <file>   extension settings JSON (plugins, keys, lookups, remotes)
      --profile <id>      scoring profile: general | content | commerce | webapp | public
      --timeout <S>       seconds per timing run (default: 300)
      --headed            launch visible Chromium instead of headless
  -q, --quiet             no progress output or terminal readout

Options for analyze:
  -o, --out <file>        output path (default: <name>.plus.har)
      --report <file>     also write a standalone HTML report
      --no-lookups        offline only (skip the enrich phase)
      --no-link-check     skip the link check (links plugin)
      --only <ids>        run only these plugins (comma-separated)
      --enable <ids>      also run plugins that are off by default (e.g. html-validate)
      --skip <ids>        skip these plugins
      --resolver <name>   DoH resolver: cloudflare | google | https://…
      --remote <url>      add a remote plugin endpoint (repeatable)
      --quiet             no progress output
      --profile <id>      scoring profile: general | content | commerce | webapp | public

Options for recheck:
      --url <url>         page to record (default: the list's URL; IDs use this URL's path); for a site list,
                          the site's address only, such as http://localhost:4321 (default: the list's own)
      --only <path>       site list: recheck just this page, such as /products/a (other pages keep their marks)
      --path <path>       path and query the IDs use instead of the URL's (when the local route differs)
  -o, --out <file>        write the rechecked list here (default: rewrite the list in place)
      --local             judge as a local server: Deploy and timing items wait for the deploy (automatic for
                          localhost, private addresses, .local/.internal/.test names, and https lists rechecked over http)
      --reading <file>    use a saved reading instead of recording (needs Playwright otherwise)
      --readings <dir>    site list: use saved readings, one <encoded path>.har per page, instead of recording
      --timeout <S>       seconds for the recording (default 300 per timing run)
      --settings <file>   extension settings JSON (plugins, keys, lookups, remotes) for validator endpoints,
                          API keys and plugin options, matching what you set in the extension
  Prints a one-line summary on stdout, and a "note:" line on stderr for each capture setting
  the recording could not apply. Exit 0: no item still there and nothing new (fixed, verify-
  after-deploy and can't-check items don't count); 1: an item still there or anything new;
  2: recording failed, a bot check, waiting or error page (400 or more), nothing matched under
  another path, the list's block is missing, or bad options; the list is then left unchanged.
  Site list: a page that could not be checked (an error page, or a redirect to another path) is marked
  can't check and the exit code is at least 1 until that page is checked, --only or not; 2 when no page
  could be checked.
  Plugins the original reading did not run stay off; on a local URL so do html-validate and
  css-validate (they upload the page) unless --settings enables them or points them at a local validator.

API keys come from the environment:
  PAGESPEED_API_KEY, HARPLUS_IPINFO_TOKEN, ABUSEIPDB_KEY, VT_API_KEY, GREYNOISE_KEY
`;

const tty = process.stdout.isTTY;
const color = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const C = { dim: color(2), bold: color(1), red: color(31), yellow: color(33), blue: color(34), cyan: color(36), green: color(32) };
const SEV = { high: C.red, medium: C.yellow, low: C.blue, info: C.dim };
const list = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter(Boolean) : []);

function printReadout(reading, settings = {}) {
  const hp = reading.log._harplus;
  const t = hp.target;
  console.log(`\n${C.bold(t.title || t.host)}  ${C.cyan(t.finalUrl || t.url)}`);
  const { overall } = scoreReading(reading, getPlugins(), { profile: profileFromSettings(settings) });
  const label = (id) => AREAS.find((a) => a.id === id)?.label || id;
  const names = (ids) => ids.map(label).join(', ');
  const notice = interstitialNotice(reading);
  if (notice) console.log(C.yellow(notice));
  let line = overall.score == null ? 'Overall not measured' : `Overall ${overall.score} ${overall.grade}`;
  line += ` · scored as ${overall.profile.label}`;
  if (overall.capped) line += ` · capped at D (${names(overall.capped.areas)})`;
  else if (overall.failingCritical.length) line += ` · failing critical: ${names(overall.failingCritical)}`;
  console.log(C.bold(line));
  console.log(C.dim(`${hp.capturedAt} · ${reading.log.entries.length} requests · ${hp.capture?.mode || 'reading'}`));
  for (const r of Object.values(hp.plugins)) {
    if (!r.summary?.length && r.status === 'ok') continue;
    const status = r.status === 'ok' ? C.green('●') : r.status === 'error' ? C.red('●') : C.dim('○');
    console.log(`\n${status} ${C.bold(r.name)}${r.status !== 'ok' ? C.dim(` — ${r.status}: ${r.error}`) : ''}`);
    for (const s of r.summary || []) console.log(`  ${C.dim(s.label.padEnd(24))} ${summaryValue(s)}`);
  }
  const all = findings(reading);
  const counts = severityCounts(reading);
  console.log(`\n${C.bold('Findings')}  ${Object.entries(counts).map(([k, v]) => SEV[k](`${v} ${k}`)).join('  ')}`);
  for (const f of all.filter((x) => x.severity !== 'info')) {
    console.log(`  ${SEV[f.severity](f.severity.toUpperCase().padEnd(6))} ${C.dim(f.category.padEnd(14))} ${f.title}`);
  }
  console.log();
}

async function load(file) {
  const har = JSON.parse(await readFile(file, 'utf8'));
  return ensureHarPlus(har, { fileName: file.split('/').pop() });
}

const THEME = fileURLToPath(new URL('../extension/ui/theme.css', import.meta.url));

async function writeReport(reading, plugins, file, settings = {}, { quiet = false, stderr = process.stderr } = {}) {
  await writeFile(file, standaloneDocument(reading, plugins, { css: await readFile(THEME, 'utf8'), settings }));
  if (!quiet) stderr.write(`${C.dim('wrote')} ${file}\n`);
}

export async function analyze(file, opts = {}, { fetch, stderr = process.stderr } = {}) {
  const reading = await load(file);
  const enable = list(opts.enable);
  const skip = list(opts.skip);
  const pluginCfg = {};
  if (opts['no-lookups']) pluginCfg.tech = { options: { fingerprintDb: false } }; // fully offline
  for (const id of enable) pluginCfg[id] = { ...(pluginCfg[id] || {}), enabled: true };
  for (const id of skip) pluginCfg[id] = { ...(pluginCfg[id] || {}), enabled: false };
  if (opts['no-link-check']) pluginCfg.links = { ...(pluginCfg.links || {}), enabled: false };
  const settings = {
    keys: {
      pagespeed: process.env.PAGESPEED_API_KEY, ipinfo: process.env.HARPLUS_IPINFO_TOKEN, abuseipdb: process.env.ABUSEIPDB_KEY,
      virustotal: process.env.VT_API_KEY, greynoise: process.env.GREYNOISE_KEY,
    },
    lookups: { resolver: opts.resolver || 'cloudflare' },
    phases: { enrich: !opts['no-lookups'] },
    plugins: pluginCfg,
    remotes: (opts.remote || []).map((url, i) => ({ id: `cli-${i + 1}`, name: `Remote ${i + 1}`, url, send: 'reading-lite' })),
  };
  const plugins = getPlugins(settings);
  const only = list(opts.only).filter((id) => !(opts['no-link-check'] && id === 'links'));
  await runPlugins(reading, plugins, {
    phases: ['analyze', 'enrich'],
    settings,
    whois,
    ...(fetch ? { fetch } : {}),
    only: list(opts.only).length ? only : undefined,
    onProgress: (p) => {
      if (opts.quiet || p.status === 'running') return;
      const mark = p.status === 'ok' ? C.green('✓') : p.status === 'error' ? C.red('✗') : C.dim('–');
      stderr.write(`${mark} ${p.name}${p.error ? C.dim(` (${p.error})`) : ''}\n`);
    },
  });
  const out = opts.out || file.replace(/(\.plus)?\.(har|json)$/i, '') + '.plus.har';
  await writeFile(out, JSON.stringify(reading, null, 1));
  if (!opts.quiet) printReadout(reading, { scoring: { profile: opts.profile || 'general' } });
  stderr.write(`${C.dim('wrote')} ${out}\n`);
  if (opts.report) await writeReport(reading, plugins, opts.report, { scoring: { profile: opts.profile || 'general' } }, { quiet: !!opts.quiet, stderr });
  return { reading, out, settings };
}

/** An Error that ends the command with `exitCode` (2: the punch list or recheck could not be made). */
const failure = (message, exitCode = 2) => Object.assign(new Error(message), { exitCode });

async function punchlist(file, opts) {
  const reading = await load(file);
  const blocker = punchListBlocker(reading);
  if (blocker) throw failure(blocker);
  const out = opts.out || file.replace(/(\.plus)?\.(har|json)$/i, '') + '.punchlist.md';
  await writeFile(out, punchMarkdown(reading, punchItems(reading, { plugins: getPlugins() })));
  process.stderr.write(`${C.dim('wrote')} ${out}\n`);
}

/** Seconds for one recording: --timeout, else 300 per timing run. Throws on a value that is not a usable timer. */
function recheckTimeout(value, runs) {
  if (value === undefined) return 300 * ([1, 3, 5].includes(runs) ? runs : 1);
  const sec = Number(value);
  // Node clamps a timer above 2^31-1 ms to 1 ms, so "Infinity" would time out at once.
  if (!(sec > 0 && sec <= 2147483)) throw failure('--timeout must be a positive number of seconds, at most 2147483');
  return sec;
}

/** The settings a recorder opens with: the list's capture settings written over --settings' capture.*. */
function openSettings(settings, extra) {
  const keys = ['device', 'throttle', 'bypassCache', 'runs', 'coverage', 'views'];
  const capture = Object.fromEntries(keys.filter((k) => settings[k] !== undefined).map((k) => [k, settings[k]]));
  const extraCapture = extra.capture && typeof extra.capture === 'object' ? extra.capture : {};
  // The list's own capture settings win over --settings for capture.*.
  return { ...extra, capture: { ...extraCapture, ...capture, views: { ...(extraCapture.views || {}), ...(capture.views || {}) } } };
}

/** One recording by an open recorder, as a reading; a failure is a plain Error with a readable message. */
async function recordWith(recorder, url, timeoutSec, fileName = 'recheck.har') {
  try {
    const reading = await recorder.record(url, { timeoutSec });
    if (!reading) throw new Error('no reading');
    return ensureHarPlus(reading, { fileName });
  } catch (e) {
    throw new Error(e.message === 'timed out' ? `recording ${url} timed out after ${timeoutSec} s` : `recording ${url} failed: ${e.message}`);
  }
}

/** hargus record <url>: launch Chromium with the extension, record a reload reading, write HAR-PLUS and optional outputs. */
export async function record(rawUrl, opts = {}, { open = openRecorder, env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const url = validateRecordUrl(rawUrl);
  if (opts.profile !== undefined && !PROFILES[opts.profile]) {
    throw new Error(`unknown profile "${opts.profile}" (use ${Object.keys(PROFILES).join(', ')})`);
  }
  if (opts.out !== undefined && !String(opts.out).trim()) throw new Error('--out must be a file path');
  if (opts.report !== undefined && !String(opts.report).trim()) throw new Error('--report must be a file path');
  const extra = await extraSettings(opts.settings);
  const recSettings = recordOptionsToSettings(opts, extra, env);
  const runs = RUNS.includes(Number(recSettings.capture?.runs)) ? Number(recSettings.capture.runs) : 1;
  const timeoutSec = recordTimeout(opts.timeout, runs);
  const out = opts.out || defaultRecordOut(url);

  if (!opts.quiet) stderr.write(`${C.dim('recording')} ${url}\n`);
  let recorder;
  let reading;
  try {
    recorder = await open({ settings: recSettings, headless: !opts.headed });
    reading = await recordWith(recorder, url, timeoutSec, basename(out));
  } finally {
    await recorder?.close();
  }

  await writeFile(out, JSON.stringify(reading, null, 1));
  const scoring = { scoring: recSettings.scoring || { profile: 'general' } };
  if (opts.md) stdout.write(toMarkdown(reading));
  else if (!opts.quiet) printReadout(reading, scoring);
  if (!opts.quiet) stderr.write(`${C.dim('wrote')} ${out}\n`);
  if (opts.report) await writeReport(reading, getPlugins(recSettings), opts.report, scoring, { quiet: !!opts.quiet, stderr });
  return { reading, out, settings: recSettings, timeoutSec };
}

/** The new reading: a saved one (--reading), else a headless recording of `url` with the list's capture settings. */
async function recheckReading(url, settings, opts, extra = {}) {
  if (opts.reading) return load(opts.reading);
  const timeoutSec = recheckTimeout(opts.timeout, settings.runs);
  let recorder;
  try {
    recorder = await openRecorder({ settings: openSettings(settings, extra) });
    return await recordWith(recorder, url, timeoutSec);
  } catch (e) {
    throw failure(e.message.startsWith('recording ') ? e.message : `recording ${url} failed: ${e.message}`);
  } finally {
    await recorder?.close();
  }
}

/** Writes `text` to a temporary file beside `file`, then renames it over `file`: never a half-written list. */
export async function writeAtomic(file, text) {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } catch (e) {
    if (e?.code !== 'EEXIST') await rm(tmp, { force: true });
    throw e;
  }
}

/** Validates that `raw` is an http:// or https:// URL; rejects other schemes (such as file://) with exit code 2. */
export function requireHttpUrl(raw, label = 'URL') {
  let u;
  try { u = new URL(String(raw ?? '').trim()); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) {
    throw failure(`${label} must be an http:// or https:// URL (got ${JSON.stringify(raw)})`);
  }
  return u;
}

/** Resolves a site-list `path` against `base` origin, rejecting non-root-relative paths or authority/origin escapes. */
export function resolveSitePathUrl(base, path) {
  const baseUrl = requireHttpUrl(base, 'site URL');
  const origin = baseUrl.origin;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    throw failure(`invalid page path in list: ${JSON.stringify(path)}`);
  }
  let resolved;
  try { resolved = new URL(path, origin); } catch {
    throw failure(`invalid page path in list: ${JSON.stringify(path)}`);
  }
  if (!/^https?:$/.test(resolved.protocol) || resolved.origin !== origin) {
    throw failure(`page path escapes site origin ${origin}: ${JSON.stringify(path)}`);
  }
  return resolved.href;
}

/** The --settings file: a JSON object shaped like the extension's settings, or {} without the option. */
async function extraSettings(file) {
  if (file === undefined) return {};
  let value;
  try { value = JSON.parse(await readFile(file, 'utf8')); } catch (e) { throw new Error(`--settings ${file}: ${e.message}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`--settings ${file}: expected a JSON object`);
  return value;
}

/** The site's address for a site list: scheme, host and optional port. */
function siteBase(value, listUrl) {
  if (value === undefined) return requireHttpUrl(listUrl, 'list URL').origin;
  const bad = failure("--url takes the site's address only (for example http://localhost:4321); pages come from the list");
  let u;
  try { u = new URL(value); } catch { throw bad; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw bad;
  return u.origin;
}

/** hargus recheck for a site list: every listed page (or --only one), one recorder, one line per page. */
async function recheckSiteList(file, md, opts) {
  if (opts.path !== undefined) throw failure('--path is for a single page; a site list takes its pages from the list');
  if (opts.reading) throw failure('--reading is for a single page; use --readings <dir> for a site list');
  const extra = await extraSettings(opts.settings);
  const list = parseSitePunchList(md);
  if (!list) throw failure(`${file} has no readable punch list block: export a fresh list from the site card`);
  requireHttpUrl(list.meta.url, 'list URL');
  const base = siteBase(opts.url, list.meta.url);
  const { paths, error } = pagesToCheck(list, { only: opts.only });
  if (error) throw failure(error);
  if (!paths.length) throw failure(`${file} has no pages left to check`);
  const targetUrls = new Map(paths.map((path) => [path, resolveSitePathUrl(base, path)]));
  const settings = list.meta.settings && typeof list.meta.settings === 'object' ? list.meta.settings : {};
  const local = isLocalRecheck(list.meta.url, `${base}/`, !!opts.local);
  const plan = opts.readings ? { off: [], held: {} } : recheckPlugins(list.meta, { ids: getPlugins(extra).map((p) => p.id), local, extra });
  const extraPlugins = extra.plugins && typeof extra.plugins === 'object' ? extra.plugins : {};
  const offPlugins = Object.fromEntries(plan.off.map((id) => [id, { ...(extraPlugins[id] || {}), enabled: false }]));
  const recordSettings = plan.off.length ? { ...extra, plugins: { ...extraPlugins, ...offPlugins } } : extra;
  const notes = [];
  const runs = Number(settings.runs);
  if (!opts.readings && Number.isFinite(runs) && !RUNS.includes(runs)) {
    notes.push(`${runs} timing runs in the list; recorded with ${nearestRuns(runs)} (the extension takes 1, 3 or 5)`);
  }
  const want = Number.isFinite(runs) ? { ...settings, runs: opts.readings ? runs : nearestRuns(runs) } : settings;
  const timeoutSec = opts.readings ? 0 : recheckTimeout(opts.timeout, want.runs);

  const results = {};
  let recorder;
  try {
    for (const path of paths) {
      try {
        let reading;
        if (opts.readings) {
          const har = join(opts.readings, `${encodeURIComponent(path)}.har`);
          reading = await readFile(har, 'utf8').then((t) => ensureHarPlus(JSON.parse(t), { fileName: basename(har) }), () => null);
          if (!reading) throw new Error('no reading for this page');
        } else {
          recorder ||= await openRecorder({ settings: openSettings(want, recordSettings) });
          reading = await recordWith(recorder, targetUrls.get(path), timeoutSec);
        }
        const problem = interstitialNotice(reading) || pageError(reading) || punchListBlocker(reading);
        if (problem) throw new Error(problem);
        // A page that ended on another path was not checked: its items must not read fixed from some other page.
        const moved = redirectedTo(reading, path);
        if (moved) throw new Error(`redirected to ${moved}`);
        results[path] = { reading };
        process.stderr.write(`✓ ${path}\n`);
      } catch (e) {
        results[path] = { error: e.message };
        process.stderr.write(`✗ ${path}: ${e.message}\n`);
      }
    }
  } finally {
    await recorder?.close();
  }
  if (!Object.values(results).some((r) => r.reading)) throw failure('no page could be checked. The list was not changed.');
  const now = Date.now();
  const out = recheckSite(list, results, { base, local: !!opts.local, now, plugins: getPlugins(), held: plan.held, only: opts.only });
  // No baseUrl: the block keeps the list's own start URL, so a later recheck still knows where it was recorded.
  const text = sitePunchMarkdown(out.set, out.punch, {
    statuses: out.statuses, siteStatuses: out.siteStatuses, added: out.added, dismissed: out.dismissed,
    dismissedPages: out.dismissedPages, checkedAt: now, summary: out.summary,
  });
  await writeAtomic(opts.out || file, text);
  const first = Object.values(results).find((r) => r.reading)?.reading;
  for (const note of [...notes, ...unappliedSettings(want, first)]) process.stderr.write(`note: ${note}\n`);
  console.log(out.summary);
  // A page that could not be checked leaves the site unfinished: the list remembers it, and the exit code is 1 at
  // least until that page is read, whatever the items say and whichever page a later run asks for.
  const unchecked = out.punch.pages.filter((p) => p.unchecked).map((p) => p.path);
  if (unchecked.length) process.stderr.write(`${unchecked.length} page${unchecked.length === 1 ? '' : 's'} could not be checked: ${unchecked.join(', ')}\n`);
  process.exitCode = out.exitCode;
}

async function recheck(file, opts) {
  if (opts.timeout !== undefined) recheckTimeout(opts.timeout, 1);
  const source = await readFile(file, 'utf8');
  if (listKind(source) === 'site') return recheckSiteList(file, source, opts);
  if (opts.path !== undefined && !String(opts.path).startsWith('/')) throw failure('--path must start with / (a path and query, such as /pricing?plan=pro)');
  const extra = await extraSettings(opts.settings);
  const list = parsePunchList(source);
  if (!list) throw failure(`${file} has no readable punch list block: export a fresh list from the reading`);
  requireHttpUrl(list.meta.url, 'list URL');
  if (opts.url !== undefined) requireHttpUrl(opts.url, '--url');
  const url = opts.url || list.meta.url;
  const path = opts.path || pathOf(url);
  const listPath = typeof list.meta.path === 'string' ? list.meta.path : pathOf(list.meta.url);
  if (path !== listPath) process.stderr.write(`note: this list is for ${listPath}; IDs use ${path} (pass --path to match the list)\n`);
  const settings = list.meta.settings && typeof list.meta.settings === 'object' ? list.meta.settings : {};
  const local = isLocalRecheck(list.meta.url, url, !!opts.local);
  // Privacy: plugins the original reading did not run stay off, and on a local URL so do validators that upload the page.
  const plan = opts.reading ? { off: [], held: {} } : recheckPlugins(list.meta, { ids: getPlugins(extra).map((p) => p.id), local, extra });
  const extraPlugins = extra.plugins && typeof extra.plugins === 'object' ? extra.plugins : {};
  const offPlugins = Object.fromEntries(plan.off.map((id) => [id, { ...(extraPlugins[id] || {}), enabled: false }]));
  const recordWith = plan.off.length ? { ...extra, plugins: { ...extraPlugins, ...offPlugins } } : extra;
  const notes = [];
  const runs = Number(settings.runs);
  // The extension takes 1, 3 or 5 runs; a list may hold another count (wanted runs plus skipped ones).
  if (!opts.reading && Number.isFinite(runs) && !RUNS.includes(runs)) {
    notes.push(`${runs} timing runs in the list; recorded with ${nearestRuns(runs)} (the extension takes 1, 3 or 5)`);
  }
  const want = Number.isFinite(runs) ? { ...settings, runs: opts.reading ? runs : nearestRuns(runs) } : settings;
  const reading = await recheckReading(url, want, opts, recordWith);
  const notice = interstitialNotice(reading);
  if (notice) throw failure(`${notice} The list was not changed.`);
  const broken = pageError(reading);
  if (broken) throw failure(`${broken}. The list was not changed.`);
  const blocker = punchListBlocker(reading);
  if (blocker) throw failure(blocker);
  const now = Date.now();
  const out = recheckList(list, reading, { url, path, local: !!opts.local, now, plugins: getPlugins(), held: plan.held });
  if (out.pathMismatch) throw failure(`nothing matched: this list is for ${listPath}, you rechecked ${path}. The list was not changed; pass --path ${listPath} if this is the same page.`);
  const t = reading.log._harplus.target || {};
  const finalPath = pathOf(t.finalUrl || t.url || url);
  const summary = `${out.summary}${finalPath !== pathOf(url) ? ` (redirected to ${finalPath})` : ''}`;
  const md = punchMarkdown(reading, out.items, {
    statuses: out.statuses, added: out.added, dismissed: out.dismissed, url: list.meta.url, checkedAt: now, summary,
    ran: Array.isArray(list.meta.ran) ? list.meta.ran : null,
  });
  await writeAtomic(opts.out || file, md);
  for (const note of [...notes, ...unappliedSettings(want, reading)]) process.stderr.write(`note: ${note}\n`);
  console.log(summary);
  process.exitCode = out.exitCode;
}

const OPTIONS = {
  out: { type: 'string', short: 'o' },
  'no-lookups': { type: 'boolean' },
  'no-link-check': { type: 'boolean' },
  'no-views': { type: 'boolean' },
  device: { type: 'string' },
  throttle: { type: 'string' },
  runs: { type: 'string' },
  headed: { type: 'boolean' },
  only: { type: 'string' },
  enable: { type: 'string' },
  skip: { type: 'string' },
  resolver: { type: 'string' },
  remote: { type: 'string', multiple: true },
  md: { type: 'boolean' },
  report: { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  profile: { type: 'string' },
  url: { type: 'string' },
  local: { type: 'boolean' },
  reading: { type: 'string' },
  timeout: { type: 'string' },
  settings: { type: 'string' },
  readings: { type: 'string' },
  path: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

/** The command: the first argument that is neither an option nor the value of a string option, in any order. */
function commandOf(argv) {
  const takesValue = new Set(Object.entries(OPTIONS).filter(([, o]) => o.type === 'string')
    .flatMap(([name, o]) => [`--${name}`, ...(o.short ? [`-${o.short}`] : [])]));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return argv[i + 1];
    if (takesValue.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return a;
  }
  return undefined;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: OPTIONS });
  if (values.profile !== undefined && !PROFILES[values.profile]) throw new Error(`unknown profile "${values.profile}" (use ${Object.keys(PROFILES).join(', ')})`);
  const scoring = { scoring: { profile: values.profile || 'general' } };
  const [cmd, file] = positionals;
  if (values.help || !cmd) { console.log(USAGE); return; }
  if (cmd === 'plugins') {
    for (const [phase, label] of Object.entries(PHASE_LABELS)) {
      console.log(`\n${C.bold(label)} ${C.dim(`(${phase})`)}`);
      for (const p of getPlugins().filter((x) => x.phase === phase)) {
        const where = phase === 'page' ? C.dim(' [extension only]') : '';
        console.log(`  ${(pluginEnabled(p) ? C.green('on ') : C.dim('off'))} ${p.id.padEnd(14)} ${p.description}${where}`);
      }
    }
    console.log();
    return;
  }
  if (cmd === 'record') {
    if (!file) throw new Error(`missing <url>\n\n${USAGE}`);
    return record(file, values);
  }
  if (cmd === 'recheck') {
    if (!file) throw failure(`missing <list.md>\n\n${USAGE}`);
    return recheck(file, values);
  }
  if (!file) throw new Error(`missing <file.har>\n\n${USAGE}`);
  if (cmd === 'punchlist') return punchlist(file, values);
  if (cmd === 'analyze') return analyze(file, values);
  if (cmd === 'summary') {
    const reading = await load(file);
    if (values.md) process.stdout.write(toMarkdown(reading));
    else printReadout(reading, scoring);
    if (values.report) await writeReport(reading, getPlugins(), values.report, scoring);
    return;
  }
  throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain()) {
  // Any failure of recheck (bad options included) exits 2: its exit 1 means "items still there".
  const command = commandOf(process.argv.slice(2));
  main().catch((e) => {
    console.error(C.red(`harplus: ${e.message}`));
    process.exit(e.exitCode ?? (command === 'recheck' ? 2 : 1));
  });
}
