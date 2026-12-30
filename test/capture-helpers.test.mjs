import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freezeMedia, viewProbe, blockedByImagesOff, settleActive, measureView, CaptureSession, discard, takeReading } from '../extension/browser/capture.js';
import { CHILD_NET_ENABLE, withTimeout, handleChildTarget, evaluateInPage } from '../extension/browser/capture-cdp.js';
import { shootView, decodeStats } from '../extension/browser/capture-screenshots.js';
import { runFocusProbe } from '../extension/browser/capture-focus.js';

test('freezeMedia pauses what plays and resumes exactly that', () => {
  const mk = (paused) => ({ paused, isConnected: true, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } });
  const a = mk(false), b = mk(true);
  const anim = { playState: 'running', pause() { this.playState = 'paused'; }, play() { this.playState = 'running'; } };
  globalThis.window = globalThis;
  globalThis.document = { querySelectorAll: (s) => (s === 'video, audio' ? [a, b] : []), getAnimations: () => [anim] };
  freezeMedia(true);
  assert.equal(a.paused, true); assert.equal(b.paused, true); assert.equal(anim.playState, 'paused');
  freezeMedia(false);
  assert.equal(a.paused, false, 'was playing → resumed');
  assert.equal(b.paused, true, 'was paused → stays paused');
  assert.equal(anim.playState, 'running');
  delete globalThis.document;
  delete globalThis.window;
});

// Page stubs for freezeMedia: media elements and the document's animations, both replaceable between calls.
const freezePage = (state) => {
  globalThis.window = globalThis;
  globalThis.document = { querySelectorAll: (s) => (s === 'video, audio' ? state.media : []), getAnimations: () => state.anims };
  return () => { delete globalThis.document; delete globalThis.__harplusFrozen; delete globalThis.window; };
};
const mkMedia = (paused) => ({ paused, isConnected: true, plays: 0, pause() { this.paused = true; }, play() { this.plays++; this.paused = false; return Promise.resolve(); } });
const mkAnim = () => ({ playState: 'running', plays: 0, pause() { this.playState = 'paused'; }, play() { this.plays++; this.playState = 'running'; } });

test('freezeMedia(false) does not replay an animation a view cancelled', () => {
  const anim = mkAnim();
  const done = freezePage({ media: [], anims: [anim] });
  try {
    freezeMedia(true);
    anim.playState = 'idle'; // the no-CSS view disabled its stylesheet
    freezeMedia(false);
    assert.equal(anim.plays, 0, 'a cancelled animation is not played');
    assert.equal(anim.playState, 'idle');
  } finally { done(); }
});

test('freezeMedia(false) does not restart a media element the page removed', () => {
  const m = mkMedia(false);
  const done = freezePage({ media: [m], anims: [] });
  try {
    freezeMedia(true);
    m.isConnected = false;
    freezeMedia(false);
    assert.equal(m.plays, 0, 'a detached element stays paused');
    assert.equal(m.paused, true);
  } finally { done(); }
});

test('a second freezeMedia(true) keeps the first call\'s entries and records each object once', () => {
  const m1 = mkMedia(false), a1 = mkAnim(), a2 = mkAnim();
  const state = { media: [m1], anims: [a1] };
  const done = freezePage(state);
  try {
    freezeMedia(true);
    state.anims = [a1, a2]; // a1 is still listed (paused); a2 is new
    m1.paused = false; // the page played it again: paused anew, recorded once
    freezeMedia(true);
    assert.equal(globalThis.__harplusFrozen.anims.length, 2, 'no double entry');
    assert.equal(globalThis.__harplusFrozen.media.length, 1);
    freezeMedia(false);
    assert.equal(a1.plays, 1, 'the first call\'s animation resumed once');
    assert.equal(a2.plays, 1, 'the second call\'s animation resumed');
    assert.equal(m1.plays, 1, 'the first call\'s media resumed once');
  } finally { done(); }
});

