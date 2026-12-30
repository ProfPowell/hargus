import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remotePlugin, assertRemoteUrl } from '../extension/plugins/remote.js';
import { createReading, makeTarget } from '../extension/core/harplus.js';
import { runPlugins } from '../extension/core/plugin-host.js';

const sampleReading = () => createReading({
  entries: [],
  target: makeTarget('https://www.example.com/', 'Example', 'https://www.example.com/'),
});

test('assertRemoteUrl accepts https:// and loopback http://, rejects plaintext remote and non-http(s)', () => {
  for (const ok of ['https://hooks.example.com/plugin', 'http://localhost:8787/', 'http://127.0.0.1:8787/hook', 'http://[::1]:8787/hook']) {
    assert.equal(assertRemoteUrl(ok), new URL(ok).href, ok);
  }
  for (const bad of ['http://hooks.example.com/plugin', 'http://10.0.0.1:8787/', 'http://192.168.1.10/', 'http://[::ffff:127.0.0.1]/', 'file:///etc/passwd', 'javascript:alert(1)', 'not-a-url']) {
    assert.throws(() => assertRemoteUrl(bad), /https:\/\/|Invalid remote plugin URL/, bad);
  }
});

test('remotePlugin throws clearly on plaintext non-loopback URLs without making any network call', async () => {
  let called = false;
  const p = remotePlugin({ id: 'insecure', name: 'Insecure', url: 'http://hooks.example.com/plugin' });
  const reading = sampleReading();
  await assert.rejects(
    () => p.run(reading, {
      target: reading.log._harplus.target,
      fetchJSON: async () => { called = true; return {}; },
    }),
    /https:\/\//,
  );
  assert.equal(called, false);

  // Via runPlugins, an invalid remote plugin records an error without crashing other plugins.
  await runPlugins(reading, [p], {
    phases: ['enrich'],
    fetch: async () => { called = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(called, false);
  assert.equal(reading.log._harplus.plugins['remote:insecure'].status, 'error');
  assert.match(reading.log._harplus.plugins['remote:insecure'].error, /https:\/\//);
});

test('remotePlugin passes redirect: "error" when sending an Authorization: Bearer token', async () => {
  const seen = [];
  const pAuth = remotePlugin({ id: 'auth', name: 'Auth', url: 'https://hooks.example.com/plugin', token: 'secret-tok' });
  const pAnon = remotePlugin({ id: 'anon', name: 'Anon', url: 'http://[::1]:8787/plugin' });
  const reading = sampleReading();
  const fetchJSON = async (url, init) => {
    seen.push({ url, init });
    return { data: { ok: true }, summary: [], findings: [] };
  };

  await pAuth.run(reading, { target: reading.log._harplus.target, fetchJSON });
  await pAnon.run(reading, { target: reading.log._harplus.target, fetchJSON });

  assert.equal(seen[0].url, 'https://hooks.example.com/plugin');
  assert.equal(seen[0].init.headers.authorization, 'Bearer secret-tok');
  assert.equal(seen[0].init.redirect, 'error');

  assert.equal(seen[1].url, 'http://[::1]:8787/plugin');
  assert.equal(seen[1].init.headers.authorization, undefined);
  assert.equal(seen[1].init.redirect, undefined);
});
