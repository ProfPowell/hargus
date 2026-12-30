import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForViews, settleViewsAfterFailure, persistAndCleanup } from '../extension/core/views-wait.js';

const bus = () => {
  const subs = new Set();
  return { subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); }, emit: (m) => subs.forEach((f) => f(m)), size: () => subs.size };
};

test('patch already stored before waiting → resolves at once (Review Focus 1)', async () => {
  const b = bus();
  const r = await waitForViews({ fromStore: async () => ({ id: 'r1', capture: {} }), subscribe: b.subscribe, timeoutMs: 1000 });
  assert.equal(r.patch.id, 'r1');
  assert.equal(b.size(), 0, 'listener removed');
});

test('views message → reads the store', async () => {
  const b = bus();
  let stored = null;
  const p = waitForViews({ fromStore: async () => stored, subscribe: b.subscribe, timeoutMs: 1000 });
  await new Promise((r) => setTimeout(r, 10));
  stored = { id: 'r1' };
  b.emit({ kind: 'views' });
  assert.equal((await p).patch.id, 'r1');
});

test('capture error → synthetic skipped patch', async () => {
  const b = bus();
  const p = waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 1000 });
  await new Promise((r) => setTimeout(r, 10));
  b.emit({ kind: 'error', text: 'Debugger detached' });
  const { patch } = await p;
  assert.deepEqual(patch.capture.viewsSkipped, [{ view: 'all', reason: 'views did not finish: Debugger detached' }]);
});

test('deadline → synthetic skipped patch', async () => {
  const b = bus();
  const { patch } = await waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 30 });
  assert.match(patch.capture.viewsSkipped[0].reason, /timed out/);
  assert.equal(b.size(), 0);
});

test('abort → resolves aborted without a patch, subscription removed', async () => {
  const b = bus();
  const ac = new AbortController();
  const p = waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 60000, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(b.size(), 1);
  ac.abort();
  const r = await p;
  assert.equal(r.reason, 'aborted');
  assert.equal(r.patch, null);
  assert.equal(b.size(), 0);
});

test('already-aborted signal → resolves aborted at once', async () => {
  const b = bus();
  const ac = new AbortController();
  ac.abort();
  const r = await waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 60000, signal: ac.signal });
  assert.equal(r.reason, 'aborted');
  assert.equal(b.size(), 0);
});

test('isAlive false and no patch → gives up quickly: capture is no longer running', async () => {
  const b = bus();
  const t0 = Date.now();
  const r = await waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 5000, pollMs: 10, isAlive: async () => false });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.patch.capture.viewsSkipped[0].reason, 'views did not finish: capture is no longer running');
  assert.equal(b.size(), 0);
});

test('isAlive false but the patch just landed → the store is checked once more', async () => {
  const b = bus();
  let stored = null;
  const r = await waitForViews({
    fromStore: async () => stored, subscribe: b.subscribe, timeoutMs: 5000, pollMs: 10,
    isAlive: async () => { stored = { id: 'late' }; return false; },
  });
  assert.equal(r.patch.id, 'late');
});

test('isAlive true → not given up at timeoutMs; resolves when the patch appears', async () => {
  const b = bus();
  let stored = null;
  setTimeout(() => { stored = { id: 'slow' }; }, 150);
  const r = await waitForViews({ fromStore: async () => stored, subscribe: b.subscribe, timeoutMs: 40, pollMs: 10, isAlive: async () => true });
  assert.equal(r.patch.id, 'slow');
});

test('isAlive true forever → gives up at hardMs', async () => {
  const b = bus();
  const t0 = Date.now();
  const r = await waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 40, pollMs: 10, hardMs: 150, isAlive: async () => true });
  const took = Date.now() - t0;
  assert.ok(took >= 140 && took < 1000, `took ${took}`);
  assert.equal(r.reason, 'timeout');
  assert.match(r.patch.capture.viewsSkipped[0].reason, /gave up/);
});

test('isAlive throws → treated as alive-unknown: waits until timeoutMs', async () => {
  const b = bus();
  const t0 = Date.now();
  const r = await waitForViews({ fromStore: async () => null, subscribe: b.subscribe, timeoutMs: 80, pollMs: 10, isAlive: async () => { throw new Error('no receiver'); } });
  const took = Date.now() - t0;
  assert.ok(took >= 75 && took < 1000, `took ${took}`);
  assert.match(r.patch.capture.viewsSkipped[0].reason, /timed out/);
});

const pending = () => ({ log: { _harplus: { screenshots: [{ id: 'a' }], capture: { viewsPending: true } } } });

