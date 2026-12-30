import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { query, whois, isValidQuery, isValidReferralHost, isBlockedIP, createSafeLookup, MAX_RESPONSE_BYTES } from '../cli/whois.mjs';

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
    'localhost', 'sub.localhost', 'localhost.', 'printer.local', 'db.corp.internal', 'home.arpa', 'router.home.arpa',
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
  for (const badServer of [
    'whois.example.test\r\n', 'bad host', 'whois.example.test\x00', '',
    '127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '[::1]', '224.0.0.1', '[ff02::1]', 'ff02::1%en0',
    'localhost', 'foo.localhost', 'printer.local', 'db.internal', 'home.arpa',
  ]) {
    await assert.rejects(() => query(badServer, 'example.com', { connect }), /invalid WHOIS server/);
  }
  assert.equal(connections, 0, 'invalid inputs must never open a TCP connection');

  const res = await query('whois.example.test', 'example.com', { connect });
  assert.equal(connections, 1);
  assert.equal(connectedTo.host, 'whois.example.test');
  assert.equal(connectedTo.port, 43);
  assert.equal(typeof connectedTo.lookup, 'function');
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

test('query: decodes multi-byte UTF-8 characters split across TCP Buffer chunks without corruption', async () => {
  const expected = 'Registrant: München Café · 東京 · 🚀\r\n';
  const raw = Buffer.from(expected, 'utf8');
  const connect = () => {
    const sock = new EventEmitter();
    sock.setTimeout = () => {};
    sock.destroy = () => {};
    sock.write = () => {
      queueMicrotask(() => {
        // Emit 1 byte per chunk to force splits inside 2-, 3-, and 4-byte UTF-8 sequences.
        for (let i = 0; i < raw.length; i++) sock.emit('data', raw.subarray(i, i + 1));
        sock.emit('end');
      });
    };
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  };
  const out = await query('whois.example.test', 'example.com', { connect });
  assert.equal(out, expected);
  assert.equal(out.includes('\uFFFD'), false);
});

test('query: enforces 256 KB hard response byte cap and destroys socket when exceeded', async () => {
  assert.equal(MAX_RESPONSE_BYTES, 256 * 1024);

  // Exactly 256 KB succeeds.
  const exact = Buffer.alloc(MAX_RESPONSE_BYTES, 0x61);
  const okOut = await query('whois.example.test', 'example.com', {
    connect: () => {
      const sock = new EventEmitter();
      sock.setTimeout = () => {};
      sock.destroy = () => {};
      sock.write = () => {
        queueMicrotask(() => {
          sock.emit('data', exact.subarray(0, 128 * 1024));
          sock.emit('data', exact.subarray(128 * 1024));
          sock.emit('end');
        });
      };
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    },
  });
  assert.equal(Buffer.byteLength(okOut, 'utf8'), MAX_RESPONSE_BYTES);

  // 256 KB + 1 byte rejects and destroys socket.
  let destroyed = false;
  await assert.rejects(() => query('whois.example.test', 'example.com', {
    connect: () => {
      const sock = new EventEmitter();
      sock.setTimeout = () => {};
      sock.destroy = () => { destroyed = true; sock.emit('close', false); };
      sock.write = () => {
        queueMicrotask(() => {
          sock.emit('data', Buffer.alloc(200 * 1024, 0x61));
          sock.emit('data', Buffer.alloc(56 * 1024 + 1, 0x62));
        });
      };
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    },
  }), /response exceeded 262144 bytes/);
  assert.equal(destroyed, true);
});

test('query: enforces total wall-clock timeout against slow-loris drip-feed servers and inactivity timeout', async () => {
  // Drip-feed server keeps sending chunks faster than inactivity timeout, but hits wall-clock timeout.
  let dripDestroyed = false;
  let dripTimer;
  await assert.rejects(() => query('whois.example.test', 'example.com', {
    timeoutMs: 2000,
    totalTimeoutMs: 60,
    connect: () => {
      const sock = new EventEmitter();
      sock.setTimeout = () => {};
      sock.destroy = () => { dripDestroyed = true; clearInterval(dripTimer); sock.emit('close', false); };
      sock.write = () => {
        dripTimer = setInterval(() => sock.emit('data', Buffer.from('a')), 15);
      };
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    },
  }), /WHOIS whois\.example\.test timed out/);
  clearInterval(dripTimer);
  assert.equal(dripDestroyed, true);

  // Inactivity timeout triggers and destroys socket.
  let idleDestroyed = false;
  await assert.rejects(() => query('whois.example.test', 'example.com', {
    timeoutMs: 40,
    totalTimeoutMs: 5000,
    connect: () => {
      const sock = new EventEmitter();
      let idleCb;
      sock.setTimeout = (ms, cb) => { idleCb = cb; setTimeout(() => idleCb?.(), ms); };
      sock.destroy = () => { idleDestroyed = true; sock.emit('close', false); };
      sock.write = () => {};
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    },
  }), /WHOIS whois\.example\.test timed out/);
  assert.equal(idleDestroyed, true);
});

