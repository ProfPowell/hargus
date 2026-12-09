// Load-time JS and CSS code coverage collection via CDP Profiler and CSS domains.

import { buildCoverage, SKIP as COVERAGE_SKIP, JS_UNAVAILABLE } from '../core/coverage.js';
import { withTimeout } from './capture-cdp.js';

/** True when coverage was collected for at least one kind: what capture.coverage records. */
export function coverageRan(coverage) {
  return Boolean(coverage && !coverage.skipped);
}

/** Why a reading has no load coverage (opts.mode, settings.capture.coverage), or null when it is measured. */
export function coverageSkip(opts, settings) {
  if (opts?.mode === 'snapshot') return COVERAGE_SKIP.snapshot;
  if (opts?.mode === 'record') return COVERAGE_SKIP.record;
  if (settings?.capture?.coverage === false) return COVERAGE_SKIP.off;
  return null;
}

/**
 * Start load coverage just before the reload: V8 precise block coverage, then CSS rule usage (needs DOM and CSS).
 * The two halves are independent: the debugger API can refuse the Profiler domain to extensions (seen in Playwright's Chromium), so JS is then stored
 * as skipped and CSS goes on. Stylesheet headers are collected from here until takeCoverage. Only when both halves
 * fail is the whole coverage a skip. Nothing throws.
 */
export async function startLoadCoverage(session) {
  session.coverageSheets = new Map();
  session.coverageKindSkip = {};
  try {
    await withTimeout(session.send('Profiler.enable'), 5000, 'Profiler.enable');
    await withTimeout(session.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true }), 5000, 'Profiler.startPreciseCoverage');
  } catch (e) {
    // Only the missing-domain refusal means "not available to extensions"; a timeout or other failure says what happened.
    const msg = String(e?.message);
    session.coverageKindSkip.js = /Profiler\.\w+' wasn't found/i.test(msg) ? JS_UNAVAILABLE : `coverage failed: ${msg}`;
  }
  try {
    await withTimeout(session.send('DOM.enable'), 5000, 'DOM.enable');
    await withTimeout(session.send('CSS.enable'), 5000, 'CSS.enable');
    await withTimeout(session.send('CSS.startRuleUsageTracking'), 5000, 'CSS.startRuleUsageTracking');
  } catch (e) {
    session.coverageKindSkip.css = `coverage failed: ${e.message}`;
  }
  if (session.coverageKindSkip.js && session.coverageKindSkip.css) {
    session.coverage = { skipped: session.coverageKindSkip.css };
    await session.stopCoverage();
  }
}

/**
 * Take load coverage at the first network idle (`idle` false when that wait ran out), before anything else touches
 * the page, and summarise it. Each half that started is taken on its own; one that fails here is stored as that
 * kind's skip. Coverage, tracking and the DOM/CSS domains are stopped afterwards, so the focus probe and the keyboard
 * walk enable them afresh. Nothing throws.
 */
export async function takeLoadCoverage(session, idle) {
  if (session.coverage?.skipped || !session.coverageSheets) { session.coverageSheets = null; return; }
  const skip = { ...(session.coverageKindSkip || {}) };
  let profile;
  let ruleUsage;
  if (!skip.js) {
    try {
      ({ result: profile } = await withTimeout(session.send('Profiler.takePreciseCoverage'), 10_000, 'Profiler.takePreciseCoverage'));
    } catch (e) { skip.js = `coverage failed: ${e.message}`; }
  }
  if (!skip.css) {
    try {
      ({ ruleUsage } = await withTimeout(session.send('CSS.stopRuleUsageTracking'), 10_000, 'CSS.stopRuleUsageTracking'));
    } catch (e) { skip.css = `coverage failed: ${e.message}`; }
  }
  if (skip.js && skip.css) {
    session.coverage = { skipped: skip.css };
  } else {
    try {
      const tree = await withTimeout(session.send('Page.getFrameTree'), 3000, 'frame tree').catch(() => null);
      const documentUrl = tree?.frameTree?.frame?.url || session.recorder?.currentPage()?.url || session.initialUrl;
      session.coverage = buildCoverage({ profile, ruleUsage, headers: session.coverageSheets, documentUrl, idle, mainFrameId: session.mainFrameId, skip });
    } catch (e) {
      session.coverage = { skipped: `coverage failed: ${e.message}` };
    }
  }
  await session.stopCoverage();
}

/** Best-effort: stop coverage and drop the domains startCoverage enabled. */
export async function stopLoadCoverage(session) {
  session.coverageSheets = null;
  const quiet = (method) => withTimeout(Promise.resolve().then(() => session.send(method)), 3000, method).catch(() => {});
  await quiet('Profiler.stopPreciseCoverage');
  await quiet('Profiler.disable');
  await quiet('CSS.disable');
  await quiet('DOM.disable');
}
