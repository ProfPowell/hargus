// Tiny static server for the end-to-end test site, with headers worth reading.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('./site/', import.meta.url));
const TYPES = {
  '.map': 'application/json',
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webm': 'video/webm', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

// Pages for comparing sites: /cmp.html?site=<name>, or /cmp.html on <name>.localhost. Each differs in weight, alt text, contrast,
// description, language, a blocking script and a server delay; `compare.after` switches to a second version for before and after.
const CMP_SITES = {
  alpha: { title: 'Alpha Outfitters', hue: 205, imgs: 3, big: true, alt: false, desc: true, lang: true, delay: 0, after: { big: false, alt: true } },
  beta: { title: 'Beta Bakery', hue: 25, imgs: 2, big: false, alt: true, desc: true, lang: true, delay: 600, after: { delay: 1500, desc: false } },
  gamma: { title: 'Gamma Garage', hue: 140, imgs: 5, big: true, alt: true, desc: false, lang: true, delay: 300, faint: true, after: {} },
  delta: { title: 'Delta Dental', hue: 280, imgs: 1, big: false, alt: true, desc: true, lang: false, delay: 0, after: {} },
  epsilon: { title: 'Epsilon Estates', hue: 340, imgs: 4, big: false, alt: false, desc: true, lang: true, delay: 1200, after: {} },
  zeta: { title: 'Zeta Zoo', hue: 60, imgs: 6, big: true, alt: false, desc: false, lang: false, delay: 100, faint: true, busyMs: 400, after: {} },
  // For the punch list loop: faint text and images without alt; `compare.after` gives the images alt (the faint text stays).
  kappa: { title: 'Kappa Kilns', hue: 15, imgs: 2, big: false, alt: false, desc: true, lang: true, delay: 0, faint: true, after: { alt: true } },
};

function comparePage(name, after) {
  const base = CMP_SITES[name] || CMP_SITES.alpha;
  const s = after ? { ...base, ...base.after } : base;
  const alt = (i) => (s.alt ? ` alt="Photo ${i + 1} from ${s.title}"` : '');
  const imgs = Array.from({ length: s.imgs }, (_, i) => `<img src="/img/hero.svg?s=${name}&amp;n=${i}"${alt(i)} width="160" height="90">`).join('');
  return `<!doctype html>
<html${s.lang ? ' lang="en"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${s.title}</title>${s.desc ? `<meta name="description" content="${s.title}, a test page for comparing sites.">` : ''}
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:hsl(${s.hue} 60% 96%);color:#1a1a1a}
header{background:hsl(${s.hue} 55% 32%);color:#fff;padding:32px 24px}main{padding:24px;max-width:60rem}
.row{display:flex;flex-wrap:wrap;gap:12px}img{max-width:100%;height:auto;border-radius:6px}</style></head>
<body><header><h1>${s.title}</h1><p>Open every day of the week.</p></header>
<main><h2>About us</h2><p>${'We have served this town for many years and we are glad you found us. '.repeat(3)}</p>
<div class="row">${imgs}</div>${s.big ? `<p><img src="/img/big.jpg?s=${name}"${alt(9)} width="640" height="360"></p>` : ''}
<h2>Visit</h2><p>Find us on the high street, next to the station.</p>${s.faint ? '<p style="color:#c8c8c8">Opening hours may change on public holidays.</p>' : ''}</main>
${s.busyMs ? `<script>for (const end = Date.now() + ${s.busyMs}; Date.now() < end;);</script>` : ''}</body></html>`;
}

// A small site for Find page types, at /types/: a home page, two articles of one layout, the section page that lists
// them, an about page, a Japanese version of home and a dead link. The shared header has an image without alt on every
// page and a link that answers 404; the article layout has a faint paragraph. `fixed` (a set of 'header', 'article')
// removes them: the header's image gains alt and the dead link goes, the faint paragraph gets a readable colour.
const TYPES_SITE = 'Typeset Journal';
const PROSE = 'Every issue follows one story. It starts with a first sketch and ends on the printed page. The people who set the type add their notes. So do the people who ran the press. ';

// Apart from those defects the pages are clean (head tags, favicon, hreflang, skip link, print and font-size rules), so
// once both are fixed a recheck finds nothing left but what a local server cannot show (Deploy items).
function typesPage(path, fixed, origin) {
  const words = (n) => PROSE.repeat(n).trim();
  const header = `<header><img src="/img/hero.svg?types=logo" width="120" height="40"${fixed.has('header') ? ` alt="${TYPES_SITE}"` : ''}>
<nav><a href="/types/">Home</a> <a href="/types/articles">Articles</a> <a href="/types/articles/one">The first proof</a> <a href="/types/articles/two">Setting by hand</a> <a href="/types/about">About</a> <a href="/types/ja">日本語</a>${fixed.has('header') ? '' : ' <a href="/types/gone">Archive</a>'}</nav></header>`;
  const faint = fixed.has('article') ? '' : ' style="color:#c8c8c8"';
  const home = (h1) => `<div class="home-hero"><h1>${h1}</h1><div class="home-intro"><p>${words(1)}</p></div></div>
<section class="home-news"><h2>Latest</h2><div class="home-card"><p>${words(1)}</p></div></section>
<section class="home-links"><h2>Read on</h2><ul class="home-list"><li>Two articles on setting type</li><li>Who we are</li></ul></section>`;
  const article = (h1) => `<article class="post"><h1>${h1}</h1><div class="post-meta"><p>Filed under printing.</p></div>
<div class="post-body">${['Sketch', 'Proof', 'Press', 'Bind', 'Post'].map((h) => `<h2>${h}</h2><p>${words(1)}</p><p>${words(1)}</p>`).join('')}<p${faint}>Corrections to this article are noted at the end of the issue.</p></div>
<aside class="post-aside"><div class="post-tags"><p>Type, presses, ink.</p></div></aside></article>`;
  const pages = {
    '/types': { lang: 'en', title: TYPES_SITE, main: home(TYPES_SITE) },
    '/types/ja': { lang: 'ja', title: `タイプセット・ジャーナル | ${TYPES_SITE}`, main: home('タイプセット・ジャーナル') },
    '/types/articles/one': { lang: 'en', title: `The first proof | ${TYPES_SITE}`, main: article('The first proof') },
    '/types/articles/two': { lang: 'en', title: `Setting by hand | ${TYPES_SITE}`, main: article('Setting by hand') },
    '/types/articles': {
      lang: 'en', title: `Articles | ${TYPES_SITE}`,
      main: `<section class="index"><div class="index-head"><h1>Articles</h1><p>Everything we have published.</p></div>
<ul class="index-list"><li><a href="/types/articles/one">The first proof: how a page of the journal is checked before printing</a></li>
<li><a href="/types/articles/two">Setting by hand: the case, the stick and the galley, one line at a time</a></li>
<li><a href="/types/about">About the journal, the people who write it and the press that prints it</a></li></ul>
<div class="index-pager"><p>Page 1 of 1</p></div><div class="index-foot"><p>New articles appear monthly.</p></div></section>`,
    },
    '/types/about': {
      lang: 'en', title: `About | ${TYPES_SITE}`,
      main: `<div class="about-story"><h1>About</h1><p>${words(2)}</p></div><section class="about-team"><h2>The team</h2><div class="about-people"><p>Three editors and one printer.</p></div></section>
<div class="about-contact"><h2>Write to us</h2><p>Letters reach us at the print shop on the corner.</p></div><div class="about-map"><p>Open on weekdays.</p></div>`,
    },
  };
  const p = pages[path];
  if (!p) return null;
  const self = `${origin}${path === '/types' ? '/types/' : path}`;
  const desc = `${p.title}: a small test site for finding page types.`;
  return `<!doctype html>
<html lang="${p.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${p.title}</title><meta name="description" content="${desc}"><link rel="canonical" href="${self}">
<link rel="icon" href="/img/favicon.svg" type="image/svg+xml">
<meta property="og:title" content="${p.title}"><meta property="og:description" content="${desc}"><meta property="og:image" content="${origin}/img/big.jpg">
<meta property="og:url" content="${self}"><meta property="og:type" content="website"><meta property="og:site_name" content="${TYPES_SITE}"><meta name="twitter:card" content="summary_large_image">
${path === '/types' || path === '/types/ja' ? `<link rel="alternate" hreflang="en" href="${origin}/types/"><link rel="alternate" hreflang="ja" href="${origin}/types/ja">` : ''}
<style>body{margin:0;font:100%/1.5 system-ui,sans-serif;background:#fff;color:#1a1a1a}header{padding:16px 24px;background:#f2f2f2}
nav a{color:#0b4f8a;margin-right:12px}main{padding:24px;max-width:36rem}footer{padding:16px 24px;background:#f2f2f2}
.skip{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.skip:focus{width:auto;height:auto;clip-path:none;background:#fff;padding:8px}
@media print{header,nav,footer,.skip{display:none}}</style></head>
<body><a class="skip" href="#main">Skip to content</a>${header}
<main id="main">${p.main}</main>
<footer><p>${TYPES_SITE}, printed monthly.</p></footer></body></html>`;
}

// A site built in the browser, at /app/: every page's <main> and its navigation are empty until an inline script
// fills them, so the HTML as served links to nothing. Its two item pages share a layout; the help page has another.
// Plain requests see empty shells with no links; a tab sees the filled pages.
const APP_NAV = '<a href="/app/">Home</a> <a href="/app/items/red">Red</a> <a href="/app/items/blue">Blue</a> <a href="/app/help">Help</a>';
const APP_TEXT = 'This page is put together in the browser after it loads, so a plain request for it finds an empty main element and nothing more. ';
function appPage(path) {
  const text = (n) => APP_TEXT.repeat(n).trim();
  const item = (name) => `<section class="item-hero"><h1>${name}</h1><p class="item-lede">${text(1)}</p></section>
<div class="item-body"><p>${text(2)}</p></div><ul class="item-specs"><li>Made by hand</li><li>Ships in a week</li></ul>
<div class="item-price"><p>Twelve pounds.</p></div><div class="item-buy"><p>Ask at the counter.</p></div>`;
  const pages = {
    '/app': { title: 'Appshop', main: `<div class="home-hero"><h1>Appshop</h1><p>${text(1)}</p></div><div class="home-grid"><p>Red and blue.</p></div>` },
    '/app/items/red': { title: 'Red | Appshop', main: item('Red') },
    '/app/items/blue': { title: 'Blue | Appshop', main: item('Blue') },
    '/app/help': {
      title: 'Help | Appshop',
      main: `<div class="help-intro"><h1>Help</h1><p>${text(1)}</p></div><dl class="help-faq"><dt>Where?</dt><dd>${text(1)}</dd><dt>When?</dt><dd>${text(1)}</dd></dl>
<form class="help-form"><p class="help-note">Write to us.</p></form><div class="help-foot"><p>Answers within a day.</p></div>`,
    },
  };
  const p = pages[path];
  if (!p) return null;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${p.title}</title></head>
<body><header><nav id="nav"></nav></header>
<main id="main"></main>
<script>document.getElementById('nav').innerHTML = ${JSON.stringify(APP_NAV).replaceAll('<', '\\u003c')};
document.getElementById('main').innerHTML = ${JSON.stringify(p.main).replaceAll('<', '\\u003c')};</script></body></html>`;
}

// A guarded site of traps for the tab route, at /trap/: like /guarded/ it answers only page loads. One page opens
// alert() while it loads, one keeps its main thread busy after load, one sends the browser on to /trap/logout (which
// must never be requested), one is a download, and /trap/slow answers after `trap.slowMs`.
const TRAP_LINKS = ['a', 'slow', 'alert', 'busy', 'bye', 'export', 'b'];
function trapPage(path) {
  const name = path.split('/')[2] || '';
  if (name && !TRAP_LINKS.includes(name) && name !== 'logout') return null;
  const script = {
    alert: '<script>alert("Welcome back");</script>',
    busy: '<script>addEventListener("load", () => { for (const end = Date.now() + 3000; Date.now() < end;); });</script>',
    bye: '<script>location.href = "/trap/logout";</script>',
  }[name] || '';
  const title = name ? `${name} | Trapdoor` : 'Trapdoor';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body><header><nav>${TRAP_LINKS.map((l) => `<a href="/trap/${l}">${l}</a>`).join(' ')}</nav></header>
<main><h1>${title}</h1><p>${PROSE.repeat(2)}</p>${script}</main></body></html>`;
}

export function startServer(port = 0) {
  const compare = { after: false };
  // The /types/ site's fixes, switched by POST /types/__fix?fixed=header,article; /types/about answers after `slowMs`
  // (POST /types/__slow?ms=); `hits` is every page path requested.
  const types = { fixed: new Set(), slowMs: 0, hits: [] };
  const guarded = { redirects: [] }; // /guarded/: the redirects it served to page loads
  const app = { hits: [] }; // /app/: every page path requested
  const trap = { slowMs: 0, hits: [] }; // /trap/: the slow page's delay (POST /trap/__slow?ms=) and every request's path
  const hits = []; // [{ path, search, at, cache }] for the document, the frame's image and the streamed video, so tests can order them
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let path = url.pathname;
    if (path === '/' || path === '/index.html' || path === '/img/lazy-a.png' || path === '/img/loop.webm') hits.push({ path, search: url.search, at: Date.now(), cache: req.headers['cache-control'] || '' });
    if (path === '/head-400') {
      if (req.method === 'HEAD') { res.writeHead(400); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><title>Dislikes HEAD</title><p>ok</p>');
    }
    if (path === '/old') { res.writeHead(301, { location: '/' }); return res.end(); }
    if (path === '/cmp.html') {
      const sub = /^([a-z]+)\.localhost(?::\d+)?$/.exec(req.headers.host || '')?.[1];
      const name = url.searchParams.get('site') || sub || 'alpha';
      const { delay } = { ...CMP_SITES[name], ...(compare.after ? CMP_SITES[name]?.after : {}) };
      if (delay) await new Promise((r) => setTimeout(r, delay));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(comparePage(name, compare.after));
    }
    if (path === '/types/__fix' && req.method === 'POST') {
      types.fixed = new Set((url.searchParams.get('fixed') || '').split(',').filter(Boolean));
      res.writeHead(204);
      return res.end();
    }
    if (path === '/types/__slow' && req.method === 'POST') {
      types.slowMs = Number(url.searchParams.get('ms')) || 0;
      res.writeHead(204);
      return res.end();
    }
    if (path === '/types' || path.startsWith('/types/')) {
      types.hits.push(path.replace(/\/+$/, ''));
      if (path === '/types/about' && types.slowMs) await new Promise((r) => setTimeout(r, types.slowMs));
      // A ?fixed= flag on the URL adds to what the server was switched to.
      const fixed = new Set([...types.fixed, ...(url.searchParams.get('fixed') || '').split(',').filter(Boolean)]);
      const page = typesPage(path.replace(/\/+$/, ''), fixed, `http://${req.headers.host}`);
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(page || '<!doctype html><title>Not found</title><h1>404</h1>');
    }
    // /guarded/: the /types/ pages again, but only for a page load: any other request (a plain fetch sends
    // sec-fetch-dest: empty) is refused, as a protected site refuses scripts.
    if (path === '/guarded' || path.startsWith('/guarded/')) {
      if (req.headers['sec-fetch-dest'] !== 'document') { res.writeHead(403, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>Forbidden</title><h1>403</h1>'); }
      // The section page adds its trailing slash, with a redirect served as text/plain (as some hosts do).
      if (path === '/guarded/articles') {
        guarded.redirects.push(path);
        res.writeHead(301, { location: '/guarded/articles/', 'content-type': 'text/plain' });
        return res.end('Moved Permanently');
      }
      const page = typesPage(path.replace(/^\/guarded/, '/types').replace(/\/+$/, ''), types.fixed, `http://${req.headers.host}`);
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(page ? page.replaceAll('/types', '/guarded') : '<!doctype html><title>Not found</title><h1>404</h1>');
    }
    if (path === '/trap/__slow' && req.method === 'POST') {
      trap.slowMs = Number(url.searchParams.get('ms')) || 0;
      res.writeHead(204);
      return res.end();
    }
    if (path === '/trap' || path.startsWith('/trap/')) {
      const p = path.replace(/\/+$/, '');
      trap.hits.push(p);
      if (req.headers['sec-fetch-dest'] !== 'document') { res.writeHead(403, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>Forbidden</title><h1>403</h1>'); }
      if (p === '/trap/slow' && trap.slowMs) await new Promise((r) => setTimeout(r, trap.slowMs));
      if (p === '/trap/export') {
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"' });
        return res.end('a,b\n1,2\n');
      }
      const page = trapPage(p);
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(page || '<!doctype html><title>Not found</title><h1>404</h1>');
    }
    if (path === '/app' || path.startsWith('/app/')) {
      app.hits.push(path.replace(/\/+$/, ''));
      const page = appPage(path.replace(/\/+$/, ''));
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(page || '<!doctype html><title>Not found</title><h1>404</h1>');
    }
    // Mock validators (so the e2e run exercises the extension's POSTs without the internet).
    if (path.startsWith('/__mock/nu/')) {
      let html = '';
      for await (const chunk of req) html += chunk;
      res.writeHead(200, { 'content-type': 'application/json' });
      // The /types/ site's pages are valid: its punch list loop can end with nothing left to fix.
      if (html.includes('a small test site for finding page types')) return res.end('{ "messages": [] }');
      return res.end(JSON.stringify({ messages: [{ type: 'error', lastLine: 12, firstColumn: 3, message: 'Duplicate ID “dup”.', extract: '<span id="dup">' }, { type: 'error', lastLine: 12, message: 'Bad value “” for attribute “id” on element “div”: An ID must not be the empty string.' }] }));
    }
    if (path.startsWith('/__mock/greencheck/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ url: path.slice('/__mock/greencheck/'.length), green: true, hosted_by: 'Test Host' }));
    }
    if (path.startsWith('/__mock/css')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      // The /types/ site's CSS is valid, as its HTML is (it has no stylesheet file, so the validator is given the page URL).
      if (/\/types\b/.test(url.searchParams.get('uri') || '')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{ "cssvalidation": { "uri": "x", "validity": true, "result": { "errorcount": 0, "warningcount": 0 }, "errors": [], "warnings": [] } }'); }
      const ok = /multipart\/form-data/.test(req.headers['content-type'] || '') && body.includes('name="text"');
      // Deliberate delay: analysis cannot finish before this lookup returns, so a reading
      // stays 'pending' for at least 1.5 s after capture() resolves. The e2e "saved before
      // analysis" assertion relies on this window instead of racing the lookups.
      await new Promise((r) => setTimeout(r, 1500));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(`{ "cssvalidation": { "uri": "x", "validity": false, "result": { "errorcount": 1, "warningcount": 0 }, "errors": [ { "source": "x", "line": 3, "context": " :root ", "type": "value", "message": "${ok ? 'Value Error : color oklch() is not a color value' : 'NO FORM DATA'}" } ], "warnings": [ , ] } }`);
    }
    // Optional reference data for full-fidelity runs: HARPLUS_E2E_WA (webappanalyzer/src), HARPLUS_E2E_WF (web-features data.json)
    if (path.startsWith('/__data/wa/') && process.env.HARPLUS_E2E_WA) {
      try {
        const body = await readFile(join(process.env.HARPLUS_E2E_WA, path.slice('/__data/wa/'.length)));
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        return res.end(body);
      } catch { res.writeHead(404); return res.end(); }
    }
    if (path === '/__data/web-features.json' && process.env.HARPLUS_E2E_WF) {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      return res.end(await readFile(process.env.HARPLUS_E2E_WF));
    }
    if (req.method === 'POST') { res.writeHead(204); return res.end(); }
    if (path === '/missing-page') {
      await new Promise((r) => setTimeout(r, 400));
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<!doctype html><title>Not found</title><h1>404</h1>');
    }
    if (path === '/') path = '/index.html';
    if (path === '/api/data.json') path = '/api.json';
    const file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    let body;
    try { body = await readFile(file); } catch {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<!doctype html><title>Not found</title><h1>404</h1>');
    }
    const headers = { 'content-type': TYPES[extname(file)] || 'application/octet-stream' };
    // A page that embeds a frame from the other origin (localhost) names the port.
    if (path === '/consent-sp.html' || path === '/consent-sp-open.html') body = Buffer.from(body.toString().replaceAll('__PORT__', String(server.address().port)));
    if (path === '/index.html') {
      body = Buffer.from(body.toString().replaceAll('__PORT__', String(server.address().port)));
      Object.assign(headers, {
        server: 'nginx/1.18.0', 'x-powered-by': 'PHP/7.4.3', 'cache-control': 'no-cache',
        'set-cookie': ['sid=abc123; Path=/', 'pref=dark; Path=/; SameSite=Lax'],
      });
    }
    // A strict style CSP: no inline <style> and no style attributes (gov.uk's kind).
    if (path === '/csp.html') headers['content-security-policy'] = "style-src 'self'";
    if (path === '/app.css') {
      body = gzipSync(body);
      Object.assign(headers, { 'content-encoding': 'gzip', 'cache-control': 'max-age=3600' });
    }
    res.writeHead(200, headers);
    res.end(body);
  });
  return new Promise((resolve) => server.listen(port, '0.0.0.0', () => resolve({
    port: server.address().port,
    hits,
    compare,
    types,
    guarded,
    app,
    trap,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { port } = await startServer(Number(process.argv[2]) || 8080);
  console.log(`test site on http://127.0.0.1:${port}/`);
}
