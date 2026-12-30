// Runs plugins against a reading. Environment-neutral: the caller supplies fetch, settings and,
// for page-phase plugins, an evaluate() bridge into a live page. Used by the extension service
// worker (capture), the viewer (re-run lookups) and the Node CLI.

import * as util from './har-util.js';
import { resolve as dohResolve } from './doh.js';
import { pluginArea, normRating } from './score.js';

export const PHASES = ['page', 'analyze', 'enrich'];

export class SkipError extends Error {
  constructor(msg) { super(msg); this.name = 'SkipError'; }
}
export class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} from ${util.hostOf(url)}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

export function pluginEnabled(plugin, settings = {}) {
  if (settings.phases?.[plugin.phase] === false) return false;
  return settings.plugins?.[plugin.id]?.enabled ?? plugin.defaultEnabled !== false;
}

export function pluginOptions(plugin, settings = {}) {
  const defaults = Object.fromEntries((plugin.options || []).map((o) => [o.key, o.default]));
  return { ...defaults, ...(settings.plugins?.[plugin.id]?.options || {}) };
}

/**
 * env: {
 *   phases:   which phases to run (default all)
 *   settings: { plugins: {id:{enabled,options}}, keys: {...}, phases: {enrich:false}, lookups: {resolver} }
 *   fetch:    fetch implementation (default globalThis.fetch)
 *   evaluate(fn, args, world): run a self-contained function in the live page (page phase)
 *   inject(urls, world):       load vendor scripts into the page before collect (page phase)
 *   onProgress({ plugin, name, status })
 *   only:     [ids] run exactly these plugins, ignoring enabled flags
 *   offline:  when true (or when settings.phases.enrich === false), ctx.offline is true
 *   timeoutMs default per-plugin timeout
 *   views:    Promise resolved once the reading has its views (optional)
 * }
 */
export async function runPlugins(reading, plugins, env = {}) {
  const hp = reading.log._harplus;
  hp.plugins ||= {};
  const runCtrl = new AbortController();
  const shared = { dnsCache: new Map(), signal: runCtrl.signal };
  const phases = env.phases || PHASES;
  const active = (phase) => plugins.filter((p) => p.phase === phase &&
    (env.only ? env.only.includes(p.id) : pluginEnabled(p, env.settings)));
  const held = heldBack(phases.flatMap(active));
  const runSet = async (list) => {
    let pending = list;
    while (pending.length) {
      const ids = new Set(pending.map((p) => p.id));
      let ready = pending.filter((p) => !(p.after || []).some((d) => ids.has(d)));
      if (!ready.length) ready = pending; // dependency cycle: run them together
      await Promise.all(ready.map((p) => runOne(p, reading, env, shared)));
      pending = pending.filter((p) => !ready.includes(p));
    }
  };
  try {
    for (const phase of phases) {
      if (phase === 'page' && env.evaluate) await runProbes(reading, plugins, env, shared);
      await runSet(active(phase).filter((p) => !held.has(p.id)));
    }
    if (held.size) {
      if (env.views) await env.views;
      for (const phase of phases) await runSet(active(phase).filter((p) => held.has(p.id)));
    }
  } finally {
    runCtrl.abort();
  }
  return reading;
}

/** Plugins that need the views, plus every plugin transitively `after` one of them. */
export function heldBack(plugins) {
  const held = new Set(plugins.filter((p) => (p.needs || []).includes('views')).map((p) => p.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of plugins) if (!held.has(p.id) && (p.after || []).some((d) => held.has(d))) { held.add(p.id); grew = true; }
  }
  return held;
}

// Probes let non-page plugins sense the live page during capture and interpret it later
// (offline, re-runnable). Output is stored in _harplus.probes[pluginId].
async function runProbes(reading, plugins, env, shared = { dnsCache: new Map() }) {
  const hp = reading.log._harplus;
  hp.probes ||= {};
  const list = plugins.filter((p) => p.probe && p.phase !== 'page' &&
    (env.only ? env.only.includes(p.id) : pluginEnabled(p, env.settings)));
  for (const p of list) {
    const ms = p.timeoutMs ?? env.timeoutMs ?? 20_000;
    const contacted = new Map();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`probe timed out after ${ms / 1000}s`)), ms);
    try {
      // probe.args may be a function of ctx (e.g. derived from downloaded reference data)
      const args = typeof p.probe.args === 'function'
        ? await withAbort(Promise.resolve().then(() => p.probe.args(makeContext(p, reading, env, shared, ctrl.signal, contacted))), ctrl.signal)
        : p.probe.args ?? {};
      hp.probes[p.id] = await withAbort(
        Promise.resolve().then(() => env.evaluate(p.probe.collect, args, p.probe.world || 'isolated')),
        ctrl.signal,
      );
    } catch (e) {
      hp.probes[p.id] = { error: String(e?.message || e) };
    } finally {
      clearTimeout(timer);
    }
    // Hosts contacted while preparing the probe are reported with the plugin's result.
    if (contacted.size && hp.probes[p.id] && typeof hp.probes[p.id] === 'object') {
      hp.probes[p.id]._contacted = [...contacted].map(([host, count]) => ({ host, count }));
    }
  }
}

