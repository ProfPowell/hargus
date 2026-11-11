// Reduce cached pages to signals, so a real site can be a committed test fixture without its HTML.
// Usage: node scripts/reduce-pages.mjs <cacheDir> <origin> <out.json>
// Cache file names are encodeURIComponent(url) (truncated to 180 chars) plus ".html".
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pageSignals } from '../extension/core/page-signals.js';

const [cacheDir, origin, out] = process.argv.slice(2);
if (!cacheDir || !origin || !out) {
  console.error('usage: node scripts/reduce-pages.mjs <cacheDir> <origin> <out.json>');
  process.exit(1);
}

const root = new URL(origin).origin + '/';
const pages = [];
for (const name of readdirSync(cacheDir).filter((n) => n.endsWith('.html'))) {
  const url = decodeURIComponent(name.slice(0, -'.html'.length));
  const signals = pageSignals(readFileSync(join(cacheDir, name), 'utf8'), url);
  // Links are kept for the start page only: enough to rebuild a one-click discovery.
  if (signals.url !== root) delete signals.links;
  pages.push(signals);
}
pages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

writeFileSync(out, JSON.stringify({ origin: root.slice(0, -1), fetched: '2026-11-09', pages }, null, 1) + '\n');
console.log(`${pages.length} pages -> ${out}`);
