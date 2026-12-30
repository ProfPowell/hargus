import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReading, makeTarget } from '../extension/core/harplus.js';
import { profileFromSettings } from '../extension/core/score.js';

/** Minimal in-memory IndexedDB fake with hooks for onclose, onblocked, abort(null), and tx counting. */
function makeFakeIDB() {
  const stores = new Map([['readings', new Map()], ['index', new Map()], ['patches', new Map()], ['sets', new Map()]]);
  let openCalls = 0;
  let indexWriteTxs = 0;
  let failPutId = null;
  let abortNullNext = false;
  let blockNext = false;
  let lastDb = null;
  let lastOpenReq = null;

  const makeReq = (fn) => {
    const req = {};
    queueMicrotask(() => {
      try { req.result = fn(); req.onsuccess?.(); } catch (e) { req.error = e; req.onerror?.(); }
    });
    return req;
  };

  const makeDb = () => {
    const d = {
      closed: 0,
      close() { this.closed++; },
      objectStoreNames: { contains: (n) => stores.has(n) },
      createObjectStore(n) { if (!stores.has(n)) stores.set(n, new Map()); return { createIndex() {} }; },
      transaction(names, mode = 'readonly') {
        const list = Array.isArray(names) ? names : [names];
        if (mode === 'readwrite' && list.includes('index')) indexWriteTxs++;
        let errored = null;
        let aborted = false;
        const tx = {
          error: null,
          objectStore(name) {
            const map = stores.get(name);
            return {
              put(val) {
                if (name === 'index' && failPutId && val.id === failPutId) errored = new Error('put failed');
                else map.set(val.id, structuredClone(val));
              },
              get: (k) => makeReq(() => (map.has(k) ? structuredClone(map.get(k)) : undefined)),
              getAll: () => makeReq(() => [...map.values()].map((v) => structuredClone(v))),
              getAllKeys: () => makeReq(() => [...map.keys()]),
              delete(k) { map.delete(k); },
              clear() { map.clear(); },
            };
          },
        };
        queueMicrotask(() => {
          if (abortNullNext) {
            abortNullNext = false;
            tx.error = null;
            tx.onabort?.();
            return;
          }
          if (errored) {
            tx.error = errored;
            tx.onerror?.();
            return;
          }
          if (!aborted) tx.oncomplete?.();
        });
        return tx;
      },
    };
    return d;
  };

  const indexedDB = {
    open() {
      openCalls++;
      const req = {};
      lastOpenReq = req;
      const shouldBlock = blockNext;
      blockNext = false;
      queueMicrotask(() => {
        const d = makeDb();
        req.result = d;
        if (shouldBlock) {
          req.onblocked?.();
          // Simulate late onsuccess firing after other tab unblocks the upgrade!
          queueMicrotask(() => { req.onsuccess?.(); });
          return;
        }
        lastDb = d;
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    indexedDB,
    stores,
    get openCalls() { return openCalls; },
    get indexWriteTxs() { return indexWriteTxs; },
    resetIndexWriteTxs() { indexWriteTxs = 0; },
    setFailPutId(id) { failPutId = id; },
    abortNullOnce() { abortNullNext = true; },
    blockOnce() { blockNext = true; },
    get lastDb() { return lastDb; },
    get lastOpenReq() { return lastOpenReq; },
  };
}

test('#12: store.js handles onblocked handle leak, d.onclose reopen, null tx.error abort, and batched/isolated rescoreAll & listReadings', async () => {
  const prevIDB = globalThis.indexedDB;
  const prevChrome = globalThis.chrome;
  const fake = makeFakeIDB();
  globalThis.indexedDB = fake.indexedDB;
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  try {
    const store = await import(`../extension/browser/store.js?t=${Date.now()}`);

    // 1. onblocked followed by late onsuccess closes the leaked DB handle.
    fake.blockOnce();
    await assert.rejects(store.listReadings(), /blocked by another open HARgus page/);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fake.lastOpenReq.result.closed, 1, 'late onsuccess after onblocked closes leaked db handle');

    // 2. Normal open + d.onclose resets cached connection so next call reopens.
    await store.listReadings();
    const firstOpenCount = fake.openCalls;
    fake.lastDb.onclose();
    await store.listReadings();
    assert.equal(fake.openCalls, firstOpenCount + 1, 'd.onclose cleared opening so next call reopened');

    // 3. Aborted transaction with tx.error === null rejects with an Error (never null).
    fake.abortNullOnce();
    await assert.rejects(store.saveSet({ id: 's1', name: 'x' }), /IndexedDB transaction aborted/);

    // 4. listReadings migration batches writes and isolates a corrupt reading.
    const r1 = createReading({ target: makeTarget('https://a.test/'), capture: { startedAt: '2026-01-01T00:00:00Z' } });
    const r2 = createReading({ target: makeTarget('https://b.test/'), capture: { startedAt: '2026-01-02T00:00:00Z' } });
    const r3 = createReading({ target: makeTarget('https://c.test/'), capture: { startedAt: '2026-01-03T00:00:00Z' } });
    r1.log._harplus.id = 'r1';
    r2.log._harplus.id = 'r2';
    r3.log._harplus.id = 'r3';
    fake.stores.get('readings').set('r1', { id: 'r1', har: r1 });
    fake.stores.get('readings').set('r2', { id: 'r2', har: { broken: true } }); // corrupt har -> indexRecord throws
    fake.stores.get('readings').set('r3', { id: 'r3', har: r3 });
    fake.stores.get('index').set('r1', { id: 'r1', capturedAt: '2026-01-01T00:00:00Z' }); // missing profile
    fake.stores.get('index').set('r2', { id: 'r2', capturedAt: '2026-01-02T00:00:00Z' }); // missing profile
    fake.stores.get('index').set('r3', { id: 'r3', capturedAt: '2026-01-03T00:00:00Z' }); // missing profile

    fake.resetIndexWriteTxs();
    const listed = await store.listReadings();
    assert.equal(listed.length, 3, 'all 3 readings returned despite 1 corrupt reading');
    assert.equal(fake.indexWriteTxs, 1, 'valid migrated index records written in one batched tx');
    assert.ok(fake.stores.get('index').get('r1').profile, 'r1 migrated');
    assert.ok(fake.stores.get('index').get('r3').profile, 'r3 migrated');

    // 5. rescoreAll batches index writes, isolates corrupt readings and per-item put failures.
    fake.resetIndexWriteTxs();
    const progress = [];
    const count = await store.rescoreAll(profileFromSettings({ scoring: { profile: 'content' } }), (n, tot) => progress.push([n, tot]));
    assert.equal(count, 2, '2 valid readings rescored, 1 corrupt skipped');
    assert.equal(fake.indexWriteTxs, 1, 'rescoreAll batched into 1 readwrite tx');
    assert.deepEqual(progress, [[2, 3]]);

    // 6. When a batch put fails on one record, fallback isolates it so the other valid record still commits.
    fake.setFailPutId('r1');
    const count2 = await store.rescoreAll(profileFromSettings({ scoring: { profile: 'webapp' } }));
    fake.setFailPutId(null);
    assert.equal(count2, 1, 'r3 still rescored when r1 put failed');
    assert.equal(fake.stores.get('index').get('r3').profile, 'webapp');
  } finally {
    if (prevIDB === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = prevIDB;
    if (prevChrome === undefined) delete globalThis.chrome; else globalThis.chrome = prevChrome;
  }
});
