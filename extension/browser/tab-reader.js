// Reading pages in a tab, for Find page types when plain requests are refused or get empty shells: one background tab
// with the debugger attached (the access recording already uses), each page loaded fully, as the user, and its
// rendered HTML read back. One page at a time; discover.js sets the pace and the limits.

import { TAB_LOAD_MS, TAB_SETTLE_MS } from '../core/discover.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens the background tab and attaches to it. `close` detaches and removes the tab, and may be called twice. */
export async function openTabReader() {
  const tab = await chrome.tabs.create({ active: false, url: 'about:blank' });
  const target = { tabId: tab.id };
  const send = (method, params = {}) => chrome.debugger.sendCommand(target, method, params);
  let docs = [];        // the Document responses seen while the current page loads: { frameId, status, url, mimeType }
  let onLoad = null;    // resolves the current page's wait for its load event
  let gone = null;      // why the debugger let go of the tab, once it has
  let closed = false;

  const onEvent = (source, method, params) => {
    if (source.tabId !== tab.id) return;
    if (method === 'Network.responseReceived' && params.type === 'Document') {
      docs.push({ frameId: params.frameId, status: params.response.status, url: params.response.url, mimeType: params.response.mimeType });
    } else if (method === 'Page.loadEventFired') onLoad?.();
  };
  const onDetach = (source, reason) => {
    if (source.tabId !== tab.id) return;
    gone = reason;
    onLoad?.();
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    chrome.debugger.onEvent.removeListener(onEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
    if (!gone) await chrome.debugger.detach(target).catch(() => {});
    await chrome.tabs.remove(tab.id).catch(() => {});
  };

  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (e) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw new Error(`Cannot read pages in a tab (${e.message})`);
  }
  chrome.debugger.onEvent.addListener(onEvent);
  chrome.debugger.onDetach.addListener(onDetach);
  try {
    await send('Page.enable');
    await send('Network.enable');
  } catch (e) {
    await close();
    throw e;
  }

  /** Loads `url` in the tab and reads it: the main document's status and final URL, and the rendered HTML. */
  async function fetchPage(url) {
    if (closed || gone) throw new Error(`the tab is gone (${gone || 'closed'})`);
    docs = [];
    let timer;
    let nav;
    const loaded = new Promise((resolve) => { onLoad = resolve; });
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('did not finish loading'), { reason: 'did not finish loading' })), TAB_LOAD_MS);
    });
    try {
      nav = await Promise.race([send('Page.navigate', { url }), late]);
      if (nav.errorText) throw new Error(nav.errorText);
      await Promise.race([loaded, late]);
    } finally {
      clearTimeout(timer);
      onLoad = null;
    }
    if (gone) throw new Error(`the tab is gone (${gone})`);
    await sleep(TAB_SETTLE_MS);
    // The main frame's document: the last one after redirects (a redirect itself sends no response event).
    const main = docs.filter((d) => d.frameId === nav.frameId).at(-1);
    const { result } = await send('Runtime.evaluate', {
      expression: '({ html: document.documentElement.outerHTML, url: location.href })', returnByValue: true,
    });
    const page = result?.value || {};
    const isHtml = /html/i.test(main?.mimeType || 'text/html');
    return { status: main?.status ?? 0, url: page.url || main?.url || url, html: isHtml ? page.html ?? null : null };
  }

  return { fetchPage, close };
}
