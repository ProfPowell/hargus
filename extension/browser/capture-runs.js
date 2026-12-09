// Multi-run timing orchestration: extra warm/cold loads that sample Web Vitals
// before the full reading load, discarding their network/console traffic.

import { HarRecorder } from '../core/recorder.js';
import { sampleOf } from '../core/runs.js';
import vitals from '../plugins/vitals.js';
import { withTimeout } from './capture-cdp.js';

/** How many loads this reading takes: 3 or 5 in reload mode when asked, otherwise 1. */
export function runsWanted(opts) {
  return opts?.mode === 'reload' && (opts.runs === 3 || opts.runs === 5) ? opts.runs : 1;
}

/**
 * The extra loads of a multi-run reading: reload, wait for idle, read the vitals. Timings only: no coverage, bodies,
 * console or traffic is kept, and a run that fails is listed in `skipped` instead of failing the reading.
 * Emulation and throttling are already on (attach). Runs are numbered 1..n-1; the full run is n.
 */
export async function runTimingRuns(session, n) {
  const samples = [];
  const skipped = [];
  session.timingRunning = true;
  try {
    for (let k = 1; k < n; k++) {
      try {
        session.report('loading', `Timing run ${k} of ${n}`);
        await session.reloadQuiet({ ignoreCache: !!session.opts.bypassCache });
        await session.waitForIdle({ idleMs: session.opts.idleMs, maxMs: session.opts.maxWaitSec * 1000, quiet: true });
        // A load event that never fired leaves the timings unfinished; they would drag the median.
        if (!session.loaded) { skipped.push({ run: k, reason: 'page did not finish loading' }); continue; }
        const collected = await withTimeout(session.evaluate(vitals.collect, null, 'main'), 5000, 'vitals');
        if (collected?.visibility !== 'visible') { skipped.push({ run: k, reason: 'tab was hidden' }); continue; }
        samples.push({ run: k, ...sampleOf(collected) });
      } catch (e) {
        if (session.detached) throw e;
        skipped.push({ run: k, reason: e.message });
      }
    }
  } finally {
    session.timingRunning = false;
    // Their traffic and console are not the reading: start the recorder and console over for the full run.
    const old = session.recorder;
    session.recorder = new HarRecorder({ bodies: session.opts.bodies, maxBodyBytes: (session.opts.maxBodyKB ?? 1024) * 1024 });
    session.recorder.longMs = old.longMs;
    session.recorder.mainFrameId = old.mainFrameId;
    session.recorder.targets = old.targets;
    session.console = { entries: [], dropped: 0 };
    session.bodyJobs = [];
  }
  session.runs = { requested: n, samples, skipped };
  return session.runs;
}
