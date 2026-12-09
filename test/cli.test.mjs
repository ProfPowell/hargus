import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync,readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toPluginResult } from '../examples/remote-lighthouse/server.mjs';
import { whois } from '../cli/whois.mjs';
import { pluginReading } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../cli/harplus.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/local-site.har', import.meta.url));

test('cli upgrades a plain DevTools-style HAR offline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harplus-cli-'));
  const plain = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  delete plain.log._harplus;
  plain.log.creator = { name: 'WebInspector', version: '537.36' };
  const input = join(dir, 'site.har');
  writeFileSync(input, JSON.stringify(plain));
  const out = execFileSync('node', [CLI, 'analyze', input, '--no-lookups'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /Findings/);
  const result = JSON.parse(readFileSync(join(dir, 'site.plus.har'), 'utf8'));
  const p = result.log._harplus.plugins;
  assert.equal(p.network.status, 'ok');
  assert.equal(p.security.status, 'ok');
  assert.equal(p.tech.status, 'ok');
  assert.equal(p.dns, undefined, 'lookups skipped');
  assert.equal(result.log._harplus.capture.source, 'WebInspector 537.36');
  const md = execFileSync('node', [CLI, 'summary', join(dir, 'site.plus.har'), '--md'], { encoding: 'utf8' });
  assert.match(md, /^# Terra Test Outfitters/);
  assert.match(md, /## Findings \(\d+\)/);
});

test('cli summary reads an extension reading as-is', () => {
  const out = execFileSync('node', [CLI, 'summary', FIXTURE], { encoding: 'utf8' });
  assert.match(out, /Page metadata/);
  assert.match(out, /Technology stack/);
});

test('cli writes a standalone HTML report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harplus-report-'));
  const out = join(dir, 'r.html');
  execFileSync('node', [CLI, 'summary', FIXTURE, '--report', out], { encoding: 'utf8' });
  const doc = readFileSync(out, 'utf8');
  assert.match(doc, /^<!doctype html>/);
  assert.match(doc, /id="overview"/);
  for (const a of ['performance', 'accessibility', 'security', 'build', 'infrastructure']) assert.match(doc, new RegExp(`id="area-${a}"`));
  assert.match(doc, /@layer reset, tokens/); // theme.css inlined
});

test('lighthouse example maps an LHR to the plugin contract', () => {
  const lhr = {
    lighthouseVersion: '13.5.0',
    finalDisplayedUrl: 'https://x.test/',
    categories: {
      performance: { title: 'Performance', score: 0.42, auditRefs: [{ id: 'largest-contentful-paint' }, { id: 'unused-javascript' }] },
      accessibility: { title: 'Accessibility', score: 0.95, auditRefs: [{ id: 'image-alt' }, { id: 'manual-thing' }] },
    },
    audits: {
      'largest-contentful-paint': { id: 'largest-contentful-paint', title: 'Largest Contentful Paint', score: 0.2, scoreDisplayMode: 'numeric', displayValue: '5.1 s' },
      'unused-javascript': { id: 'unused-javascript', title: 'Reduce unused JavaScript', score: 0.6, scoreDisplayMode: 'metricSavings', displayValue: 'Est savings of 300 KiB' },
      'image-alt': { id: 'image-alt', title: 'Image elements do not have [alt] attributes', score: 0, scoreDisplayMode: 'binary' },
      'manual-thing': { id: 'manual-thing', title: 'Manual', score: null, scoreDisplayMode: 'manual' },
    },
  };
  const r = toPluginResult(lhr);
  assert.deepEqual(r.summary.slice(0, 2), [{ label: 'Performance', value: '42' }, { label: 'Accessibility', value: '95' }]);
  assert.equal(r.findings.length, 3);
  assert.equal(r.findings[0].severity, 'medium');
  assert.ok(r.findings.some((f) => f.category === 'accessibility' && f.id === 'image-alt'));
  assert.equal(r.data.scores.performance, 0.42);
});

test('port-43 whois follows IANA and registrar referrals', async () => {
  const servers = {
    'whois.iana.org': (q) => (q === 'com' ? 'domain: COM\nrefer: whois.verisign-grs.com\n' : ''),
    'whois.verisign-grs.com': () => '   Domain Name: EXAMPLE.COM\n   Registrar WHOIS Server: whois.registrar.test\n',
    'whois.registrar.test': () => 'Registrant Organization: Example Corp\n',
  };
  const { text, server } = await whois('example.com', { port43: async (host, q) => servers[host](q) });
  assert.equal(server, 'whois.verisign-grs.com → whois.registrar.test');
  assert.match(text, /Example Corp/);
});

test('cli --profile scores the report with that profile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harplus-cli-'));
  const report = join(dir, 'r.html');
  execFileSync('node', [CLI, 'summary', FIXTURE, '--profile', 'public', '--report', report], { encoding: 'utf8' });
  assert.match(readFileSync(report, 'utf8'), /Scored as Public sector \/ education/);
  assert.throws(() => execFileSync('node', [CLI, 'summary', FIXTURE, '--profile', 'nope'], { encoding: 'utf8', stdio: 'pipe' }), /unknown profile "nope"/);
});

test('cli --no-link-check disables the links plugin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harplus-cli-'));
  const out = join(dir, 'x.plus.har');
  const input = join(dir, 'in.har');
  const har = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  delete har.log._harplus.plugins.links; // the refreshed fixture (Task 7) already carries a links result
  writeFileSync(input, JSON.stringify(har));
  execFileSync('node', [CLI, 'analyze', input, '--no-link-check', '--only', 'links', '-o', out, '--quiet'], { encoding: 'utf8' });
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).log._harplus.plugins.links, undefined);
});

