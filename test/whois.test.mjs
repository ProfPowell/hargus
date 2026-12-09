import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { query, whois, isValidQuery, isValidReferralHost } from '../cli/whois.mjs';

test('isValidQuery: accepts valid domains/TLDs and rejects CR/LF, whitespace, and control chars', () => {
  for (const ok of ['example.com', 'com', 'sub.example.co.uk', 'xn--mnchen-3ya.de', 'a-b.example']) {
    assert.equal(isValidQuery(ok), true, ok);
  }
  for (const bad of [
    '', ' ', 'example.com ', ' example.com', 'example com', 'example.com\t',
    'example.com\r\nINJECT', 'example.com\nfoo', 'example.com\r',
    'example.com\x00', 'example.com\x1b[31m', 'example.com\x7f',
    'a'.repeat(256), null, undefined, 123,
  ]) {
    assert.equal(isValidQuery(bad), false, JSON.stringify(bad));
  }
});

test('isValidReferralHost: accepts valid public hostnames/IPv4 and rejects private/loopback/invalid hosts', () => {
  for (const ok of [
    'whois.iana.org', 'whois.verisign-grs.com', 'whois.registrar.test',
    'whois.nic.co.uk', 'whois.nic.xn--p1ai', 'WHOIS.IANA.ORG.', '198.51.100.1',
  ]) {
    assert.equal(isValidReferralHost(ok), true, ok);
  }
  for (const bad of [
    // private / loopback / reserved IPs
    '127.0.0.1', '127.9.9.9', '10.0.0.1', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    // non-canonical numeric IP bypasses
    '0177.0.0.1', '127.1', '2130706433', '0x7f.0.0.1',
    // IPv6 literals and ports
    '::1', '[::1]', '::', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', 'whois.example.com:43', 'whois.example.com:22',
    // private / local hostnames
    'localhost', 'sub.localhost', 'localhost.', 'printer.local', 'db.corp.internal',
    // control chars, whitespace, syntax errors
    'whois.example.com\r\n', 'whois.example\x00.com', 'whois.example.com\x1b', 'whois example.com',
    '-bad.example.com', 'bad-.example.com', 'bad_host.example.com', 'user@whois.example.com',
    'whois.example.com/path', 'singlelabel', 'a..b.com', 'whois.example.com..',
    `${'a'.repeat(64)}.com`, `${'a.'.repeat(127)}com`, '', null, undefined,
  ]) {
    assert.equal(isValidReferralHost(bad), false, JSON.stringify(bad));
  }
});

test('query: validates input before opening TCP socket and sends clean query + CRLF', async () => {
  let connections = 0;
  let written = '';
  let connectedTo = null;
  const connect = (opts) => {
    connections++;
    connectedTo = opts;
    const sock = new EventEmitter();
    sock.setTimeout = () => {};
    sock.destroy = (err) => { if (err) sock.emit('error', err); };
    sock.write = (chunk) => {
      written += chunk;
      queueMicrotask(() => {
        sock.emit('data', 'Domain Name: EXAMPLE.COM\r\n');
        sock.emit('end');
      });
    };
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  };

  for (const bad of ['example.com\r\nINJECT', 'example.com\n', 'example com', 'example.com\x00', 'example.com\t', '']) {
    await assert.rejects(() => query('whois.example.test', bad, { connect }), /invalid WHOIS query/);
  }
  for (const badServer of ['whois.example.test\r\n', 'bad host', 'whois.example.test\x00', '']) {
    await assert.rejects(() => query(badServer, 'example.com', { connect }), /invalid WHOIS server/);
  }
  assert.equal(connections, 0, 'invalid inputs must never open a TCP connection');

  const res = await query('whois.example.test', 'example.com', { connect });
  assert.equal(connections, 1);
  assert.deepEqual(connectedTo, { host: 'whois.example.test', port: 43 });
  assert.equal(written, 'example.com\r\n');
  assert.match(res, /EXAMPLE\.COM/);
});

test('whois: rejects malformed or injected domain input before querying', async () => {
  let called = 0;
  const port43 = async () => { called++; return ''; };
  for (const bad of [
    'example.com\r\nINJECT', 'example.com\n', 'example.com foo', 'example.com\t',
    'example.com\x00', '-flag.com', 'nodot', '', '.com', 'example.', 'a..b.com',
  ]) {
    await assert.rejects(() => whois(bad, { port43 }), /invalid WHOIS domain/);
  }
  assert.equal(called, 0);
});

test('whois: rejects private, loopback, or malformed IANA referral servers', async () => {
  for (const badRef of [
    '127.0.0.1', '169.254.169.254', '10.0.0.1', 'localhost', 'foo.localhost',
    'printer.local', 'db.corp.internal', '[::1]', 'whois.evil.com:22',
    'whois://127.0.0.1/', 'whois.evil\x00.com', '-bad.example.com', 'bad_host.example.com',
  ]) {
    const called = [];
    const port43 = async (host, q) => {
      called.push(`${host} ${q}`);
      return `domain: COM\nrefer: ${badRef}\n`;
    };
    await assert.rejects(() => whois('example.com', { port43 }), /invalid WHOIS referral server/, badRef);
    assert.deepEqual(called, ['whois.iana.org com'], `must not connect to ${badRef}`);
  }
});

test('whois: ignores private, loopback, or malformed registrar referral servers without connecting', async () => {
  for (const badReg of [
    '127.0.0.1', '169.254.169.254', '192.168.1.1', 'localhost',
    'whois.evil.com:22', 'whois://10.0.0.1/', 'evil\x00.example.com', 'not-a-host',
  ]) {
    const called = [];
    const port43 = async (host, q) => {
      called.push(`${host} ${q}`);
      if (host === 'whois.iana.org') return 'domain: COM\nrefer: whois.verisign-grs.com\n';
      if (host === 'whois.verisign-grs.com') return `Domain Name: EXAMPLE.COM\nRegistrar WHOIS Server: ${badReg}\n`;
      throw new Error(`unexpected connection to ${host}`);
    };
    const out = await whois('example.com', { port43 });
    assert.equal(out.server, 'whois.verisign-grs.com', badReg);
    assert.deepEqual(called, ['whois.iana.org com', 'whois.verisign-grs.com example.com']);
  }
});

test('whois: does not cross newlines when parsing refer header and strips whois:// prefix safely', async () => {
  await assert.rejects(() => whois('example.com', {
    port43: async () => 'refer:\nwhois.verisign-grs.com\n',
  }), /no WHOIS server for \.com/);

  const out = await whois('example.com.', {
    port43: async (host, q) => {
      if (host === 'whois.iana.org') return 'refer: whois://whois.verisign-grs.com/\n';
      if (host === 'whois.verisign-grs.com') return 'Domain Name: EXAMPLE.COM\nRegistrar WHOIS Server: whois://whois.registrar.test/\n';
      if (host === 'whois.registrar.test') { assert.equal(q, 'example.com'); return 'Registrant Organization: Example Corp\n'; }
      throw new Error(`unexpected host ${host}`);
    },
  });
  assert.equal(out.server, 'whois.verisign-grs.com → whois.registrar.test');
  assert.match(out.text, /Example Corp/);
});

test('whois: rejects invalid iana option', async () => {
  await assert.rejects(() => whois('example.com', { iana: '127.0.0.1', port43: async () => '' }), /invalid WHOIS server/);
  await assert.rejects(() => whois('example.com', { iana: 'localhost', port43: async () => '' }), /invalid WHOIS server/);
});
