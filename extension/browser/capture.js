// Capture layer: drives a tab through chrome.debugger (Chrome DevTools Protocol).
// Records the network conversation, captures screenshots, and runs page-phase plugins.
// Everything that needs the live page happens here; analysis happens after detaching.

import { HarRecorder } from '../core/recorder.js';
import { createReading, makeTarget, entriesFromResourceTiming, mergeViewsPatch } from '../core/harplus.js';
import { runPlugins } from '../core/plugin-host.js';
import { chromeDetector } from '../core/language.js';
import { KB_LIMITS } from '../core/keyboard.js';
import { consoleEntryFrom, addConsoleEntry } from '../core/console.js';
import {
  NET_ENABLE, DEVICES, THROTTLE, sleep, withTimeout, blockedByImagesOff, fnSource,
  pageInfo, resourceTiming, scrollPage,
  emulateSession, applyNetworkOverrides, applyDeviceView, handleChildTarget,
  emulateAllFrames, setBlockImages, fetchResponseBody, getIsolatedContext,
  evaluateInPage, evaluateInFrames, injectScripts,
} from './capture-cdp.js';
import { decodeStats, shootView } from './capture-screenshots.js';
import { settleRender, measureView, viewProbe } from './capture-view-probes.js';
import { freezeMedia, stripStyles, hideInlineImages } from './capture-view-mutators.js';
import { captureViews, translatedViews, resetA11y } from './capture-views.js';
import { settleActive, runFocusProbe, cleanupFocusProbe, runKeyboardWalk } from './capture-focus.js';
import { coverageRan, coverageSkip, startLoadCoverage, takeLoadCoverage, stopLoadCoverage } from './capture-coverage.js';
import { runsWanted, runTimingRuns } from './capture-runs.js';

// Re-export helpers so existing consumers and tests keep a single import surface.
export {
  blockedByImagesOff,
  fnSource,
  settleRender,
  measureView,
  viewProbe,
  freezeMedia,
  stripStyles,
  hideInlineImages,
  settleActive,
  coverageRan,
  coverageSkip,
  runsWanted,
};

const sessions = new Map();

export class CaptureSession {
  constructor(tabId, opts, report = () => {}) {
    this.tabId = tabId;
    this.opts = opts;
    this.timeline = [];
    this.setReporter(report);
    this.recorder = new HarRecorder({ bodies: opts.bodies, maxBodyBytes: (opts.maxBodyKB ?? 1024) * 1024 });
    // Throttled, ordinary resources after load can take well over 5 s: don't mistake them for long-polls.
    if (THROTTLE[opts.throttle]) this.recorder.longMs = 30_000;
    this.bodyJobs = [];
    this.warnings = [];
    this.console = { entries: [], dropped: 0 };
    this.mainContexts = new Set();
    this.loaded = false;
    this.loadedAt = null;
    this.blockingImages = false;
    this.fetchSessions = new Set();
    this.frameEmulations = new Map(); // method → params, active on the page and every frame
    this.detached = null;
    this.isolated = null;
    this.frameIsolated = new Map();
    this.coverage = null;       // log._harplus.coverage: the load summary, or { skipped }
    this.coverageSheets = null; // styleSheetId → CSS.styleSheetAdded header, only while coverage is collected
    this.started = Date.now();
    this.onEvent = this.onEvent.bind(this);
    this.onDetach = this.onDetach.bind(this);
  }

  setReporter(report) {
    this.report = (stage, detail) => {
      if (stage !== 'plugin') this.timeline.push({ stage, ms: Date.now() - this.started });
      report(stage, detail);
    };
  }

  send(method, params = {}, sessionId) {
    const target = sessionId ? { tabId: this.tabId, sessionId } : { tabId: this.tabId };
    return chrome.debugger.sendCommand(target, method, params);
  }

  async attach() {
    try {
      await chrome.debugger.attach({ tabId: this.tabId }, '1.3');
    } catch (e) {
      throw new Error(`Cannot inspect this tab (${e.message}). Browser pages, the Web Store and other extensions are off limits.`);
    }
    this.attached = true;
    chrome.debugger.onEvent.addListener(this.onEvent);
    chrome.debugger.onDetach.addListener(this.onDetach);
    await this.send('Page.enable');
    await this.send('Network.enable', NET_ENABLE);
    await this.send('Runtime.enable').catch(() => {});
    await this.send('Log.enable').catch(() => {});
    await this.send('Audits.enable').catch(() => {});
    const { frameTree } = await this.send('Page.getFrameTree');
    this.mainFrameId = frameTree.frame.id;
    this.recorder.mainFrameId = this.mainFrameId;
    this.initialUrl = frameTree.frame.url;
    try {
      // Cross-site iframes and workers run in their own targets; attach so their traffic is recorded too.
      await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      this.childTargets = true;
    } catch (e) {
      this.childTargets = false;
      this.warnings.push(`child targets not recorded: ${e.message}`);
    }
    await this.emulate();
  }

