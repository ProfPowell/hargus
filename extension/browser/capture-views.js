// Extra views orchestration: device, no-CSS, RTL, translated, pseudo-localized,
// vision deficiency, display media, text spacing, reflow, 200% text, breakpoints,
// no-images, and no-JS views, plus accessibility emulation reset.

import { primary } from '../core/language.js';
import { TRANSLATED_VIEWS, TRANSLATED_BUDGET_MS, classifyError, sameAsPage, needsFallback, viewBudget } from '../core/translation.js';
import { DEVICE_VIEWS, VISION_VIEWS, DISPLAY_VIEWS, VISION_DEFICIENCY, MEDIA_EMULATION, SPACING_CSS, pickBreakpoints, viewLabel } from '../core/views.js';
import { visionCheck } from '../core/view-checks.js';
import { translatePage, restoreTranslation, leftoverText } from './translate-view.js';
import { VIEW_DEVICES, MEDIA_QUERY, THROTTLE, withTimeout } from './capture-cdp.js';
import { settleLayout, settleRender, measureView, imagesProbe, prefsProbe, defaultFontSizes, restoreProbe, viewProbe } from './capture-view-probes.js';
import { freezeMedia, stripStyles, hideInlineImages, flipDir, textSpacing, pseudoText } from './capture-view-mutators.js';

/**
 * Extra screenshots after the reading is built: other devices and no CSS (toggled in place),
 * then the reload-based views at the end: no images and no JavaScript (each blocks something, reloads, then a normal reload restores the tab).
 * Each view is isolated: a failure becomes a warning and a viewsSkipped entry. A view's run is
 * timed; its restore is separate and always runs. Results are committed only if the run finished in time.
 */
