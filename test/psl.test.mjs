import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PSL_META,
  parseDomain,
  publicSuffix,
  registrableDomain,
  createMatcher,
  deserializeTrie,
} from '../extension/core/psl.js';
import {
  registrableDomain as harRegistrableDomain,
  publicSuffix as harPublicSuffix,
  parseDomain as harParseDomain,
  siteOf,
  isThirdParty,
  isIP,
  isPrivateIP,
  daysBetween,
} from '../extension/core/har-util.js';
import {
  normalizeRuleToAscii,
  parsePslText,
  compilePsl,
  buildTrie,
  serializeTrie,
} from '../scripts/update-psl.mjs';

test('bundled PSL metadata reports complete ICANN and Private rule sets', () => {
  assert.ok(PSL_META.icannRules > 6000, `expected >6000 ICANN rules, got ${PSL_META.icannRules}`);
  assert.ok(PSL_META.privateRules > 3000, `expected >3000 Private rules, got ${PSL_META.privateRules}`);
  assert.match(PSL_META.source, /^https:\/\/publicsuffix\.org\//);
  assert.match(PSL_META.updated, /^\d{4}-\d{2}-\d{2}$/);
});

test('har-util re-exports PSL functions and preserves existing host helpers', () => {
  assert.equal(harRegistrableDomain, registrableDomain);
  assert.equal(harPublicSuffix, publicSuffix);
  assert.equal(harParseDomain, parseDomain);
  assert.equal(isIP('10.0.0.1'), true);
  assert.equal(isIP('example.com'), false);
  assert.equal(isPrivateIP('10.0.0.1'), true);
  assert.equal(isPrivateIP('8.8.8.8'), false);
  assert.equal(daysBetween('2026-01-01T00:00:00Z', '2026-01-11T00:00:00Z'), 10);
});

test('official publicsuffix.org conformance suite (test_psl.txt)', () => {
  /** @type {Array<[string | null, string | null]>} */
  const cases = [
    // null input
    [null, null],
    // Mixed case
    ['COM', null],
    ['example.COM', 'example.com'],
    ['WwW.example.COM', 'example.com'],
    // Leading dot
    ['.com', null],
    ['.example', null],
    ['.example.com', null],
    ['.example.example', null],
    // Unlisted TLD
    ['example', null],
    ['example.example', 'example.example'],
    ['b.example.example', 'example.example'],
    ['a.b.example.example', 'example.example'],
    // TLD with only 1 rule
    ['biz', null],
    ['domain.biz', 'domain.biz'],
    ['b.domain.biz', 'domain.biz'],
    ['a.b.domain.biz', 'domain.biz'],
    // TLD with 2-level rules (and private uk.com)
    ['com', null],
    ['example.com', 'example.com'],
    ['b.example.com', 'example.com'],
    ['a.b.example.com', 'example.com'],
    ['uk.com', null],
    ['example.uk.com', 'example.uk.com'],
    ['b.example.uk.com', 'example.uk.com'],
    ['a.b.example.uk.com', 'example.uk.com'],
    ['test.ac', 'test.ac'],
    // TLD with wildcard rule (*.mm)
    ['mm', null],
    ['c.mm', null],
    ['b.c.mm', 'b.c.mm'],
    ['a.b.c.mm', 'b.c.mm'],
    // Complex TLD (jp, kyoto.jp, *.kobe.jp, !city.kobe.jp)
    ['jp', null],
    ['test.jp', 'test.jp'],
    ['www.test.jp', 'test.jp'],
    ['ac.jp', null],
    ['test.ac.jp', 'test.ac.jp'],
    ['www.test.ac.jp', 'test.ac.jp'],
    ['kyoto.jp', null],
    ['test.kyoto.jp', 'test.kyoto.jp'],
    ['ide.kyoto.jp', null],
    ['b.ide.kyoto.jp', 'b.ide.kyoto.jp'],
    ['a.b.ide.kyoto.jp', 'b.ide.kyoto.jp'],
    ['c.kobe.jp', null],
    ['b.c.kobe.jp', 'b.c.kobe.jp'],
    ['a.b.c.kobe.jp', 'b.c.kobe.jp'],
    ['city.kobe.jp', 'city.kobe.jp'],
    ['www.city.kobe.jp', 'city.kobe.jp'],
    // Wildcard rule with exception (*.ck, !www.ck)
    ['ck', null],
    ['test.ck', null],
    ['b.test.ck', 'b.test.ck'],
    ['a.b.test.ck', 'b.test.ck'],
    ['www.ck', 'www.ck'],
    ['www.www.ck', 'www.ck'],
    // US K12 (3-level ICANN suffix)
    ['us', null],
    ['test.us', 'test.us'],
    ['www.test.us', 'test.us'],
    ['ak.us', null],
    ['test.ak.us', 'test.ak.us'],
    ['www.test.ak.us', 'test.ak.us'],
    ['k12.ak.us', null],
    ['test.k12.ak.us', 'test.k12.ak.us'],
    ['www.test.k12.ak.us', 'test.k12.ak.us'],
    // IDN labels (Unicode)
    ['食狮.com.cn', '食狮.com.cn'],
    ['食狮.公司.cn', '食狮.公司.cn'],
    ['www.食狮.公司.cn', '食狮.公司.cn'],
    ['shishi.公司.cn', 'shishi.公司.cn'],
    ['公司.cn', null],
    ['食狮.中国', '食狮.中国'],
    ['www.食狮.中国', '食狮.中国'],
    ['shishi.中国', 'shishi.中国'],
    ['中国', null],
    // IDN labels (Punycode)
    ['xn--85x722f.com.cn', 'xn--85x722f.com.cn'],
    ['xn--85x722f.xn--55qx5d.cn', 'xn--85x722f.xn--55qx5d.cn'],
    ['www.xn--85x722f.xn--55qx5d.cn', 'xn--85x722f.xn--55qx5d.cn'],
    ['shishi.xn--55qx5d.cn', 'shishi.xn--55qx5d.cn'],
    ['xn--55qx5d.cn', null],
    ['xn--85x722f.xn--fiqs8s', 'xn--85x722f.xn--fiqs8s'],
    ['www.xn--85x722f.xn--fiqs8s', 'xn--85x722f.xn--fiqs8s'],
    ['shishi.xn--fiqs8s', 'shishi.xn--fiqs8s'],
    ['xn--fiqs8s', null],
  ];

  for (const [input, expected] of cases) {
    const actual = parseDomain(/** @type {any} */ (input), { includePrivate: true }).domain;
    assert.equal(actual, expected, `parseDomain(${JSON.stringify(input)}, { includePrivate: true }).domain`);
  }
});

test('ICANN multi-level ccTLDs (2-level and 3-level)', () => {
  assert.equal(registrableDomain('a.b.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('portal.nhs.uk'), 'portal.nhs.uk');
  assert.equal(registrableDomain('www.parliament.gov.uk'), 'parliament.gov.uk');
  assert.equal(registrableDomain('sub.school.vic.edu.au'), 'school.vic.edu.au');
  assert.equal(registrableDomain('www.service.vic.gov.au'), 'service.vic.gov.au');
  assert.equal(registrableDomain('www.service.nsw.gov.au'), 'nsw.gov.au');
  assert.equal(registrableDomain('www.example.com.bd'), 'example.com.bd');
  assert.equal(registrableDomain('a.b.example.co.bd'), 'example.co.bd');
  assert.equal(registrableDomain('www.gouv.fr'), 'www.gouv.fr');
  assert.equal(registrableDomain('www.wien.gv.at'), 'wien.gv.at');
  assert.equal(registrableDomain('a.b.example.adv.br'), 'example.adv.br');
  assert.equal(registrableDomain('sub.town.k12.ak.us'), 'town.k12.ak.us');
  assert.equal(registrableDomain('www.city.lib.ca.us'), 'city.lib.ca.us');
  assert.equal(publicSuffix('sub.school.vic.edu.au'), 'vic.edu.au');
  assert.equal(publicSuffix('www.example.com.bd'), 'com.bd');
});

test('wildcard rules and exception rules in ICANN section', () => {
  // *.ck + !www.ck
  assert.deepEqual(parseDomain('foo.ck'), {
    domain: null, suffix: 'foo.ck', subdomain: null, isPrivate: false, isKnown: true,
  });
  assert.deepEqual(parseDomain('bar.foo.ck'), {
    domain: 'bar.foo.ck', suffix: 'foo.ck', subdomain: '', isPrivate: false, isKnown: true,
  });
  assert.deepEqual(parseDomain('a.bar.foo.ck'), {
    domain: 'bar.foo.ck', suffix: 'foo.ck', subdomain: 'a', isPrivate: false, isKnown: true,
  });
  assert.deepEqual(parseDomain('www.ck'), {
    domain: 'www.ck', suffix: 'ck', subdomain: '', isPrivate: false, isKnown: true,
  });
  assert.deepEqual(parseDomain('sub.www.ck'), {
    domain: 'www.ck', suffix: 'ck', subdomain: 'sub', isPrivate: false, isKnown: true,
  });

  // *.kawasaki.jp + !city.kawasaki.jp
  assert.equal(registrableDomain('kawasaki.jp'), 'kawasaki.jp');
  assert.equal(publicSuffix('kawasaki.jp'), 'jp');
  assert.equal(parseDomain('ward.kawasaki.jp').domain, null);
  assert.equal(parseDomain('ward.kawasaki.jp').suffix, 'ward.kawasaki.jp');
  assert.equal(registrableDomain('site.ward.kawasaki.jp'), 'site.ward.kawasaki.jp');
  assert.equal(registrableDomain('www.site.ward.kawasaki.jp'), 'site.ward.kawasaki.jp');
  assert.equal(registrableDomain('city.kawasaki.jp'), 'city.kawasaki.jp');
  assert.equal(registrableDomain('www.city.kawasaki.jp'), 'city.kawasaki.jp');
  assert.equal(publicSuffix('www.city.kawasaki.jp'), 'kawasaki.jp');

  // *.sch.uk (3-level wildcard)
  assert.equal(parseDomain('cambridgeshire.sch.uk').domain, null);
  assert.equal(publicSuffix('primary.cambridgeshire.sch.uk'), 'cambridgeshire.sch.uk');
  assert.equal(registrableDomain('www.primary.cambridgeshire.sch.uk'), 'primary.cambridgeshire.sch.uk');

  // *.nom.br (3-level wildcard)
  assert.equal(parseDomain('silva.nom.br').domain, null);
  assert.equal(registrableDomain('joao.silva.nom.br'), 'joao.silva.nom.br');

  // Other Japanese designated city exceptions
  for (const city of ['kitakyushu', 'kobe', 'nagoya', 'sapporo', 'sendai', 'yokohama']) {
    assert.equal(registrableDomain(`www.city.${city}.jp`), `city.${city}.jp`);
    assert.equal(registrableDomain(`a.b.${city}.jp`), `a.b.${city}.jp`);
    assert.equal(parseDomain(`b.${city}.jp`).domain, null);
  }
});

test('ICANN-only vs Private section separation (WHOIS apex vs siteOf/first-party)', () => {
  const privateHosts = [
    ['profpowell.github.io', 'github.io', 'profpowell.github.io', 'github.io'],
    ['docs.profpowell.github.io', 'github.io', 'profpowell.github.io', 'github.io'],
    ['my-app.vercel.app', 'vercel.app', 'my-app.vercel.app', 'vercel.app'],
    ['preview.my-app.vercel.app', 'vercel.app', 'my-app.vercel.app', 'vercel.app'],
    ['demo.pages.dev', 'pages.dev', 'demo.pages.dev', 'pages.dev'],
    ['api.workers.dev', 'workers.dev', 'api.workers.dev', 'workers.dev'],
    ['site.netlify.app', 'netlify.app', 'site.netlify.app', 'netlify.app'],
    ['my-bucket.s3.amazonaws.com', 'amazonaws.com', 'my-bucket.s3.amazonaws.com', 's3.amazonaws.com'],
    ['my-bucket.s3.us-east-1.amazonaws.com', 'amazonaws.com', 'my-bucket.s3.us-east-1.amazonaws.com', 's3.us-east-1.amazonaws.com'],
    ['ec2-1-2-3-4.us-west-2.compute.amazonaws.com', 'amazonaws.com', 'ec2-1-2-3-4.us-west-2.compute.amazonaws.com', 'us-west-2.compute.amazonaws.com'],
    ['d111111abcdef8.cloudfront.net', 'cloudfront.net', 'd111111abcdef8.cloudfront.net', 'cloudfront.net'],
    ['shop.myshopify.com', 'myshopify.com', 'shop.myshopify.com', 'myshopify.com'],
    ['example.uk.com', 'uk.com', 'example.uk.com', 'uk.com'],
  ];

  for (const [host, icannDomain, privateDomain, privateSuffix] of privateHosts) {
    // ICANN-only (default) for WHOIS / DNS apex
    assert.equal(registrableDomain(host), icannDomain, `ICANN registrableDomain(${host})`);
    assert.equal(registrableDomain(host, { includePrivate: false }), icannDomain);
    assert.equal(parseDomain(host, { includePrivate: false }).isPrivate, false);

    // Private-included for siteOf / first-party boundary
    assert.equal(siteOf(host), privateDomain, `siteOf(${host})`);
    assert.equal(registrableDomain(host, { includePrivate: true }), privateDomain);
    const parsedPriv = parseDomain(host, { includePrivate: true });
    assert.equal(parsedPriv.domain, privateDomain);
    assert.equal(parsedPriv.suffix, privateSuffix);
    assert.equal(parsedPriv.isPrivate, true);
    assert.equal(parsedPriv.isKnown, true);
  }

  // First-party vs third-party boundaries across tenant subdomains
  assert.equal(isThirdParty('alice.github.io', siteOf('bob.github.io')), true);
  assert.equal(isThirdParty('docs.alice.github.io', siteOf('alice.github.io')), false);
  assert.equal(isThirdParty('a.s3.amazonaws.com', siteOf('b.s3.amazonaws.com')), true);
  assert.equal(isThirdParty('a.my-app.vercel.app', siteOf('b.my-app.vercel.app')), false);
  assert.equal(isThirdParty('other.vercel.app', siteOf('my-app.vercel.app')), true);

  // Bare private suffix falls back safely in siteOf(), returns domain: null in parseDomain()
  assert.equal(parseDomain('github.io', { includePrivate: true }).domain, null);
  assert.equal(siteOf('github.io'), 'github.io');
  assert.equal(parseDomain('us-west-2.compute.amazonaws.com', { includePrivate: true }).domain, null);
  assert.equal(siteOf('us-west-2.compute.amazonaws.com'), 'us-west-2.compute.amazonaws.com');
});

test('normalization: uppercase, trailing dot, IDNA dots, punycode & Unicode', () => {
  assert.equal(registrableDomain('WWW.EXAMPLE.CO.UK.'), 'example.co.uk');
  assert.equal(registrableDomain('Sub.City.Kawasaki.JP.'), 'city.kawasaki.jp');
  assert.equal(siteOf('Docs.ProfPowell.GitHub.IO.'), 'profpowell.github.io');
  assert.equal(registrableDomain('www。example。co。uk'), 'example.co.uk');
  assert.equal(registrableDomain('www．example．com．'), 'example.com');

  // Unicode & Punycode match identical PSL rules
  assert.equal(registrableDomain('www.食狮.公司.cn'), '食狮.公司.cn');
  assert.equal(registrableDomain('www.xn--85x722f.xn--55qx5d.cn'), 'xn--85x722f.xn--55qx5d.cn');
  assert.equal(registrableDomain('WWW.XN--85X722F.XN--55QX5D.CN.'), 'xn--85x722f.xn--55qx5d.cn');
  assert.equal(registrableDomain('www.example.東京.jp'), 'example.東京.jp');
  assert.equal(registrableDomain('www.example.xn--1lqs71d.jp'), 'example.xn--1lqs71d.jp');
  assert.equal(registrableDomain('sub.BÜCHER.example.de'), 'example.de');
  assert.equal(publicSuffix('www.example.東京.jp'), '東京.jp');
  assert.equal(publicSuffix('www.example.xn--1lqs71d.jp'), 'xn--1lqs71d.jp');
});

test('IPs, single-label hosts, bare suffixes, empty & malformed inputs', () => {
  // IPv4 & IPv6
  for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.1.10', '93.184.215.14', '::1', '[::1]', '2001:db8::1']) {
    assert.deepEqual(parseDomain(ip), {
      domain: null, suffix: null, subdomain: null, isPrivate: false, isKnown: false,
    }, `parseDomain(${ip})`);
    assert.equal(publicSuffix(ip), null);
    assert.equal(registrableDomain(ip), ip.toLowerCase());
    assert.equal(siteOf(ip), ip.toLowerCase());
  }

  // Single-label hosts
  assert.deepEqual(parseDomain('localhost'), {
    domain: null, suffix: 'localhost', subdomain: null, isPrivate: false, isKnown: false,
  });
  assert.equal(registrableDomain('localhost'), 'localhost');
  assert.equal(registrableDomain('LOCALHOST.'), 'localhost');
  assert.equal(registrableDomain('intranet'), 'intranet');

  // Bare known public suffix
  assert.deepEqual(parseDomain('co.uk'), {
    domain: null, suffix: 'co.uk', subdomain: null, isPrivate: false, isKnown: true,
  });
  assert.equal(registrableDomain('co.uk'), 'co.uk');
  assert.equal(registrableDomain('com'), 'com');

  // Empty / non-string / malformed dots
  assert.equal(registrableDomain(''), '');
  assert.equal(registrableDomain(), '');
  assert.equal(registrableDomain(/** @type {any} */ (null)), '');
  assert.equal(registrableDomain(/** @type {any} */ (undefined)), '');
  assert.equal(parseDomain('').domain, null);
  assert.equal(parseDomain('.example.com').domain, null);
  assert.equal(parseDomain('.example.com').suffix, null);
  assert.equal(parseDomain('a..b.com').domain, null);
  assert.equal(parseDomain('example.com..').domain, null);
  assert.equal(parseDomain('has space.com').domain, null);
});

test('createMatcher and compiler handle custom wildcards, exceptions, and private exceptions', () => {
  const samplePsl = `
// ===BEGIN ICANN DOMAINS===
// Wildcard & exception rules
bd
*.bd
!special.bd
uk
co.uk
// Unicode rule
公司.cn
// ===END ICANN DOMAINS===

// ===BEGIN PRIVATE DOMAINS===
example.co.uk
*.apps.example.com
!root.apps.example.com
// ===END PRIVATE DOMAINS===
`;

  const parsed = parsePslText(samplePsl);
  assert.equal(parsed.icann.length, 6);
  assert.equal(parsed.private.length, 3);
  assert.ok(parsed.icann.includes('xn--55qx5d.cn'));

  const compiled = compilePsl(samplePsl);
  // Round-trip sanity check on trie serialization
  assert.equal(serializeTrie(buildTrie(parsed.icann)), compiled.icannData);
  assert.ok(deserializeTrie(compiled.icannData).bd['*'] === 1);
  assert.ok(deserializeTrie(compiled.icannData).bd.special === 2);

  const m = createMatcher({ icann: compiled.icannData, private: compiled.privateData });

  // *.bd + !special.bd
  assert.equal(m.parseDomain('foo.bd').domain, null);
  assert.equal(m.parseDomain('bar.foo.bd').domain, 'bar.foo.bd');
  assert.equal(m.parseDomain('special.bd').domain, 'special.bd');
  assert.equal(m.parseDomain('www.special.bd').domain, 'special.bd');

  // Private wildcard + private exception
  assert.equal(m.parseDomain('team.apps.example.com', { includePrivate: true }).domain, null);
  assert.equal(m.parseDomain('site.team.apps.example.com', { includePrivate: true }).domain, 'site.team.apps.example.com');
  assert.equal(m.parseDomain('site.team.apps.example.com', { includePrivate: true }).isPrivate, true);
  assert.equal(m.parseDomain('root.apps.example.com', { includePrivate: true }).domain, 'root.apps.example.com');
  assert.equal(m.parseDomain('www.root.apps.example.com', { includePrivate: true }).domain, 'root.apps.example.com');
  assert.equal(m.parseDomain('www.root.apps.example.com', { includePrivate: false }).domain, 'example.com');

  // normalizeRuleToAscii
  assert.equal(normalizeRuleToAscii('*.kawasaki.jp'), '*.kawasaki.jp');
  assert.equal(normalizeRuleToAscii('!www.ck'), '!www.ck');
  assert.equal(normalizeRuleToAscii('公司.cn'), 'xn--55qx5d.cn');
});

test('lookup performance stays fast for thousands of host checks', () => {
  const hosts = [
    'www.example.com',
    'a.b.example.co.uk',
    'www.city.kawasaki.jp',
    'bar.foo.ck',
    'docs.profpowell.github.io',
    'bucket.s3.us-west-2.amazonaws.com',
    'ec2-1-2-3-4.us-west-2.compute.amazonaws.com',
    'www.xn--85x722f.xn--55qx5d.cn',
  ];
  // Warm up lazy trie decode
  siteOf(hosts[0]);
  const t0 = performance.now();
  for (let i = 0; i < 10_000; i++) {
    siteOf(hosts[i & 7]);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 500, `expected 10,000 PSL lookups in <500ms, took ${elapsed.toFixed(1)}ms`);
});
