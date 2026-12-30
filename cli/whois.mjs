// Classic WHOIS over TCP port 43 (what browsers cannot do). Follows the IANA referral to the
// registry, then the registry's referral to the registrar when one is given.
import dns from 'node:dns';
import net from 'node:net';
import { isPrivateIP, isPrivateHost, parseIPv6 } from '../extension/core/har-util.js';

const CONTROL_OR_SPACE = /[\x00-\x1f\x7f\s]/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

/** Hard cap on a single port-43 WHOIS response (256 KB). */
export const MAX_RESPONSE_BYTES = 256 * 1024;

/** True when an IP address is private, loopback, link-local, multicast, reserved, or malformed. */
export function isBlockedIP(ip) {
  if (typeof ip !== 'string' || !ip) return true;
  const clean = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (isPrivateIP(clean)) return true;
  if (net.isIPv4(clean)) return Number(clean.split('.')[0]) >= 224;
  if (net.isIPv6(clean)) {
    const h = parseIPv6(clean);
    if (!h) return true;
    // ff00::/8 multicast
    if ((h[0] & 0xff00) === 0xff00) return true;
    // ::ffff:0:0/96 wrapping multicast/reserved IPv4 (>= 224.0.0.0)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return (h[6] >> 8) >= 224;
    }
    return false;
  }
  return true;
}

/**
 * Wraps `dns.lookup` (or an injected lookup function) to reject private, loopback, link-local,
 * or non-unicast resolved IPs, preventing DNS rebinding against port 43.
 * Supports both single-address `(err, address, family)` and Node 20+ `{ all: true }` `(err, addresses[])` modes.
 */
export function createSafeLookup(baseLookup = dns.lookup) {
  return function safeLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const opts = options && typeof options === 'object' ? options : {};
    try {
      baseLookup(hostname, opts, (err, address, family) => {
        if (err) return callback(err);
        if (opts.all) {
          const list = Array.isArray(address)
            ? address
            : (typeof address === 'string' && address ? [{ address, family: family || (net.isIPv6(address) ? 6 : 4) }] : []);
          if (!list.length) return callback(new Error(`WHOIS lookup for ${hostname} returned no addresses`));
          const blocked = list.find((entry) => isBlockedIP(entry?.address));
          if (blocked) return callback(new Error(`WHOIS server ${hostname} resolved to blocked address ${blocked.address}`));
          return callback(null, list);
        }
        if (Array.isArray(address)) {
          const first = address[0];
          if (!first || address.some((entry) => isBlockedIP(entry?.address))) {
            const bad = address.find((entry) => isBlockedIP(entry?.address));
            return callback(new Error(`WHOIS server ${hostname} resolved to blocked address ${bad?.address ?? 'none'}`));
          }
          return callback(null, first.address, first.family);
        }
        if (isBlockedIP(address)) {
          return callback(new Error(`WHOIS server ${hostname} resolved to blocked address ${address}`));
        }
        return callback(null, address, family);
      });
    } catch (e) {
      callback(e);
    }
  };
}

/** True when a WHOIS query/domain token contains no CR/LF, whitespace, or control characters. */
export function isValidQuery(q) {
  return typeof q === 'string' && q.length > 0 && q.length <= 255 && !CONTROL_OR_SPACE.test(q);
}

/** True when a WHOIS referral server is a valid public hostname or public unicast IPv4 address. */
export function isValidReferralHost(host) {
  if (typeof host !== 'string' || !host.length || host.length > 253 || CONTROL_OR_SPACE.test(host)) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || h.includes(':') || isPrivateHost(h)) return false;
  if (net.isIPv4(h)) return !isBlockedIP(h);
  const labels = h.split('.');
  if (labels.length < 2) return false;
  if (!TLD_RE.test(labels.at(-1))) return false;
  return labels.every((l) => LABEL_RE.test(l));
}