test('freezeMedia(true) finishes running CSS transitions instead of holding them at their start', () => {
  // Restoring styles starts transitions from the unstyled values (a closed modal's backdrop fading out):
  // paused at their start they would show in every later view. Finished, the page shows its settled state.
  const tr = { ...mkAnim(), transitionProperty: 'opacity', finishes: 0, finish() { this.finishes++; this.playState = 'finished'; } };
  const anim = mkAnim();
  const done = freezePage({ media: [], anims: [tr, anim] });
  try {
    freezeMedia(true);
    assert.equal(tr.finishes, 1, 'the transition jumped to its end');
    assert.equal(tr.playState, 'finished');
    assert.equal(anim.playState, 'paused', 'animations are still paused');
    freezeMedia(false);
    assert.equal(tr.plays, 0, 'a finished transition is not replayed');
    assert.equal(anim.plays, 1);
  } finally { done(); }
});

test('freezeMedia(false) with no prior freeze does nothing and returns true', () => {
  globalThis.window = globalThis;
  assert.equal(freezeMedia(false), true);
  delete globalThis.window;
});

// viewProbe reads page globals: stub them per case, then remove every one.
const withPage = ({ sheets = [], adopted = [], styled = 0, dir = 'rtl', direction = 'rtl', pseudo, media = {}, width = 1280, rootFont = '16px', spacingSheet = false, letterSpacing = 'normal', screenWidth = width, defaultFont = 16 }, fn) => {
  globalThis.window = globalThis;
  const root = { getAttribute: (a) => (a === 'dir' ? dir : null) };
  globalThis.document = {
    styleSheets: sheets, adoptedStyleSheets: adopted, documentElement: root, body: {},
    querySelectorAll: (s) => (s === '[style]' ? Array.from({ length: styled }) : []),
    getElementById: () => null,
  };
  globalThis.getComputedStyle = (n) => (n === root ? { fontSize: rootFont, direction } : { direction, letterSpacing });
  // An em media query measures against the browser's default font size, as in Chrome.
  globalThis.matchMedia = (q) => {
    const em = /^\(max-width: ([\d.]+)em\)$/.exec(q);
    return { matches: em ? width <= Number(em[1]) * defaultFont : !!media[q] };
  };
  globalThis.innerWidth = width;
  globalThis.screen = { width: screenWidth };
  if (pseudo) globalThis.__harplusPseudo = pseudo;
  if (spacingSheet) globalThis.__harplusSpacing = {};
  try { return fn(); } finally {
    for (const k of ['document', 'getComputedStyle', 'matchMedia', 'innerWidth', 'screen', '__harplusPseudo', '__harplusKeep', '__harplusSpacing', 'window']) delete globalThis[k];
  }
};

test('viewProbe nocss: fails while a sheet or style attribute is live, passes when all are off', () => {
  const bad = withPage({ sheets: [{ disabled: false }] }, () => viewProbe('nocss'));
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /1 style sheets and 0 style attributes/);
  assert.equal(withPage({ styled: 2 }, () => viewProbe('nocss')).ok, false);
  assert.equal(withPage({ adopted: [{}] }, () => viewProbe('nocss')).ok, false);
  assert.deepEqual(withPage({ sheets: [{ disabled: true }] }, () => viewProbe('nocss')), { ok: true, detail: 'all styles off' });
});

test('viewProbe rtl: passes on rtl, reports when the page removed it', () => {
  assert.equal(withPage({}, () => viewProbe('rtl')).ok, true);
  assert.deepEqual(withPage({ dir: 'ltr', direction: 'ltr' }, () => viewProbe('rtl')), { ok: false, detail: 'the page removed the RTL direction' });
});

test('viewProbe reports how often a keeper re-applied the change', () => {
  const r = withPage({}, () => { globalThis.__harplusKeep = { count: 3 }; return viewProbe('rtl'); });
  assert.equal(r.detail, 'right-to-left (re-applied 3 times)');
});

test('viewProbe pseudo: fails when half the text was restored', () => {
  const pairs = (changed) => Array.from({ length: 10 }, (_, i) => [{ isConnected: true, textContent: i < changed ? 'ṕśéúđó' : 'pseudo' }, 'pseudo']);
  const bad = withPage({ pseudo: pairs(5) }, () => viewProbe('pseudo'));
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /restored 50% of the text/);
  assert.equal(withPage({ pseudo: pairs(10) }, () => viewProbe('pseudo')).ok, true);
});

