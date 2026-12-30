// Headless recording: Playwright Chromium with the unpacked extension takes a reload reading of a URL, as the
// extension's own capture does. Shared by scripts/calibrate.mjs, `hargus record` and `hargus recheck`.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULTS } from '../extension/browser/settings.js';

const EXT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../extension');

/** Playwright, from the project or a global install; throws Error('Recording needs Playwright: npm install') without it. */
export async function loadPlaywright() {
  try { return await import('playwright'); } catch { /* fall back to a global install */ }
  try {
    const root = execSync('npm root -g', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return await import(pathToFileURL(join(root, 'playwright', 'index.mjs')).href);
  } catch {
    throw new Error('Recording needs Playwright: npm install');
  }
}

/** Allowed capture option values matching the extension's capture settings. */
export const DEVICES = ['desktop', 'mobile', 'tablet'];
export const THROTTLES = ['none', 'slow-4g', '3g'];
/** The run counts the extension takes. */
export const RUNS = [1, 3, 5];
/** Map turning every extra capture view off (for `--no-views`). */
export const NO_VIEWS = Object.freeze(Object.fromEntries(Object.keys(DEFAULTS.capture.views).map((k) => [k, false])));

/** The allowed run count nearest `n` (ties go up: 2 → 3, 4 → 5; above 5 → 5, below 1 → 1). */
export const nearestRuns = (n) => RUNS.reduce((best, r) => (Math.abs(r - n) <= Math.abs(best - n) ? r : best), RUNS[0]);

/** Validates that `input` is an http:// or https:// URL; returns its normalized href. */
export function validateRecordUrl(input) {
  let u;
  try { u = new URL(String(input ?? '').trim()); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) {
    throw new Error(`invalid URL "${input}": must be an http:// or https:// URL`);
  }
  return u.href;
}

const MAX_OUT_STEM = 100;
const sanitizeSegment = (s) => s.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|[-.]+$/g, '');

/** Derives a safe, flat `<host>[-<path>].plus.har` filename from an http/https URL. */
export function defaultRecordOut(url) {
  const u = new URL(validateRecordUrl(url));
  const rawHost = u.hostname.replace(/^\[|\]$/g, '');
  const host = sanitizeSegment(rawHost) || 'page';
  const hostPort = u.port ? `${host}-${u.port}` : host;
  let pathname = u.pathname;
  try { pathname = decodeURIComponent(pathname); } catch { /* keep raw pathname */ }
  const segments = pathname.split('/').filter((seg) => seg && seg !== '.' && seg !== '..')
    .map(sanitizeSegment).filter(Boolean);
  const full = segments.length ? `${hostPort}-${segments.join('-')}` : hostPort;
  const stem = full.length > MAX_OUT_STEM ? full.slice(0, MAX_OUT_STEM).replace(/[-.]+$/g, '') || hostPort.slice(0, MAX_OUT_STEM) : full;
  return `${stem}.plus.har`;
}

/** Parses and validates `--runs <1|3|5>`. */
export function parseRuns(value) {
  const s = String(value ?? '').trim();
  if (!/^(1|3|5)$/.test(s)) throw new Error(`invalid --runs "${value}" (use ${RUNS.join(', ')})`);
  return Number(s);
}

/** Max timer seconds that fit in Node's 32-bit signed ms timer (2^31 - 1 ms). */
const MAX_TIMEOUT_SEC = 2147483;

