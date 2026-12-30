// Focus ring probe (forced :focus/:focus-visible via CDP) and keyboard Tab walk orchestration.

import { kbStart, kbActive, describeFocus, kbConfine, kbSkipFrame, kbSetAside, kbRestart, kbRestore } from './keyboard-walk.js';
import { KB_LIMITS, CMP_TOOLS, walkEnd, confinedCandidate, isBanner, frameAction, confinedVerdict, dropTrailingNone, uniqueCount } from '../core/keyboard.js';
import { focusChanges, nearFocusChange } from '../core/focus.js';
import { fnSource, withTimeout } from './capture-cdp.js';

/**
 * Focus that moves into a frame (or a late script) can read as "nothing" for a moment after Tab. Re-read up to
 * `frames` more times, a frame apart, before giving up. `read` resolves to the active element's objectId or null;
 * `frame` waits one animation frame (injectable for tests).
 */
export async function settleActive(read, frames = 2, frame = () => Promise.resolve()) {
  let id = await read();
  for (let i = 0; !id && i < frames; i++) { await frame(); id = await read(); }
  return id;
}

/* ------------------------------------------- self-contained focus page fns */

/** Mark one visible sample per focusable kind with data-harplus-focus; count :focus rules that kill the outline. */
function focusSamples() {
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
    && !el.closest('[aria-hidden="true"], [hidden]') && !el.matches(':disabled');
  const path = (el) => {
    const parts = [];
    const esc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(s) : s);
    for (let n = el; n && n.nodeType === 1 && parts.length < 4; n = n.parentElement) {
      let p = n.localName;
      if (n.id) { parts.unshift(`${p}#${esc(n.id)}`); break; }
      if (n.classList.length) p += `.${[...n.classList].slice(0, 2).map(esc).join('.')}`;
      parts.unshift(p);
    }
    return parts.join(' > ');
  };
  const first = (sel, extra = () => true) => [...document.querySelectorAll(sel)].find((el) => !el.hasAttribute('data-harplus-focus') && shown(el) && extra(el));
  const kinds = [
    ['inline-link', () => first('p a[href], li a[href]', (a) => !a.closest('nav')
      && (a.parentElement.textContent || '').trim().length > (a.textContent || '').trim().length)],
    ['nav-link', () => first('nav a[href]')],
    ['button', () => first('button, [role="button"]')],
    ['text-input', () => first('input[type="text" i], input[type="email" i], input[type="search" i], input[type="tel" i], input[type="url" i], input[type="password" i], input:not([type]), textarea')],
    ['select', () => first('select')],
    ['checkbox', () => first('input[type="checkbox" i], input[type="radio" i]')],
    ['summary', () => first('summary')],
    ['custom', () => first('[tabindex="0"][role]', (el) => !el.matches('a, button, input, select, textarea, summary'))],
  ];
  const samples = [];
  for (const [kind, pick] of kinds) {
    const el = pick();
    if (!el || el.hasAttribute('data-harplus-focus')) continue;
    el.setAttribute('data-harplus-focus', kind);
    samples.push({ kind, selector: path(el) });
  }
  // Freeze transitions/animations on the samples so the forced-state read sees final values, not a frame mid-transition.
  // An inline !important style via CSSOM (page CSP can't block it); focusUnmark restores the original the same way.
  for (const el of document.querySelectorAll('[data-harplus-focus]')) {
    if (el.hasAttribute('data-harplus-focus-style')) continue;
    el.setAttribute('data-harplus-focus-style', JSON.stringify(el.hasAttribute('style') ? el.style.cssText : null));
    el.style.setProperty('transition', 'none', 'important');
    el.style.setProperty('animation', 'none', 'important');
  }
  let outlineNone = 0;
  const walk = (rules, depth) => {
    for (const r of rules || []) {
      const sel = r.selectorText || '';
      // `:not(:focus-visible)` rules are the recommended pattern; `:focus-within` alone is not an own-focus rule.
      if (sel && !/:not\(\s*:focus-visible\s*\)/.test(sel) && /:focus(?!-within)/.test(sel)) {
        const s = r.style;
        const killed = /^(none|0(px)?)$/.test((s.outlineStyle || '').trim()) || s.outlineWidth === '0px' || /^(none|0)\b/.test((s.outline || '').trim());
        // A real replacement: a value that is set and is not none/0/transparent/initial (shorthand wins over its longhands).
        const real = (v) => { const t = (v || '').trim().toLowerCase(); return t && !/^(none|0|0px|transparent|initial|inherit|unset)(\s+(none|0|0px|initial))*$/.test(t); };
        const replaced = real(s.boxShadow) || (s.border ? real(s.border) : real(s.borderColor) || real(s.borderWidth))
          || (s.background ? real(s.background) : real(s.backgroundColor)) || real(s.textDecoration) || real(s.textDecorationLine);
        if (killed && !replaced) outlineNone++;
      }
      if (r.cssRules && depth < 4) walk(r.cssRules, depth + 1);
    }
  };
  for (const sh of document.styleSheets) { try { walk(sh.cssRules, 0); } catch { /* cross-origin sheet */ } }
  return { samples, outlineNone };
}

