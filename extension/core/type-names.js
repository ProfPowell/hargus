// Optional friendlier names for the picker's types, asked of Chrome's built-in model. Pure apart from the model the
// caller passes in; nothing here depends on the model being there, and any failure leaves the picks as they were.

import { rename } from './picks.js';

const SAMPLES = 3;
const NAME_LIMIT = 40;

/** The prompt: ids, current names, kinds and a few paths and titles per row; asks for JSON { id: name }. */
export function namePrompt(rows) {
  const list = rows.map((r) => ({
    id: r.id, name: r.name, kind: r.kind ?? null,
    paths: (r.samplePaths || []).slice(0, SAMPLES), titles: (r.sampleTitles || []).slice(0, SAMPLES),
  }));
  return [
    'These are groups of similar pages on one website. Suggest a short, friendly name for each group.',
    'Rules: at most 4 words, sentence case, do not include the site name.',
    'Answer with only a JSON object mapping each id to its name, like {"<id>": "<name>"}.',
    '',
    JSON.stringify(list, null, 1),
  ].join('\n');
}

// The first JSON object in the answer, tolerating code fences and sentences around it; null when there is none.
function firstObject(answer) {
  const text = String(answer ?? '').replace(/```(?:json)?/gi, '');
  const end = text.lastIndexOf('}');
  for (let i = text.indexOf('{'); i >= 0 && i < end; i = text.indexOf('{', i + 1)) {
    try {
      const v = JSON.parse(text.slice(i, end + 1));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* try the next opening brace */ }
  }
  return null;
}

/** The model's answer as { id: name } for known ids with usable names only. */
export function parseNames(answer, rows) {
  const obj = firstObject(answer);
  if (!obj) return {};
  const known = new Set(rows.map((r) => r.id));
  const out = {};
  for (const [id, raw] of Object.entries(obj)) {
    if (!known.has(id) || typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name || name.length > NAME_LIMIT || /[\n\r<>`]/.test(name)) continue;
    out[id] = name;
  }
  return out;
}

const pathOnly = (url) => {
  try { return new URL(url).pathname || '/'; } catch { return ''; }
};

/**
 * Ask `model` ({ prompt(text) → Promise<string> }) for names for the rows with 2+ members and rename them. `titles`
 * maps a page's URL to its title. Any error or unusable answer returns `picks` itself.
 */
export async function suggestNames(picks, model, titles = {}) {
  try {
    const rows = picks.rows.filter((r) => r.members.length >= 2).map((r) => ({
      id: r.id, name: r.name, kind: r.kind,
      samplePaths: r.members.slice(0, SAMPLES).map(pathOnly),
      sampleTitles: r.members.slice(0, SAMPLES).map((m) => titles[m]).filter((t) => typeof t === 'string' && t).map((t) => t.slice(0, 120)),
    }));
    if (!rows.length) return picks;
    const names = parseNames(await model.prompt(namePrompt(rows)), rows);
    return Object.entries(names).reduce((p, [id, name]) => rename(p, id, name), picks);
  } catch {
    return picks;
  }
}
