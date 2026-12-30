// Viewport, thumbnail, and full-page screenshot capture, plus pixel statistics decoding.

import { REFBOXES_SRC } from '../core/refboxes-src.js';
import { imageStats } from '../core/view-checks.js';
import { withTimeout } from './capture-cdp.js';

const MAX_FULLPAGE_CSS_HEIGHT = 20_000;
const MAX_IMAGE_PX = 16_000;   // WebP limit is 16383
const THUMB_WIDTH = 480;

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function thumbnail(base64, mimeType) {
  const blob = await (await fetch(`data:${mimeType};base64,${base64}`)).blob();
  const bmp = await createImageBitmap(blob);
  try {
    const w = Math.max(1, Math.min(THUMB_WIDTH, bmp.width));
    const h = Math.max(1, Math.round(Math.min(bmp.height, bmp.width * 0.75) * (w / bmp.width)));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bmp, 0, 0, bmp.width, h * (bmp.width / w), 0, 0, w, h);
    const out = await canvas.convertToBlob({ type: 'image/webp', quality: 0.7 });
    return { data: toBase64(await out.arrayBuffer()), width: w, height: h };
  } finally {
    bmp.close?.();
  }
}

/** Decode a base64 screenshot and return imageStats (null if decoding isn't available or fails). */
export async function decodeStats(data, mimeType) {
  let bmp;
  try {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    bmp = await createImageBitmap(new Blob([bytes], { type: mimeType || 'image/webp' }));
    const w = Math.max(1, Math.min(bmp.width, 640)), h = Math.max(1, Math.round((bmp.height * w) / bmp.width));
    const c = new OffscreenCanvas(w, h); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0, w, h);
    return imageStats(g.getImageData(0, 0, w, h).data, w, h);
  } catch { return null; } finally {
    bmp?.close?.();
  }
}

/** Capture viewport (+ optional thumbnail and full-page) screenshots for a view. */
export async function shootView(session, view, { thumb = false, fullPage = true } = {}) {
  const shots = [];
  const m = await withTimeout(session.send('Page.getLayoutMetrics'), 5000, 'layout metrics');
  const vp = m.cssLayoutViewport || m.layoutViewport;
  const content = m.cssContentSize || m.contentSize;
  const dpr = (await withTimeout(session.evaluate(() => devicePixelRatio, null, 'isolated'), 3000, 'dpr').catch(() => 1)) || 1;

  if (thumb) session.report('screenshot', 'Capturing screenshots');
  const shot = await withTimeout(session.send('Page.captureScreenshot', {
    format: 'webp', quality: 80,
  }), 20_000, 'screenshot');
  shots.push({
    kind: 'viewport', view, mimeType: 'image/webp', encoding: 'base64', dpr,
    cssWidth: vp.clientWidth, cssHeight: vp.clientHeight, data: shot.data,
  });
  if (thumb) {
    try {
      const t = await thumbnail(shot.data, 'image/webp');
      shots.push({ kind: 'thumbnail', mimeType: 'image/webp', encoding: 'base64', width: t.width, height: t.height, data: t.data });
    } catch (e) { session.warnings.push(`thumbnail failed: ${e.message}`); }
  }

  if (session.opts.fullPage && fullPage) {
    const cssW = Math.min(Math.ceil(content.width), Math.ceil(vp.clientWidth * 1.5));
    const cssH = Math.min(Math.ceil(content.height), MAX_FULLPAGE_CSS_HEIGHT);
    const scale = Math.min(1, MAX_IMAGE_PX / (cssH * dpr), MAX_IMAGE_PX / (cssW * dpr));
    try {
      const full = await withTimeout(session.send('Page.captureScreenshot', {
        format: 'webp', quality: 70, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: cssW, height: cssH, scale },
      }), 30_000, 'full-page screenshot');
      // Reference boxes (up to 8 headings, landmarks or images spread down the page) at shot time: placeMarks looks for
      // them among the collect-time candidates to trust the markers when only the page grew.
      const refs = await withTimeout((async () => {
        const contextId = await session.isolatedContext();
        return session.send('Runtime.evaluate', { expression: `(${REFBOXES_SRC})()`, returnByValue: true, contextId });
      })(), 3000, 'reference boxes').then((r) => r.result?.value).catch(() => null);
      shots.push({
        kind: 'fullpage', view, mimeType: 'image/webp', encoding: 'base64', dpr, scale: Math.round(scale * 1000) / 1000,
        cssWidth: cssW, cssHeight: cssH, docWidth: Math.ceil(content.width), docHeight: Math.ceil(content.height), truncated: content.height > cssH, ...(Array.isArray(refs) && refs.length ? { refs } : {}), data: full.data,
      });
    } catch (e) { session.warnings.push(`full-page screenshot failed: ${e.message}`); }
  }
  return shots;
}
