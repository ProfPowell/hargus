import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namePrompt, parseNames, suggestNames } from '../extension/core/type-names.js';
import { initialPicks } from '../extension/core/picks.js';

const u = (p) => `https://s.test${p}`;
const rows = [
  { id: 'a', name: 'Blog', kind: 'content', samplePaths: ['/1', '/2', '/3', '/4', '/5'], sampleTitles: ['T1', 'T2', 'T3', 'T4'] },
  { id: 'b', name: 'Shop', kind: null, samplePaths: ['/s'], sampleTitles: [] },
];

test('namePrompt: lists each id, at most 3 paths and 3 titles per row', () => {
  const p = namePrompt(rows);
  assert.ok(p.includes('"a"') && p.includes('"b"'));
  assert.ok(p.includes('/3') && !p.includes('/4'));
  assert.ok(p.includes('T3') && !p.includes('T4'));
  assert.match(p, /4 words/);
});

test('parseNames: clean, fenced and prefaced JSON', () => {
  assert.deepEqual(parseNames('{"a":"Articles","b":"Products"}', rows), { a: 'Articles', b: 'Products' });
  assert.deepEqual(parseNames('```json\n{"a":"Articles"}\n```', rows), { a: 'Articles' });
  assert.deepEqual(parseNames('Sure! Here you go:\n{"b":"Products"}\nHope that helps.', rows), { b: 'Products' });
});

test('parseNames: unknown ids and bad names are dropped', () => {
  assert.deepEqual(parseNames('{"zzz":"Nope","a":"Fine"}', rows), { a: 'Fine' });
  assert.deepEqual(parseNames(JSON.stringify({ a: 'x'.repeat(60), b: 'Ok' }), rows), { b: 'Ok' });
  assert.deepEqual(parseNames('{"a":"Bad `name`","b":"<b>x</b>"}', rows), {});
  assert.deepEqual(parseNames('{"a":"two\\nlines","b":"  "}', rows), {});
  assert.deepEqual(parseNames('{"a":5}', rows), {});
});

test('parseNames: unparseable answers give nothing', () => {
  assert.deepEqual(parseNames('no json here', rows), {});
  assert.deepEqual(parseNames('{broken', rows), {});
});

const grouping = () => ({
  start: { id: '/', name: 'Home', kind: 'section', members: [u('/')], example: u('/') },
  types: [{ id: '/blog/a', name: 'Blog', kind: 'content', members: [u('/blog/a'), u('/blog/b')], example: u('/blog/a') }],
  singles: [{ id: '/about', name: 'About', kind: 'content', members: [u('/about')], example: u('/about') }],
});

test('suggestNames: applies parsed names; sends only rows with 2+ members', async () => {
  const picks = initialPicks(grouping());
  let seen = '';
  const model = { prompt: async (t) => { seen = t; return '{"/blog/a":"Articles","/about":"Hijack"}'; } };
  const next = await suggestNames(picks, model, { [u('/blog/a')]: 'First post' });
  assert.equal(next.rows.find((r) => r.id === '/blog/a').name, 'Articles');
  assert.equal(next.rows.find((r) => r.id === '/about').name, 'About');
  assert.ok(seen.includes('First post') && !seen.includes('/about'));
});

test('suggestNames: a throwing model or a bad answer returns the same picks', async () => {
  const picks = initialPicks(grouping());
  assert.equal(await suggestNames(picks, { prompt: async () => { throw new Error('x'); } }), picks);
  assert.equal(await suggestNames(picks, { prompt: async () => 'nothing' }), picks);
});
