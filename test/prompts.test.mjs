// The per-site prompt screen: legal-only prompts are not listed for a non-legal site (GoodFor),
// and the UK-only fallback is not listed for a site that writes for many countries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { list, listFor, P } from '../backend-api/prompts.js';

test('exactly the court-judgment and case-law prompts are legal-only; the UK clause is UK-only', () => {
  const all = list('site-x');
  assert.deepEqual(all.filter((p) => p.legalOnly).map((p) => p.key).sort(), ['content.caseLawBrief', 'judgments.relevance']);
  assert.deepEqual(all.filter((p) => p.ukOnly).map((p) => p.key), ['research.ukScope']);
});

test('GoodFor (non-legal, many countries) lists neither; a legal UK site lists everything', () => {
  const all = list('site-x').length;
  const goodfor = listFor('site-x', { legal: false, multiMarket: true });
  assert.equal(goodfor.prompts.length, all - 3);
  assert.deepEqual(goodfor.hidden.map((h) => `${h.key}:${h.why}`).sort(), ['content.caseLawBrief:legal', 'judgments.relevance:legal', 'research.ukScope:uk']);
  assert.equal(goodfor.hiddenLegal, 2);
  assert.ok(goodfor.prompts.some((p) => p.key === 'research.legalVerify'), 'GoodFor keeps its own food-law fact-checker');
  const firm = listFor('site-x', { legal: true });
  assert.equal(firm.hidden.length, 0);
  assert.equal(firm.prompts.length, all);
});

test('P() returns a site\'s own version only when asked for that site', () => {
  // no overrides loaded in tests → both resolve to the in-code default, and never throw
  assert.equal(P('research.gather', 'site-x'), P('research.gather'));
  assert.ok(P('research.gather', 'site-x').length > 0);
});