function mergeContacted(map, extra = []) {
  const out = new Map(map);
  for (const { host, count } of Array.isArray(extra) ? extra : []) out.set(host, (out.get(host) || 0) + (count || 0));
  return [...out].map(([host, count]) => ({ host, count }));
}

async function runOne(plugin, reading, env, shared) {
  const started = Date.now();
  const contacted = new Map();
  const timeoutMs = plugin.timeoutMs ?? env.timeoutMs ?? 20_000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`timed out after ${timeoutMs / 1000}s`)), timeoutMs);
  env.onProgress?.({ plugin: plugin.id, name: plugin.name, status: 'running' });
  /** @type {{ status: string, error?: string, data: any, findings: any[], summary: any[], supersedes?: any }} */
  let result;
  try {
    const ctx = makeContext(plugin, reading, env, shared, ctrl.signal, contacted);
    if (plugin.phase === 'page') {
      if (!env.evaluate) throw new SkipError('needs a live page — take a new reading');
      if (plugin.inject?.length) await withAbort(env.inject(plugin.inject, plugin.world || 'isolated'), ctrl.signal);
      if (plugin.collect) {
        const args = plugin.collectArgs ? plugin.collectArgs(ctx) : ctx.options;
        ctx.collected = await withAbort(env.evaluate(plugin.collect, args, plugin.world || 'isolated'), ctrl.signal);
      }
    }
    const out = plugin.run
      ? await withAbort(Promise.resolve().then(() => plugin.run(reading, ctx)), ctrl.signal)
      : { data: ctx.collected };
    result = { status: 'ok', ...normalize(out) };
  } catch (e) {
    result = {
      status: e?.name === 'SkipError' ? 'skipped' : 'error',
      error: String(e?.message || e),
      data: null, findings: [], summary: [],
    };
  } finally {
    clearTimeout(timer);
  }
  reading.log._harplus.plugins[plugin.id] = {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    phase: plugin.phase,
    area: pluginArea(plugin),
    ranAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    ...result,
    contacted: mergeContacted(contacted, reading.log._harplus.probes?.[plugin.id]?._contacted),
  };
  env.onProgress?.({ plugin: plugin.id, name: plugin.name, status: result.status, error: result.error });
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function combineSignals(...signals) {
  const active = signals.filter(Boolean);
  if (!active.length) return undefined;
  return active.length === 1 ? active[0] : AbortSignal.any(active);
}

function isAbortOrTimeout(e) {
  return e?.name === 'AbortError' || e?.name === 'TimeoutError' || /timed out|abort/i.test(String(e?.message || e));
}

