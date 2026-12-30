// Service worker: orchestrates readings. Capture (live page) → save at once → the reading tab finishes analysis.

import { takeReading, startRecording, stopRecording, isBusy, isRecording, discard } from './browser/capture.js';
import { getSettings } from './browser/settings.js';
import { saveReading, saveViewsPatch, getSet, saveSet } from './browser/store.js';
import { getPlugins } from './plugins/index.js';
import { addStep, badgeFor, labelFor } from './core/progress.js';
import { runRound } from './core/round.js';
import { isSiteSet } from './core/sets.js';

const status = new Map(); // tabId → latest progress
const starting = new Set(); // tabIds with a capture/record/stop in flight before the session registers
const badgeTimers = new Map(); // tabId → timeout id clearing the 'done' badge
const removed = new Set(); // recently closed tabIds — keeps late report()/complete() from re-inserting them

const COLORS = { error: '#c92a2a', done: '#2b8a3e', recording: '#c92a2a' };

function clearBadgeTimer(tabId) {
  const t = badgeTimers.get(tabId);
  if (t != null) { clearTimeout(t); badgeTimers.delete(tabId); }
}

function badge(tabId, text, color = '#1971c2') {
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}

function report(tabId, stage, detail) {
  if (removed.has(tabId)) return;
  const prev = status.get(tabId) || {};
  if (prev.stage === 'done') return;
  if (stage === 'views' && prev.paused) return;
  clearBadgeTimer(tabId);
  const text = typeof detail === 'string' ? detail
    : detail?.text ?? (detail?.name ? `${detail.name} — ${detail.status}${detail.error ? `: ${detail.error}` : ''}` : '');
  const at = Date.now();
  const s = { ...prev, tabId, stage: stage === 'plugin' ? prev.stage || 'analyzing' : stage, text, at, steps: addStep(prev.steps, { stage, text, at }) };
  delete s.paused;
  if (detail?.readingId) s.readingId = detail.readingId;
  if (stage !== 'plugin') {
    const code = badgeFor(stage);
    const badges = prev.badges || [];
    s.badges = badges[badges.length - 1] === code ? badges : [...badges, code];
    badge(tabId, code, COLORS[stage]);
  }
  chrome.action.setTitle({ tabId, title: `HARgus — ${labelFor(s.stage)}${text ? `: ${text}` : ''}` }).catch(() => {});
  status.set(tabId, s);
  chrome.runtime.sendMessage({ type: 'harplus:progress', ...s }).catch(() => {});
}

/** A background tab next to the captured one that shows progress and becomes the report. */
async function openProgressTab(tabId, query) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const t = await chrome.tabs.create({ url: chrome.runtime.getURL(`ui/reading.html?${query}`), active: false, index: tab.index + 1, windowId: tab.windowId });
    return t.id;
  } catch {
    return null;
  }
}

/** Save the captured reading at once (analysis pending); the reading tab finishes it. */
async function complete(tabId, reading) {
  report(tabId, 'saving', 'Saving the reading');
  const hp = reading.log._harplus;
  hp.timing = { ...(hp.timing || {}), coreMs: Date.now() - Date.parse(hp.capture.startedAt) };
  reading.log._harplus.analysis = 'pending';
  const id = await saveReading(reading);
  if (removed.has(tabId)) return id;
  const s = status.get(tabId) || {};
  const alive = s.progressTabId != null && await chrome.tabs.get(s.progressTabId).then(() => true, () => false);
  if (removed.has(tabId)) return id;
  if (!alive) {
    const progressTabId = await openProgressTab(tabId, `id=${id}&tab=${tabId}`);
    if (removed.has(tabId)) return id;
    status.set(tabId, { ...s, progressTabId });
  }
  report(tabId, 'analyzing', { readingId: id, text: 'Finishing lookups in the reading tab' });
  return id;
}

