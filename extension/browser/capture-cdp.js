// Low-level Chrome DevTools Protocol (CDP) helpers, capture presets, and session
// protocol operations shared across the capture modules.

export const NET_ENABLE = { maxTotalBufferSize: 200_000_000, maxResourceBufferSize: 20_000_000, maxPostDataSize: 65_536 };
export const CHILD_NET_ENABLE = { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 5_000_000, maxPostDataSize: 65_536 };

export const DEVICES = {
  mobile: {
    width: 390, height: 844, deviceScaleFactor: 3, mobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  },
  tablet: {
    width: 820, height: 1180, deviceScaleFactor: 2, mobile: true,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  },
};

// Screenshot views use the device presets plus desktop. In place — no user-agent change.
export const VIEW_DEVICES = { desktop: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, ...DEVICES };

// The media query each display view's emulation should make true in the page (its self-check).
export const MEDIA_QUERY = { dark: '(prefers-color-scheme: dark)', forced: '(forced-colors: active)', morecontrast: '(prefers-contrast: more)', print: 'print' };

// Lighthouse-style presets (bytes/second).
export const THROTTLE = {
  'slow-4g': { latency: 150, down: (1.6 * 1024 * 1024) / 8, up: (750 * 1024) / 8, cpu: 4 },
  '3g': { latency: 300, down: (700 * 1024) / 8, up: (700 * 1024) / 8, cpu: 4 },
};

// The no-images view pauses these requests. Image and Media fail at once. What a script fetches (XHR, Fetch, Other)
// is decided by its response's Content-Type: Chrome's own images-off setting leaves script fetches alone, so only
// what really is a picture or a stream fails.
export const IMAGES_OFF_PATTERNS = [
  { resourceType: 'Image' }, { resourceType: 'Media' },
  ...['XHR', 'Fetch', 'Other'].map((resourceType) => ({ resourceType, requestStage: 'Response' })),
];

const MEDIA_TYPE = /^(video\/|audio\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml)$)/;
// Stream segments often come with a generic type (YouTube's application/vnd.yt-ump, octet-stream): their path says what they are.
const STREAM_PATH = /(\/videoplayback|\.(m3u8|mpd|m4s|ts))$/i;
const NOT_A_STREAM = /\.d\.ts$/i; // TypeScript definitions, which servers often label video/mp2t
const CODE_TYPE = /(javascript|typescript|json|html|css|xml)/; // a .ts path served as code is source, not a segment
const NEVER_BLOCKED = /^(Document|Script|Stylesheet|Font)$/;