export async function captureViews(session, reading) {
  const patch = { screenshots: [], capture: {}, warnings: [] };
  const w0 = session.warnings.length;
  const t0 = Date.now();
  session.viewsRunning = true;
  // The reading is built; views must not inherit its cache bypass or throttling, and their traffic is discarded.
  if (session.opts.bypassCache) await session.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
  if (THROTTLE[session.opts.throttle]) {
    await session.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
    await session.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
  }
  const hp = reading.log._harplus;
  const want = session.opts.views || {};
  const base = session.baseView;
  const views = {};
  const checks = {};
  const skipped = [];
  const measure = () => withTimeout(session.evaluate(measureView, null, 'isolated'), 5000, 'measure');
  // Collect a view's shots and measurements into locals; the caller commits them on success.
  const grab = async (id, live) => {
    const shots = await session.shoot(id);
    live?.();
    const measured = await measure();
    live?.();
    return { id, shots, measured };
  };
  const grabFold = async (id, measured, live) => {
    const shots = await session.shoot(id, { fullPage: false });
    live?.();
    const m = measured ? await measure() : null;
    live?.();
    return { id, shots, measured: m };
  };
  const settled = (cap) => withTimeout(session.evaluate(settleRender, cap, 'isolated'), cap + 2000, 'settle').catch(() => {});
  // Is the view's change in effect? Probed just before the shot: a full-page grab can resize the page.
  const probe = (kind, arg, world = 'isolated') => withTimeout(session.evaluate(viewProbe, [kind, arg ?? null], world), 3000, 'view check').catch(() => ({ ok: true, detail: 'not measured' }));
  // grab/grabFold, with the check taken first.
  const checked = async (check, shoot, live) => {
    const c = await check;
    live?.();
    const got = await shoot();
    live?.();
    return { ...got, check: c };
  };
  const viewTimings = [];
  const view = async (id, { runMs, restoreMs, run, restore }) => {
    if (want[id] === false || (VISION_VIEWS.includes(id) && want.vision === false)) { skipped.push({ view: id, reason: 'disabled' }); return; }
    if (session.detached) { skipped.push({ view: id, reason: `debugger detached (${session.detached})` }); return; }
    if (session.viewsAborted) { skipped.push({ view: id, reason: session.viewsAborted }); return; }
    const label = `${viewLabel(id)} view`;
    session.report('views', label);
    const t0 = Date.now();
    let ok = false;
    // Set once the run is given up and before the restore. A run calls live() after each await, so a late
    // finish stops instead of applying its remaining steps to the restored page.
    let cancelled = false;
    const live = () => { if (cancelled) throw new Error(`${label} cancelled`); };
    const p = run(live);
    try {
      const got = await withTimeout(p, runMs, label);
      patch.screenshots.push(...got.shots);
      if (got.measured) views[id] = got.measured;
      if (got.check) { checks[id] = got.check; if (got.check.ok === false) session.warnings.push(`${label}: may not reflect the setting — ${got.check.detail}`); }
      ok = true;
    } catch (e) {
      cancelled = true;
      skipped.push({ view: id, reason: e.message });
      if (/screenshot/.test(e.message) && /timed out/.test(e.message)) session.viewsAborted = 'tab hidden or not painting — screenshots timed out';
      session.warnings.push(`${label} failed: ${e.message}`);
      // Let the run reach its next live() check (bounded) so it does not overlap the restore.
      await withTimeout(p, 45_000, 'restore').catch(() => {});
    }
    cancelled = true;
    const runElapsed = Date.now() - t0;
    const r0 = Date.now();
    await withTimeout(restore(), restoreMs, `${label} restore`).catch((e) => session.warnings.push(`${label} restore failed: ${e.message}`));
    viewTimings.push({ view: id, runMs: runElapsed, restoreMs: Date.now() - r0, ok });
  };

  await measure().then((m) => { views[base] = m; }).catch((e) => session.warnings.push(`measuring the page failed: ${e.message}`));
  await withTimeout(session.evaluate(freezeMedia, true, 'isolated'), 3000, 'freeze media').catch(() => {});
  for (const id of DEVICE_VIEWS) {
    if (id === base) continue;
    await view(id, {
      runMs: 30_000,
      restoreMs: 20_000,
      run: async (live) => {
        await session.applyDevice(id);
        live();
        await settled(1500);
        live();
        await session.settle(4000);
        live();
        return checked(probe('device', VIEW_DEVICES[id].width), () => grab(id, live), live);
      },
      restore: () => session.applyDevice(base),
    });
  }
  await view('nocss', {
    runMs: 30_000,
    restoreMs: 20_000,
    run: async (live) => {
      await session.evaluate(stripStyles, true, 'isolated');
      live();
      await settled(1000);
      live();
      return checked(probe('nocss'), () => grab('nocss', live), live);
    },
    restore: () => session.evaluate(stripStyles, false, 'isolated'),
  });
  // Turning the styles off cancelled the frozen CSS animations and the restore started new ones: freeze those too
  // (the restore's transitions, from unstyled to styled values, are finished rather than held at their start).
  await withTimeout(session.evaluate(freezeMedia, true, 'isolated'), 3000, 'freeze media').catch(() => {});
  await view('rtl', {
    runMs: 30_000,
    restoreMs: 20_000,
    run: async (live) => {
      await session.evaluate(flipDir, true, 'isolated');
      live();
      await settled(1000);
      live();
      return checked(probe('rtl'), () => grab('rtl', live), live);
    },
    restore: () => session.evaluate(flipDir, false, 'isolated'),
  });
  await session.translatedViews(view, { want, skipped, checks, patch, settled, probe, checked, grab });
  // Long text stands in only when a translated view failed (or runs as itself when pseudo is switched off: view() records that).
  if (want.pseudo === false || needsFallback(patch.capture.translation, want)) {
    await view('pseudo', {
      runMs: 30_000,
      restoreMs: 20_000,
      run: async (live) => {
        await session.evaluate(pseudoText, true, 'isolated');
        live();
        await settled(1000);
        live();
        return checked(probe('pseudo'), () => grab('pseudo', live), live);
      },
      restore: () => session.evaluate(pseudoText, false, 'isolated'),
    });
  } else skipped.push({ view: 'pseudo', reason: 'not needed' });
  const a11yWanted = [...VISION_VIEWS, ...DISPLAY_VIEWS, 'spacing', 'reflow', 'text200'].some((id) => want[id] !== false);
  if (a11yWanted) {
    patch.capture.prefs = await withTimeout(session.evaluate(prefsProbe, null, 'isolated'), 5000, 'prefs probe')
      .catch((e) => { session.warnings.push(`preferences probe failed: ${e.message}`); return undefined; });
  }
  // A reference shot of the frozen page: the vision checks compare against it, not the (moving) base shot.
  let refStats = null;
  const visionWanted = want.vision !== false && VISION_VIEWS.some((id) => want[id] !== false);
  if (visionWanted) {
    const ref = await withTimeout(session.send('Page.captureScreenshot', { format: 'webp', quality: 80 }), 20_000, 'reference shot').catch(() => null);
    refStats = ref ? await session.decodeStats(ref.data, 'image/webp') : null;
  }
  // Two committed frames after the filter changes (a 200 ms cap covers hidden tabs where rAF doesn't fire).
  const frames = () => withTimeout(session.evaluate(() => new Promise((r) => { let n = 0; const t = () => (++n >= 2 ? r(true) : requestAnimationFrame(t)); requestAnimationFrame(t); setTimeout(() => r(true), 200); }), null, 'isolated'), 2000, 'frames').catch(() => {});
  for (const id of VISION_VIEWS) {
    await view(id, {
      runMs: 30_000,
      restoreMs: 10_000,
      run: async (live) => {
        await session.emulateFrames('Emulation.setEmulatedVisionDeficiency', { type: VISION_DEFICIENCY[id] });
        live();
        await settled(500);
        live();
        await frames();
        live();
        // Unclipped: through chrome.debugger a clipped capture skips the vision-deficiency filter.
        const got = await grabFold(id, false, live);
        live();
        const shot = got.shots.find((s) => s.kind === 'viewport');
        const stats = shot ? await session.decodeStats(shot.data, shot.mimeType) : null;
        live();
        return { ...got, check: visionCheck(id, stats, refStats) };
      },
      restore: () => session.emulateFrames('Emulation.setEmulatedVisionDeficiency', null),
    });
  }
  for (const id of DISPLAY_VIEWS) {
    await view(id, {
      runMs: 30_000,
      restoreMs: 10_000,
      run: async (live) => {
        await session.emulateFrames('Emulation.setEmulatedMedia', MEDIA_EMULATION[id]);
        live();
        await settled(1000);
        live();
        return checked(probe('media', MEDIA_QUERY[id]), () => grabFold(id, true, live), live);
      },
      restore: () => session.emulateFrames('Emulation.setEmulatedMedia', null),
    });
  }
  await view('spacing', {
    runMs: 30_000,
    restoreMs: 10_000,
    run: async (live) => {
      await session.evaluate(textSpacing, SPACING_CSS, 'isolated');
      live();
      await settled(1000);
      live();
      return checked(probe('spacing'), () => grabFold('spacing', true, live), live);
    },
    restore: () => session.evaluate(textSpacing, null, 'isolated'),
  });
  await view('reflow', {
    runMs: 30_000,
    restoreMs: 10_000,
    run: async (live) => {
      await session.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false });
      live();
      await withTimeout(session.evaluate(settleLayout, 3000, 'isolated'), 5000, 'settle').catch(() => {});
      live();
      return checked(probe('width', 320), () => grabFold('reflow', true, live), live);
    },
    restore: () => session.applyDevice(base),
  });
  // The user's real defaults, restored afterwards (the setting is browser-wide state we must not clobber).
  // Without them the view is skipped: restoring guessed sizes would clobber the user's settings.
  const fonts = want.text200 === false || session.detached ? null
    : await withTimeout(session.evaluate(defaultFontSizes, null, 'isolated'), 3000, 'font sizes').catch(() => null);
  const usable = !!fonts && [fonts.standard, fonts.fixed].every((v) => Number.isFinite(v) && v > 0);
  const clampFont = (v) => Math.min(48, Math.max(8, v));
  if (usable) session.fontDefaults = { standard: clampFont(fonts.standard), fixed: clampFont(fonts.fixed) };
  if (usable || want.text200 === false || session.detached || session.viewsAborted) {
    await view('text200', {
      runMs: 30_000,
      restoreMs: 10_000,
      run: async (live) => {
        session.fontsChanged = true;
        await session.send('Page.setFontSizes', { fontSizes: { standard: session.fontDefaults.standard * 2, fixed: session.fontDefaults.fixed * 2 } });
        live();
        await withTimeout(session.evaluate(settleLayout, 3000, 'isolated'), 5000, 'settle').catch(() => {});
        live();
        return checked(probe('fontSetting', session.fontDefaults.standard * 1.8), () => grabFold('text200', true, live), live);
      },
      restore: async () => {
        await session.send('Page.setFontSizes', { fontSizes: session.fontDefaults });
        session.fontsChanged = false;
      },
    });
  } else {
    skipped.push({ view: 'text200', reason: 'could not read default font sizes' });
  }
  if (a11yWanted) await session.resetA11y(base);
  if (want.breakpoints === false) {
    skipped.push({ view: 'breakpoints', reason: 'disabled' });
  } else {
    const css = hp.plugins?.css;
    const bps = css?.status === 'ok' ? pickBreakpoints(css.data?.media || []) : [];
    if (!bps.length) skipped.push({ view: 'breakpoints', reason: css?.status === 'ok' ? 'no px breakpoints' : 'css plugin not ok' });
    else {
      patch.capture.breakpoints = bps;
      const height = base !== 'desktop' && VIEW_DEVICES[base]
        ? VIEW_DEVICES[base].height
        : await withTimeout(session.evaluate(() => innerHeight, null, 'isolated'), 3000, 'viewport height').catch(() => 800);
      for (const b of bps) {
        for (const [id, width] of [[`bp${b}-below`, b - 1], [`bp${b}-at`, b]]) {
          await view(id, {
            runMs: 30_000,
            restoreMs: 10_000,
            run: async (live) => {
              await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
              live();
              await settled(1000);
              live();
              return checked(probe('width', width), () => grabFold(id, true, live), live);
            },
            restore: () => session.applyDevice(base),
          });
        }
      }
    }
  }
  await withTimeout(session.evaluate(freezeMedia, false, 'isolated'), 3000, 'unfreeze media').catch(() => {});
  if (want.noimages !== false && session.opts.mode !== 'reload') {
    skipped.push({ view: 'noimages', reason: 'not in reload mode' });
  } else {
    await view('noimages', {
      runMs: 60_000,
      restoreMs: 30_000,
      // live() before every step after an await: a run that outlives its timeout must not touch the restored page.
      run: async (live) => {
        await session.blockImages(true);
        live();
        // Skip the cache so memory-cached images cannot bypass the request blocking.
        await session.reloadQuiet({ ignoreCache: true });
        live();
        await session.settle(15_000);
        live();
        if (!session.loaded) throw new Error('page did not finish loading without images');
        // data: and blob: images never reach the network: hide them in the page and in every frame.
        const hidden = await session.evaluateFrames(hideInlineImages, true).then((n) => n.reduce((a, b) => a + (b || 0), 0)).catch(() => null);
        live();
        if (hidden) { await settled(500); live(); }
        await withTimeout(session.evaluate(freezeMedia, true, 'isolated'), 3000, 'freeze media').catch(() => {});
        live();
        const shots = await session.shoot('noimages');
        live();
        const got = { id: 'noimages', shots, measured: await measure() };
        live();
        // Cross-origin frames (an embedded video player) are their own sessions: probe each and add them up.
        const perFrame = await session.evaluateFrames(imagesProbe, null).catch(() => null);
        live();
        const p = perFrame && {
          imgPainted: 0, bgPainted: 0, mediaPlaying: 0, framesProbed: perFrame.length, inlineHidden: hidden ?? 0,
        };
        for (const f of perFrame || []) for (const k of ['imgPainted', 'bgPainted', 'mediaPlaying']) p[k] += f?.[k] || 0;
        if (perFrame?.some((f) => f?.inlineGaveUp)) p.inlineGaveUp = true;
        const left = p ? [p.imgPainted && `${p.imgPainted} images still painted`, p.bgPainted && `${p.bgPainted} image files loaded`, p.mediaPlaying && `${p.mediaPlaying} videos playing`].filter(Boolean) : ['not measured'];
        const note = (hidden ? ` (${hidden} inline images and backgrounds hidden)` : '') + (p?.inlineGaveUp ? ' (the page fought back; stopped after 200 re-applications)' : '');
        return { ...got, measured: got.measured && p ? { ...got.measured, ...p } : got.measured, check: { ok: !!p && left.length === 0, detail: p ? `${left.join(', ') || 'no images, backgrounds or video'}${note}` : 'not measured' } };
      },
      restore: async () => {
        await session.blockImages(false);
        await session.reloadQuiet().catch(() => {});
        await session.settle(15_000);
      },
    });
  }
  if (want.nojs !== false && session.opts.mode !== 'reload') {
    skipped.push({ view: 'nojs', reason: 'not in reload mode' });
  } else {
    await view('nojs', {
      runMs: 60_000,
      restoreMs: 30_000,
      run: async (live) => {
        await session.send('Emulation.setScriptExecutionDisabled', { value: true });
        live();
        await session.reloadQuiet();
        live();
        await session.settle(15_000);
        live();
        if (!session.loaded) throw new Error('page did not finish loading without JavaScript');
        return { ...(await grab('nojs', live)), check: { ok: true, detail: 'scripts disabled by the browser' } };
      },
      restore: async () => {
        await session.send('Emulation.setScriptExecutionDisabled', { value: false }).catch(() => {});
        await session.reloadQuiet().catch(() => {});
        await session.settle(15_000);
      },
    });
  }
  if (!session.detached) patch.capture.restoreCheck = await withTimeout(session.evaluate(restoreProbe, null, 'isolated'), 3000, 'restore check').catch(() => undefined);
  patch.capture.views = views;
  patch.capture.viewChecks = checks;
  patch.capture.viewsMs = Date.now() - t0;
  patch.capture.viewTimings = viewTimings;
  if (skipped.length) patch.capture.viewsSkipped = skipped;
  patch.warnings = session.warnings.slice(w0);
  patch.timing = { viewsMs: patch.capture.viewsMs };
  patch.finishedAt = new Date().toISOString();
  return patch;
}