  emulate() { return emulateSession(this); }
  networkOverrides(sessionId) { return applyNetworkOverrides(this, sessionId); }

  onEvent(source, method, params) {
    if (source.tabId !== this.tabId) return;
    const sid = source.sessionId;
    if (method === 'Fetch.requestPaused') {
      // The no-images view: fail image and media requests (and pictures or streams fetched by script) so the page loads as with images off.
      // A script fetch pauses at its response (responseStatusCode set): its Content-Type decides. Redirects carry no content type and continue.
      const atResponse = params.responseStatusCode != null || params.responseErrorReason != null;
      const contentType = atResponse ? (params.responseHeaders || []).find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '' : undefined;
      const fail = this.blockingImages && blockedByImagesOff(params.request?.url, params.resourceType, contentType);
      this.send(fail ? 'Fetch.failRequest' : 'Fetch.continueRequest', fail ? { requestId: params.requestId, errorReason: 'BlockedByClient' } : { requestId: params.requestId }, sid).catch(() => {});
      return;
    }
    if (method === 'CSS.styleSheetAdded') {
      if (!sid && this.coverageSheets && params?.header?.styleSheetId) this.coverageSheets.set(params.header.styleSheetId, params.header);
      return;
    }
    if (method === 'Target.attachedToTarget') { this.onChild(params, sid); return; }
    if (method === 'Target.detachedFromTarget') { this.recorder.dropSession(params.sessionId); this.recorder.targets.delete(params.sessionId); this.fetchSessions.delete(params.sessionId); this.frameIsolated.delete(params.sessionId); return; }
    if (method === 'Page.javascriptDialogOpening') {
      // alert()/confirm()/prompt()/beforeunload block the page (and our evaluate calls) — cancel them, except beforeunload so reloads proceed.
      this.warnings.push(`dismissed a ${params.type} dialog: ${String(params.message || '').slice(0, 80)}`);
      this.send('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' }, sid).catch(() => {});
      return;
    }
    if (!sid && method === 'Runtime.executionContextCreated') {
      // Default contexts are the page's main worlds; other extensions' content scripts run in isolated ones.
      if (params.context?.auxData?.isDefault === true) this.mainContexts.add(params.context.id);
    }
    if (!sid && method === 'Runtime.executionContextsCleared') { this.mainContexts.clear(); this.isolated = null; }
    if (!sid && !this.viewsRunning && !this.timingRunning && this.fromMainWorld(method, params)) {
      const entry = consoleEntryFrom(method, params);
      if (entry) addConsoleEntry(this.console, entry);
    }
    const rec = this.recorder.handle(method, params, sid);
    if (method === 'Network.loadingFinished' && rec && !this.viewsRunning && !this.timingRunning && this.recorder.wantsBody(rec)) this.bodyJobs.push(this.fetchBody(rec, sid));
    // The keyboard walk aborts when the page navigates under it (a focus handler that loads another page).
    if (!sid && this.kbWatch && ((method === 'Page.frameNavigated' && !params.frame?.parentId) || (method === 'Page.frameStartedLoading' && params.frameId === this.mainFrameId))) {
      this.kbWatch.navigated = true;
    }
    if (!sid && method === 'Page.frameStartedLoading' && params.frameId === this.mainFrameId) {
      this.loaded = false;
      this.isolated = null;
      // Enabling Runtime/Log/Audits replays the old document's messages; in reload mode only the new load counts.
      if (this.opts.mode === 'reload' && !this.viewsRunning && !this.timingRunning) this.console = { entries: [], dropped: 0 };
    }
    if (!sid && method === 'Page.loadEventFired') {
      this.loaded = true;
      this.loadedAt = Date.now();
      this.recorder.loadedAt = this.loadedAt;
      const page = this.recorder.currentPage();
      // Only keep the title if the page hasn't navigated on before the evaluate ran.
      this.titleJob = withTimeout(this.evaluate(() => ({ t: document.title, u: location.href }), null, 'isolated'), 3000, 'title')
        .then(({ t, u }) => { if (page && u === page.url) this.recorder.setPageTitle(t, page.id); }).catch(() => {});
    }
  }

  /** Runtime messages count only from a default (main-world) context; before any context is seen, record everything. */
  fromMainWorld(method, params) {
    if (!this.mainContexts.size) return true;
    if (method === 'Runtime.exceptionThrown') return this.mainContexts.has(params.exceptionDetails?.executionContextId);
    if (method === 'Runtime.consoleAPICalled') return this.mainContexts.has(params.executionContextId);
    return true;
  }

  onChild(child, parentSid) { return handleChildTarget(this, child, parentSid); }

  childSessionIds() {
    return [...this.recorder.targets.keys()];
  }

  /** Child sessions that render a frame (cross-origin iframes, nested ones included). */
  frameSessionIds() {
    return [...this.recorder.targets].filter(([, type]) => type === 'iframe').map(([sid]) => sid);
  }

  emulateFrames(method, params) { return emulateAllFrames(this, method, params); }
  blockImages(on) { return setBlockImages(this, on); }

  onDetach(source, reason) {
    if (source.tabId === this.tabId) this.detached = reason || 'detached';
  }

  fetchBody(rec, sessionId) { return fetchResponseBody(this, rec, sessionId); }
  isolatedContext() { return getIsolatedContext(this); }
  evaluate(fn, args, world = 'isolated', opts = {}) { return evaluateInPage(this, fn, args, world, opts); }
  evaluateFrames(fn, args, ms = 5000) { return evaluateInFrames(this, fn, args, ms); }
  inject(urls, world = 'isolated') { return injectScripts(this, urls, world); }

  async reload() {
    this.loaded = false; this.loadedAt = null; this.recorder.loadedAt = null;
    this.report('loading', 'Reloading the page');
    await this.send('Page.reload', { ignoreCache: !!this.opts.bypassCache });
  }

  startCoverage() { return startLoadCoverage(this); }
  takeCoverage(idle) { return takeLoadCoverage(this, idle); }
  stopCoverage() { return stopLoadCoverage(this); }

  async waitForIdle({ idleMs = 1500, maxMs = 30_000, quiet: silent = false } = {}) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      await sleep(250);
      if (this.detached) throw new Error(`Debugger detached (${this.detached})`);
      if (!this.loaded) continue;
      // Sockets, streams, media and requests open > 5 s after load don't keep the page "busy".
      const quiet = Date.now() - this.recorder.lastBusyActivity;
      const inflight = this.recorder.busy(Date.now(), this.loadedAt);
      if (quiet >= idleMs && (inflight === 0 || (inflight <= 2 && Date.now() - start > maxMs / 2))) return true;
    }
    if (silent) return false;
    const open = [...this.recorder.inflight].map((k) => this.recorder.live.get(k)?.request.url).filter(Boolean);
    this.warnings.push(`network did not settle within ${Math.round(maxMs / 1000)}s${open.length ? ` (${open.length} open: ${open.slice(0, 3).join(', ')})` : ''}`);
    return false;
  }

  async scrollThrough() {
    this.report('scrolling', 'Scrolling to load lazy content');
    await withTimeout(this.evaluate(scrollPage, 6000, 'main'), 10_000, 'scroll').catch((e) => this.warnings.push(`scroll failed: ${e.message}`));
  }

  get baseView() {
    return DEVICES[this.opts.device] ? this.opts.device : 'desktop';
  }

  applyDevice(id) { return applyDeviceView(this, id); }

  /** Wait for a short network lull without adding "did not settle" warnings to the reading. */
  async settle(maxMs) {
    await this.waitForIdle({ idleMs: 500, maxMs, quiet: true }).catch(() => false);
  }

  async reloadQuiet({ ignoreCache = false } = {}) {
    this.loaded = false; this.loadedAt = null; this.recorder.loadedAt = null;
    this.isolated = null;
    this.frameIsolated?.clear();
    await this.send('Page.reload', { ignoreCache });
  }

  timingRuns(n) { return runTimingRuns(this, n); }
  decodeStats(data, mimeType) { return decodeStats(data, mimeType); }
  captureViews(reading) { return captureViews(this, reading); }
  translatedViews(view, ctx) { return translatedViews(this, view, ctx); }
  focusProbe(hp, state = {}) { return runFocusProbe(this, hp, state); }
  focusCleanup(nodes = []) { return cleanupFocusProbe(this, nodes); }
  keyboardWalk(hp, state = {}) { return runKeyboardWalk(this, hp, state); }
  resetA11y(base) { return resetA11y(this, base); }

  /** The base view as captured: viewport + thumbnail (+ full page). */
  screenshots() {
    return this.shoot(this.baseView, { thumb: true });
  }

  shoot(view, opts = {}) { return shootView(this, view, opts); }

  /** Collect everything that needs the live page, then build the reading. */
  async finish(ctx) {
    const { plugins, settings } = ctx;
    const live = !this.detached;
    let info = {};
    let shots = [];
    let rt = null;
    if (live) {
      this.report('collecting', 'Reading the page');
      const tree = await this.send('Page.getFrameTree').catch(() => null);
      if (tree) this.mainFrameId = tree.frameTree.frame.id;
      this.isolated = null;
      info = await withTimeout(this.evaluate(pageInfo, null, 'isolated'), 5000, 'page info').catch(() => ({}));
      await this.titleJob;
      this.recorder.setPageTitle(info.title);
      shots = await this.screenshots().catch((e) => { this.warnings.push(`screenshots failed: ${e.message}`); return []; });
      if (this.opts.mode === 'snapshot') rt = await withTimeout(this.evaluate(resourceTiming, null, 'isolated'), 5000, 'resource timing').catch(() => null);
    } else {
      this.warnings.push(`debugger detached early (${this.detached}); no screenshots or in-page plugins`);
    }
    this.report('bodies', 'Collecting response bodies');
    await withTimeout(Promise.allSettled(this.bodyJobs), 5000, 'bodies').catch(() => {});

    const built = this.recorder.build({ dropImplicit: this.opts.mode === 'reload' });
    if (rt) {
      built.pages = [{ startedDateTime: new Date(rt.timeOrigin).toISOString(), id: 'page_1', title: info.title || info.url, pageTimings: { onContentLoad: rt.dcl, onLoad: rt.load } }];
      built.entries = entriesFromResourceTiming(rt.entries, { pageref: 'page_1', timeOrigin: rt.timeOrigin });
    }
    const { mode, device, throttle, bypassCache, bodies, maxBodyKB, scroll, fullPage } = this.opts;
    const finalUrl = info.url || this.recorder.currentPage()?.url || this.initialUrl;
    const reading = createReading({
      pages: built.pages,
      entries: built.entries,
      tls: { ...built.tls },
      target: makeTarget(this.initialUrl, info.title || '', finalUrl),
      capture: {
        mode, device, throttle, bypassCache, bodies, maxBodyKB, scroll, fullPage,
        userAgent: info.ua,
        viewport: info.vw ? { width: info.vw, height: info.vh, dpr: info.dpr } : undefined,
        startedAt: new Date(this.started).toISOString(),
        durationMs: Date.now() - this.started,
        reachedIdle: this.reachedIdle,
        coverage: coverageRan(this.coverage),
        timeline: this.timeline,
        childTargets: this.childTargets,
        warnings: this.warnings,
        console: this.console,
      },
      screenshots: shots,
      browser: { name: 'Chrome', version: (info.ua?.match(/Chrome\/([\d.]+)/) || [])[1] || '' },
    });
    const hpRuns = reading.log._harplus;
    if (this.runs && runsWanted(this.opts) > 1) hpRuns.runs = this.runs;
    hpRuns.capture.runs = 1 + (this.runs?.samples.length ?? 0);
    if (this.fullRunAt) hpRuns.capture.fullRunAt = this.fullRunAt;
    reading.log._harplus.coverage = this.coverage ?? { skipped: coverageSkip(this.opts, settings) ?? 'coverage was not taken' };
    if (live) {
      if (settings?.capture?.focusCheck !== false && !this.detached) {
        const state = { aborted: false };
        const probe = this.focusProbe(reading.log._harplus, state);
        await withTimeout(probe, 10_000, 'focus probe')
          .catch(async (e) => {
            state.aborted = true;
            this.warnings.push(`focus probe failed: ${e.message}`);
            // Let the probe stop and run its own cleanup (within one 3 s step) before anything else touches the page.
            await withTimeout(probe.catch(() => {}), 5000, 'focus probe stop').catch(() => {});
            await this.focusCleanup();
          });
      }
      const hpLive = reading.log._harplus;
      if (settings?.capture?.keyboardWalk === false) hpLive.capture.keyboard = { skipped: 'turned off' };
      else if (!this.detached) {
        this.report('sensing', 'Walking the page with the keyboard');
        const state = { aborted: false };
        const walk = this.keyboardWalk(hpLive, state);
        await withTimeout(walk, KB_LIMITS.ms + 20_000, 'keyboard walk')
          .catch(async (e) => {
            state.aborted = true;
            this.warnings.push(`keyboard walk failed: ${e.message}`);
            hpLive.capture.keyboard = { error: e.message };
            await withTimeout(walk.catch(() => {}), 10_000, 'keyboard walk stop').catch(() => {});
          });
      }
      this.report('sensing', 'Running in-page plugins');
      await runPlugins(reading, plugins, {
        phases: ['page'],
        settings,
        detectLanguage: chromeDetector(),
        evaluate: (fn, args, world) => this.evaluate(fn, args, world),
        inject: (urls, world) => this.inject(urls, world),
        onProgress: (p) => this.report('plugin', p),
      });
    }
    const willView = live && !this.detached;
    const hp = reading.log._harplus;
    if (willView) hp.capture.viewsPending = true;
    const id = ctx.onCore ? await ctx.onCore(reading) : null;
    if (willView) {
      const w0 = this.warnings.length;
      let patch;
      try {
        patch = await this.captureViews(reading);
      } catch (e) {
        this.warnings.push(`views failed: ${e.message}`);
        await this.resetA11y().catch(() => {});
        await withTimeout(this.evaluate(freezeMedia, false, 'isolated'), 3000, 'unfreeze media').catch(() => {});
        patch = { screenshots: [], capture: { viewsSkipped: [{ view: 'all', reason: e.message }] }, warnings: this.warnings.slice(w0) };
      } finally {
        patch ??= { screenshots: [], capture: { viewsSkipped: [{ view: 'all', reason: 'views did not finish' }] }, warnings: [] };
        patch.id = id ?? hp.id;
        patch.readingId = patch.id;
        if (ctx.onViews) await ctx.onViews(patch).catch(() => {});
        else mergeViewsPatch(reading, patch); // callers without the hand-off get the old, merged reading
      }
    }
    return reading;
  }

  async detach() {
    chrome.debugger.onEvent.removeListener(this.onEvent);
    chrome.debugger.onDetach.removeListener(this.onDetach);
    if (this.attached && !this.detached) await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
  }
}