test('settleViewsAfterFailure: patch exists → merged, pending cleared', async () => {
  const r = pending();
  await settleViewsAfterFailure(r, async () => ({ screenshots: [{ id: 'b' }], capture: { viewsMs: 5 }, warnings: [] }));
  const hp = r.log._harplus;
  assert.deepEqual(hp.screenshots.map((s) => s.id), ['a', 'b']);
  assert.equal(hp.capture.viewsPending, undefined);
  assert.equal(hp.capture.viewsMs, 5);
});

test('settleViewsAfterFailure: no patch → skipped recorded, pending cleared', async () => {
  const r = pending();
  await settleViewsAfterFailure(r, async () => null);
  const c = r.log._harplus.capture;
  assert.equal(c.viewsPending, undefined);
  assert.deepEqual(c.viewsSkipped, [{ view: 'all', reason: 'analysis failed before the views arrived' }]);
});

test('settleViewsAfterFailure: getPatch throws → treated as no patch', async () => {
  const r = pending();
  await settleViewsAfterFailure(r, async () => { throw new Error('idb'); });
  const c = r.log._harplus.capture;
  assert.equal(c.viewsPending, undefined);
  assert.equal(c.viewsSkipped[0].view, 'all');
});

test('settleViewsAfterFailure: not pending → untouched, store not read', async () => {
  const r = { log: { _harplus: { screenshots: [], capture: {} } } };
  let called = false;
  await settleViewsAfterFailure(r, async () => { called = true; return null; });
  assert.equal(called, false);
  assert.deepEqual(r.log._harplus.capture, {});
});

test('persistAndCleanup: save resolves → cleanup runs, resolves true', async () => {
  const calls = [];
  const ok = await persistAndCleanup(async () => { calls.push('save'); }, async () => { calls.push('cleanup'); });
  assert.equal(ok, true);
  assert.deepEqual(calls, ['save', 'cleanup']);
});

test('persistAndCleanup: save rejects → no cleanup, resolves false', async () => {
  let cleaned = false;
  const ok = await persistAndCleanup(async () => { throw new Error('quota'); }, async () => { cleaned = true; });
  assert.equal(ok, false);
  assert.equal(cleaned, false);
});

test('persistAndCleanup: cleanup failure does not make the save count as failed', async () => {
  const ok = await persistAndCleanup(async () => {}, async () => { throw new Error('idb'); });
  assert.equal(ok, true);
});

import { readFileSync } from 'node:fs';
import { isProgressErrorForReading, mergeLatestAnnotations, decodePluginHash } from '../extension/ui/reading.js';
import { validateRemoteUrl } from '../extension/ui/options.js';
import { getIn, setIn } from '../extension/ui/paths.js';

test('reading.js: isProgressErrorForReading guards by readingId and tabId', () => {
  assert.equal(isProgressErrorForReading({ type: 'harplus:progress', tabId: 7, stage: 'error', readingId: 'r1' }, 7, 'r1'), true);
  assert.equal(isProgressErrorForReading({ type: 'harplus:progress', tabId: 7, stage: 'error' }, 7, 'r1'), true, 'legacy message without readingId');
  assert.equal(isProgressErrorForReading({ type: 'harplus:progress', tabId: 7, stage: 'error', readingId: 'other' }, 7, 'r1'), false, 'different capture on same tab ignored');
  assert.equal(isProgressErrorForReading({ type: 'harplus:progress', tabId: 8, stage: 'error', readingId: 'r1' }, 7, 'r1'), false, 'different tab ignored');
  assert.equal(isProgressErrorForReading({ type: 'harplus:progress', tabId: 7, stage: 'analyzing', readingId: 'r1' }, 7, 'r1'), false);
  assert.equal(isProgressErrorForReading({ type: 'harplus:progress', tabId: null, stage: 'error' }, null, 'r1'), false);
});

test('reading.js: decodePluginHash handles valid hashes and never throws on malformed percent-encoding', () => {
  assert.equal(decodePluginHash('#pd-a11y-basics'), 'pd-a11y-basics');
  assert.equal(decodePluginHash('#p-css'), 'p-css');
  assert.equal(decodePluginHash('#pd-my%20plugin'), 'pd-my plugin');
  assert.equal(decodePluginHash('#overview'), null);
  assert.equal(decodePluginHash('#%E0%A4%A'), null);
  assert.equal(decodePluginHash('#pd-%ZZ'), null);
});

test('reading.js: mergeLatestAnnotations preserves notes and tags edited in another tab', () => {
  const target = { log: { _harplus: { notes: 'old', tags: ['a'] } } };
  const latest = { log: { _harplus: { notes: 'updated', tags: ['b', 'c'] } } };
  mergeLatestAnnotations(target, latest);
  assert.equal(target.log._harplus.notes, 'updated');
  assert.deepEqual(target.log._harplus.tags, ['b', 'c']);
  assert.notEqual(target.log._harplus.tags, latest.log._harplus.tags);
  mergeLatestAnnotations(target, null);
  assert.equal(target.log._harplus.notes, 'updated');
});