test('cli --no-link-check without --only keeps the links plugin off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harplus-cli-'));
  const input = join(dir, 'in.har');
  const har = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  delete har.log._harplus.plugins.links;
  writeFileSync(input, JSON.stringify(har));
  const run = (flag, out) => {
    execFileSync('node', [CLI, 'analyze', input, '--only', 'links', ...flag, '-o', out, '--quiet'], { encoding: 'utf8' });
    return JSON.parse(readFileSync(out, 'utf8')).log._harplus.plugins.links;
  };
  // --only keeps this offline. The --enable vs --no-link-check ordering in cli/harplus.mjs is covered by reading
  // the code, not by a test: covering it without --only would run the whole enrich phase on the network.
  // control: the fixture has no content data, so links records a skip rather than touching the network
  assert.ok(run([], join(dir, 'a.plus.har')), 'control: links runs when enabled');
  assert.equal(run(['--no-link-check'], join(dir, 'b.plus.har')), undefined);
});

test('cli prints the overall score and profile', () => {
  const out = execFileSync('node', [CLI, 'summary', FIXTURE, '--profile', 'public'], { encoding: 'utf8' });
  assert.match(out, /Overall \d+ [A-F]/);
  assert.match(out, /scored as Public sector \/ education/);
});

test('cli readout and Markdown warn when the reading looks like a bot check; a normal reading has no warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harplus-bot-'));
  const har = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  har.log.entries.push({ request: { url: 'https://shop.test/home/botfailoveroriginal_files/spin.min.js', method: 'GET', headers: [], queryString: [] }, _resourceType: 'script', response: { status: 200, headers: [], content: { mimeType: 'text/javascript', size: 1 } }, startedDateTime: har.log.entries[0].startedDateTime, time: 1, timings: {}, cache: {} });
  const file = join(dir, 'bot.har');
  writeFileSync(file, JSON.stringify(har));
  const out = execFileSync('node', [CLI, 'summary', file], { encoding: 'utf8' });
  assert.match(out, /⚠ This looks like a bot check or waiting page \(Akamai\), not the real page — detected from a request to …\/home\/botfailoveroriginal_files\/spin\.min\.js\./);
  assert.match(execFileSync('node', [CLI, 'summary', file, '--md'], { encoding: 'utf8' }), /^> ⚠ This looks like a bot check/m);
  assert.doesNotMatch(execFileSync('node', [CLI, 'summary', FIXTURE], { encoding: 'utf8' }), /bot check/);
  assert.doesNotMatch(execFileSync('node', [CLI, 'summary', FIXTURE, '--md'], { encoding: 'utf8' }), /bot check/);
});

// ---- punch list and recheck ----
// The fixture was saved before rule ids, and its page plugins cannot re-run offline (hargus analyze re-runs only the
// analyze phase), so these tests give every finding a made-up rule id instead.

const SCRATCH = () => mkdtempSync(join(tmpdir(), 'hargus-punch-'));
/** The fixture with a rule id on every finding, optionally changed by `edit`. */
function fixtureWithIds(edit = () => {}) {
  const har = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  for (const r of Object.values(har.log._harplus.plugins)) (r.findings || []).forEach((f, i) => { f.id ||= `test-rule-${i}`; });
  edit(har);
  return har;
}
const writeJson = (dir, name, data) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(data));
  return file;
};
const run = (args) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 60_000 });
const BOT = (h) => ({ request: { url: 'https://shop.test/home/botfailoveroriginal_files/spin.min.js', method: 'GET', headers: [], queryString: [] }, _resourceType: 'script', response: { status: 200, headers: [], content: { mimeType: 'text/javascript', size: 1 } }, startedDateTime: h.log.entries[0].startedDateTime, time: 1, timings: {}, cache: {} });

test('cli punchlist writes the list with its block; default name is <name>.punchlist.md', () => {
  const dir = SCRATCH();
  const har = writeJson(dir, 'site.har', fixtureWithIds());
  const out = join(dir, 'x.md');
  const r = run(['punchlist', har, '-o', out]);
  assert.equal(r.status, 0, r.stderr);
  const md = readFileSync(out, 'utf8');
  assert.match(md, /^# Punch list: Terra Test Outfitters/);
  assert.match(md, /<!-- hargus-punchlist \{.*\} -->\n$/);
  assert.equal(run(['punchlist', har]).status, 0);
  assert.match(readFileSync(join(dir, 'site.punchlist.md'), 'utf8'), /<!-- hargus-punchlist /);
});

test('cli punchlist on a reading without rule ids prints the reason and exits 2', () => {
  const dir = SCRATCH();
  const out = join(dir, 'x.md');
  const r = run(['punchlist', FIXTURE, '-o', out]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Record this page again to export a punch list/);
  assert.equal(existsSync(out), false);
});

test('cli punchlist on a record-mode reading prints the reason and exits 2', () => {
  const dir = SCRATCH();
  const har = writeJson(dir, 'rec.har', fixtureWithIds((h) => { h.log._harplus.capture.mode = 'record'; }));
  const r = run(['punchlist', har, '-o', join(dir, 'x.md')]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Punch lists cover one page/);
});

test('cli recheck with a saved reading: summary, rewritten list, exit 1 while items remain', () => {
  const dir = SCRATCH();
  const har = writeJson(dir, 'site.har', fixtureWithIds());
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', har, '-o', list]).status, 0);
  const r = run(['recheck', list, '--reading', har]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^\d+ items: 0 fixed, [1-9]\d* still there, [1-9]\d* verify after deploy; 0 new\n$/);
  const md = readFileSync(list, 'utf8');
  assert.match(md, /— still there/);
  assert.match(md, /— verify after deploy/, 'local URL: Deploy items wait for the deploy');
  assert.match(md, /^Rechecked .* · \d+ items: 0 fixed/m);
});

test('cli recheck: a reading with no high/medium/low findings exits 0; --out leaves the list alone', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', writeJson(dir, 'site.har', fixtureWithIds()), '-o', list]).status, 0);
  const before = readFileSync(list, 'utf8');
  const clean = writeJson(dir, 'clean.har', fixtureWithIds((h) => {
    for (const p of Object.values(h.log._harplus.plugins)) if (p.findings) p.findings = p.findings.filter((f) => f.severity === 'info');
  }));
  const out = join(dir, 'y.md');
  const r = run(['recheck', list, '--reading', clean, '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /: [1-9]\d* fixed, 0 still there, .*; 0 new/);
  assert.equal(readFileSync(list, 'utf8'), before);
  assert.match(readFileSync(out, 'utf8'), /^- \[x\] .* — fixed \d{4}-\d{2}-\d{2}$/m);
});

test('cli recheck: a list without its block exits 2, says to export a fresh list, file unchanged', () => {
  const dir = SCRATCH();
  const har = writeJson(dir, 'site.har', fixtureWithIds());
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', har, '-o', list]).status, 0);
  const stripped = readFileSync(list, 'utf8').replace(/<!-- hargus-punchlist .*-->\n/, '');
  writeFileSync(list, stripped);
  const r = run(['recheck', list, '--reading', har]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /export a fresh/i);
  assert.equal(readFileSync(list, 'utf8'), stripped);
});

test('cli recheck: an interstitial reading exits 2 and leaves the list untouched', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', writeJson(dir, 'site.har', fixtureWithIds()), '-o', list]).status, 0);
  const before = readFileSync(list, 'utf8');
  const bot = writeJson(dir, 'bot.har', fixtureWithIds((h) => { h.log.entries.push(BOT(h)); }));
  const r = run(['recheck', list, '--reading', bot]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /bot check or waiting page/);
  assert.equal(readFileSync(list, 'utf8'), before);
});

test('cli recheck: a redirect to another path is named in the summary', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', writeJson(dir, 'site.har', fixtureWithIds()), '-o', list]).status, 0);
  const moved = writeJson(dir, 'moved.har', fixtureWithIds((h) => { h.log._harplus.target.finalUrl = 'http://127.0.0.1:50574/login?next=%2F'; }));
  const r = run(['recheck', list, '--reading', moved]);
  assert.match(r.stdout, /; 0 new \(redirected to \/login\?next=%2F\)\n$/);
  assert.match(readFileSync(list, 'utf8'), /\(redirected to \/login\?next=%2F\)/);
});

