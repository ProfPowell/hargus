import { test } from 'node:test';
import assert from 'node:assert/strict';

function makeFakeIDB() {
  const stores = new Map([['readings', new Map()], ['index', new Map()], ['patches', new Map()], ['sets', new Map()]]);
  const makeReq = (fn) => {
    const req = {};
    queueMicrotask(() => {
      try { req.result = fn(); req.onsuccess?.(); } catch (e) { req.error = e; req.onerror?.(); }
    });
    return req;
  };
  const db = {
    close() {},
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore(n) { if (!stores.has(n)) stores.set(n, new Map()); return { createIndex() {} }; },
    transaction() {
      const tx = {
        error: null,
        objectStore(name) {
          const map = stores.get(name);
          return {
            put(val) { map.set(val.id, structuredClone(val)); },
            get: (k) => makeReq(() => (map.has(k) ? structuredClone(map.get(k)) : undefined)),
            getAll: () => makeReq(() => [...map.values()].map((v) => structuredClone(v))),
            getAllKeys: () => makeReq(() => [...map.keys()]),
            delete(k) { map.delete(k); },
            clear() { map.clear(); },
          };
        },
      };
      queueMicrotask(() => { tx.oncomplete?.(); });
      return tx;
    },
  };
  return {
    stores,
    indexedDB: {
      open() {
        const req = {};
        queueMicrotask(() => { req.result = db; req.onsuccess?.(); });
        return req;
      },
    },
  };
}

function setupChromeEnv() {
  const on = { message: new Set(), command: new Set(), tabRemoved: new Set(), tabUpdated: new Set(), winRemoved: new Set(), dbgEvent: new Set(), dbgDetach: new Set() };
  const listener = (set) => ({ addListener: (f) => set.add(f), removeListener: (f) => set.delete(f) });
  const badges = [];
  const messages = [];
  const titles = [];
  let nextTabId = 500;
  let attachError = null;
  let settingsError = null;
  let onTabsUpdate = null;
  let onSendCommand = null;
  const openTabs = new Set([10, 20, 30, 40, 50]);

  const chrome = {
    runtime: {
      id: 'ext-self-id',
      getURL: (p) => `chrome-extension://ext-self-id/${p}`,
      sendMessage: async (m) => { messages.push(m); },
      onMessage: listener(on.message),
    },
    action: {
      setBadgeText: async (o) => { badges.push(o); },
      setBadgeBackgroundColor: async () => {},
      setTitle: async (o) => { titles.push(o); },
    },
    tabs: {
      get: async (id) => {
        if (!openTabs.has(id)) throw new Error(`No tab ${id}`);
        return { id, index: 0, windowId: 1 };
      },
      create: async (o) => { const id = nextTabId++; openTabs.add(id); return { id, windowId: o.windowId ?? 1 }; },
      update: async (id, opts) => {
        onTabsUpdate?.(id, opts);
        return { id, windowId: 1 };
      },
      remove: async (id) => { openTabs.delete(id); },
      onRemoved: listener(on.tabRemoved),
      onUpdated: listener(on.tabUpdated),
    },
    windows: {
      getLastFocused: async () => ({ id: 1 }),
      create: async () => { const id = nextTabId++; openTabs.add(id); return { id: 99, tabs: [{ id }] }; },
      update: async () => {},
      onRemoved: listener(on.winRemoved),
    },
    commands: { onCommand: listener(on.command) },
    storage: {
      local: {
        get: async () => {
          if (settingsError) throw settingsError;
          return {
            settings: {
              ui: { openWhenDone: false },
              phases: { page: false, analyze: false, enrich: false },
              capture: {
                coverage: false, focusCheck: false, keyboardWalk: false, fullPage: false, scroll: false,
                views: {
                  desktop: false, tablet: false, mobile: false, nojs: false, nocss: false, noimages: false, rtl: false,
                  'translated-de': false, 'translated-ar': false, 'translated-ja': false, pseudo: false,
                  vision: false, dark: false, forced: false, morecontrast: false, print: false, spacing: false, reflow: false, text200: false, breakpoints: false,
                },
              },
            },
          };
        },
        set: async () => {},
      },
    },
    debugger: {
      attach: async () => { if (attachError) throw attachError; },
      detach: async () => {},
      sendCommand: async (target, m, params) => {
        if (onSendCommand) {
          const custom = await onSendCommand(target, m, params);
          if (custom !== undefined) return custom;
        }
        if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1', url: 'https://x.test/' } } };
        if (m === 'Page.createIsolatedWorld') return { executionContextId: 7 };
        if (m === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 }, cssContentSize: { width: 1280, height: 800 } };
        if (m === 'Page.captureScreenshot') return { data: 'AA==' };
        if (m === 'Runtime.evaluate') {
          if (params.expression?.includes('resourceTiming')) return { result: { value: { timeOrigin: Date.now(), dcl: 100, load: 200, entries: [] } } };
          if (params.expression?.includes('viewProbe')) return { result: { value: { ok: true, detail: 'ok' } } };
          return { result: { value: { url: 'https://x.test/', title: 'X', ua: 'Chrome/130.0', vw: 1280, vh: 800, dpr: 1 } } };
        }
        return {};
      },
      onEvent: listener(on.dbgEvent),
      onDetach: listener(on.dbgDetach),
    },
  };

  const dispatch = (msg, sender = { id: 'ext-self-id' }) => new Promise((resolve) => {
    let handled = false;
    for (const f of [...on.message]) {
      const ret = f(msg, sender, (ans) => resolve({ handled: true, ans }));
      if (ret) handled = true;
    }
    if (!handled) resolve({ handled: false, ans: undefined });
  });

  const emitTabRemoved = (tabId) => {
    openTabs.delete(tabId);
    for (const f of [...on.tabRemoved]) f(tabId);
  };

  return {
    chrome, on, badges, messages, titles, openTabs, dispatch, emitTabRemoved,
    setAttachError: (e) => { attachError = e; },
    setSettingsError: (e) => { settingsError = e; },
    setOnTabsUpdate: (fn) => { onTabsUpdate = fn; },
    setOnSendCommand: (fn) => { onSendCommand = fn; },
  };
}