test('viewProbe media: follows matchMedia', () => {
  const q = '(prefers-color-scheme: dark)';
  assert.deepEqual(withPage({ media: { [q]: true } }, () => viewProbe('media', q)), { ok: true, detail: `${q} active` });
  assert.equal(withPage({}, () => viewProbe('media', q)).ok, false);
});

test('viewProbe spacing: needs the adopted spacing sheet (window.__harplusSpacing) and a non-normal letter-spacing', () => {
  assert.equal(withPage({ spacingSheet: true, letterSpacing: '1.6px' }, () => viewProbe('spacing')).ok, true);
  assert.equal(withPage({ spacingSheet: false, letterSpacing: '1.6px' }, () => viewProbe('spacing')).ok, false);
  assert.equal(withPage({ spacingSheet: true }, () => viewProbe('spacing')).ok, false);
});

test('viewProbe width: within 1 px of the expected viewport', () => {
  assert.equal(withPage({ width: 320 }, () => viewProbe('width', 320)).ok, true);
  assert.deepEqual(withPage({ width: 1280 }, () => viewProbe('width', 320)), { ok: false, detail: 'viewport is 1280 px, expected 320' });
});

test('viewProbe device: checks the emulated screen, not the layout width', () => {
  assert.deepEqual(withPage({ width: 980, screenWidth: 390 }, () => viewProbe('device', 390)), { ok: true, detail: '390 px screen (page lays out at 980 px)' });
  assert.deepEqual(withPage({ width: 390, screenWidth: 390 }, () => viewProbe('device', 390)), { ok: true, detail: '390 px screen' });
  assert.deepEqual(withPage({ width: 1280, screenWidth: 1280 }, () => viewProbe('device', 390)), { ok: false, detail: 'screen is 1280 px, expected 390' });
});

test('viewProbe fontSetting: probes the browser default font, whatever the page sets on its root', () => {
  // A page pinning html { font-size: 16px } still passes when the browser default is doubled.
  assert.deepEqual(withPage({ rootFont: '16px', defaultFont: 32 }, () => viewProbe('fontSetting', 16 * 1.8)),
    { ok: true, detail: 'browser text size at least 28.8 px (page root font 16 px)' });
  assert.deepEqual(withPage({ rootFont: '16px', defaultFont: 16 }, () => viewProbe('fontSetting', 16 * 1.8)),
    { ok: false, detail: 'browser text size below 28.8 px (page root font 16 px)' });
});

test('viewProbe: a keeper that gave up says so in the failure', () => {
  const r = withPage({ dir: 'ltr', direction: 'ltr' }, () => { globalThis.__harplusKeep = { count: 200, gaveUp: true }; return viewProbe('rtl'); });
  assert.equal(r.detail, 'the page removed the RTL direction (the page fought back; stopped after 200 re-applications)');
});

test('viewProbe: an unknown kind is not measured', () => {
  assert.deepEqual(withPage({}, () => viewProbe('other')), { ok: true, detail: 'not measured' });
});

test('blockedByImagesOff: Image and Media requests are blocked at the request stage, whatever their URL', () => {
  assert.equal(blockedByImagesOff('https://x.test/a', 'Image'), true);
  assert.equal(blockedByImagesOff('https://x.test/a', 'Media'), true);
});

test('blockedByImagesOff: a script-fetched request waits for its response (no content type yet → continue)', () => {
  assert.equal(blockedByImagesOff('https://cdn.test/v.mp4', 'XHR'), false);
  assert.equal(blockedByImagesOff('https://rr1.googlevideo.com/videoplayback?itag=22', 'Fetch'), false);
});

test('blockedByImagesOff: video, audio, stream manifests and raster images fetched by script are blocked by content type', () => {
  for (const [url, ct] of [
    ['https://cdn.test/v.mp4', 'video/mp4'], ['https://cdn.test/seg', 'video/mp4; codecs="avc1"'], ['https://cdn.test/a', 'audio/mpeg'],
    ['https://cdn.test/live.m3u8', 'application/vnd.apple.mpegurl'], ['https://cdn.test/live', 'application/x-mpegURL'],
    ['https://cdn.test/m.mpd', 'application/dash+xml'], ['https://cdn.test/a.ts?x=1', 'video/mp2t'],
    ['https://s.pstatic.net/logo.png', 'image/png'], ['https://x.test/p', 'image/webp'], ['https://x.test/i.avif', 'IMAGE/AVIF'],
  ]) for (const type of ['XHR', 'Fetch', 'Other']) assert.equal(blockedByImagesOff(url, type, ct), true, `${type} ${url} ${ct}`);
});

