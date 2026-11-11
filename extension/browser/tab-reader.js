// Reading pages in a tab, for Find page types when plain requests are refused or get empty shells: one background tab
// with the debugger attached (the access recording already uses), each page loaded fully, as the user, and its
// rendered HTML read back. One page at a time; discover.js sets the pace and the limits.
//
// The tab acts in the user's own browser, signed in, so it is kept on a short leash: a document request to a sign-out
// or destructive-looking URL (the links discovery never follows, SKIP), other than the page asked for, is failed before it is sent, redirects and
// script navigations included; so is a main-frame document request to another host (a redirect off the site would load
// there as the user, with their cookies); a document response that would download is failed before it is read; dialogs
// are dismissed (Cancel), and every step of a page shares one deadline. Closing the reader ends the page being read at once.

import { TAB_LOAD_MS, TAB_SETTLE_MS, LATE, OFF_SITE } from '../core/discover.js';
import { SKIP } from '../plugins/links.js';

export const SKIPPED = 'led to a sign-out or destructive link';
export const NOT_HTML = 'not an HTML page';
export { OFF_SITE };

// Intercept every document request before it is sent (to stop SKIP URLs) and every document response before it is
// read (to stop downloads).
const PATTERNS = [{ resourceType: 'Document', requestStage: 'Request' }, { resourceType: 'Document', requestStage: 'Response' }];

const failure = (reason) => Object.assign(new Error(reason), { reason });

/** Whether a URL is one discovery would never request: its path or query looks like sign-out or delete. */
export function isSkipped(url) {
  try { const u = new URL(url); return SKIP.test(u.pathname + u.search); } catch { return false; }
}

/** Whether two URLs name one page: no fragment, no trailing slash. */
export function sameUrl(a, b) {
  const key = (s) => { const u = new URL(s); u.hash = ''; u.pathname = u.pathname.replace(/\/+$/, '') || '/'; return u.href; };
  try { return key(a) === key(b); } catch { return false; }
}

// A paused redirect response (3xx): its own content type says nothing about the page. A Location header on any other
// status redirects nothing, and must not let a download through.
const isRedirect = (p) => p.responseStatusCode >= 300 && p.responseStatusCode < 400;

/** Whether `url` is a web page on another host than `requested`: a redirect or navigation off the site. */
export function offSite(url, requested) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && u.host !== new URL(requested).host;
  } catch { return false; }
}

/** Whether a paused document response would download instead of render, or is not HTML (main frame only). */
export function notAPage(headers = [], mainFrame) {
  const get = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || '';
  if (/^\s*attachment/i.test(get('content-disposition'))) return true;
  const type = get('content-type');
  return mainFrame && !!type && !/html/i.test(type);
}

/**
 * Opens the background tab and attaches to it. `close` removes the tab first (which also ends the debugger session),
 * synchronously, so it works from `pagehide`; it may be called twice. `api`, `loadMs` and `settleMs` are for tests.
 */