test('query: handles abrupt socket close without end/error so promise never hangs', async () => {
  const makeConnect = (emitEvents) => () => {
    const sock = new EventEmitter();
    sock.setTimeout = () => {};
    sock.destroy = () => {};
    sock.write = () => queueMicrotask(() => emitEvents(sock));
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  };

  // Close without end after sending data resolves cleanly with decoded UTF-8.
  const partial = await query('whois.example.test', 'example.com', {
    connect: makeConnect((sock) => {
      sock.emit('data', Buffer.from('Domain Name: EXAMPLE.COM\r\n'));
      sock.emit('close', false);
    }),
  });
  assert.equal(partial, 'Domain Name: EXAMPLE.COM\r\n');

  // Abrupt close with 0 bytes and no end rejects cleanly.
  await assert.rejects(() => query('whois.example.test', 'example.com', {
    connect: makeConnect((sock) => sock.emit('close', false)),
  }), /closed unexpectedly/);

  // Close with hadError=true (and no error event) rejects cleanly even after partial data.
  await assert.rejects(() => query('whois.example.test', 'example.com', {
    connect: makeConnect((sock) => {
      sock.emit('data', Buffer.from('partial'));
      sock.emit('close', true);
    }),
  }), /closed unexpectedly/);

  // Clean EOF (end) with 0 bytes still resolves ''.
  const empty = await query('whois.example.test', 'example.com', {
    connect: makeConnect((sock) => {
      sock.emit('end');
      sock.emit('close', false);
    }),
  });
  assert.equal(empty, '');
});

test('createSafeLookup & query: blocks DNS rebinding to private/loopback/link-local/multicast IPs', async () => {
  const blocked = [
    ['127.0.0.1', 4], ['10.0.0.1', 4], ['172.16.5.1', 4], ['192.168.1.1', 4],
    ['169.254.169.254', 4], ['100.64.0.1', 4], ['0.0.0.0', 4], ['224.0.0.1', 4], ['255.255.255.255', 4],
    ['::1', 6], ['::', 6], ['fe80::1', 6], ['fe80::1%en0', 6], ['fc00::1', 6],
    ['::ffff:127.0.0.1', 6], ['::ffff:169.254.169.254', 6], ['::ffff:224.0.0.1', 6], ['ff02::1', 6],
  ];
  for (const [ip, family] of blocked) {
    assert.equal(isBlockedIP(ip), true, ip);

    // Single-address lookup mode
    const single = createSafeLookup((_h, _o, cb) => cb(null, ip, family));
    await assert.rejects(() => new Promise((res, rej) => single('rebind.example.test', {}, (err, addr) => (err ? rej(err) : res(addr)))), /resolved to blocked address/, `single ${ip}`);

    // Node 20+ { all: true } lookup mode (including mixed public + private record)
    const allMode = createSafeLookup((_h, _o, cb) => cb(null, [{ address: '198.51.100.1', family: 4 }, { address: ip, family }]));
    await assert.rejects(() => new Promise((res, rej) => allMode('rebind.example.test', { all: true }, (err, list) => (err ? rej(err) : res(list)))), /resolved to blocked address/, `all ${ip}`);
  }

  // Empty address list is rejected.
  const emptyAll = createSafeLookup((_h, _o, cb) => cb(null, []));
  await assert.rejects(() => new Promise((res, rej) => emptyAll('rebind.example.test', { all: true }, (err, list) => (err ? rej(err) : res(list)))), /returned no addresses/);

  // Public IPv4 and IPv6 addresses are allowed.
  assert.equal(isBlockedIP('198.51.100.1'), false);
  assert.equal(isBlockedIP('2001:500:88:200::8'), false);
  const pubSingle = createSafeLookup((_h, _o, cb) => cb(null, '198.51.100.1', 4));
  const gotSingle = await new Promise((res, rej) => pubSingle('whois.example.test', {}, (err, addr, fam) => (err ? rej(err) : res({ addr, fam }))));
  assert.deepEqual(gotSingle, { addr: '198.51.100.1', fam: 4 });
  const pubAll = createSafeLookup((_h, _o, cb) => cb(null, [{ address: '198.51.100.1', family: 4 }, { address: '2001:500:88:200::8', family: 6 }]));
  const gotAll = await new Promise((res, rej) => pubAll('whois.example.test', { all: true }, (err, list) => (err ? rej(err) : res(list))));
  assert.equal(gotAll.length, 2);

  // Real net.connect rejects DNS rebinding via the lookup option before any TCP connection.
  for (const [ip, family] of [['127.0.0.1', 4], ['169.254.169.254', 4], ['::1', 6]]) {
    const stubLookup = (_host, opts, cb) => {
      if (opts?.all) cb(null, [{ address: ip, family }]);
      else cb(null, ip, family);
    };
    await assert.rejects(() => query('rebind.example.test', 'example.com', { lookup: stubLookup, timeoutMs: 2000 }), /resolved to blocked address/, `net.connect ${ip}`);
  }

  // whois() forwards the lookup option to query() when port43 is not overridden.
  await assert.rejects(() => whois('example.com', {
    iana: 'rebind.example.test',
    lookup: (_host, opts, cb) => (opts?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)),
  }), /resolved to blocked address/);
});