/* ------------------------------------------------------------- public API */

export const isBusy = (tabId) => sessions.has(tabId);

/** Forget a session whose tab went away (the debugger detaches on its own). */
export async function discard(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  s.detached ||= 'tab_closed';
  await s.detach();
}
export const isRecording = (tabId) => sessions.get(tabId)?.recording === true;

/** One-shot reading: reload (or snapshot) → idle → scroll → screenshots → page plugins. */
export async function takeReading(tabId, opts, ctx) {
  if (sessions.has(tabId)) throw new Error('This tab is already being captured');
  const s = new CaptureSession(tabId, opts, ctx.report);
  sessions.set(tabId, s);
  try {
    await s.attach();
    if (opts.mode === 'snapshot') s.loaded = true;
    else {
      const measure = coverageSkip(opts, ctx.settings) === null;
      const n = runsWanted(opts);
      if (n > 1) await s.timingRuns(n);
      if (measure) await s.startCoverage();
      s.fullRunAt = new Date().toISOString();
      await s.reload();
      s.reachedIdle = await s.waitForIdle({ idleMs: opts.idleMs, maxMs: opts.maxWaitSec * 1000 });
      if (measure) await s.takeCoverage(s.reachedIdle);
      s.report('plugin', s.reachedIdle ? 'Network idle' : 'Network still busy — continuing');
      if (opts.scroll) {
        await s.scrollThrough();
        await s.waitForIdle({ idleMs: 800, maxMs: 8000 });
      }
    }
    return await s.finish(ctx);
  } finally {
    sessions.delete(tabId);
    await s.detach();
  }
}

/** Start recording: everything the tab does until stopRecording (multi-page flows, SPAs). */
export async function startRecording(tabId, opts, ctx) {
  if (sessions.has(tabId)) throw new Error('This tab is already being captured');
  const s = new CaptureSession(tabId, { ...opts, mode: 'record' }, ctx.report);
  s.recording = true;
  sessions.set(tabId, s);
  try {
    await s.attach();
    s.loaded = true;
    if (opts.reloadFirst) await s.reload();
  } catch (e) {
    sessions.delete(tabId);
    await s.detach();
    throw e;
  }
}

export async function stopRecording(tabId, ctx) {
  const s = sessions.get(tabId);
  if (!s?.recording) throw new Error('This tab is not being recorded');
  s.recording = false;
  s.setReporter(ctx.report);
  try {
    return await s.finish(ctx);
  } finally {
    sessions.delete(tabId);
    await s.detach();
  }
}