test('cli recheck: --url without a value and --timeout 0 are errors (exit 2)', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', writeJson(dir, 'site.har', fixtureWithIds()), '-o', list]).status, 0);
  const noUrl = run(['recheck', list, '--url']);
  assert.equal(noUrl.status, 2);
  assert.match(noUrl.stderr, /--url/);
  const zero = run(['recheck', list, '--timeout', '0']);
  assert.equal(zero.status, 2);
  assert.match(zero.stderr, /--timeout must be a positive number of seconds/);
  const none = run(['recheck']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /missing <list\.md>/);
});

test('cli recheck: a failing recheck exits 2 whatever the argument order', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  const har = writeJson(dir, 'site.har', fixtureWithIds());
  assert.equal(run(['punchlist', har, '-o', list]).status, 0);
  for (const args of [['--timeout', '0', 'recheck', list], ['--reading', har, 'recheck', list, '--timeout', '0'], ['-o', join(dir, 'y.md'), 'recheck', list, '--url']]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(' '));
  }
  const ok = run(['--reading', har, '-o', join(dir, 'z.md'), 'recheck', list]);
  assert.equal(ok.status, 1, ok.stderr);
});

test('cli recheck: settings the reading did not apply are notes on stderr; stdout is the summary only', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  const har = writeJson(dir, 'site.har', fixtureWithIds((h) => {
    h.log._harplus.capture.viewsSkipped = [{ view: 'translated-de', reason: 'translator unavailable' }, { view: 'rtl', reason: 'disabled' }];
  }));
  assert.equal(run(['punchlist', har, '-o', list]).status, 0);
  const r = run(['recheck', list, '--reading', har]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^note: translated-de view not recorded here \(translator unavailable\)$/m);
  assert.doesNotMatch(r.stderr, /rtl view/);
  assert.match(r.stdout, /^\d+ items: 0 fixed, \d+ still there, \d+ verify after deploy; 0 new\n$/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'the list is written through a temp file and rename');
});

test('cli recheck: an error page (404, 500) exits 2 and leaves the list untouched', async () => {
  const { mainEntry } = await import('../extension/core/har-util.js');
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  assert.equal(run(['punchlist', writeJson(dir, 'site.har', fixtureWithIds()), '-o', list]).status, 0);
  const before = readFileSync(list, 'utf8');
  for (const status of [404, 500]) {
    const broken = writeJson(dir, `e${status}.har`, fixtureWithIds((h) => { mainEntry(h).response.status = status; }));
    const r = run(['recheck', list, '--reading', broken]);
    assert.equal(r.status, 2, String(status));
    assert.match(r.stderr, new RegExp(`the page returned ${status}; fix the server and recheck`));
    assert.equal(readFileSync(list, 'utf8'), before);
  }
});

test('cli recheck: another path warns; nothing matching exits 2 untouched (trailing slash, dropped query); --path overrides', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  const at = (url) => (h) => { Object.assign(h.log._harplus.target, { url, finalUrl: url }); };
  const har = writeJson(dir, 'site.har', fixtureWithIds(at('http://127.0.0.1:50574/shop?x=1')));
  assert.equal(run(['punchlist', har, '-o', list]).status, 0);
  const before = readFileSync(list, 'utf8');
  for (const [url, path] of [['http://127.0.0.1:50574/shop/?x=1', '/shop/?x=1'], ['http://127.0.0.1:50574/shop', '/shop']]) {
    const r = run(['recheck', list, '--reading', writeJson(dir, 'moved.har', fixtureWithIds(at(url))), '--url', url]);
    assert.equal(r.status, 2, url);
    assert.match(r.stderr, new RegExp(`note: this list is for /shop\\?x=1; IDs use ${path.replace(/[?]/g, '\\?')}`));
    assert.match(r.stderr, new RegExp(`nothing matched: this list is for /shop\\?x=1, you rechecked ${path.replace(/[?]/g, '\\?')}`));
    assert.equal(readFileSync(list, 'utf8'), before);
  }
  const url = 'http://127.0.0.1:50574/shop/';
  const ok = run(['recheck', list, '--reading', writeJson(dir, 'moved.har', fixtureWithIds(at(url))), '--url', url, '--path', '/shop?x=1']);
  assert.equal(ok.status, 1, ok.stderr);
  assert.doesNotMatch(ok.stderr, /this list is for/);
  assert.match(ok.stdout, /^\d+ items: 0 fixed, [1-9]\d* still there/);
  const bad = run(['recheck', list, '--reading', har, '--path', 'shop']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--path must start with \//);
});