test('background.js: #21 sender verification, #4 terminal/paused views guard, #5 error handling & record-stop validation, #11 badge timer, navigate abort & removed-tab guard', async (t) => {
  const prevChrome = globalThis.chrome;
  const prevIDB = globalThis.indexedDB;
  const env = setupChromeEnv();
  const idb = makeFakeIDB();
  globalThis.chrome = env.chrome;
  globalThis.indexedDB = idb.indexedDB;
  try {
    const bg = await import(`../extension/background.js?t=${Date.now()}`);
    const statusMap = globalThis.harplus.status;

    // #21: Reject messages from unknown/mismatched sender.id.
    const foreign = await env.dispatch({ type: 'harplus:status', tabId: 10 }, { id: 'other-extension' });
    assert.equal(foreign.handled, false);
    const missing = await env.dispatch({ type: 'harplus:status', tabId: 10 }, {});
    assert.equal(missing.handled, false);
    const selfRes = await env.dispatch({ type: 'harplus:status', tabId: 10 }, { id: 'ext-self-id' });
    assert.equal(selfRes.handled, true);
    assert.equal(selfRes.ans.busy, false);

    // #5: harplus:record-stop validates isRecording synchronously and returns an error when not recording.
    const badStop = await env.dispatch({ type: 'harplus:record-stop', tabId: 10 });
    assert.match(badStop.ans.error, /not being recorded/);

    // #5: startRecord failure cleans partial status and calls fail().
    env.setAttachError(new Error('denied'));
    await assert.rejects(bg.record(10), /Cannot inspect this tab/);
    assert.equal(statusMap.get(10)?.stage, 'error');
    assert.equal(env.badges.at(-1)?.text, '!');
    env.setAttachError(null);

    // #5: capture() failure before takeReading (e.g. getSettings error) calls fail() and cleans partial status.
    env.setSettingsError(new Error('storage broke'));
    await assert.rejects(bg.capture(10), /storage broke/);
    assert.equal(statusMap.get(10)?.stage, 'error');
    env.setSettingsError(null);

    // #4: Concurrent stage==='views' does NOT clobber terminal stage==='done' or clear s.paused!
    let pauseViews;
    let viewsBlocked = new Promise((r) => { pauseViews = r; });
    let releaseViews;
    let viewsGate = new Promise((r) => { releaseViews = r; });
    env.setOnSendCommand(async (target, m, params) => {
      if (target.tabId === 20 && m === 'Runtime.evaluate' && params.expression?.includes('freezeMedia') && params.expression.includes('(true)')) {
        pauseViews();
        await viewsGate;
        return { result: { value: true } };
      }
      return undefined;
    });
    const capDone = bg.capture(20, { mode: 'snapshot', views: { nocss: true } });
    await viewsBlocked;
    // Mark tab 20 as done while captureViews is about to report 'views' for nocss!
    const rid20 = statusMap.get(20).readingId;
    await env.dispatch({ type: 'harplus:analysis', tabId: 20, stage: 'done', readingId: rid20 });
    assert.equal(statusMap.get(20).stage, 'done');
    const badgesAfterDone = env.badges.length;
    releaseViews();
    await capDone;
    assert.equal(statusMap.get(20).stage, 'done', 'concurrent views did not clobber terminal done stage');
    assert.equal(env.badges.slice(badgesAfterDone).filter((b) => b.tabId === 20 && b.text === 'VIEW').length, 0, 'views did not overwrite done badge');

    // #4: Same concurrent views test when progress tab closed (s.paused === true)!
    viewsBlocked = new Promise((r) => { pauseViews = r; });
    viewsGate = new Promise((r) => { releaseViews = r; });
    env.setOnSendCommand(async (target, m, params) => {
      if (target.tabId === 40 && m === 'Runtime.evaluate' && params.expression?.includes('freezeMedia') && params.expression.includes('(true)')) {
        pauseViews();
        await viewsGate;
        return { result: { value: true } };
      }
      return undefined;
    });
    const capPaused = bg.capture(40, { mode: 'snapshot', views: { nocss: true } });
    await viewsBlocked;
    const pt40 = statusMap.get(40).progressTabId;
    env.emitTabRemoved(pt40);
    assert.equal(statusMap.get(40).paused, true);
    const badgesAfterPause = env.badges.length;
    releaseViews();
    await capPaused;
    assert.equal(statusMap.get(40).paused, true, 'concurrent views did not clear s.paused');
    assert.equal(env.badges.slice(badgesAfterPause).filter((b) => b.tabId === 40 && b.text === 'VIEW').length, 0, 'views did not overwrite cleared paused badge');
    env.setOnSendCommand(null);

    // #11: Removing a tab discards it and prevents late report()/complete()/analysis from re-inserting it into status.
    env.emitTabRemoved(20); // also clears tab 20's pending 5s badge timer!
    assert.equal(statusMap.has(20), false);
    await env.dispatch({ type: 'harplus:analysis', tabId: 20, stage: 'done', readingId: rid20 });
    assert.equal(statusMap.has(20), false, 'removed tab not re-inserted into status');

    // #11: 5s done badge-clear timer is tracked and cancelled when a new capture/record starts on the same tab.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    statusMap.set(30, { tabId: 30, stage: 'analyzing', readingId: 'rd-3', progressTabId: 502, steps: [], badges: ['LOOK'] });
    await env.dispatch({ type: 'harplus:analysis', tabId: 30, stage: 'done', readingId: 'rd-3' });
    await bg.record(30);
    assert.equal(statusMap.get(30).stage, 'recording');
    const badgesBeforeTick = env.badges.length;
    t.mock.timers.tick(6000);
    assert.equal(env.badges.slice(badgesBeforeTick).filter((b) => b.tabId === 30 && b.text === '').length, 0, 'stale 5s done badge timer cancelled by new record()');
    env.emitTabRemoved(30);
    t.mock.timers.reset();

    // #11: navigate() inside a set round aborts immediately on tabs.onRemoved instead of stalling 20s!
    idb.stores.get('sets').set('set-1', { id: 'set-1', name: 'Test', urls: ['https://a.test/'], settings: {}, rounds: [] });
    let navTabId = null;
    let navStarted;
    const navReady = new Promise((r) => { navStarted = r; });
    env.setOnTabsUpdate((id, opts) => { if (opts?.url === 'https://a.test/') { navTabId = id; navStarted(); } });
    const t0 = Date.now();
    const recRes = await env.dispatch({ type: 'harplus:record-set', setId: 'set-1' });
    assert.equal(recRes.ans.started, true);
    await navReady;
    env.emitTabRemoved(navTabId);
    // Wait briefly for recordSet's finally to finish (should take milliseconds, NOT 20,000ms).
    for (let i = 0; i < 40; i++) {
      const st = await env.dispatch({ type: 'harplus:set-status' });
      if (st.ans.running === null) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const finalStatus = await env.dispatch({ type: 'harplus:set-status' });
    assert.equal(finalStatus.ans.running, null, 'round ended promptly after working tab closed during navigate()');
    assert.ok(Date.now() - t0 < 2000, `round aborted in ${Date.now() - t0}ms instead of stalling 20s`);
    const savedSet = idb.stores.get('sets').get('set-1');
    assert.equal(savedSet.rounds.at(-1).state, 'stopped');

    // #11: harplus:stop-set also cancels an in-flight navigate() immediately.
    idb.stores.get('sets').set('set-2', { id: 'set-2', name: 'Test 2', urls: ['https://b.test/'], settings: {}, rounds: [] });
    let nav2Started;
    const nav2Ready = new Promise((r) => { nav2Started = r; });
    env.setOnTabsUpdate((_id, opts) => { if (opts?.url === 'https://b.test/') nav2Started(); });
    const t1 = Date.now();
    await env.dispatch({ type: 'harplus:record-set', setId: 'set-2' });
    await nav2Ready;
    const stopRes = await env.dispatch({ type: 'harplus:stop-set', setId: 'set-2' });
    assert.equal(stopRes.ans.stopping, true);
    for (let i = 0; i < 40; i++) {
      const st = await env.dispatch({ type: 'harplus:set-status' });
      if (st.ans.running === null) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await env.dispatch({ type: 'harplus:set-status' })).ans.running, null);
    assert.ok(Date.now() - t1 < 2000, 'harplus:stop-set aborted navigate() immediately');
    assert.equal(idb.stores.get('sets').get('set-2').rounds.at(-1).state, 'stopped');
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome; else globalThis.chrome = prevChrome;
    if (prevIDB === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = prevIDB;
  }
});