// Emulations every frame must share (a cross-origin iframe renders in its own target), with their reset values.
export const FRAME_EMULATION_RESET = {
  'Emulation.setEmulatedVisionDeficiency': { type: 'none' },
  'Emulation.setEmulatedMedia': { media: '', features: [] },
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const withTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

/**
 * Does the no-images view fail this request? Image and Media: always (request stage). A script fetch: by its response's
 * content type (contentType undefined → not answered yet → continue). Raster images, video, audio and stream manifests fail;
 * an SVG fetched as markup (icon libraries inline it) does not, because a reader with images off still sees it.
 */
export function blockedByImagesOff(url, resourceType, contentType) {
  if (resourceType === 'Image' || resourceType === 'Media') return true;
  if (NEVER_BLOCKED.test(resourceType || '') || contentType == null) return false;
  let path;
  try { path = new URL(url).pathname; } catch { return false; }
  if (NOT_A_STREAM.test(path)) return false;
  const type = String(contentType).split(';')[0].trim().toLowerCase();
  if (type.startsWith('image/')) return type !== 'image/svg+xml';
  return MEDIA_TYPE.test(type) || (STREAM_PATH.test(path) && !CODE_TYPE.test(type));
}

/** Source text for a function so it can be evaluated in the page; tolerates method shorthand. */
export function fnSource(fn) {
  const s = fn.toString();
  const src = /^(async\s+)?(function\b|\(|[\w$]+\s*=>)/.test(s) ? s : s.replace(/^(async\s+)?/, (m, a) => `${a || ''}function `);
  // Shared page code (core/keypath-src.js): `fn.pageDeps` maps names to function sources, declared in a wrapper
  // so they are in the function's scope in the page. `this` and the arguments pass through.
  const deps = fn.pageDeps && typeof fn.pageDeps === 'object' ? Object.entries(fn.pageDeps) : [];
  if (!deps.length) return src;
  return `function (...args) { ${deps.map(([k, v]) => `const ${k} = ${v};`).join(' ')} return (${src}).apply(this, args); }`;
}

/* ------------------------------------------------- self-contained page fns */

export function pageInfo() {
  return { url: location.href, title: document.title, ua: navigator.userAgent, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio };
}

export function resourceTiming() {
  const nav = performance.getEntriesByType('navigation')[0];
  const keys = ['name', 'initiatorType', 'startTime', 'duration', 'transferSize', 'encodedBodySize', 'decodedBodySize',
    'nextHopProtocol', 'responseStatus', 'contentType', 'deliveryType', 'fetchStart', 'domainLookupStart',
    'domainLookupEnd', 'connectStart', 'connectEnd', 'secureConnectionStart', 'requestStart', 'responseStart', 'responseEnd'];
  const pick = (e) => Object.fromEntries(keys.map((k) => [k, e[k]]));
  return {
    timeOrigin: performance.timeOrigin,
    dcl: nav ? nav.domContentLoadedEventEnd : -1,
    load: nav ? nav.loadEventEnd : -1,
    entries: [nav, ...performance.getEntriesByType('resource')].filter(Boolean).map(pick),
  };
}

export async function scrollPage(maxMs) {
  if (!performance.getEntriesByName('harplus:scroll-start').length) performance.mark('harplus:scroll-start');
  const start = performance.now();
  const step = Math.max(200, innerHeight * 0.8);
  for (let y = 0; y < document.documentElement.scrollHeight && performance.now() - start < maxMs; y += step) {
    // Instant: a smooth-scrolling page would otherwise animate each step and never reach the bottom.
    scrollTo({ left: 0, top: y, behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 120));
  }
  scrollTo({ left: 0, top: 0, behavior: 'instant' });
  await new Promise((r) => setTimeout(r, 250));
}

/* ---------------------------------------------- session protocol operations */

export async function emulateSession(session) {
  const d = DEVICES[session.opts.device];
  if (d) {
    await session.send('Emulation.setDeviceMetricsOverride', { width: d.width, height: d.height, deviceScaleFactor: d.deviceScaleFactor, mobile: d.mobile });
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  const t = THROTTLE[session.opts.throttle];
  if (t) await session.send('Emulation.setCPUThrottlingRate', { rate: t.cpu });
  await session.networkOverrides();
}

/** User agent, throttling and cache settings — per target, so child sessions need them too. */
export async function applyNetworkOverrides(session, sessionId) {
  const d = DEVICES[session.opts.device];
  const t = THROTTLE[session.opts.throttle];
  if (d) await session.send('Network.setUserAgentOverride', { userAgent: d.userAgent }, sessionId);
  if (t) await session.send('Network.emulateNetworkConditions', { offline: false, latency: t.latency, downloadThroughput: t.down, uploadThroughput: t.up }, sessionId);
  if (session.opts.bypassCache) await session.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
}

/** Emulate a device view in place; the desktop base view simply clears the override. */
export async function applyDeviceView(session, id) {
  if (id === 'desktop' && !DEVICES[session.opts.device]) {
    await session.send('Emulation.clearDeviceMetricsOverride');
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    return;
  }
  const d = VIEW_DEVICES[id];
  await session.send('Emulation.setDeviceMetricsOverride', { width: d.width, height: d.height, deviceScaleFactor: d.deviceScaleFactor, mobile: d.mobile });
  await session.send('Emulation.setTouchEmulationEnabled', d.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
}

export async function handleChildTarget(session, { sessionId, targetInfo, waitingForDebugger }, parentSid) {
  session.recorder.targets.set(sessionId, targetInfo.type);
  try {
    if (session.blockingImages) {
      // First, so a failure further down cannot leave this child unblocked.
      await session.send('Fetch.enable', { patterns: IMAGES_OFF_PATTERNS }, sessionId).then(() => session.fetchSessions.add(sessionId)).catch(() => {});
      await session.send('Network.setBypassServiceWorker', { bypass: true }, sessionId).catch(() => {});
      // Blocking ended while this was in flight: undo both.
      if (!session.blockingImages) {
        session.fetchSessions.delete(sessionId);
        await session.send('Fetch.disable', {}, sessionId).catch(() => {});
        await session.send('Network.setBypassServiceWorker', { bypass: false }, sessionId).catch(() => {});
      }
    }
    if (targetInfo.type === 'iframe' || targetInfo.type === 'worker') {
      await session.send('Network.enable', CHILD_NET_ENABLE, sessionId);
      if (!session.viewsRunning) await session.networkOverrides(sessionId);
      if (targetInfo.type === 'iframe') {
        await session.send('Page.enable', {}, sessionId).catch(() => {});
        // A frame that appears mid-view gets the view's emulation before it runs.
        for (const [method, params] of session.frameEmulations) await session.send(method, params, sessionId).catch(() => {});
        await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
      }
    }
  } catch (e) {
    if (!session.childWarned) { session.warnings.push(`child target not recorded: ${e.message}`); session.childWarned = true; }
  } finally {
    if (waitingForDebugger) {
      try {
        await session.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
      } catch {
        await session.send('Target.detachFromTarget', { sessionId }, parentSid).catch(() => {});
      }
    }
  }
}

/**
 * Set an emulation on the page and every frame, and keep it for frames that attach later (onChild);
 * params null resets it everywhere. The page goes first and its failure throws; frames follow in parallel,
 * each bounded, so a slow ad frame cannot hold a restore past its deadline.
 */
export async function emulateAllFrames(session, method, params) {
  if (params) session.frameEmulations.set(method, params); else session.frameEmulations.delete(method);
  const value = params || FRAME_EMULATION_RESET[method];
  await session.send(method, value);
  await Promise.allSettled(session.frameSessionIds().map((sid) => withTimeout(session.send(method, value, sid), 2000, 'frame emulation')));
}

/**
 * Block images and media (the no-images view): main session plus every child session. A service worker
 * is bypassed meanwhile, or it could answer image requests from its cache without passing the interception.
 */
export async function setBlockImages(session, on) {
  if (on) {
    session.blockingImages = true;
    for (const sid of [undefined, ...session.childSessionIds()]) {
      await session.send('Fetch.enable', { patterns: IMAGES_OFF_PATTERNS }, sid).then(() => session.fetchSessions.add(sid ?? '')).catch(() => {});
      await session.send('Network.setBypassServiceWorker', { bypass: true }, sid).catch(() => {});
    }
  } else {
    session.blockingImages = false;
    for (const sid of session.fetchSessions) await session.send('Fetch.disable', {}, sid || undefined).catch(() => {});
    session.fetchSessions.clear();
    for (const sid of [undefined, ...session.childSessionIds()]) await session.send('Network.setBypassServiceWorker', { bypass: false }, sid).catch(() => {});
  }
}

export async function fetchResponseBody(session, rec, sessionId) {
  try {
    // The body lives in the session that delivered loadingFinished (a cross-site iframe's own session).
    const r = await withTimeout(session.send('Network.getResponseBody', { requestId: rec.requestId }, sessionId), 10_000, 'body');
    rec.body = { text: r.body, base64: r.base64Encoded };
  } catch { /* evicted, redirected or streaming — skip */ }
}

export async function getIsolatedContext(session) {
  if (session.isolated) return session.isolated;
  const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: session.mainFrameId, worldName: 'harplus' });
  session.isolated = executionContextId;
  return executionContextId;
}

/**
 * Run a self-contained function in the page. world: 'main' (page JS globals) or 'isolated' (DOM only).
 * userGesture: run it as if the user had clicked (only honoured in 'isolated' world so page-controlled
 * main-world prototypes never receive user activation).
 */
export async function evaluateInPage(session, fn, args, world = 'isolated', { userGesture = false } = {}) {
  const params = {
    expression: `(${fnSource(fn)})(${JSON.stringify(args ?? null)})`,
    returnByValue: true,
    awaitPromise: true,
  };
  if (userGesture && world === 'isolated') params.userGesture = true;
  if (world === 'isolated') params.contextId = await session.isolatedContext();
  const r = await session.send('Runtime.evaluate', params);
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'page error').split('\n')[0]);
  return r.result.value;
}