/** Computed focus-relevant styles of each marked sample, keyed by kind. */
function focusStyles() {
  const out = {};
  for (const el of document.querySelectorAll('[data-harplus-focus]')) {
    const cs = getComputedStyle(el);
    out[el.getAttribute('data-harplus-focus')] = {
      outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor, boxShadow: cs.boxShadow,
      borderColor: cs.borderColor, borderWidth: cs.borderWidth, backgroundColor: cs.backgroundColor,
      textDecorationLine: cs.textDecorationLine, color: cs.color,
    };
  }
  return out;
}

/** Undo focusSamples: restore each sample's style attribute and drop the marks. Safe to repeat. */
function focusUnmark() {
  for (const el of document.querySelectorAll('[data-harplus-focus-style]')) {
    let style = null;
    try { style = JSON.parse(el.getAttribute('data-harplus-focus-style')); } catch { /* malformed: drop the inline style */ }
    if (style == null) el.removeAttribute('style'); else el.style.cssText = style;
    el.removeAttribute('data-harplus-focus-style');
  }
  for (const el of document.querySelectorAll('[data-harplus-focus]')) el.removeAttribute('data-harplus-focus');
}

/* ------------------------------------------- CDP focus & keyboard capture */

/**
 * Force :focus/:focus-visible on one sample per kind via CDP (no focus events, no page scripts) and diff styles.
 * Every CDP call has its own short timeout; `state.aborted` stops a late finish from writing the result.
 */
export async function runFocusProbe(session, hp, state = {}) {
  // Each step is bounded, and an abort (outer timeout) throws straight to the finally so no further CDP work starts.
  const step = async (p, label) => {
    if (state.aborted) throw new Error('focus probe aborted');
    const v = await withTimeout(Promise.resolve(p), 3000, label);
    if (state.aborted) throw new Error('focus probe aborted');
    return v;
  };
  const nodes = [];
  try {
    const marked = await step(session.evaluate(focusSamples, null, 'isolated'), 'focus sampling');
    if (!marked?.samples?.length) {
      hp.capture.focus = { samples: [], outlineNone: marked?.outlineNone || 0 };
      return;
    }
    const before = await step(session.evaluate(focusStyles, null, 'isolated'), 'focus styles');
    await step(session.send('DOM.enable'), 'DOM.enable');
    await step(session.send('CSS.enable'), 'CSS.enable');
    const { root } = await step(session.send('DOM.getDocument', { depth: 0 }), 'DOM.getDocument');
    const { nodeIds } = await step(session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-harplus-focus]' }), 'DOM.querySelectorAll');
    await step((async () => {
      for (const nodeId of nodeIds) {
        if (state.aborted) return;
        nodes.push(nodeId);
        await session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
      }
    })(), 'forcing focus states');
    const after = await step(session.evaluate(focusStyles, null, 'isolated'), 'focus styles');
    hp.capture.focus = {
      samples: marked.samples.map((s) => ({ ...s, changed: focusChanges(before?.[s.kind], after?.[s.kind]) })),
      outlineNone: marked.outlineNone || 0,
    };
  } finally {
    await session.focusCleanup(nodes);
  }
}