test('blockedByImagesOff: stream segments served with a generic type are blocked by their path', () => {
  assert.equal(blockedByImagesOff('https://rr1.googlevideo.com/videoplayback?expire=1', 'XHR', 'application/vnd.yt-ump'), true);
  assert.equal(blockedByImagesOff('https://cdn.test/v/seg-1.m4s', 'Fetch', 'application/octet-stream'), true);
  assert.equal(blockedByImagesOff('https://cdn.test/a.ts?x=1', 'XHR', 'application/octet-stream'), true);
  assert.equal(blockedByImagesOff('https://cdn.test/live/x.m3u8', 'XHR', 'text/plain'), true);
});

test('blockedByImagesOff: what a reader with images off still gets is continued', () => {
  // An icon library fetches SVG by XHR and inlines it as markup: Chrome's images-off setting does not touch that.
  assert.equal(blockedByImagesOff('https://x.test/icons/menu.svg', 'XHR', 'image/svg+xml'), false);
  assert.equal(blockedByImagesOff('https://x.test/icons/menu.svg', 'Fetch', 'image/svg+xml; charset=utf-8'), false);
  // Monaco and the TypeScript playground fetch type definitions; servers often label .ts as video/mp2t.
  assert.equal(blockedByImagesOff('https://x.test/lib.es5.d.ts', 'Fetch', 'video/mp2t'), false);
  assert.equal(blockedByImagesOff('https://x.test/src/main.ts', 'Fetch', 'application/typescript'), false);
  assert.equal(blockedByImagesOff('https://x.test/main.tsx', 'Fetch', 'text/plain'), false, '.tsx is not .ts');
  assert.equal(blockedByImagesOff('https://x.test/api/data.json', 'XHR', 'application/json'), false);
  assert.equal(blockedByImagesOff('https://x.test/load?file=a.mp4', 'Fetch', 'application/json'), false, 'the query does not count');
  assert.equal(blockedByImagesOff('not a url', 'Fetch', 'application/octet-stream'), false);
});

test('blockedByImagesOff: the page itself, its scripts, styles and fonts are never blocked', () => {
  assert.equal(blockedByImagesOff('https://x.test/photo.png', 'Document', 'image/png'), false, 'a reading of an image URL still loads');
  assert.equal(blockedByImagesOff('https://deno.test/mod.ts', 'Script', 'video/mp2t'), false);
  assert.equal(blockedByImagesOff('https://x.test/site.css?v=icon.svg', 'Stylesheet', 'text/css'), false);
  assert.equal(blockedByImagesOff('https://x.test/font.woff2', 'Font', 'font/woff2'), false);
});

test('a no-images run that outlives its timeout stops before touching the restored page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Only the no-images view: every other view and group is off.
  const views = new Proxy({}, { get: (_, k) => k === 'noimages' });
  const s = new CaptureSession(1, { mode: 'reload', views });
  let restoring = false;
  let releaseSettle = null;
  const late = []; // the run's in-page and CDP steps that happened once the restore had started
  const note = (what) => { if (restoring) late.push(what); };
  s.send = async () => ({});
  s.evaluate = async (fn, args) => {
    if (fn.name === 'freezeMedia' && args === true) note('freezeMedia(true)');
    if (fn.name === 'measureView') { note('measure'); return { text: 1 }; }
    return true;
  };
  s.evaluateFrames = async (fn) => { note(fn.name); return [0]; };
  s.shoot = async () => { note('shoot'); return []; };
  s.reloadQuiet = async () => { s.loaded = false; };
  s.blockImages = async (on) => {
    if (on) return;
    // The restore's first step: only now does the run's settle come back.
    restoring = true;
    releaseSettle?.();
  };
  s.settle = () => {
    if (restoring) { s.loaded = true; return Promise.resolve(); } // the restore's own settle
    return new Promise((r) => { releaseSettle = () => { s.loaded = true; r(); }; });
  };
  let patch = null;
  const job = s.captureViews({ log: { _harplus: {} } }).then((p) => { patch = p; });
  for (let i = 0; i < 400 && !patch; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1000);
  }
  await job;
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // give the late run time to reach its next step
  assert.equal(restoring, true, 'the restore ran');
  assert.deepEqual(late, [], 'no hide, freeze, shot or probe after the restore started');
  assert.ok(patch.capture.viewsSkipped.some((v) => v.view === 'noimages' && /timed out/.test(v.reason)), 'the view is skipped as timed out');
  assert.ok(!('noimages' in patch.capture.viewChecks), 'no check committed');
});