function makeContext(plugin, reading, env, shared, signal, contacted) {
  const settings = env.settings || {};
  const baseFetch = env.fetch || globalThis.fetch.bind(globalThis);
  const fetch = (url, init = {}) => {
    const host = util.hostOf(String(url));
    contacted.set(host, (contacted.get(host) || 0) + 1);
    const sig = combineSignals(signal, init.signal);
    return baseFetch(url, { credentials: 'omit', ...init, ...(sig ? { signal: sig } : {}) });
  };
  const fetchJSON = async (url, init) => {
    const r = await fetch(url, init);
    if (!r.ok) throw new HttpError(r.status, String(url));
    return r.json();
  };
  const resolver = settings.lookups?.resolver || 'cloudflare';
  // Cached DoH queries run with the run-scoped signal so one plugin's short timeout does not abort
  // or poison the shared lookup for other plugins; aborted/timed-out entries are evicted from cache.
  const dnsFetch = (url, init = {}) => {
    const host = util.hostOf(String(url));
    contacted.set(host, (contacted.get(host) || 0) + 1);
    const sig = combineSignals(shared.signal, init.signal);
    return baseFetch(url, { credentials: 'omit', ...init, ...(sig ? { signal: sig } : {}) });
  };
  const dns = (name, type) => {
    const k = `${name}|${type}`;
    let entry = shared.dnsCache.get(k);
    if (!entry) {
      entry = dohResolve(dnsFetch, resolver, name, type).catch((e) => {
        if (isAbortOrTimeout(e) || shared.signal?.aborted) {
          if (shared.dnsCache.get(k) === entry) shared.dnsCache.delete(k);
        }
        return { status: 'ERROR', error: String(e?.message || e), ad: false, answers: [] };
      });
      shared.dnsCache.set(k, entry);
    }
    return withAbort(entry, signal).catch((e) => ({ status: 'ERROR', error: String(e?.message || e), ad: false, answers: [] }));
  };
  return {
    har: reading,
    target: reading.log._harplus.target || {},
    options: pluginOptions(plugin, settings),
    keys: settings.keys || {},
    offline: Boolean(env.offline || settings.phases?.enrich === false),
    results: reading.log._harplus.plugins,
    probe: reading.log._harplus.probes?.[plugin.id],
    whois: env.whois,     // optional port-43 WHOIS (Node CLI only): (domain) => { text, server }
    cache: env.cache,     // optional shared cache for large reference data (fingerprints, web-features)
    detectLanguage: env.detectLanguage, // optional text-language detector: (text) => Promise<{ code, share, reliable } | null>
    fetch,
    fetchJSON,
    dns,
    signal,
    util,
    skip(msg) { throw new SkipError(msg); },
    progress(text) { env.onProgress?.({ plugin: plugin.id, name: plugin.name, status: 'running', text: String(text) }); },
    collected: undefined,
  };
}

const PLACE_TEXT = ['url', 'text', 'region', 'selector', 'file', 'note'];

/** Where a finding applies: at most 200 plain objects with whitelisted, bounded keys. */
function normPlaces(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list) {
    if (out.length >= 200) break;
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const n = {};
    for (const k of PLACE_TEXT) if (typeof p[k] === 'string' && p[k]) n[k] = p[k].slice(0, 500);
    if (typeof p.status === 'number' && Number.isFinite(p.status)) n.status = p.status;
    else if (typeof p.status === 'string' && p.status) n.status = p.status.slice(0, 20);
    for (const k of ['line', 'entry']) if (Number.isInteger(p[k]) && p[k] >= 0) n[k] = p[k];
    if (Object.keys(n).length) out.push(n);
  }
  return out;
}

function normalize(out = {}) {
  const findings = (out.findings || []).filter((f) => f && f.title).map((f) => {
    const n = {
      severity: util.SEVERITY_RANK[f.severity] != null ? f.severity : 'info',
      category: f.category || 'quality',
      title: String(f.title),
    };
    if (f.detail) n.detail = String(f.detail);
    if (f.evidence != null) n.evidence = f.evidence;
    if (f.ref) n.ref = String(f.ref);
    if (Array.isArray(f.tags) && f.tags.length) n.tags = f.tags.slice(0, 20).map(String);
    if (f.id) n.id = String(f.id);
    if (f.subject) n.subject = String(f.subject);
    // Extent fields (core/extent.js): how many elements a finding affects, out of which population.
    const posInt = (x) => Number.isInteger(x) && x > 0;
    if (posInt(f.count)) n.count = f.count;
    if (posInt(f.of)) n.of = f.of;
    if (typeof f.unit === 'string' && f.unit) n.unit = f.unit.slice(0, 40);
    const places = normPlaces(f.places);
    if (places.length) n.places = places;
    return n;
  });
  const summary = (out.summary || [])
    .filter((s) => s && s.label && s.value != null && s.value !== '')
    .map((s) => {
      const n = { label: String(s.label), value: String(s.value) };
      const rating = normRating(s.rating);
      if (rating) n.rating = rating;
      if (s.headline) n.headline = true;
      return n;
    });
  const supersedes = (Array.isArray(out.supersedes) ? out.supersedes : [])
    .filter((s) => typeof s === 'string' && s && s.length <= 120).slice(0, 50);
  return supersedes.length ? { data: out.data ?? null, findings, summary, supersedes } : { data: out.data ?? null, findings, summary };
}