export function query(server, q, {
  port = 43,
  timeoutMs = 10_000,
  totalTimeoutMs = timeoutMs,
  maxBytes = MAX_RESPONSE_BYTES,
  connect = net.connect,
  lookup = dns.lookup,
} = {}) {
  if (typeof server !== 'string' || !server.length || CONTROL_OR_SPACE.test(server)) {
    return Promise.reject(new Error(`invalid WHOIS server: ${JSON.stringify(server)}`));
  }
  const stripped = server.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (isPrivateHost(server) || (net.isIP(stripped) && isBlockedIP(stripped))) {
    return Promise.reject(new Error(`invalid WHOIS server: ${JSON.stringify(server)}`));
  }
  if (!isValidQuery(q)) {
    return Promise.reject(new Error(`invalid WHOIS query: ${JSON.stringify(q)}`));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let socket;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      fn(value);
    };
    const wallTimer = setTimeout(() => {
      const err = new Error(`WHOIS ${server} timed out`);
      finish(reject, err);
      socket?.destroy();
    }, totalTimeoutMs);
    try {
      socket = connect({ host: server, port, lookup: createSafeLookup(lookup) });
    } catch (err) {
      finish(reject, err);
      return;
    }
    socket.setTimeout(timeoutMs, () => {
      const err = new Error(`WHOIS ${server} timed out`);
      finish(reject, err);
      socket.destroy();
    });
    socket.on('connect', () => {
      if (!settled) socket.write(`${q}\r\n`);
    });
    socket.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        const err = new Error(`WHOIS ${server} response exceeded ${maxBytes} bytes`);
        finish(reject, err);
        socket.destroy();
        return;
      }
      chunks.push(buf);
    });
    socket.on('end', () => finish(resolve, Buffer.concat(chunks, totalBytes).toString('utf8')));
    socket.on('error', (err) => finish(reject, err));
    socket.on('close', (hadError) => {
      if (settled) return;
      if (!hadError && totalBytes > 0) finish(resolve, Buffer.concat(chunks, totalBytes).toString('utf8'));
      else finish(reject, new Error(`WHOIS ${server} closed unexpectedly`));
    });
  });
}

function referral(text, re) {
  const raw = (text.match(re) || [])[1];
  if (!raw) return undefined;
  if (CONTROL_OR_SPACE.test(raw)) return raw;
  return raw.replace(/^whois:\/\//i, '').replace(/\/.*$/, '');
}

export async function whois(domain, { iana = 'whois.iana.org', port43, lookup } = {}) {
  if (!isValidQuery(domain) || domain.startsWith('-')) {
    throw new Error(`invalid WHOIS domain: ${JSON.stringify(domain)}`);
  }
  const cleanDomain = domain.replace(/\.$/, '');
  const labels = cleanDomain.split('.');
  const tld = labels.at(-1);
  if (labels.length < 2 || labels.some((l) => !l) || !isValidQuery(tld)) {
    throw new Error(`invalid WHOIS domain: ${JSON.stringify(domain)}`);
  }
  if (!isValidReferralHost(iana)) {
    throw new Error(`invalid WHOIS server: ${JSON.stringify(iana)}`);
  }
  const runPort43 = port43 || ((host, q) => query(host, q, lookup ? { lookup } : {}));
  const root = await runPort43(iana, tld);
  const registry = referral(root, /^refer:[ \t]*(\S+)/im) || referral(root, /^whois:[ \t]*(\S+)/im);
  if (!registry) throw new Error(`no WHOIS server for .${tld}`);
  if (!isValidReferralHost(registry)) throw new Error(`invalid WHOIS referral server: ${JSON.stringify(registry)}`);
  let text = await runPort43(registry, cleanDomain);
  let server = registry;
  const registrar = referral(text, /Registrar WHOIS Server:[ \t]*(\S+)/i);
  if (registrar && registrar.toLowerCase() !== registry.toLowerCase() && isValidReferralHost(registrar)) {
    try {
      const more = await runPort43(registrar, cleanDomain);
      if (more.trim()) { text = `${text}\n\n${more}`; server = `${registry} → ${registrar}`; }
    } catch { /* registrar servers are often flaky; registry data is enough */ }
  }
  return { text, server };
}