/** Views finished (or failed): store the patch for the reading tab and tell it. */
async function viewsDone(tabId, patch) {
  try {
    await saveViewsPatch(patch);
  } catch (e) {
    report(tabId, 'error', `views could not be saved: ${e.message}`);
    return;
  }
  // Only while the capture is still being followed: a closed source tab has no status, a closed reading tab left it
  // paused ("open the reading to finish"), and a finished reading is done — re-reporting would undo those.
  const s = status.get(tabId);
  if (s && !s.paused && s.stage !== 'done') report(tabId, 'analyzing', { readingId: patch.id, text: 'Finishing lookups in the reading tab' });
  chrome.runtime.sendMessage({ type: 'harplus:views', readingId: patch.id, tabId }).catch(() => {});
}

async function fail(tabId, e) {
  if (removed.has(tabId)) return;
  report(tabId, 'error', e?.message || String(e));
  badge(tabId, '!', '#c92a2a');
}

function assertIdle(tabId) {
  if (starting.has(tabId)) throw new Error('Already capturing this tab');
  if (isBusy(tabId)) throw new Error(isRecording(tabId) ? 'This tab is being recorded — press Stop first' : 'Already capturing this tab');
}

async function begin(tabId, progressTab) {
  clearBadgeTimer(tabId);
  status.set(tabId, { startedAt: Date.now(), steps: [], badges: [] });
  try {
    const progressTabId = progressTab ?? await openProgressTab(tabId, `capture=${tabId}`);
    if (removed.has(tabId)) return;
    status.set(tabId, { ...status.get(tabId), progressTabId });
    badge(tabId, '…');
  } catch (e) {
    status.delete(tabId);
    throw e;
  }
}

export async function capture(tabId, overrides = {}) {
  assertIdle(tabId);
  starting.add(tabId);
  removed.delete(tabId);
  let startedRecord = false;
  try {
    const settings = await getSettings();
    const { progressTab, ...rest } = overrides;
    const opts = { ...settings.capture, ...rest };
    if (opts.mode === 'record') { startedRecord = true; return await startRecord(tabId, rest); }
    const plugins = getPlugins(settings);
    await begin(tabId, progressTab);
    let id;
    await takeReading(tabId, opts, {
      plugins, settings, report: (st, d) => report(tabId, st, d),
      onCore: async (r) => (id = await complete(tabId, r)),
      onViews: (patch) => viewsDone(tabId, patch),
    });
    return id;
  } catch (e) {
    if (!startedRecord) {
      const cur = status.get(tabId);
      if (!cur || !cur.stage || cur.stage === 'done') status.delete(tabId);
      await fail(tabId, e);
    }
    throw e;
  } finally {
    starting.delete(tabId);
  }
}

async function startRecord(tabId, overrides = {}) {
  try {
    const settings = await getSettings();
    const opts = { ...settings.capture, ...overrides };
    clearBadgeTimer(tabId);
    status.set(tabId, { startedAt: Date.now(), steps: [], badges: [] });
    await startRecording(tabId, opts, { report: (st, d) => report(tabId, st, d) });
    report(tabId, 'recording', 'Recording — browse, then press Stop');
  } catch (e) {
    status.delete(tabId);
    await fail(tabId, e);
    throw e;
  }
}

export async function record(tabId, overrides = {}) {
  assertIdle(tabId);
  starting.add(tabId);
  removed.delete(tabId);
  try {
    return await startRecord(tabId, overrides);
  } finally {
    starting.delete(tabId);
  }
}

export async function stop(tabId) {
  if (starting.has(tabId)) throw new Error('Already capturing this tab');
  if (!isRecording(tabId)) throw new Error('This tab is not being recorded');
  starting.add(tabId);
  try {
    const settings = await getSettings();
    const plugins = getPlugins(settings);
    const prev = status.get(tabId) || {};
    clearBadgeTimer(tabId);
    const progressTabId = await openProgressTab(tabId, `capture=${tabId}`);
    if (!removed.has(tabId)) {
      status.set(tabId, { ...prev, startedAt: Date.now(), progressTabId });
      badge(tabId, '…');
    }
    let id;
    await stopRecording(tabId, {
      plugins, settings, report: (st, d) => report(tabId, st, d),
      onCore: async (r) => (id = await complete(tabId, r)),
      onViews: (patch) => viewsDone(tabId, patch),
    });
    return id;
  } catch (e) {
    await fail(tabId, e);
    throw e;
  } finally {
    starting.delete(tabId);
  }
}