/** Best-effort undo of the probe: clear forced states, remove the marks, drop the CSS/DOM domains. */
export async function cleanupFocusProbe(session, nodes = []) {
  const quiet = (p, label) => withTimeout(Promise.resolve(p), 3000, label).catch(() => {});
  for (const nodeId of nodes) await quiet(session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }), 'focus reset');
  await quiet(session.evaluate(focusUnmark, null, 'isolated'), 'focus unmark');
  await quiet(session.send('CSS.disable'), 'CSS.disable');
  await quiet(session.send('DOM.disable'), 'DOM.disable');
}

/**
 * Press Tab from the top of the page (CDP key events, Tab only: nothing is activated or clicked) and record every
 * focus stop until the first stop comes back, a trap, focus leaving the page, a frame holding focus, KB_LIMITS.stops
 * stops or KB_LIMITS.ms. When the first phase is confined to a banner or dialog open on load (core/keyboard.js
 * confinedCandidate, then kbConfine in the page), its stops become `banner.stops`, the banner is set aside without
 * choosing anything (kbSetAside) and the walk starts again from the top (the page phase, `stops`), within the same
 * caps. A navigation aborts it. Banner, attributes, focus and scroll are put back in kbRestore, also on an error or
 * an abort. `state.aborted` (outer timeout) stops it at the next step.
 */
