import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, merge, getSettings, updateSettings } from '../extension/browser/settings.js';

test('#21: merge skips __proto__, constructor, and prototype at top and nested levels', () => {
  const payload = JSON.parse('{"__proto__":{"polluted":"top"},"constructor":{"prototype":{"polluted":"ctor"}},"prototype":{"polluted":"proto"},"capture":{"scroll":false},"plugins":{"x":{"__proto__":{"polluted":"nested"},"enabled":true}}}');
  const out = merge(DEFAULTS, payload);
  assert.equal(({}).polluted, undefined, 'Object.prototype not polluted');
  assert.equal(Object.hasOwn(out, '__proto__'), false);
  assert.equal(Object.hasOwn(out, 'constructor'), false);
  assert.equal(Object.hasOwn(out, 'prototype'), false);
  assert.equal(Object.hasOwn(out.plugins.x, '__proto__'), false);
  assert.equal(out.capture.scroll, false);
  assert.equal(out.plugins.x.enabled, true);
});

test('#14: updateSettings serializes rapid concurrent updates and recovers after errors', async () => {
  const prevChrome = globalThis.chrome;
  let stored = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return { settings: stored ? structuredClone(stored) : undefined };
        },
        set: async ({ settings }) => {
          await new Promise((r) => setTimeout(r, 10));
          stored = structuredClone(settings);
        },
      },
    },
  };
  try {
    const p1 = updateSettings((s) => { s.capture.scroll = false; });
    const p2 = updateSettings((s) => { s.capture.fullPage = false; });
    const p3 = updateSettings(() => { throw new Error('bad toggle'); });
    const p4 = updateSettings((s) => { s.ui.openWhenDone = false; });

    await p1;
    await p2;
    await assert.rejects(p3, /bad toggle/);
    await p4;

    const final = await getSettings();
    assert.equal(final.capture.scroll, false, 'first update preserved');
    assert.equal(final.capture.fullPage, false, 'second update preserved');
    assert.equal(final.ui.openWhenDone, false, 'update after error still ran');
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome; else globalThis.chrome = prevChrome;
  }
});
