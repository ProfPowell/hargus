#!/usr/bin/env node
// Compile Mozilla's Public Suffix List (public_suffix_list.dat) into the compact
// reversed-label trie embedded in extension/core/psl.js.
//
// Usage:
//   node scripts/update-psl.mjs                          # downloads latest from publicsuffix.org
//   node scripts/update-psl.mjs path/to/public_suffix_list.dat  # compiles a local copy

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, domainToASCII } from 'node:url';
import { dirname, resolve } from 'node:path';

export const PSL_URL = 'https://publicsuffix.org/list/public_suffix_list.dat';

const RULE_EXACT = 1;
const RULE_EXCEPTION = 2;
const SAFE_ASCII_RULE_RE = /^[a-z0-9.*!_-]+$/;

/**
 * Convert a single PSL rule (e.g. `公司.cn`, `*.kawasaki.jp`, `!www.ck`) to lowercase ASCII/punycode.
 * @param {string} rule
 * @returns {string}
 */
export function normalizeRuleToAscii(rule) {
  let prefix = '';
  let body = rule;
  if (body.startsWith('!')) {
    prefix = '!';
    body = body.slice(1);
  } else if (body.startsWith('*.')) {
    prefix = '*.';
    body = body.slice(2);
  }
  const ascii = domainToASCII(body).toLowerCase();
  if (!ascii) throw new Error(`Failed to convert PSL rule to ASCII: ${rule}`);
  const out = prefix + ascii;
  if (!SAFE_ASCII_RULE_RE.test(out)) {
    throw new Error(`Unexpected characters in normalized PSL rule: ${rule} -> ${out}`);
  }
  return out;
}

/**
 * Parse a `public_suffix_list.dat` file into separate normalized ICANN and Private rule lists.
 * @param {string} text
 * @returns {{ icann: string[], private: string[] }}
 */
export function parsePslText(text) {
  /** @type {'icann' | 'private' | null} */
  let section = null;
  /** @type {string[]} */
  const icann = [];
  /** @type {string[]} */
  const priv = [];

  for (const raw of text.split(/\r?\n/)) {
    if (raw.includes('===BEGIN ICANN DOMAINS===')) { section = 'icann'; continue; }
    if (raw.includes('===END ICANN DOMAINS===')) { section = null; continue; }
    if (raw.includes('===BEGIN PRIVATE DOMAINS===')) { section = 'private'; continue; }
    if (raw.includes('===END PRIVATE DOMAINS===')) { section = null; continue; }
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const rule = line.split(/\s+/)[0];
    if (!rule) continue;
    const ascii = normalizeRuleToAscii(rule);
    if (section === 'icann') icann.push(ascii);
    else if (section === 'private') priv.push(ascii);
  }

  return { icann, private: priv };
}

/**
 * Build a reversed-label trie from normalized ASCII PSL rules.
 * @param {string[]} rules
 * @returns {Record<string, any>}
 */
export function buildTrie(rules) {
  const root = Object.create(null);
  for (const rule of rules) {
    const isException = rule.startsWith('!');
    const body = isException ? rule.slice(1) : rule;
    const labels = body.split('.').reverse();
    let node = root;
    for (const label of labels) {
      if (!node[label]) node[label] = Object.create(null);
      node = node[label];
    }
    node[''] = isException ? RULE_EXCEPTION : RULE_EXACT;
  }
  return root;
}

/**
 * Serialize a reversed-label trie into the compact string representation used by `extension/core/psl.js`.
 * @param {Record<string, any>} node
 * @returns {string}
 */
export function serializeTrie(node) {
  const keys = Object.keys(node).filter((k) => k !== '').sort();
  let out = '';
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) out += ',';
    const key = keys[i];
    const child = node[key];
    const flag = child[''] || 0;
    const sub = serializeTrie(child);
    if (flag === RULE_EXCEPTION) out += '!';
    out += key;
    if (sub) {
      out += flag ? `(${sub})` : `{${sub}}`;
    }
  }
  return out;
}

/**
 * Compile raw `public_suffix_list.dat` text into compact trie strings and counts.
 * @param {string} text
 */
export function compilePsl(text) {
  const { icann, private: priv } = parsePslText(text);
  return {
    icannData: serializeTrie(buildTrie(icann)),
    privateData: serializeTrie(buildTrie(priv)),
    icannRules: icann.length,
    privateRules: priv.length,
  };
}

async function main() {
  const inputPath = process.argv[2];
  let text;
  if (inputPath) {
    text = readFileSync(inputPath, 'utf8');
  } else {
    const res = await fetch(PSL_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${PSL_URL}`);
    text = await res.text();
  }

  const compiled = compilePsl(text);
  if (compiled.icannRules < 1000 || compiled.privateRules < 100) {
    throw new Error(`Unexpectedly small PSL parse: ICANN=${compiled.icannRules}, Private=${compiled.privateRules}`);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const pslPath = resolve(here, '..', 'extension', 'core', 'psl.js');
  const current = readFileSync(pslPath, 'utf8');

  const startMarker = '// <PSL-DATA:START>';
  const endMarker = '// <PSL-DATA:END>';
  const startIdx = current.indexOf(startMarker);
  const endIdx = current.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error(`Could not find ${startMarker} ... ${endMarker} markers in ${pslPath}`);
  }

  const updatedDate = new Date().toISOString().slice(0, 10);
  const block = [
    startMarker,
    'export const PSL_META = {',
    `  source: '${PSL_URL}',`,
    `  updated: '${updatedDate}',`,
    `  icannRules: ${compiled.icannRules},`,
    `  privateRules: ${compiled.privateRules},`,
    '};',
    `const ICANN_DATA = '${compiled.icannData}';`,
    `const PRIVATE_DATA = '${compiled.privateData}';`,
    endMarker,
  ].join('\n');

  const next = current.slice(0, startIdx) + block + current.slice(endIdx + endMarker.length);
  writeFileSync(pslPath, next, 'utf8');
  console.log(
    `Updated ${pslPath}: ${compiled.icannRules} ICANN rules (${compiled.icannData.length} B), ` +
    `${compiled.privateRules} Private rules (${compiled.privateData.length} B).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