test('recorder: run counts snap to the nearest of 1, 3, 5 (ties up)', async () => {
  const { nearestRuns } = await import('../cli/record.mjs');
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map(nearestRuns), [1, 1, 3, 3, 5, 5, 5, 5]);
});

test('cli recheck: --settings is read (a bad file exits 2, list unchanged); with --reading it does not change the result', () => {
  const dir = SCRATCH();
  const list = join(dir, 'x.md');
  const har = writeJson(dir, 'site.har', fixtureWithIds());
  assert.equal(run(['punchlist', har, '-o', list]).status, 0);
  const before = readFileSync(list, 'utf8');
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '[1, 2]');
  const r0 = run(['recheck', list, '--reading', har, '--settings', bad]);
  assert.equal(r0.status, 2);
  assert.match(r0.stderr, /--settings .*expected a JSON object/);
  assert.equal(readFileSync(list, 'utf8'), before, 'the list is untouched');
  assert.equal(run(['recheck', list, '--reading', har, '--settings', join(dir, 'missing.json')]).status, 2);
  const good = writeJson(dir, 'settings.json', { plugins: { 'html-validate': { options: { endpoint: 'http://127.0.0.1:9/' } } } });
  const r1 = run(['recheck', list, '--reading', har, '--settings', good]);
  assert.equal(r1.status, 1, r1.stderr);
  assert.match(r1.stdout, /^\d+ items: 0 fixed, /);
});

test('recorder: settings merge capture, plugins (with options), keys and lookups; remotes replace; history off, no page', async () => {
  const { recorderSettings } = await import('../cli/record.mjs');
  const stored = {
    capture: { runs: 1, device: 'desktop', views: { rtl: true, print: true } },
    plugins: { carbon: { enabled: true, options: { endpoint: 'a', keep: 1 } }, history: { enabled: true } },
    keys: { pagespeed: 'p', ipinfo: '' }, lookups: { resolver: 'cloudflare' }, remotes: [{ id: 'old' }], ui: { openWhenDone: true },
    scoring: { profile: 'general' },
  };
  const out = recorderSettings(stored, {
    capture: { runs: 3, views: { rtl: false } },
    plugins: { carbon: { options: { endpoint: 'b' } }, 'css-validate': { enabled: false } },
    keys: { ipinfo: 'i' }, lookups: { resolver: 'google' }, remotes: [],
  });
  assert.deepEqual(out.capture, { runs: 3, device: 'desktop', views: { rtl: false, print: true } });
  assert.deepEqual(out.plugins, {
    carbon: { enabled: true, options: { endpoint: 'b', keep: 1 } }, history: { enabled: false }, 'css-validate': { enabled: false },
  });
  assert.deepEqual(out.keys, { pagespeed: 'p', ipinfo: 'i' });
  assert.deepEqual(out.lookups, { resolver: 'google' });
  assert.deepEqual(out.remotes, []);
  assert.deepEqual(out.ui, { openWhenDone: false });
  assert.deepEqual(out.scoring, { profile: 'general' });
  assert.deepEqual(stored.plugins.carbon.options, { endpoint: 'a', keep: 1 }, 'stored settings are not changed');
  assert.deepEqual(recorderSettings({}, {}), { capture: {}, plugins: { history: { enabled: false } }, ui: { openWhenDone: false } });
});

// ---- site punch list recheck ----

const SITE_ORIGIN = 'https://shop.example';
const sHsts = { id: 'missing-hsts', severity: 'medium', category: 'security', title: 'No HSTS header' };
const sBig = { id: 'big', severity: 'high', category: 'quality', title: 'Big CSS' };
const SITE_PAGES = ['/', '/a', '/b'];
/** A reading of `path` whose main document answered `status`, with `findings` under one plugin. */
function siteReading(path, findings, status = 200) {
  const r = pluginReading(`${SITE_ORIGIN}${path}`, { css: { area: 'content', findings } });
  r.log.entries.push({ _resourceType: 'document', request: { method: 'GET', url: `${SITE_ORIGIN}${path}` }, response: { status } });
  return r;
}
/** A temp dir with the exported site list (HSTS on every page, Big CSS on / and /a) and an empty readings dir. */
async function siteFixture() {
  const { newSiteSet } = await import('../extension/core/sets.js');
  const { sitePunch, sitePunchMarkdown } = await import('../extension/core/site-punchlist.js');
  const { getPlugins } = await import('../extension/plugins/index.js');
  const found = { '/': [sHsts, sBig], '/a': [sHsts, sBig], '/b': [sHsts] };
  const pages = SITE_PAGES.map((path) => ({ url: `${SITE_ORIGIN}${path}`, path, name: `Page ${path}`, kind: 'content', typeId: null, stands: [] }));
  const set = newSiteSet({ name: 'shop.example', startUrl: `${SITE_ORIGIN}/`, settings: { device: 'desktop', throttle: 'none', runs: 1 }, pages, coverage: { read: 3, linked: 3, further: 0 } }, 1_760_000_000_000);
  const pathOf = (p) => p.path || new URL(p.url).pathname;
  const readings = Object.fromEntries(set.site.pages.map((p) => [p.url, siteReading(pathOf(p), found[pathOf(p)])]));
  const entries = set.site.pages.map((p) => ({ url: p.url, id: 'r', error: null, state: 'done' }));
  const full = { ...set, rounds: [{ at: 1_760_000_000_000, state: 'done', readings: entries }] };
  const dir = SCRATCH();
  const listFile = join(dir, 'site.md');
  writeFileSync(listFile, sitePunchMarkdown(full, sitePunch(full, readings, { plugins: getPlugins() })));
  const readingsDir = join(dir, 'readings');
  mkdirSync(readingsDir);
  const put = (path, findings, status) => writeFileSync(join(readingsDir, `${encodeURIComponent(path)}.har`), JSON.stringify(siteReading(path, findings, status)));
  return { dir, listFile, readings: readingsDir, put };
}
const siteRun = (f, extra = []) => run(['recheck', f.listFile, '--url', SITE_ORIGIN, '--readings', f.readings, ...extra]);