/* ------------------------------------------------------- list recording */

// One round at a time, held only in memory: after a worker restart `round` is null and the stored round reads as
// incomplete. The decisions live in core/round.js; this wires them to chrome.
let round = null; // { setId, windowId, tabs: Set<working tab ids>, stop, cut, progressTab, compareTab }
const finishedReadings = new Set(); // analysis done during the round, kept so a done before the wait isn't missed
const failedTabs = new Set(); // source tabs whose analysis reported an error during the round
const analysisWaits = new Map(); // readingId → { tabId, settle(result) }
const readingTabs = new Map(); // readingId → working tab it was captured in
const navWaits = new Set(); // cancel(reason) callbacks for in-flight navigate() calls
const NAVIGATE_MS = 20_000;

function cancelNavigates(reason = 'Round stopped') {
  for (const cancel of [...navWaits]) cancel(reason);
}

function analysisDone(readingId, ms) {
  const tabId = readingTabs.get(readingId);
  if (finishedReadings.has(readingId)) return Promise.resolve('done');
  if (round?.cut) return Promise.resolve('stopped');
  if (failedTabs.has(tabId)) return Promise.resolve('error');
  return new Promise((resolve) => {
    const timer = setTimeout(() => settle('timeout'), ms);
    function settle(result) { clearTimeout(timer); analysisWaits.delete(readingId); resolve(result); }
    analysisWaits.set(readingId, { tabId, settle });
  });
}

function analysisReported(m) {
  if (!round) return;
  if (m.stage === 'done' && m.readingId) {
    finishedReadings.add(m.readingId);
    analysisWaits.get(m.readingId)?.settle('done');
  } else if (m.stage === 'error') {
    failedTabs.add(m.tabId);
    for (const w of [...analysisWaits.values()]) if (w.tabId === m.tabId) w.settle('error');
  }
}

/** Load `url` in the tab; resolves once it has loaded (or after NAVIGATE_MS), and aborts immediately if closed or cancelled. */
function navigate(tabId, url) {
  if (round?.cut || round?.stop) return Promise.reject(new Error('Round stopped'));
  return new Promise((resolve, reject) => {
    let loading = false;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      navWaits.delete(cancel);
    };
    const finish = () => { if (settled) return; settled = true; cleanup(); resolve(); };
    const abort = (e) => { if (settled) return; settled = true; cleanup(); reject(e); };
    const cancel = (reason) => abort(new Error(reason));
    const timer = setTimeout(finish, NAVIGATE_MS);
    function onUpdated(id, info) {
      if (id !== tabId) return;
      if (info.status === 'loading') loading = true;
      else if (info.status === 'complete' && loading) finish();
    }
    function onRemoved(id) {
      if (id === tabId) abort(new Error('Tab closed'));
    }
    navWaits.add(cancel);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.update(tabId, { url }).catch(abort);
  });
}

function roundDeps(r) {
  return {
    workingTab: [...r.tabs][0],
    save: async (set) => {
      await saveSet(set);
      chrome.runtime.sendMessage({ type: 'harplus:set-progress', setId: set.id }).catch(() => {});
    },
    openTab: async (url) => {
      const t = await chrome.tabs.create({ windowId: r.windowId, url, active: true });
      r.tabs.add(t.id);
      return t.id;
    },
    closeTab: (tabId) => {
      r.tabs.delete(tabId); // closed by the round itself: not a reason to stop
      return chrome.tabs.remove(tabId).catch(() => {});
    },
    navigate,
    capture: async (tabId, settings) => {
      failedTabs.delete(tabId);
      const url = chrome.runtime.getURL(`ui/reading.html?capture=${tabId}&close=1`);
      r.progressTab = await chrome.tabs.create({ windowId: r.windowId, url, active: false }).then((t) => t.id, () => null);
      const id = await capture(tabId, { ...settings, progressTab: r.progressTab ?? undefined });
      readingTabs.set(id, tabId);
      return id;
    },
    analysisDone,
    abandon: async () => {
      cancelNavigates('Round site abandoned');
      if (r.progressTab != null) await chrome.tabs.remove(r.progressTab).catch(() => {});
      r.progressTab = null;
    },
    busy: (tabId) => isBusy(tabId) || starting.has(tabId),
    stopped: () => r.stop,
    gone: () => getSet(r.setId).then((s) => !s, () => false),
    now: Date.now,
  };
}