export async function openTabReader({ api = globalThis.chrome, loadMs = TAB_LOAD_MS, settleMs = TAB_SETTLE_MS } = {}) {
  const tab = await api.tabs.create({ active: false, url: 'about:blank' });
  const target = { tabId: tab.id };
  const send = (method, params = {}) => api.debugger.sendCommand(target, method, params);
  let mainFrameId = null;
  let docs = [];        // the Document responses seen while the current page loads: { frameId, status, url, mimeType }
  let onLoad = null;    // resolves the current page's wait for its load event
  let fail = null;      // rejects the current page: deadline, a skipped URL, another site, a download, the tab gone
  let requested = null; // the URL fetchPage was called with
  let blocked = null;   // why the current page's main document was failed, if it was
  let gone = null;      // why the tab can no longer be used
  let closed = false;

  const stopPage = (reason) => { const f = fail; fail = null; f?.(failure(reason)); };

  const paused = (p) => {
    const main = p.frameId === mainFrameId;
    let block = null;
    if (p.responseStatusCode == null) {
      // The page asked for is read even if its own URL matches SKIP (only the user's starting page can: candidates
      // are filtered before they are requested); a redirect, script navigation or frame to such a URL is not.
      if (isSkipped(p.request.url) && !(main && sameUrl(p.request.url, requested))) block = SKIPPED;
      // The main frame leaving the site (a redirect such as /out?to=…, or a script) is stopped before the other site
      // is asked for anything. Frames to other hosts are ordinary embeds and load as they would for the user.
      else if (main && offSite(p.request.url, requested)) block = OFF_SITE;
    } else if (!isRedirect(p) && notAPage(p.responseHeaders, main)) block = NOT_HTML;
    send(block ? 'Fetch.failRequest' : 'Fetch.continueRequest', block ? { requestId: p.requestId, errorReason: 'BlockedByClient' } : { requestId: p.requestId }).catch(() => {});
    if (block && main) {
      blocked = block;
      send('Page.stopLoading').catch(() => {});
      stopPage(block);
    }
  };

  const onEvent = (source, method, params) => {
    if (source.tabId !== tab.id) return;
    if (method === 'Fetch.requestPaused') paused(params);
    else if (method === 'Page.javascriptDialogOpening') {
      // Nobody sees the dialog while the debugger is attached: answer Cancel, except to leave the page (beforeunload).
      send('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' }).catch(() => {});
    } else if (method === 'Network.responseReceived' && params.type === 'Document') {
      docs.push({ frameId: params.frameId, status: params.response.status, url: params.response.url, mimeType: params.response.mimeType });
    } else if (method === 'Page.loadEventFired') onLoad?.();
  };
  const onDetach = (source, reason) => {
    if (source.tabId !== tab.id) return;
    gone ||= reason;
    stopPage(`the tab is gone (${reason})`);
  };

  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    gone ||= 'closed';
    api.debugger.onEvent.removeListener(onEvent);
    api.debugger.onDetach.removeListener(onDetach);
    stopPage('the tab was closed');
    const removed = api.tabs.remove(tab.id).catch(() => {}); // sent before anything is awaited
    const detached = api.debugger.detach(target).catch(() => {});
    return Promise.all([removed, detached]).then(() => {});
  };

  try {
    await api.debugger.attach(target, '1.3');
  } catch (e) {
    await api.tabs.remove(tab.id).catch(() => {});
    throw new Error(`Cannot read pages in a tab (${e.message})`);
  }
  api.debugger.onEvent.addListener(onEvent);
  api.debugger.onDetach.addListener(onDetach);
  try {
    await send('Page.enable');
    await send('Network.enable');
    await send('Fetch.enable', { patterns: PATTERNS });
    // No setDownloadBehavior: through chrome.debugger, Page.setDownloadBehavior is refused ("Cannot not access
    // browser-level commands") and Browser.setDownloadBehavior does not exist. Failing the document response is the guard.
    mainFrameId = (await send('Page.getFrameTree')).frameTree.frame.id;
  } catch (e) {
    await close();
    throw e;
  }

  /** Loads `url` in the tab and reads it: the main document's status and final URL, and the rendered HTML. */
  async function fetchPage(url) {
    if (gone) throw failure(`the tab is gone (${gone})`);
    docs = [];
    blocked = null;
    requested = url;
    const stopped = new Promise((_, reject) => { fail = reject; });
    stopped.catch(() => {}); // read by the races below; never an unhandled rejection
    const timer = setTimeout(() => stopPage(LATE), loadMs);
    const step = (p) => Promise.race([p, stopped]);
    try {
      const loaded = new Promise((resolve) => { onLoad = resolve; });
      const nav = await step(send('Page.navigate', { url }));
      if (nav.errorText) throw failure(blocked || nav.errorText);
      await step(loaded);
      await step(new Promise((r) => setTimeout(r, settleMs)));
      const { result } = await step(send('Runtime.evaluate', {
        expression: '({ html: document.documentElement.outerHTML, url: location.href })', returnByValue: true,
      }));
      // The main frame's document: the last one after redirects (a redirect itself sends no response event).
      const main = docs.filter((d) => d.frameId === mainFrameId).at(-1);
      const page = result?.value || {};
      const isHtml = /html/i.test(main?.mimeType || 'text/html');
      return { status: main?.status ?? 0, url: page.url || main?.url || url, html: isHtml ? page.html ?? null : null };
    } finally {
      clearTimeout(timer);
      onLoad = null;
      fail = null;
    }
  }

  return { fetchPage, close };
}