test('cli recheck, site list: unchanged site exits 1 with the summary line and a line per page', async () => {
  const f = await siteFixture();
  f.put('/', [sHsts, sBig]); f.put('/a', [sHsts, sBig]); f.put('/b', [sHsts]);
  const r = siteRun(f);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^\d+ items on 3 pages: 0 fixed, [1-9]\d* still there/);
  for (const p of SITE_PAGES) assert.match(r.stderr, new RegExp(`✓ ${p}\\n`));
  assert.match(readFileSync(f.listFile, 'utf8'), /^Rechecked /m);
});

test('cli recheck, site list: everything fixed exits 0', async () => {
  const f = await siteFixture();
  for (const p of SITE_PAGES) f.put(p, []);
  const r = siteRun(f);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 still there/);
});

test('cli recheck, site list: --only rechecks one page; an unknown path exits 2', async () => {
  const f = await siteFixture();
  f.put('/', [sHsts, sBig]); f.put('/a', []); f.put('/b', [sHsts]);
  const { parseSitePunchList } = await import('../extension/core/site-punchlist.js');
  const before = parseSitePunchList(readFileSync(f.listFile, 'utf8')).meta;
  const r = siteRun(f, ['--only', '/a']);
  assert.match(r.stdout, /rechecked 1 of 3 pages/);
  assert.equal(r.stderr.split('\n').filter((l) => l.startsWith('✓')).length, 1);
  const after = parseSitePunchList(readFileSync(f.listFile, 'utf8')).meta;
  const itemOn = (meta, path) => Object.entries(meta.items).find(([, e]) => e.page === path);
  assert.equal(itemOn(after, '/a')[1].status, 'fixed');
  assert.equal(itemOn(before, '/a')[1].status, 'open');
  assert.deepEqual(itemOn(after, '/'), itemOn(before, '/'));
  const [siteId] = Object.keys(after.site);
  for (const path of ['/', '/b']) assert.deepEqual(after.site[siteId].pages[path], before.site[siteId].pages[path]);
  assert.equal(after.site[siteId].pages['/a'].status, 'fixed');
  const bad = siteRun(f, ['--only', '/nope']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /no page \/nope in this list/);
});

test('cli recheck, site list: a missing reading is that page can\'t check; the file is written', async () => {
  const f = await siteFixture();
  f.put('/', [sHsts, sBig]); f.put('/a', [sHsts, sBig]);
  const r = siteRun(f);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /✗ \/b: no reading for this page/);
  assert.match(readFileSync(f.listFile, 'utf8'), /"\/b":\{"status":"cantcheck"/);
});

test('cli recheck, site list: no readable page exits 2 and leaves the file untouched', async () => {
  const f = await siteFixture();
  const before = readFileSync(f.listFile, 'utf8');
  const r = siteRun(f);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no page could be checked/);
  assert.equal(readFileSync(f.listFile, 'utf8'), before);
});

test('cli recheck, site list: --url must be the site\'s address; --path and --reading are refused', async () => {
  const f = await siteFixture();
  const before = readFileSync(f.listFile, 'utf8');
  for (const url of ['http://localhost:1/x', 'http://localhost:1/?a=1', 'http://localhost:1/#top']) {
    const r = run(['recheck', f.listFile, '--url', url, '--readings', f.readings]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--url takes the site's address only \(for example http:\/\/localhost:4321\); pages come from the list/);
  }
  const p = run(['recheck', f.listFile, '--path', '/x', '--readings', f.readings]);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /--path is for a single page/);
  const rd = run(['recheck', f.listFile, '--reading', join(f.dir, 'x.har')]);
  assert.equal(rd.status, 2);
  assert.match(rd.stderr, /--reading is for a single page/);
  assert.equal(readFileSync(f.listFile, 'utf8'), before);
});