/**
 * German, Arabic and Japanese, translated in the page by Chrome's on-device Translator. Each outcome is recorded in
 * patch.capture.translation[id]; an error that would fail every language (no translator, blocked by the site,
 * model not loading) fails the remaining views with the same reason instead of trying each. The three share one
 * time budget (TRANSLATED_BUDGET_MS); once it is spent the rest fail "out of time", which brings in the fallback.
 */
export async function translatedViews(session, view, { want, skipped, checks, patch, settled, probe, checked, grab }) {
  const started = Date.now();
  const translation = (patch.capture.translation = {});
  let htmlLang = null;
  let translateWorld = 'isolated';
  if (TRANSLATED_VIEWS.some(({ id }) => want[id] !== false)) {
    const info = await withTimeout(
      session.evaluate(() => ({ lang: document.documentElement.getAttribute('lang'), hasTranslator: typeof Translator !== 'undefined' && typeof Translator.create === 'function' }), null, 'isolated'),
      3000, 'page language',
    ).catch(() => null);
    htmlLang = info?.lang ?? null;
    translateWorld = info?.hasTranslator ? 'isolated' : 'main';
  }
  const source = primary(htmlLang) || 'en';
  let bail = null;
  for (const { id, lang, label } of TRANSLATED_VIEWS) {
    if (want[id] === false) {
      translation[id] = { status: 'skipped', reason: 'turned off' };
      await view(id, {}); // records the skip in viewsSkipped
      continue;
    }
    if (sameAsPage(lang, source)) {
      const reason = `page is already in ${label}`;
      translation[id] = { status: 'skipped', reason };
      skipped.push({ view: id, reason });
      continue;
    }
    const budget = bail ? null : viewBudget(TRANSLATED_BUDGET_MS - (Date.now() - started));
    if (!bail && !budget) bail = 'out of time for translated views';
    if (bail) {
      translation[id] = { status: 'failed', reason: bail };
      skipped.push({ view: id, reason: bail });
      continue;
    }
    const rtl = lang === 'ar';
    let leftovers = null;
    const before = skipped.length;
    const { runMs, timeoutMs, budgetMs, totalMs } = budget;
    await view(id, {
      runMs,
      restoreMs: 20_000,
      run: async (live) => {
        // Arabic is right-to-left: the rtl view's direction logic (and its keeper) goes on first.
        if (rtl) { await session.evaluate(flipDir, true, 'isolated'); live(); }
        // create() may download the model (about 80 MB, first time only); the report cannot tell, so it says "may".
        session.report('views', `${label} view — may download the translation model (first time only)`);
        // Never grant userGesture: true in the main world where page-controlled prototypes could abuse activation.
        await session.evaluate(translatePage, { source, target: lang, timeoutMs, budgetMs, totalMs }, translateWorld, { userGesture: translateWorld === 'isolated' });
        live();
        session.report('views', `${label} view`);
        await settled(1000);
        live();
        const got = await checked(probe('translated', lang, translateWorld), () => grab(id, live), live);
        live();
        leftovers = await withTimeout(session.evaluate(leftoverText, null, translateWorld), 5000, 'leftovers').catch(() => null);
        live();
        return got;
      },
      restore: async () => {
        try {
          await session.evaluate(restoreTranslation, null, translateWorld);
        } finally {
          if (rtl) await session.evaluate(flipDir, false, 'isolated');
        }
      },
    });
    const failedRun = skipped.slice(before).find((s) => s.view === id);
    if (failedRun) {
      const { reason, scope } = classifyError(failedRun.reason);
      translation[id] = { status: 'failed', reason };
      if (scope === 'all') bail = reason;
    } else if (checks[id]?.ok === false) {
      translation[id] = { status: 'failed', reason: checks[id].detail };
    } else if (checks[id]) {
      translation[id] = { status: 'ok', ...(leftovers ? { leftovers } : {}) };
    }
  }
}

/** Undo every accessibility emulation. Safe to repeat; each step is best effort. */
export async function resetA11y(session, base) {
  const quiet = (p) => withTimeout(Promise.resolve(p), 5000, 'reset').catch(() => {});
  await quiet(session.emulateFrames('Emulation.setEmulatedVisionDeficiency', null));
  await quiet(session.emulateFrames('Emulation.setEmulatedMedia', null));
  await quiet(session.evaluate(textSpacing, null, 'isolated'));
  await quiet(session.applyDevice(base || session.baseView));
  // Fonts only if the 200% text view changed them and did not put them back: the setting is the user's.
  if (session.fontsChanged && session.fontDefaults) {
    await withTimeout(session.send('Page.setFontSizes', { fontSizes: session.fontDefaults }), 5000, 'reset')
      .then(() => { session.fontsChanged = false; }, () => {});
  }
}