test('settleActive re-reads a null focus up to twice, a frame apart', async () => {
  let reads = 0, frames = 0;
  const frame = async () => { frames++; };
  assert.equal(await settleActive(async () => (++reads === 2 ? 'o9' : null), 2, frame), 'o9', 'a late id is found');
  assert.equal(frames, 1);
  reads = 0; frames = 0;
  assert.equal(await settleActive(async () => (reads++, null), 2, frame), null, 'still nothing: null');
  assert.equal(reads, 3);
  assert.equal(frames, 2);
  reads = 0; frames = 0;
  assert.equal(await settleActive(async () => (reads++, 'o1'), 2, frame), 'o1');
  assert.equal(frames, 0, 'no wait when focus is there');
});

test('S10: Page.javascriptDialogOpening cancels alert/confirm/prompt and only accepts beforeunload', () => {
  const s = new CaptureSession(1, { mode: 'reload' });
  const sent = [];
  s.send = async (method, params, sid) => { sent.push([method, params, sid]); return {}; };
  s.onEvent({ tabId: 1 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' });
  s.onEvent({ tabId: 1 }, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Enter' });
  s.onEvent({ tabId: 1 }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
  s.onEvent({ tabId: 1, sessionId: 'S1' }, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
  assert.deepEqual(sent, [
    ['Page.handleJavaScriptDialog', { accept: false }, undefined],
    ['Page.handleJavaScriptDialog', { accept: false }, undefined],
    ['Page.handleJavaScriptDialog', { accept: false }, undefined],
    ['Page.handleJavaScriptDialog', { accept: true }, 'S1'],
  ]);
});

test('#1: discard() marks session detached before detach() so waitForIdle aborts immediately', async () => {
  const prevChrome = globalThis.chrome;
  const listeners = { event: new Set(), detach: new Set() };
  let detachCalled = 0;
  globalThis.chrome = {
    debugger: {
      attach: async () => {},
      detach: async () => { detachCalled++; },
      sendCommand: async (_t, method) => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'F1', url: 'https://x.test/' } } } : {}),
      onEvent: { addListener: (f) => listeners.event.add(f), removeListener: (f) => listeners.event.delete(f) },
      onDetach: { addListener: (f) => listeners.detach.add(f), removeListener: (f) => listeners.detach.delete(f) },
    },
  };
  try {
    const t0 = Date.now();
    const job = takeReading(42, { mode: 'reload', idleMs: 500, maxWaitSec: 30 }, { report() {}, settings: { capture: { coverage: false } }, plugins: [] });
    await new Promise((r) => setTimeout(r, 30));
    await discard(42);
    await assert.rejects(job, /Debugger detached \(tab_closed\)/);
    assert.ok(Date.now() - t0 < 2000, 'aborted promptly instead of waiting 30s');
    assert.equal(detachCalled, 0, 's.detached was set before s.detach() so redundant debugger.detach skipped');
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome; else globalThis.chrome = prevChrome;
  }
});

test('#2: withTimeout clears its timer in finally when promise resolves early', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cleared = [];
  const origClear = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => { cleared.push(id); return origClear(id); };
  try {
    const val = await withTimeout(Promise.resolve('ok'), 30_000, 'fast');
    assert.equal(val, 'ok');
    assert.equal(cleared.length, 1, 'timer was cleared in finally');
  } finally {
    globalThis.clearTimeout = origClear;
  }
});