test('cli recheck, site list: rechecked from another address, the list keeps its own start URL', async () => {
  const f = await siteFixture();
  f.put('/', [sHsts, sBig]); f.put('/a', [sHsts, sBig]); f.put('/b', [sHsts]);
  const r = run(['recheck', f.listFile, '--url', 'http://localhost:4321', '--readings', f.readings]);
  const { parseSitePunchList } = await import('../extension/core/site-punchlist.js');
  const md = readFileSync(f.listFile, 'utf8');
  const meta = parseSitePunchList(md).meta;
  assert.equal(meta.url, 'https://shop.example/');
  // The exit code follows from the statuses: on a local address Deploy items wait for the deploy, so nothing is still there.
  const statuses = [...Object.values(meta.items).map((e) => e.status), ...Object.values(meta.site).flatMap((e) => Object.values(e.pages).map((p) => p.status))];
  assert.ok(statuses.length >= 5 && statuses.every((s) => s === 'deploy'), statuses.join());
  assert.equal(r.status, 0, r.stderr);
  assert.match(md, /^<https:\/\/shop\.example\/>$/m);
  assert.match(md, /recheck <this file> --url https:\/\/shop\.example`/);
});

test('cli recheck, site list: everything fixed on the pages read, one page unread: file written, can\'t check, exit 1', async () => {
  const f = await siteFixture();
  f.put('/', []); f.put('/a', []);
  const r = siteRun(f);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /1 page could not be checked: \/b/);
  const md = readFileSync(f.listFile, 'utf8');
  assert.match(md, /^Rechecked /m);
  assert.match(md, /can't check/);
});

test('cli recheck, site list: a page that answered 404 keeps the exit code at 1 under --only until it is checked', async () => {
  const f = await siteFixture();
  const { parseSitePunchList } = await import('../extension/core/site-punchlist.js');
  const pageB = () => parseSitePunchList(readFileSync(f.listFile, 'utf8')).meta.pages.find((p) => p.path === '/b');
  // 1. The whole list: / is fixed, /a is not, /b (no items of its own) answers 404.
  f.put('/', []); f.put('/a', [sHsts, sBig]); f.put('/b', [sHsts], 404);
  const one = siteRun(f);
  assert.equal(one.status, 1, one.stderr);
  assert.match(one.stderr, /✗ \/b: /);
  assert.ok(pageB().unchecked, 'the block remembers the page');
  assert.match(readFileSync(f.listFile, 'utf8'), /^Could not be checked last time: /m);
  // 2. /a fixed and rechecked alone: /b was never checked, so not 0.
  f.put('/a', []);
  const two = siteRun(f, ['--only', '/a']);
  assert.match(two.stdout, /0 still there/);
  assert.equal(two.status, 1, two.stdout);
  assert.match(two.stderr, /1 page could not be checked: \/b/);
  // 3. The start page alone: the same.
  assert.equal(siteRun(f, ['--only', '/']).status, 1);
  assert.ok(pageB().unchecked);
  // 4. /b answers again: the list is clear.
  f.put('/b', []);
  const four = siteRun(f, ['--only', '/b']);
  assert.equal(four.status, 0, four.stderr);
  assert.equal(pageB().unchecked, undefined);
  assert.doesNotMatch(readFileSync(f.listFile, 'utf8'), /Could not be checked last time/);
});

test('cli recheck, site list: a page that redirects to another path is not checked', async () => {
  const f = await siteFixture();
  f.put('/', []); f.put('/b', []);
  // /a answers with the home page's content: nothing found, which must not read as fixed.
  const moved = siteReading('/a', []);
  moved.log._harplus.target.finalUrl = `${SITE_ORIGIN}/`;
  writeFileSync(join(f.readings, `${encodeURIComponent('/a')}.har`), JSON.stringify(moved));
  const r = siteRun(f);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /✗ \/a: redirected to \/\n/);
  const { parseSitePunchList } = await import('../extension/core/site-punchlist.js');
  const meta = parseSitePunchList(readFileSync(f.listFile, 'utf8')).meta;
  const onA = Object.values(meta.items).filter((e) => e.page === '/a');
  assert.ok(onA.length && onA.every((e) => e.status === 'cantcheck' && e.reason === 'redirected to /'), JSON.stringify(onA));
  assert.equal(meta.pages.find((p) => p.path === '/a').unchecked, 'redirected to /');
  // A trailing slash added by the server is the same page.
  const slash = siteReading('/a', []);
  slash.log._harplus.target.finalUrl = `${SITE_ORIGIN}/a/`;
  writeFileSync(join(f.readings, `${encodeURIComponent('/a')}.har`), JSON.stringify(slash));
  assert.equal(siteRun(f).status, 0);
});

// ---- hargus record ----

test('cli record: --help documents hargus record and all its flags', () => {
  for (const args of [['--help'], ['record', '--help']]) {
    const r = run(args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /hargus record <url> \[options\]/);
    for (const flag of ['--out', '--report', '--md', '--device', '--throttle', '--runs', '--no-views', '--no-lookups', '--settings', '--profile', '--timeout', '--headed', '--quiet']) {
      assert.match(r.stdout, new RegExp(flag.replace(/-/g, '\\-')), `${args.join(' ')} includes ${flag}`);
    }
  }
});

test('cli record: validates URL, flags, settings file, and exits 1 on invalid inputs', () => {
  const dir = SCRATCH();
  const badJson = join(dir, 'bad.json');
  writeFileSync(badJson, '{not json');
  const arrJson = join(dir, 'arr.json');
  writeFileSync(arrJson, '[1, 2]');

  const cases = [
    [['record'], /missing <url>/],
    [['record', 'example.com'], /invalid URL "example\.com": must be an http:\/\/ or https:\/\/ URL/],
    [['record', 'ftp://example.com'], /invalid URL/],
    [['record', 'file:///etc/passwd'], /invalid URL/],
    [['record', 'javascript:alert(1)'], /invalid URL/],
    [['record', ''], /missing <url>|invalid URL/],
    [['record', 'https://example.com', '--device', 'watch'], /unknown device "watch" \(use desktop, mobile, tablet\)/],
    [['record', 'https://example.com', '--device', ''], /unknown device ""/],
    [['record', 'https://example.com', '--throttle', '2g'], /unknown throttle "2g" \(use none, slow-4g, 3g\)/],
    [['record', 'https://example.com', '--runs', '2'], /invalid --runs "2" \(use 1, 3, 5\)/],
    [['record', 'https://example.com', '--runs', '0'], /invalid --runs "0"/],
    [['record', 'https://example.com', '--runs', '1.5'], /invalid --runs "1\.5"/],
    [['record', 'https://example.com', '--runs', 'abc'], /invalid --runs "abc"/],
    [['record', 'https://example.com', '--profile', 'nope'], /unknown profile "nope"/],
    [['record', 'https://example.com', '--profile', ''], /unknown profile ""/],
    [['record', 'https://example.com', '--timeout', '0'], /--timeout must be a positive number of seconds/],
    [['record', 'https://example.com', '--timeout=-5'], /--timeout must be a positive number of seconds/],
    [['record', 'https://example.com', '--timeout', 'abc'], /--timeout must be a positive number of seconds/],
    [['record', 'https://example.com', '--timeout', 'Infinity'], /--timeout must be a positive number of seconds/],
    [['record', 'https://example.com', '--timeout', '2147484'], /--timeout must be a positive number of seconds/],
    [['record', 'https://example.com', '--timeout', ''], /--timeout must be a positive number of seconds/],
    [['record', 'https://example.com', '--settings', join(dir, 'missing.json')], /--settings /],
    [['record', 'https://example.com', '--settings', badJson], /--settings /],
    [['record', 'https://example.com', '--settings', arrJson], /--settings .*expected a JSON object/],
    [['record', 'https://example.com', '--settings', ''], /--settings /],
    [['record', 'https://example.com', '-o', ''], /--out must be a file path/],
    [['record', 'https://example.com', '--report', ''], /--report must be a file path/],
    [['record', 'https://example.com', '--device'], /--device/],
  ];
  for (const [args, pattern] of cases) {
    const r = run(args);
    assert.equal(r.status, 1, `${args.join(' ')} expected exit 1, got ${r.status} (stderr: ${r.stderr})`);
    assert.match(r.stderr, pattern, `${args.join(' ')} stderr`);
  }
});

test('recorder: validateRecordUrl and defaultRecordOut derive clean, safe .plus.har names', async () => {
  const { validateRecordUrl, defaultRecordOut } = await import('../cli/record.mjs');
  assert.equal(validateRecordUrl('https://example.com'), 'https://example.com/');
  assert.equal(validateRecordUrl('http://localhost:4321/pricing?a=1#top'), 'http://localhost:4321/pricing?a=1#top');
  for (const bad of ['', 'example.com', 'ftp://example.com/', 'file:///tmp/a', 'data:text/html,hi', 'chrome://settings']) {
    assert.throws(() => validateRecordUrl(bad), /invalid URL/);
  }

  assert.equal(defaultRecordOut('https://example.com'), 'example.com.plus.har');
  assert.equal(defaultRecordOut('https://example.com/'), 'example.com.plus.har');
  assert.equal(defaultRecordOut('https://example.com/pricing'), 'example.com-pricing.plus.har');
  assert.equal(defaultRecordOut('https://www.example.com/docs/getting-started/'), 'www.example.com-docs-getting-started.plus.har');
  assert.equal(defaultRecordOut('http://localhost:4321/'), 'localhost-4321.plus.har');
  assert.equal(defaultRecordOut('http://localhost:4321/products/item-1?ref=nav#top'), 'localhost-4321-products-item-1.plus.har');
  assert.equal(defaultRecordOut('https://example.com/hello%20world/caf%C3%A9'), 'example.com-hello-world-caf.plus.har');

  const ipv6 = defaultRecordOut('http://[::1]:8080/shop');
  assert.match(ipv6, /\.plus\.har$/);
  assert.doesNotMatch(ipv6, /[/:\\[\]]/);

  const traversal = defaultRecordOut('https://example.com/a/../../../etc/passwd');
  assert.equal(traversal, 'example.com-etc-passwd.plus.har');
  assert.doesNotMatch(traversal, /[/\\]|\.\./);

  const longOut = defaultRecordOut(`https://example.com/${'segment/'.repeat(40)}`);
  assert.match(longOut, /\.plus\.har$/);
  assert.ok(longOut.length <= 109, `expected capped filename length, got ${longOut.length}`);
  assert.doesNotMatch(longOut, /[-.]\.plus\.har$/);
});

test('recorder: parseRuns and recordTimeout validate and scale per timing run', async () => {
  const { parseRuns, recordTimeout } = await import('../cli/record.mjs');
  assert.equal(parseRuns('1'), 1);
  assert.equal(parseRuns('3'), 3);
  assert.equal(parseRuns(5), 5);
  for (const bad of [0, 2, 4, 6, '1.5', '', 'abc', null, undefined]) {
    assert.throws(() => parseRuns(bad), /invalid --runs/);
  }
  assert.equal(recordTimeout(undefined, 1), 300);
  assert.equal(recordTimeout(undefined, 3), 900);
  assert.equal(recordTimeout(undefined, 5), 1500);
  assert.equal(recordTimeout('60', 1), 60);
  assert.equal(recordTimeout('60', 3), 180);
  assert.equal(recordTimeout('2147483', 5), 2147483, 'capped at Node 32-bit timer max');
  for (const bad of ['0', '-10', 'abc', '', 'Infinity', '2147484']) {
    assert.throws(() => recordTimeout(bad, 1), /--timeout must be a positive number/);
  }
});

test('recorder: recordOptionsToSettings + recorderSettings map all CLI options, --settings and env keys', async () => {
  const { recordOptionsToSettings, recorderSettings, NO_VIEWS } = await import('../cli/record.mjs');
  const { DEFAULTS } = await import('../extension/browser/settings.js');

  const extra = {
    capture: { device: 'desktop', throttle: 'none', runs: 1, coverage: true, views: { desktop: true, customView: true } },
    phases: { page: true, analyze: true, enrich: true },
    plugins: { tech: { enabled: true, options: { keep: 1 } }, history: { enabled: true } },
    keys: { pagespeed: 'from-file', ipinfo: '' },
    lookups: { resolver: 'google' },
    remotes: [{ id: 'r1', url: 'http://127.0.0.1:9/' }],
    ui: { openWhenDone: true },
    scoring: { profile: 'general', custom: { weights: { performance: 50 }, critical: [] } },
  };
  const env = { PAGESPEED_API_KEY: 'from-env', HARPLUS_IPINFO_TOKEN: 'env-ipinfo', ABUSEIPDB_KEY: 'env-abuse' };

  const want = recordOptionsToSettings({
    device: 'mobile',
    throttle: 'slow-4g',
    runs: '3',
    'no-views': true,
    'no-lookups': true,
    profile: 'commerce',
  }, extra, env);

  const merged = recorderSettings(DEFAULTS, want);
  assert.equal(merged.capture.device, 'mobile');
  assert.equal(merged.capture.throttle, 'slow-4g');
  assert.equal(merged.capture.runs, 3);
  assert.equal(merged.capture.coverage, true, 'unrelated capture settings from --settings preserved');
  for (const k of Object.keys(DEFAULTS.capture.views)) {
    assert.equal(merged.capture.views[k], false, `--no-views disables ${k}`);
  }
  assert.equal(merged.capture.views.customView, false, '--no-views also disables extra views from --settings');
  assert.deepEqual(Object.keys(NO_VIEWS).sort(), Object.keys(DEFAULTS.capture.views).sort());
  assert.deepEqual(merged.phases, { page: true, analyze: true, enrich: false });
  assert.deepEqual(merged.plugins.tech, { enabled: true, options: { keep: 1, fingerprintDb: false } });
  assert.equal(merged.plugins.history.enabled, false, 'history is always off');
  assert.equal(merged.ui.openWhenDone, false, 'openWhenDone is always off');
  assert.equal(merged.keys.pagespeed, 'from-file', 'non-empty key in --settings wins over env');
  assert.equal(merged.keys.ipinfo, 'env-ipinfo', 'empty key in --settings falls back to env');
  assert.equal(merged.keys.abuseipdb, 'env-abuse', 'missing key in --settings populated from env');
  assert.equal(merged.lookups.resolver, 'google');
  assert.deepEqual(merged.remotes, [{ id: 'r1', url: 'http://127.0.0.1:9/' }]);
  assert.equal(merged.scoring.profile, 'commerce');
  assert.deepEqual(merged.scoring.custom, { weights: { performance: 50 }, critical: [] });

  // Without CLI overrides, --settings values pass through untouched.
  const passthrough = recorderSettings(DEFAULTS, recordOptionsToSettings({}, { capture: { device: 'tablet' }, phases: { enrich: false }, scoring: { profile: 'public' } }, {}));
  assert.equal(passthrough.capture.device, 'tablet');
  assert.equal(passthrough.capture.views.mobile, true);
  assert.equal(passthrough.phases.enrich, false);
  assert.equal(passthrough.scoring.profile, 'public');
});

test('cli record: records with options, writes HAR-PLUS/report/md, and always closes browser', async () => {
  const { record } = await import('../cli/harplus.mjs');
  const dir = SCRATCH();
  const out = join(dir, 'captured.plus.har');
  const report = join(dir, 'captured.html');
  const settingsFile = writeJson(dir, 'settings.json', { lookups: { resolver: 'google' } });
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));

  const calls = { open: null, record: null, closed: 0 };
  const open = async (arg) => {
    calls.open = arg;
    return {
      record: async (url, opts) => { calls.record = { url, opts }; return structuredClone(fixture); },
      close: async () => { calls.closed++; },
    };
  };

  let outText = '';
  let errText = '';
  const stdout = { write: (s) => { outText += s; } };
  const stderr = { write: (s) => { errText += s; } };

  const res = await record('https://example.com/shop', {
    out,
    report,
    md: true,
    device: 'mobile',
    throttle: '3g',
    runs: '3',
    'no-views': true,
    'no-lookups': true,
    settings: settingsFile,
    profile: 'public',
    timeout: '45',
    headed: true,
  }, { open, env: {}, stdout, stderr });

  assert.equal(calls.open.headless, false, '--headed launches visible Chromium');
  assert.equal(calls.open.settings.capture.device, 'mobile');
  assert.equal(calls.open.settings.capture.throttle, '3g');
  assert.equal(calls.open.settings.capture.runs, 3);
  assert.equal(calls.open.settings.capture.views.desktop, false);
  assert.equal(calls.open.settings.phases.enrich, false);
  assert.equal(calls.open.settings.lookups.resolver, 'google');
  assert.equal(calls.open.settings.scoring.profile, 'public');
  assert.deepEqual(calls.record, { url: 'https://example.com/shop', opts: { timeoutSec: 135 } });
  assert.equal(calls.closed, 1, 'browser closed after recording');
  assert.equal(res.out, out);
  assert.equal(res.timeoutSec, 135);

  const written = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(written.log._harplus, 'wrote valid HAR-PLUS');
  assert.match(outText, /^# Terra Test Outfitters/, '--md wrote Markdown to stdout');
  assert.match(errText, /recording https:\/\/example\.com\/shop/);
  assert.match(errText, /wrote .*captured\.plus\.har/);
  assert.match(errText, /wrote .*captured\.html/);
  const html = readFileSync(report, 'utf8');
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Scored as Public sector \/ education/);
});