async function recordSet(set, r) {
  try {
    await runRound(set, roundDeps(r));
  } catch {
    // The set could not be saved: the stored round stays "running" and reads as incomplete once `round` clears.
  } finally {
    round = null;
    cancelNavigates('Round ended');
    for (const w of [...analysisWaits.values()]) w.settle('error');
    finishedReadings.clear();
    failedTabs.clear();
    readingTabs.clear();
    chrome.runtime.sendMessage({ type: 'harplus:set-progress', setId: set.id }).catch(() => {});
    // The compare tab opened at the start already shows the result: bring it forward rather than open a second one.
    const shown = r.compareTab != null && await chrome.tabs.update(r.compareTab, { active: true }).then((t) => t, () => null);
    if (shown) await chrome.windows.update(shown.windowId, { focused: true }).catch(() => {});
    else await chrome.tabs.create({ windowId: r.windowId, url: setPageUrl(set), active: true }).catch(() => chrome.tabs.create({ url: setPageUrl(set) })).catch(() => {});
  }
}

// A site set has no compare page: its round shows on the library's Sets tab.
const setPageUrl = (set) => (isSiteSet(set)
  ? chrome.runtime.getURL('ui/library.html#sets')
  : chrome.runtime.getURL(`ui/compare.html?set=${encodeURIComponent(set.id)}`));

/** The window the user asked from (the sender's, else the last focused normal one), or null. */
async function originWindow(sender) {
  if (sender?.tab?.windowId != null) return sender.tab.windowId;
  return chrome.windows.getLastFocused({ windowTypes: ['normal'] }).then((w) => w.id, () => null);
}

// The round was cut off (its window or working tab closed): stop, and answer every wait as stopped.
function cutRound() {
  if (!round) return;
  round.stop = true;
  round.cut = true;
  cancelNavigates('Round stopped');
  for (const w of [...analysisWaits.values()]) w.settle('stopped');
}