test('#14: handleChildTarget uses smaller CHILD_NET_ENABLE caps and skips networkOverrides during viewsRunning', async () => {
  const s = new CaptureSession(1, { mode: 'reload', throttle: 'slow-4g', bypassCache: true });
  const calls = [];
  s.send = async (method, params, sid) => { calls.push([method, params, sid]); return {}; };
  let overrideCalls = 0;
  s.networkOverrides = async () => { overrideCalls++; };

  await handleChildTarget(s, { sessionId: 'C1', targetInfo: { type: 'iframe' }, waitingForDebugger: true }, undefined);
  assert.deepEqual(calls.find((c) => c[0] === 'Network.enable'), ['Network.enable', CHILD_NET_ENABLE, 'C1']);
  assert.equal(CHILD_NET_ENABLE.maxTotalBufferSize, 20_000_000);
  assert.equal(CHILD_NET_ENABLE.maxResourceBufferSize, 5_000_000);
  assert.equal(overrideCalls, 1, 'networkOverrides applied before viewsRunning');

  s.viewsRunning = true;
  await handleChildTarget(s, { sessionId: 'C2', targetInfo: { type: 'worker' }, waitingForDebugger: true }, undefined);
  assert.equal(overrideCalls, 1, 'networkOverrides skipped while viewsRunning is true');
});

test('S14: evaluateInPage never passes userGesture: true to main-world Runtime.evaluate', async () => {
  const s = new CaptureSession(1, { mode: 'snapshot' });
  const sent = [];
  s.isolatedContext = async () => 99;
  s.send = async (method, params) => { sent.push([method, params]); return { result: { value: 1 } }; };

  await evaluateInPage(s, () => 1, null, 'main', { userGesture: true });
  assert.equal(sent[0][1].userGesture, undefined, 'userGesture stripped in main world');
  assert.equal(sent[0][1].contextId, undefined);

  await evaluateInPage(s, () => 1, null, 'isolated', { userGesture: true });
  assert.equal(sent[1][1].userGesture, true, 'userGesture allowed in isolated world');
  assert.equal(sent[1][1].contextId, 99);
});

test('S3 & S14: captureViews runs DOM helpers in isolated world, clamps defaultFontSizes to [8, 48], and threads live() across timed-out runners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const views = new Proxy({}, { get: (_, k) => k === 'text200' || k === 'nocss' });
  const s = new CaptureSession(1, { mode: 'snapshot', views });
  const evalWorlds = [];
  const fontCalls = [];
  let nocssRestoring = false;
  let releaseSettle = null;
  const late = [];
  s.send = async (method, params) => {
    if (method === 'Page.setFontSizes') fontCalls.push(params.fontSizes);
    return {};
  };
  s.shoot = async (id) => { if (id === 'nocss' && nocssRestoring) late.push('shoot'); return []; };
  s.evaluate = async (fn, args, world) => {
    evalWorlds.push([fn.name || 'anon', world]);
    if (fn.name === 'defaultFontSizes') return { standard: 200, fixed: 2 };
    if (fn.name === 'stripStyles' && args === false) { nocssRestoring = true; releaseSettle?.(); return true; }
    if (fn.name === 'settleRender' && !nocssRestoring) return new Promise((r) => { releaseSettle = r; });
    if (fn.name === 'viewProbe' && args?.[0] === 'nocss' && nocssRestoring) late.push('probe');
    if (fn.name === 'measureView') return { text: 1 };
    return { ok: true, detail: 'ok' };
  };
  let patch = null;
  const job = s.captureViews({ log: { _harplus: {} } }).then((p) => { patch = p; });
  for (let i = 0; i < 400 && !patch; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1000);
  }
  await job;
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.ok(evalWorlds.every(([, w]) => w === 'isolated'), `all DOM helpers ran in isolated world: ${JSON.stringify(evalWorlds)}`);
  assert.deepEqual(fontCalls, [{ standard: 96, fixed: 16 }, { standard: 48, fixed: 8 }], 'defaultFontSizes clamped to [8, 48] before doubling and restoring');
  assert.deepEqual(late, [], 'timed-out nocss view aborted at live() before probe/shoot touched restored page');
});