test('reading.js: prunes orphaned patches, handles wait timeout, reloads on rerun, and wraps I/O in try/catch', () => {
  const src = readFileSync(new URL('../extension/ui/reading.js', import.meta.url), 'utf8');
  assert.match(src, /if \(hp\(\)\.analysis === 'done'\)\s*\{?\s*deleteViewsPatch\(id\)\.catch/);
  assert.match(src, /if \(!resolved\) \{[\s\S]*?prog\.waitTimedOut = true;[\s\S]*?paintProgress\(\);[\s\S]*?return;/);
  assert.match(src, /#rerun'\)[\s\S]*?const latest = await getReading\(id\)\.catch\(\(\) => null\);[\s\S]*?if \(latest\) reading = latest;/);
  assert.match(src, /async function copyToClipboard[\s\S]*?try \{[\s\S]*?navigator\.clipboard\.writeText[\s\S]*?catch \{[\s\S]*?toast\('Copy failed'\)/);
  assert.match(src, /notes-form[\s\S]*?try \{[\s\S]*?await saveReading\(reading\);[\s\S]*?catch \(err\) \{[\s\S]*?toast\(/);
  assert.match(src, /#delete'\)[\s\S]*?try \{[\s\S]*?await deleteReading\(id\);[\s\S]*?catch \(err\) \{[\s\S]*?toast\(/);
});

test('options.js: validateRemoteUrl requires https except loopback hosts', () => {
  assert.equal(validateRemoteUrl('https://plugin.example.com/run').ok, true);
  assert.equal(validateRemoteUrl('http://localhost:8787/').ok, true);
  assert.equal(validateRemoteUrl('http://LOCALHOST/hook').ok, true);
  assert.equal(validateRemoteUrl('http://127.0.0.1:8787/run').ok, true);
  assert.equal(validateRemoteUrl('http://[::1]:8787/').ok, true);

  for (const bad of [
    'http://example.com/plugin',
    'http://10.0.0.5:8787/',
    'http://localhost.evil.com/',
    'http://127.0.0.1.evil.com/',
    'http://0.0.0.0:8787/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/x',
    'not a url',
    '',
  ]) {
    const res = validateRemoteUrl(bad);
    assert.equal(res.ok, false, `rejects ${bad}`);
    assert.ok(res.error && res.error.length > 0, `provides error message for ${bad}`);
  }
  assert.match(validateRemoteUrl('http://example.com/plugin').error, /https:\/\//);

  const html = readFileSync(new URL('../extension/ui/options.html', import.meta.url), 'utf8');
  assert.match(html, /id="remote-error"[^>]*role="alert"/);

  const src = readFileSync(new URL('../extension/ui/options.js', import.meta.url), 'utf8');
  assert.match(src, /function disarmWipe\(btn\)[\s\S]*?clearTimeout\(wipeTimer\);[\s\S]*?delete btn\.dataset\.armed;[\s\S]*?btn\.textContent = 'Delete all readings';/);
  assert.match(src, /disarmWipe\(btn\);[\s\S]*?await deleteAll\(\);/);
});

test('paths.js: getIn and setIn reject __proto__, constructor, and prototype segments', () => {
  const target = { nested: { a: 1 }, list: [{ enabled: true }] };
  assert.equal(getIn(target, 'nested.a'), 1);
  assert.equal(getIn(target, 'list.0.enabled'), true);
  assert.equal(getIn(target, '__proto__'), undefined);
  assert.equal(getIn(target, 'nested.__proto__'), undefined);
  assert.equal(getIn(target, 'constructor'), undefined);
  assert.equal(getIn(target, 'constructor.prototype'), undefined);
  assert.equal(getIn(target, 'prototype'), undefined);
  assert.equal(getIn(target, 'toString'), undefined);

  setIn(target, '__proto__.polluted', true);
  setIn(target, 'nested.__proto__.polluted', true);
  setIn(target, 'constructor.prototype.polluted', true);
  setIn(target, 'nested.constructor.polluted', true);
  setIn(target, 'prototype.polluted', true);
  setIn(target, 'a.prototype.b', true);
  assert.equal(({}).polluted, undefined, 'Object.prototype must not be polluted');
  assert.equal(Object.hasOwn(target, 'a'), false, 'partial path not created when forbidden segment present');

  setIn(target, 'list.0.enabled', false);
  assert.equal(target.list[0].enabled, false);
});