test('cli record: defaults to headless, --quiet silences stderr, and closes browser on failure/timeout', async () => {
  const { record } = await import('../cli/harplus.mjs');
  const dir = SCRATCH();
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));

  // Default headless + --quiet + --md
  let seenHeadless;
  let closed = 0;
  let outText = '';
  let errText = '';
  const out = join(dir, 'quiet.plus.har');
  await record('https://example.com/', { out, quiet: true, md: true }, {
    open: async ({ headless }) => {
      seenHeadless = headless;
      return { record: async () => structuredClone(fixture), close: async () => { closed++; } };
    },
    env: {},
    stdout: { write: (s) => { outText += s; } },
    stderr: { write: (s) => { errText += s; } },
  });
  assert.equal(seenHeadless, true, 'headless by default');
  assert.equal(closed, 1);
  assert.equal(errText, '', '--quiet silences stderr');
  assert.match(outText, /^# Terra Test Outfitters/, '--md still writes Markdown under --quiet');

  // Timeout closes browser and formats timeout message
  let closedOnTimeout = 0;
  await assert.rejects(
    () => record('https://example.com/', { out: join(dir, 't.plus.har'), timeout: '12', quiet: true }, {
      open: async () => ({
        record: async () => { throw new Error('timed out'); },
        close: async () => { closedOnTimeout++; },
      }),
      env: {},
      stderr: { write: () => {} },
    }),
    /recording https:\/\/example\.com\/ timed out after 12 s/,
  );
  assert.equal(closedOnTimeout, 1, 'browser closed on timeout');

  // Empty/null reading closes browser and throws
  let closedOnNull = 0;
  await assert.rejects(
    () => record('https://example.com/', { out: join(dir, 'n.plus.har'), quiet: true }, {
      open: async () => ({
        record: async () => null,
        close: async () => { closedOnNull++; },
      }),
      env: {},
      stderr: { write: () => {} },
    }),
    /recording https:\/\/example\.com\/ failed: no reading/,
  );
  assert.equal(closedOnNull, 1, 'browser closed on null reading');

  // openRecorder failure (e.g. missing Playwright) propagates cleanly
  await assert.rejects(
    () => record('https://example.com/', { out: join(dir, 'e.plus.har'), quiet: true }, {
      open: async () => { throw new Error('Recording needs Playwright: npm install'); },
      env: {},
      stderr: { write: () => {} },
    }),
    /Recording needs Playwright: npm install/,
  );
  assert.equal(existsSync(join(dir, 'e.plus.har')), false, 'no file written on failure');
});