test('#14 & S3: shootView runs REFBOXES_SRC in isolated world, thumbnail clamps h >= 1 and closes ImageBitmap in finally', async () => {
  const s = new CaptureSession(1, { mode: 'snapshot', fullPage: true });
  const sent = [];
  s.isolatedContext = async () => 77;
  s.evaluate = async (fn, _args, world) => { sent.push(['eval', world]); return 1; };
  s.send = async (method, params) => {
    sent.push([method, params]);
    if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 }, cssContentSize: { width: 1280, height: 1600 } };
    if (method === 'Page.captureScreenshot') return { data: 'AA==' };
    if (method === 'Runtime.evaluate') return { result: { value: [[0, 0, 100, 20]] } };
    return {};
  };
  const origFetch = globalThis.fetch;
  const origCreateBitmap = globalThis.createImageBitmap;
  const origOffscreen = globalThis.OffscreenCanvas;
  let closed = 0;
  let canvasSize = null;
  globalThis.fetch = async () => ({ blob: async () => new Blob() });
  globalThis.createImageBitmap = async () => ({ width: 10000, height: 1, close() { closed++; } });
  globalThis.OffscreenCanvas = class {
    constructor(w, h) { canvasSize = [w, h]; }
    getContext() { return { drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }; }
    async convertToBlob() { return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; }
  };
  try {
    const shots = await shootView(s, 'desktop', { thumb: true, fullPage: true });
    assert.deepEqual(canvasSize, [480, 1], 'thumbnail height clamped to at least 1');
    assert.equal(closed, 1, 'ImageBitmap closed in thumbnail');
    const refCall = sent.find((x) => x[0] === 'Runtime.evaluate');
    assert.equal(refCall[1].contextId, 77, 'REFBOXES_SRC evaluated in isolated world');
    assert.equal(sent.find((x) => x[0] === 'eval')[1], 'isolated', 'devicePixelRatio evaluated in isolated world');
    assert.equal(shots.find((x) => x.kind === 'thumbnail').height, 1);

    // Also closes bitmap when convertToBlob throws (and decodeStats closes on error).
    globalThis.OffscreenCanvas = class {
      getContext() { return { drawImage() { throw new Error('canvas fail'); } }; }
    };
    await shootView(s, 'desktop', { thumb: true, fullPage: false });
    assert.equal(closed, 2, 'ImageBitmap closed in thumbnail finally even when drawImage throws');
    const ds = await decodeStats('AA==', 'image/webp');
    assert.equal(ds, null);
    assert.equal(closed, 3, 'ImageBitmap closed in decodeStats finally even when drawImage throws');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.createImageBitmap = origCreateBitmap;
    globalThis.OffscreenCanvas = origOffscreen;
  }
});

