// Classic WHOIS over TCP port 43 (what browsers cannot do). Follows the IANA referral to the
// registry, then the registry's referral to the registrar when one is given.
import net from 'node:net';
import { isPrivateIP } from '../extension/core/har-util.js';

const CONTROL_OR_SPACE = /[\x00-\x1f\x7f\s]/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

/** True when a WHOIS query/domain token contains no CR/LF, whitespace, or control characters. */
export function isValidQuery(q) {
  return typeof q === 'string' && q.length > 0 && q.length <= 255 && !CONTROL_OR_SPACE.test(q);
}

/** True when a WHOIS referral server is a valid public hostname or public unicast IPv4 address. */
export function isValidReferralHost(host) {
  if (typeof host !== 'string' || !host.length || host.length > 253 || CONTROL_OR_SPACE.test(host)) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || h.includes(':')) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (net.isIPv4(h)) {
    const first = Number(h.split('.')[0]);
    return !isPrivateIP(h) && first < 224;
  }
  const labels = h.split('.');
  if (labels.length < 2) return false;
  if (!TLD_RE.test(labels.at(-1))) return false;
  return labels.every((l) => LABEL_RE.test(l));
}

export function query(server, q, { port = 43, timeoutMs = 10_000, connect = net.connect } = {}) {
  if (typeof server !== 'string' || !server.length || CONTROL_OR_SPACE.test(server)) {
    return Promise.reject(new Error(`invalid WHOIS server: ${JSON.stringify(server)}`));
  }
  if (!isValidQuery(q)) {
    return Promise.reject(new Error(`invalid WHOIS query: ${JSON.stringify(q)}`));
  }
  return new Promise((resolve, reject) => {
    const socket = connect({ host: server, port });
    let data = '';
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`WHOIS ${server} timed out`)));
    socket.on('connect', () => socket.write(`${q}\r\n`));
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

function referral(text, re) {
  const raw = (text.match(re) || [])[1];
  if (!raw) return undefined;
  if (CONTROL_OR_SPACE.test(raw)) return raw;
  return raw.replace(/^whois:\/\//i, '').replace(/\/.*$/, '');
}

export async function whois(domain, { iana = 'whois.iana.org', port43 = query } = {}) {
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
  const root = await port43(iana, tld);
  const registry = referral(root, /^refer:[ \t]*(\S+)/im) || referral(root, /^whois:[ \t]*(\S+)/im);
  if (!registry) throw new Error(`no WHOIS server for .${tld}`);
  if (!isValidReferralHost(registry)) throw new Error(`invalid WHOIS referral server: ${JSON.stringify(registry)}`);
  let text = await port43(registry, cleanDomain);
  let server = registry;
  const registrar = referral(text, /Registrar WHOIS Server:[ \t]*(\S+)/i);
  if (registrar && registrar.toLowerCase() !== registry.toLowerCase() && isValidReferralHost(registrar)) {
    try {
      const more = await port43(registrar, cleanDomain);
      if (more.trim()) { text = `${text}\n\n${more}`; server = `${registry} → ${registrar}`; }
    } catch { /* registrar servers are often flaky; registry data is enough */ }
  }
  return { text, server };
}
