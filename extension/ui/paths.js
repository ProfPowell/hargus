// Dotted-path get/set for nested settings (e.g. "views.nojs").
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

export function getIn(obj, path) {
  const keys = String(path || '').split('.');
  let cur = obj;
  for (const k of keys) {
    if (!k || FORBIDDEN.has(k) || cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

export function setIn(obj, path, value) {
  if (!obj || typeof obj !== 'object') return;
  const keys = String(path || '').split('.');
  if (!keys.length || keys.some((k) => !k || FORBIDDEN.has(k))) return;
  const last = keys.pop();
  let cur = obj;
  for (const k of keys) {
    const next = Object.hasOwn(cur, k) ? cur[k] : undefined;
    if (next == null || typeof next !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[last] = value;
}