async function getFrameIsolatedContext(session, sid) {
  if (session.frameIsolated?.has(sid)) return session.frameIsolated.get(sid);
  const tree = await session.send('Page.getFrameTree', {}, sid).catch(() => null);
  const frameId = tree?.frameTree?.frame?.id;
  if (!frameId) return undefined;
  const ctx = await session.send('Page.createIsolatedWorld', { frameId, worldName: 'harplus' }, sid).catch(() => null);
  const id = ctx?.executionContextId;
  if (id != null) (session.frameIsolated ||= new Map()).set(sid, id);
  return id;
}

/**
 * Run a self-contained function in the page's isolated world and in every cross-origin frame (each its own session).
 * Returns the page's value first; frames (in parallel, 2 s each) that fail or time out are left out. The page's own failure throws.
 */
export async function evaluateInFrames(session, fn, args, ms = 5000) {
  const out = [await withTimeout(session.evaluate(fn, args, 'isolated'), ms, 'page')];
  const expression = `(${fnSource(fn)})(${JSON.stringify(args ?? null)})`;
  const frames = await Promise.allSettled(session.frameSessionIds().map((sid) => withTimeout((async () => {
    const contextId = await getFrameIsolatedContext(session, sid);
    const params = { expression, returnByValue: true, awaitPromise: true };
    if (contextId != null) params.contextId = contextId;
    return session.send('Runtime.evaluate', params, sid);
  })(), 2000, 'frame')));
  for (const f of frames) if (f.status === 'fulfilled' && !f.value.exceptionDetails) out.push(f.value.result.value);
  return out;
}

export async function injectScripts(session, urls, world = 'isolated') {
  for (const url of urls) {
    let text;
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(String(r.status));
      text = await r.text();
    } catch {
      throw new Error(`Missing ${url.split('/').pop()} — see the plugin's setup notes (e.g. scripts/vendor-axe.sh)`);
    }
    const params = { expression: text, returnByValue: false };
    if (world === 'isolated') params.contextId = await session.isolatedContext();
    const r = await session.send('Runtime.evaluate', params);
    if (r.exceptionDetails) throw new Error(`Injecting ${url.split('/').pop()} failed: ${r.exceptionDetails.text}`);
  }
}