const handlers = {
  'harplus:record-set': async (m, sender) => {
    if (round) throw new Error('A set is already recording');
    const set = await getSet(m.setId);
    if (round) throw new Error('A set is already recording');
    if (!set) throw new Error('This set no longer exists');
    if (!set.urls?.length) throw new Error('This set has no URLs to record');
    const r = { setId: set.id, windowId: null, tabs: new Set(), stop: false, cut: false, progressTab: null, compareTab: null };
    round = r; // claimed before the next await, so a second request is refused
    let origin = null;
    try {
      origin = await originWindow(sender);
      const win = await chrome.windows.create({ url: 'about:blank', focused: true, type: 'normal' });
      r.windowId = win.id;
      r.tabs.add(win.tabs[0].id);
    } catch (e) {
      round = null;
      throw e;
    }
    // The progress card, in the window the user came from, while the recording window works.
    if (origin != null && origin !== r.windowId) {
      r.compareTab = await chrome.tabs.create({ windowId: origin, url: setPageUrl(set), active: true }).then((t) => t.id, () => null);
    }
    recordSet(set, r);
    return { started: true };
  },
  'harplus:stop-set': (m) => {
    if (round && (m.setId == null || m.setId === round.setId)) {
      round.stop = true;
      cancelNavigates('Round stopped');
    }
    return { stopping: !!round?.stop };
  },
  'harplus:set-status': () => ({ running: round?.setId ?? null }),
  'harplus:capture': (m) => { assertIdle(m.tabId); capture(m.tabId, m.options).catch(() => {}); return { started: true }; },
  'harplus:record-start': async (m) => { await record(m.tabId, m.options); return { recording: true }; },
  'harplus:record-stop': (m) => {
    if (starting.has(m.tabId)) throw new Error('Already capturing this tab');
    if (!isRecording(m.tabId)) throw new Error('This tab is not being recorded');
    stop(m.tabId).catch(() => {});
    return { stopping: true };
  },
  'harplus:status': (m) => ({ busy: isBusy(m.tabId), recording: isRecording(m.tabId), status: status.get(m.tabId) || null }),
  // Are this reading's views still being taken? A restarted worker has no status, so it answers false.
  // (The views patch is saved before the capture session ends, so "not busy" means the patch is stored or never coming.)
  'harplus:views-alive': (m) => ({ alive: [...status].some(([tabId, s]) => s.readingId === m.readingId && isBusy(tabId)) }),
  // Is anything still finishing this reading's analysis? Paused lookups (reading tab closed) and a restarted worker say no.
  'harplus:analysing': (m) => ({ alive: [...status.values()].some((s) => s.readingId === m.readingId && !s.paused && (s.stage === 'analyzing' || s.stage === 'views')) }),
  'harplus:analysis': async (m, sender) => {
    if (m.tabId == null) return { ok: false };
    analysisReported(m);
    if (m.stage === 'done') {
      report(m.tabId, 'done', { readingId: m.readingId, text: 'Reading complete' });
      if (!removed.has(m.tabId)) {
        clearBadgeTimer(m.tabId);
        badgeTimers.set(m.tabId, setTimeout(() => { badgeTimers.delete(m.tabId); badge(m.tabId, ''); }, 5000));
      }
      const settings = await getSettings();
      const pt = sender?.tab?.id ?? status.get(m.tabId)?.progressTabId;
      const inRound = round?.tabs.has(m.tabId); // a list recording never brings reading tabs forward
      if (settings.ui.openWhenDone && pt != null && !inRound) {
        chrome.tabs.update(pt, { active: true }).catch(() => {});
        chrome.tabs.get(pt).then((t) => chrome.windows.update(t.windowId, { focused: true })).catch(() => {});
      }
    } else {
      report(m.tabId, m.stage === 'error' ? 'error' : 'plugin', m.text || '');
    }
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!sender?.id || sender.id !== chrome.runtime.id) return false;
  const h = handlers[msg?.type];
  if (!h) return false;
  Promise.resolve().then(() => h(msg, sender)).then(reply, (e) => reply({ error: e.message }));
  return true;
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'take-reading' && tab?.id != null) capture(tab.id).catch(() => {});
});

// Closing the recording window stops the round; waits for readings in it would never be answered.
chrome.windows.onRemoved.addListener((windowId) => {
  if (round && round.windowId === windowId) cutRound();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  // Closing the working tab stops the round too, so later sites don't fail on a missing tab.
  if (round?.tabs.has(tabId)) { round.tabs.delete(tabId); cutRound(); }
  if (round?.compareTab === tabId) round.compareTab = null;
  clearBadgeTimer(tabId);
  if (removed.size >= 1000) removed.delete(removed.values().next().value);
  removed.add(tabId);
  status.delete(tabId);
  discard(tabId);
  // The reading tab closed mid-lookups: nobody will report back, so don't leave the badge on LOOK.
  for (const [srcTab, s] of status) {
    if (s.progressTabId !== tabId || s.stage !== 'analyzing' && s.stage !== 'views') continue;
    const text = 'Lookups paused — open the reading to finish';
    status.set(srcTab, { ...s, text, paused: true, at: Date.now() });
    badge(srcTab, '');
    chrome.action.setTitle({ tabId: srcTab, title: `HARgus — ${text}` }).catch(() => {});
  }
});

// Handy from the service-worker console: harplus.capture(tabId, { device: 'mobile' })
globalThis.harplus = { capture, record, stop, status };
globalThis.hargus = globalThis.harplus;