/** Seconds for a recording: `--timeout` (per timing run) × `runs`, defaulting to 300 s per run. */
export function recordTimeout(value, runs = 1) {
  const effectiveRuns = RUNS.includes(Number(runs)) ? Number(runs) : 1;
  if (value === undefined) return 300 * effectiveRuns;
  const s = String(value).trim();
  const sec = s === '' ? NaN : Number(s);
  if (!(sec > 0 && sec <= MAX_TIMEOUT_SEC)) {
    throw new Error(`--timeout must be a positive number of seconds, at most ${MAX_TIMEOUT_SEC}`);
  }
  return Math.min(sec * effectiveRuns, MAX_TIMEOUT_SEC);
}

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Recursively strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`) from plain objects/arrays. */
function sanitizeValue(v) {
  if (Array.isArray(v)) return v.map(sanitizeValue);
  if (!isObj(v)) return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = sanitizeValue(val);
  }
  return out;
}

/** Shallow-merges plain objects while skipping `__proto__`, `constructor`, and `prototype` keys at every level. */
function safeMerge(...objs) {
  const out = {};
  for (const obj of objs) {
    if (!isObj(obj)) continue;
    for (const [k, val] of Object.entries(obj)) {
      if (UNSAFE_KEYS.has(k)) continue;
      out[k] = sanitizeValue(val);
    }
  }
  return out;
}

const ENV_KEY_MAP = [
  ['pagespeed', 'PAGESPEED_API_KEY'],
  ['ipinfo', 'HARPLUS_IPINFO_TOKEN'],
  ['abuseipdb', 'ABUSEIPDB_KEY'],
  ['virustotal', 'VT_API_KEY'],
  ['greynoise', 'GREYNOISE_KEY'],
];

/**
 * Maps `hargus record` CLI flags + optional `--settings` JSON + env API keys into a `want` settings object
 * suitable for `openRecorder({ settings })` / `recorderSettings()`. Pure.
 */
export function recordOptionsToSettings(opts = {}, extra = {}, env = process.env) {
  const base = isObj(extra) ? extra : {};
  const out = safeMerge(base);

  if (opts.device !== undefined && !DEVICES.includes(opts.device)) {
    throw new Error(`unknown device "${opts.device}" (use ${DEVICES.join(', ')})`);
  }
  if (opts.throttle !== undefined && !THROTTLES.includes(opts.throttle)) {
    throw new Error(`unknown throttle "${opts.throttle}" (use ${THROTTLES.join(', ')})`);
  }
  const runs = opts.runs !== undefined ? parseRuns(opts.runs) : undefined;

  const baseCapture = isObj(base.capture) ? base.capture : {};
  const capture = safeMerge(baseCapture);
  if (opts.device !== undefined) capture.device = opts.device;
  if (opts.throttle !== undefined) capture.throttle = opts.throttle;
  if (runs !== undefined) capture.runs = runs;
  if (opts['no-views']) {
    const extraViews = isObj(baseCapture.views)
      ? Object.fromEntries(Object.keys(baseCapture.views).filter((k) => !UNSAFE_KEYS.has(k)).map((k) => [k, false]))
      : {};
    capture.views = safeMerge(extraViews, NO_VIEWS);
  }
  if (Object.keys(capture).length) out.capture = capture;

  if (opts['no-lookups']) {
    out.phases = safeMerge(base.phases, { enrich: false });
    const basePlugins = safeMerge(base.plugins);
    const baseTech = Object.hasOwn(basePlugins, 'tech') && isObj(basePlugins.tech) ? basePlugins.tech : {};
    out.plugins = {
      ...basePlugins,
      tech: { ...baseTech, options: safeMerge(baseTech.options, { fingerprintDb: false }) },
    };
  }

  if (opts.profile !== undefined) {
    out.scoring = safeMerge(base.scoring, { profile: opts.profile });
  }

  const keys = safeMerge(base.keys);
  for (const [k, envVar] of ENV_KEY_MAP) {
    if (!keys[k] && env?.[envVar]) keys[k] = env[envVar];
  }
  if (Object.keys(keys).length) out.keys = keys;

  return out;
}

/** Rejects with Error('timed out') (and .label) if the promise has not settled within ms. */
export function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { label })), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The extension settings a headless recording uses: `stored` with `want` written over it. `want.capture` is merged
 * into the stored capture (its `views` into the stored views); `want.plugins` per plugin (its `options` merged too);
 * `want.keys`, `want.lookups`, `want.phases` and `want.scoring` key by key; `want.remotes` replaces the list.
 * The reading page never opens and history is always off. Skips `__proto__`, `constructor`, and `prototype` keys. Pure.
 */
export function recorderSettings(stored = {}, want = {}) {
  const s = isObj(stored) ? stored : {};
  const w = isObj(want) ? want : {};
  const wc = isObj(w.capture) ? w.capture : {};
  const old = isObj(s.capture) ? s.capture : {};
  const capture = safeMerge(old, wc);
  if (isObj(wc.views)) capture.views = safeMerge(old.views, wc.views);
  const plugins = safeMerge(s.plugins);
  for (const [id, p] of Object.entries(isObj(w.plugins) ? w.plugins : {})) {
    if (UNSAFE_KEYS.has(id) || !isObj(p)) continue;
    const prev = Object.hasOwn(plugins, id) && isObj(plugins[id]) ? plugins[id] : {};
    const merged = safeMerge(prev, p);
    if (isObj(p.options)) merged.options = safeMerge(prev.options, p.options);
    plugins[id] = merged;
  }
  plugins.history = safeMerge(Object.hasOwn(plugins, 'history') ? plugins.history : {}, { enabled: false });
  const out = safeMerge(s);
  out.capture = capture;
  out.plugins = plugins;
  out.ui = safeMerge(s.ui, { openWhenDone: false });
  for (const k of ['keys', 'lookups', 'phases', 'scoring']) if (isObj(w[k])) out[k] = safeMerge(s[k], w[k]);
  if (Array.isArray(w.remotes)) out.remotes = sanitizeValue(w.remotes);
  return out;
}

const isExtensionUrl = (u) => typeof u === 'string' && u.startsWith('chrome-extension://');

function originPath(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

function pickByUrl(tabs, pageUrl) {
  if (!pageUrl) return null;
  const exact = tabs.find((t) => t.url === pageUrl || t.pendingUrl === pageUrl);
  if (exact) return exact.id;
  const want = originPath(pageUrl);
  if (want) {
    const samePath = tabs.find((t) => originPath(t.url) === want || originPath(t.pendingUrl) === want);
    if (samePath) return samePath.id;
  }
  return null;
}

/**
 * Matches the tab created by `context.newPage()` without relying on fragile exact `page.url()` equality:
 * prefers `initialTabId` (captured right after `newPage()` before navigation/redirects), then newly created
 * non-extension tabs absent from `beforeIds`, falling back to URL/path matching when multiple tabs appeared. Pure.
 */
export function matchRecordedTabId(tabs, beforeIds = [], { initialTabId = null, pageUrl = '' } = {}) {
  const valid = (Array.isArray(tabs) ? tabs : []).filter((t) => typeof t?.id === 'number' && t.id >= 0);
  if (initialTabId != null && valid.some((t) => t.id === initialTabId)) return initialTabId;
  const beforeSet = new Set(beforeIds);
  const created = valid.filter((t) => !beforeSet.has(t.id));
  const createdNonExt = created.filter((t) => !isExtensionUrl(t.url) && !isExtensionUrl(t.pendingUrl));
  if (createdNonExt.length === 1) return createdNonExt[0].id;
  if (createdNonExt.length > 1) {
    return pickByUrl(createdNonExt, pageUrl) ?? createdNonExt.find((t) => t.active)?.id ?? createdNonExt[0].id;
  }
  if (created.length === 1) return created[0].id;
  const allNonExt = valid.filter((t) => !isExtensionUrl(t.url) && !isExtensionUrl(t.pendingUrl));
  return pickByUrl(allNonExt, pageUrl);
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Polls `getReading(readingId)` until `analysis === 'done'`, while checking `getStatus(tabId)` so a reading-tab
 * failure (`stage === 'error'`) or premature close (`paused`) rejects promptly instead of waiting out the full timeout.
 */
export async function pollReading({ tabId, readingId, getReading, getStatus, signal, pollMs = 1000 }) {
  if (!readingId) {
    const st = await getStatus?.(tabId);
    throw new Error(st?.text || 'capture did not return a reading id');
  }
  while (!signal?.aborted) {
    const r = await getReading(readingId);
    if (r?.log?._harplus?.analysis === 'done') return r;
    const st = await getStatus?.(tabId);
    if (st?.stage === 'error' || st?.paused) {
      // Re-check once in case the final IndexedDB write landed right as status transitioned.
      const latest = await getReading(readingId);
      if (latest?.log?._harplus?.analysis === 'done') return latest;
      if (st.stage === 'error') throw new Error(st.text || 'capture analysis failed');
      throw new Error(st.text || 'reading tab closed before analysis finished');
    }
    await sleep(pollMs, signal);
  }
  return null;
}

/** Builds the `record(url, { timeoutSec })` function bound to a Playwright context, extension service worker, and reading reader. */
export function createPageRecorder({ context, sw, getReading, pollMs = 1000, settleMs = 2000 }) {
  const queryTabs = () => sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({
    id: t.id, url: t.url || '', pendingUrl: t.pendingUrl || '', active: !!t.active,
  })));
  const getStatus = (tabId) => sw.evaluate((id) => {
    const s = globalThis.harplus?.status?.get(id);
    return s ? { stage: s.stage, text: s.text, paused: !!s.paused, readingId: s.readingId } : null;
  }, tabId).catch(() => null);

  return async (url, { timeoutSec = 300 } = {}) => {
    const beforeIds = (await queryTabs()).map((t) => t.id);
    const page = await context.newPage();
    try {
      // Snapshot the newly created tab ID before navigation so client-side redirects or popups cannot break tab matching.
      let initialTabId = null;
      for (let i = 0; i < 10 && initialTabId == null; i++) {
        initialTabId = matchRecordedTabId(await queryTabs(), beforeIds);
        if (initialTabId == null) await new Promise((r) => setTimeout(r, 50));
      }
      // The reading reloads the page itself; ad-heavy sites may never fire `load` within the timeout.
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      if (settleMs > 0) await page.waitForTimeout(settleMs);
      const tabId = matchRecordedTabId(await queryTabs(), beforeIds, { initialTabId, pageUrl: page.url() });
      if (tabId == null) throw new Error(`no tab for ${page.url()}`);
      // One deadline covers the capture call and the wait for analysis; aborting stops the poll once it passes.
      const ctrl = new AbortController();
      return await withDeadline((async () => {
        const id = await sw.evaluate((t) => globalThis.harplus.capture(t, { mode: 'reload' }), tabId);
        return await pollReading({ tabId, readingId: id, getReading, getStatus, signal: ctrl.signal, pollMs });
      })(), timeoutSec * 1000, url).finally(() => ctrl.abort());
    } finally {
      await page.close().catch(() => {});
    }
  };
}

/**
 * Launches Chromium with the extension and writes `settings` over its stored settings (see recorderSettings: capture,
 * plugins, keys, lookups, phases, scoring, remotes), with the reading page not opening and history off.
 * `record(url, { timeoutSec })` resolves with the finished reading (analysis done); a timeout rejects with
 * Error('timed out') labelled with the URL. `close()` ends the browser and removes its profile.
 */
export async function openRecorder({ settings = {}, headless = true } = {}) {
  const { chromium } = await loadPlaywright();
  const profile = await mkdtemp(join(tmpdir(), 'hargus-rec-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless,
    viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const close = async () => {
    await context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  };
  try {
    const ours = (w) => w.url().endsWith('/background.js');
    let sw = context.serviceWorkers().find(ours);
    sw ||= await context.waitForEvent('serviceworker', { predicate: ours });
    for (let i = 0; i < 50 && !(await sw.evaluate(() => !!(globalThis.harplus && chrome.tabs)).catch(() => false)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const extId = new URL(sw.url()).host;
    const { settings: stored = {} } = await sw.evaluate(() => chrome.storage.local.get('settings'));
    await sw.evaluate((next) => chrome.storage.local.set({ settings: next }), recorderSettings(stored, settings));
    const viewer = await context.newPage();
    await viewer.goto(`chrome-extension://${extId}/ui/library.html`);
    const getReading = (id) => viewer.evaluate(async (rid) => (await import('/browser/store.js')).getReading(rid), id);
    const record = createPageRecorder({ context, sw, getReading });
    return { record, close };
  } catch (e) {
    await close();
    throw e;
  }
}