export async function runKeyboardWalk(session, hp, state = {}) {
  const t0 = Date.now();
  const step = async (p, label, ms = 3000) => {
    if (state.aborted) throw new Error('keyboard walk aborted');
    return withTimeout(Promise.resolve(p), ms, label);
  };
  const TAB = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  const watch = { navigated: false };
  const p1 = [];
  let p2 = null;
  let ended = null;
  let end1 = null;
  let trapped;
  let onFirst = false;
  let error = null;
  let start = null;
  let banner = null;
  let confined = null;
  let presses = 0;
  let recorded = 0;
  session.kbWatch = watch;
  try {
    await step(session.send('Emulation.setFocusEmulationEnabled', { enabled: true }), 'focus emulation').catch(() => {});
    await step(session.send('DOM.enable'), 'DOM.enable').catch(() => {});
    const ctx = await step(session.isolatedContext(), 'isolated world');
    start = await step(session.evaluate(kbStart, { cmps: CMP_TOOLS }, 'isolated'), 'keyboard start');
    const activeExpr = `(${fnSource(kbActive)})()`;
    // One animation frame in the page (or 100 ms where frames do not run).
    const FRAME_EXPR = 'new Promise((r) => { requestAnimationFrame(() => r(true)); setTimeout(() => r(false), 100); })';
    const describeSrc = fnSource(describeFocus);
    // One phase: Tab until walkEnd says so or a cap is hit; both phases share the presses, stops and clock.
    const phase = async (list, no) => {
      for (;;) {
        if (watch.navigated) return { ended: 'navigated' };
        // Presses inside a frame do not add stops, so they are capped too.
        if (recorded >= KB_LIMITS.stops || presses >= KB_LIMITS.stops * 2) return { ended: 'cap' };
        if (Date.now() - t0 > KB_LIMITS.ms) return { ended: 'time' };
        presses++;
        // Both sent at once: the protocol keeps their order, and one round trip is saved per press.
        await Promise.all([
          step(session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...TAB }), 'Tab down'),
          step(session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...TAB }), 'Tab up'),
        ]);
        if (watch.navigated) return { ended: 'navigated' };
        const read = async () => (await step(session.send('Runtime.evaluate', { expression: activeExpr, contextId: ctx, returnByValue: false }), 'active element'))?.result?.objectId || null;
        const frame = () => step(session.send('Runtime.evaluate', { expression: FRAME_EXPR, contextId: ctx, awaitPromise: true, returnByValue: true }), 'settle').catch(() => {});
        let objectId = await settleActive(read, 2, frame);
        // Focus leaving a cross-process frame lands a moment later: still on the frame, look once more (no wait), so
        // the element after the frame is not passed over as one more press inside it.
        const last = list.at(-1);
        let stop;
        if (!objectId) stop = { none: true };
        else {
          try {
            if (last?.frame) {
              const uid = await step(session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return window.__hargusKb?.ids?.get(this) ?? null; }', returnByValue: true }), 'frame check').catch(() => null);
              if (uid?.result?.value === last.uid) {
                const prior = objectId;
                let again = null;
                try {
                  again = await read();
                } finally {
                  if (again) {
                    objectId = again;
                    session.send('Runtime.releaseObject', { objectId: prior }).catch(() => {});
                  }
                }
              }
            }
            // The skip-link target is read until the first stop outside a consent banner or a frame (core/keyboard.js firstPageStop).
            const first = !list.some((x) => !x.none && !x.inConsent && !x.frame);
            // The browser's own computed name and role, asked for alongside the description (it reads nothing it changes).
            const axP = step(session.send('Accessibility.getPartialAXTree', { objectId, fetchRelatives: false }), 'accessibility node').catch(() => null);
            const d = await step(session.send('Runtime.callFunctionOn', {
              objectId, functionDeclaration: describeSrc, arguments: [{ value: { first } }], returnByValue: true, awaitPromise: true,
            }), 'describe focus');
            if (d.exceptionDetails) throw new Error(d.exceptionDetails.exception?.description || d.exceptionDetails.text || 'describe failed');
            const { before, after, near, ...rest } = d.result.value;
            stop = rest;
            const changes = before ? focusChanges(before, after) : null;
            stop.changed = changes ? changes.length > 0 : null;
            if (changes?.length) stop.changes = changes;
            else if (changes) {
              // The ring may sit on a wrapper or child instead.
              const hit = nearFocusChange(near);
              if (hit) { stop.changed = true; stop.changedOn = hit.rel; stop.changes = hit.changes; if (hit.pseudo) stop.changedPseudo = hit.pseudo; }
            }
            // What a frame draws inside is not ours to judge.
            if (stop.frame) { stop.changed = null; delete stop.changes; delete stop.changedOn; delete stop.changedPseudo; stop.focusNotChecked = 'frame'; }
            // The browser's name and role, when the accessibility tree answers.
            const ax = await axP;
            const node = ax?.nodes?.find((x) => !x.ignored) || null;
            if (node) {
              if (node.role?.value) stop.role = String(node.role.value);
              if (node.name && typeof node.name.value === 'string') stop.name = node.name.value.slice(0, 200);
              stop.nameFrom = 'browser';
            }
          } finally {
            // Not waited for: nothing after it depends on the release.
            session.send('Runtime.releaseObject', { objectId }).catch(() => {});
          }
        }
        // A frame keeps focus while Tab moves inside it: one stop, with the presses it took. Held past
        // KB_LIMITS.framePresses, the frame alone is judged: a consent banner's frame (first phase) ends the phase
        // so it can be set aside; any other frame is walked past, and the walk goes on after it.
        if (stop.frame && last?.frame && last.uid === stop.uid) {
          last.presses = (last.presses || 1) + 1;
          if (last.presses > KB_LIMITS.framePresses && !last.skipped) {
            const held = await step(session.evaluate(kbConfine, { uids: [last.uid], cmps: CMP_TOOLS, frame: true, peek: true }, 'isolated'), 'frame check').catch(() => null);
            if (frameAction(held, { phase: no }) === 'banner') return { ended: 'frame', banner: true, frameStop: last };
            const moved = await step(session.evaluate(kbSkipFrame, { uid: last.uid }, 'isolated'), 'move past the frame').catch(() => false);
            if (!moved) return { ended: 'frame' };
            last.skipped = true;
          }
          continue;
        }
        const end = walkEnd(list, stop);
        if (end) return end;
        list.push(stop);
        recorded++;
      }
    };
    end1 = await phase(p1, 1);
    ended = end1.ended;
    ({ trapped } = end1);
    onFirst = !!end1.onFirst;
    const first = [...dropTrailingNone(p1, end1.ended)];
    p1.length = 0;
    p1.push(...first);
    const reached = uniqueCount(p1);
    let held = null;
    let bannerStops = p1;
    if (end1.banner) {
      // A consent frame: judged again (now recorded as the container to set aside); the banner is the frame alone.
      held = await step(session.evaluate(kbConfine, { uids: [end1.frameStop.uid], cmps: CMP_TOOLS, frame: true }, 'isolated'), 'keyboard confinement').catch(() => null);
      bannerStops = [end1.frameStop];
    } else if (confinedCandidate(end1.ended, p1, start.focusableAll)) {
      const uids = [...new Set(p1.filter((s) => !s.none).map((s) => s.uid))];
      held = await step(session.evaluate(kbConfine, { uids, cmps: CMP_TOOLS }, 'isolated'), 'keyboard confinement').catch(() => null);
    }
    if (isBanner(held)) {
      const aside = await step(session.evaluate(kbSetAside, { cmps: CMP_TOOLS }, 'isolated'), 'set the banner aside').catch(() => null);
      banner = { sel: held.sel, kind: held.kind, ...(held.tool ? { tool: held.tool } : {}), modal: !!held.modal, consent: !!held.consent, stops: bannerStops, ended: end1.ended, setAside: !!aside?.ok,
        ...(aside ? { changed: { hidden: aside.hidden || 0, attrs: aside.attrs || 0, scroll: !!aside.scroll } } : {}) };
      if (aside?.ok && await step(session.evaluate(kbRestart, null, 'isolated'), 'keyboard restart')) {
        p2 = [];
        const end2 = await phase(p2, 2);
        ({ ended, trapped } = end2);
        onFirst = !!end2.onFirst;
      } else {
        banner.stops = [];
        confined = { sel: held.sel, reached, total: start.focusableAll };
      }
    } else if (held && !end1.banner && confinedVerdict(end1.ended, held, start.focusableCount)) {
      confined = { sel: held.sel, reached, total: start.focusableCount };
    }
  } catch (e) {
    // One failed step keeps what the walk found so far; an outer abort is the caller's to report.
    if (state.aborted || !start) throw e;
    ended = 'error';
    error = String(e?.message || e).slice(0, 200);
  } finally {
    session.kbWatch = null;
    const quiet = (p, label) => withTimeout(Promise.resolve(p), 3000, label).catch(() => null);
    // Always restore (quietly): after an error, an abort, a kbStart that timed out halfway, or a navigation that
    // started but never committed. kbRestore undoes only what kbStart recorded, and does nothing on a new document.
    const r = await quiet(session.evaluate(kbRestore, start, 'isolated'), 'keyboard restore');
    const restored = r && !r.gone ? r : null;
    if (watch.navigated) {
      // A new document (or one about to be): its isolated world is gone, so the next evaluate makes a new one.
      session.isolated = null;
      ended = 'navigated';
      session.warnings.push('the keyboard walk triggered a navigation; in-page results describe the new page');
      await session.waitForIdle({ maxMs: 15_000, quiet: true }).catch(() => {});
    }
    await quiet(session.send('DOM.disable'), 'DOM.disable');
    await quiet(session.send('Emulation.setFocusEmulationEnabled', { enabled: false }), 'focus emulation');
    if (!state.aborted && ended) {
      const stops = dropTrailingNone(p2 || p1, ended);
      if (banner && !p2 && banner.stops.length) banner.stops = [];
      const ys = stops.filter((s) => !s.none && s.box && !s.fixed).map((s) => s.box.y);
      hp.capture.keyboard = {
        stops, ended, ms: Date.now() - t0, ...(trapped ? { trapped } : {}), ...(onFirst ? { trapOnFirst: true } : {}),
        ...(error ? { error } : {}),
        ...(start?.focused ? { startFocus: start.focused } : {}),
        ...(watch.navigated ? { aborted: 'navigated' } : {}),
        ...(Number.isFinite(start?.focusableCount) ? { focusableCount: start.focusableCount, focusableAll: start.focusableAll } : {}),
        ...(start?.consent ? { consent: start.consent } : {}),
        ...(banner ? { banner } : {}),
        ...(confined ? { confined } : {}),
        ...(ys.length ? { reachedY: Math.max(...ys) } : {}),
        ...(Number.isFinite(start?.docH) ? { docStartH: start.docH } : {}),
        ...(Number.isFinite(restored?.docH) ? { docH: restored.docH } : {}),
        ...(restored ? { restored: {
          active: restored.active, scrollY: Math.round(restored.scrollY), startScrollY: Math.round(start?.scrollY || 0),
          scrollers: restored.scrollers || 0, scrollersOff: restored.scrollersOff || 0,
          ...(restored.aside ? { aside: restored.aside } : {}), ...(typeof restored.banner === 'boolean' ? { banner: restored.banner } : {}),
        } } : {}),
      };
    }
  }
}