test('#17: CSS.escape is applied to ids and classes in measureView vpath() and focusSamples path()', async () => {
  const esc = (v) => String(v).replace(/([:./\[\]])/g, '\\$1');
  globalThis.CSS = { escape: esc };
  const makeEl = (tag, id, classes, rect) => ({
    nodeType: 1, localName: tag, tagName: tag.toUpperCase(), id,
    classList: classes,
    parentElement: null, childNodes: [],
    getClientRects: () => [rect],
    getBoundingClientRect: () => rect,
    hasAttribute: () => false, getAttribute: () => null,
    setAttribute() {}, removeAttribute() {},
    matches: () => false, closest: () => null,
    contains: (o) => o === this,
    style: { cssText: '', setProperty() {} },
    querySelectorAll: () => [], querySelector: () => null,
    scrollWidth: rect.width, clientWidth: rect.width, scrollHeight: rect.height, clientHeight: rect.height,
  });
  const badId = makeEl('div', 'a:b.c', [], { left: 0, right: 500, width: 500, height: 20 });
  const badCls = makeEl('span', '', ['w-1/2', 'hover:bg'], { left: 0, right: 450, width: 450, height: 20 });
  badId.contains = () => false;
  badCls.contains = () => false;
  const origDoc = globalThis.document;
  const origCS = globalThis.getComputedStyle;
  const origIW = globalThis.innerWidth;
  const origIH = globalThis.innerHeight;
  const origSX = globalThis.scrollX;
  const origSY = globalThis.scrollY;
  const origST = globalThis.scrollTo;
  const origMM = globalThis.matchMedia;
  const origNF = globalThis.NodeFilter;
  const body = {
    querySelectorAll: () => [badId, badCls],
    scrollHeight: 500, innerText: 'hi', parentElement: null,
  };
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  globalThis.document = {
    body,
    documentElement: { scrollWidth: 500, scrollHeight: 500, getAttribute: () => 'ltr' },
    querySelectorAll: () => [],
    querySelector: () => null,
    createTreeWalker: () => ({ nextNode: () => null }),
    styleSheets: [],
  };
  globalThis.getComputedStyle = () => ({ position: 'static', overflowX: 'visible', overflowY: 'visible', visibility: 'visible', opacity: '1', direction: 'ltr', backgroundColor: 'rgba(0,0,0,0)', fontSize: '16px', colorScheme: 'light' });
  globalThis.innerWidth = 320;
  globalThis.innerHeight = 640;
  globalThis.scrollX = 0;
  globalThis.scrollY = 0;
  globalThis.scrollTo = () => {};
  globalThis.matchMedia = () => ({ matches: false });
  try {
    const m = measureView();
    assert.deepEqual(m.overflowers.map((o) => o.selector), ['div#a\\:b\\.c', 'span.w-1\\/2.hover\\:bg']);

    // Test capture-focus focusSamples path() via runFocusProbe intercepting the passed function.
    let samplesFn;
    const s = new CaptureSession(1, { mode: 'snapshot' });
    s.evaluate = async (fn) => { if (fn.name === 'focusSamples') samplesFn = fn; return { samples: [], outlineNone: 0 }; };
    s.focusCleanup = async () => {};
    await runFocusProbe(s, { capture: {} });
    const btn = makeEl('button', 'btn:1', [], { left: 0, right: 50, width: 50, height: 20 });
    const link = makeEl('a', '', ['nav:item', 'px-1/2'], { left: 0, right: 50, width: 50, height: 20 });
    globalThis.document.querySelectorAll = (sel) => (sel === 'button, [role="button"]' ? [btn] : sel === 'nav a[href]' ? [link] : []);
    const res = samplesFn();
    assert.deepEqual(res.samples.map((x) => x.selector), ['a.nav\\:item.px-1\\/2', 'button#btn\\:1']);
  } finally {
    delete globalThis.CSS;
    globalThis.document = origDoc;
    globalThis.getComputedStyle = origCS;
    globalThis.innerWidth = origIW;
    globalThis.innerHeight = origIH;
    globalThis.scrollX = origSX;
    globalThis.scrollY = origSY;
    globalThis.scrollTo = origST;
    globalThis.matchMedia = origMM;
    if (origNF === undefined) delete globalThis.NodeFilter; else globalThis.NodeFilter = origNF;
  }
});

test('S14: translatedViews uses isolated world with userGesture when Translator is in isolated world, and main world without userGesture otherwise', async () => {
  for (const hasIsolatedTranslator of [true, false]) {
    const views = new Proxy({}, { get: (_, k) => k === 'translated-de' });
    const s = new CaptureSession(1, { mode: 'snapshot', views });
    const calls = [];
    s.send = async () => ({});
    s.shoot = async () => [{ kind: 'viewport', view: 'translated-de', data: 'AA==' }];
    s.evaluate = async (fn, args, world, opts) => {
      calls.push({ name: fn.name || 'anon', world, opts });
      if (!fn.name) return { lang: 'en', hasTranslator: hasIsolatedTranslator };
      if (fn.name === 'translatePage') return { translated: 5, eligible: 5 };
      if (fn.name === 'viewProbe') return { ok: true, detail: '100% of text translated' };
      if (fn.name === 'leftoverText') return { count: 0, examples: [], causes: {}, source: 'en' };
      if (fn.name === 'measureView') return { text: 10 };
      return true;
    };
    const patch = await s.captureViews({ log: { _harplus: {} } });
    const tp = calls.find((c) => c.name === 'translatePage');
    const vp = calls.find((c) => c.name === 'viewProbe');
    const rt = calls.find((c) => c.name === 'restoreTranslation');
    const expectedWorld = hasIsolatedTranslator ? 'isolated' : 'main';
    assert.equal(tp.world, expectedWorld);
    assert.equal(tp.opts?.userGesture, hasIsolatedTranslator, `userGesture=${hasIsolatedTranslator} for world=${expectedWorld}`);
    assert.equal(vp.world, expectedWorld);
    assert.equal(rt.world, expectedWorld);
    assert.equal(patch.capture.translation['translated-de'].status, 'ok');
  }
});
