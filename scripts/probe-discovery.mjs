// Probe: can the paced read of a site's linked pages run from inside the extension, from a protected site's point of view?
// Usage: node scripts/probe-discovery.mjs <url> [max]   (max defaults to 20; one request at a time, 500 ms apart)
// Loads the unpacked extension into Chromium, opens an extension page and runs core/discover.js there with a
// credentialless fetch, then prints the coverage line, `blocked` and the unreadable reasons.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlaywright } from '../cli/record.mjs';

const EXT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../extension');

export async function probe(url, max = 20) {
  const { chromium } = await loadPlaywright();
  const profile = await mkdtemp(join(tmpdir(), 'hargus-probe-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  try {
    const ours = (w) => w.url().endsWith('/background.js');
    const sw = context.serviceWorkers().find(ours) || await context.waitForEvent('serviceworker', { predicate: ours });
    const extId = new URL(sw.url()).host;
    // The start page is what the extension already holds from the open tab: load it as a visitor would and take its HTML.
    const tab = await context.newPage();
    await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await tab.waitForTimeout(2000);
    const startHtml = await tab.content();
    const startFinal = tab.url();
    await tab.close();
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extId}/ui/library.html`);
    return await page.evaluate(async ({ startUrl, startHtml, limit }) => {
      const { discover, coverageLine } = await import('/core/discover.js');
      const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
      const fetchPage = async (u) => {
        const res = await fetch(u, { credentials: 'omit', redirect: 'follow', headers: { Accept: ACCEPT } });
        const html = /html/i.test(res.headers.get('content-type') || '') ? await res.text() : null;
        return { status: res.status, url: res.url, html };
      };
      const d = await discover({ startUrl, startHtml, fetchPage, max: limit });
      return { coverage: coverageLine(d), blocked: d.blocked, read: d.read, linked: d.linked, requested: d.read + d.unreadable.length, stoppedBy: d.stoppedBy, unreadable: d.unreadable };
    }, { startUrl: startFinal, startHtml, limit: max });
  } finally {
    await context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [url, max] = process.argv.slice(2);
  if (!url) { console.error('Usage: node scripts/probe-discovery.mjs <url> [max]'); process.exit(2); }
  const r = await probe(url, max ? Number(max) : 20);
  if (r.error) { console.log(r.error); process.exit(1); }
  console.log(r.coverage);
  console.log(`requested ${r.requested}, read ${r.read}, blocked ${r.blocked}, stoppedBy ${r.stoppedBy}`);
  for (const u of r.unreadable) console.log(`unreadable: ${u.url} (${u.reason})`);
}
