// The per-site prompt screen: legal-only prompts are not listed for a non-legal site (GoodFor).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { list, listFor } from '../backend-api/prompts.js';

test('exactly the court-judgment and case-law prompts are legal-only', () => {
  const legal = list('site-x').filter((p) => p.legalOnly).map((p) => p.key).sort();
  assert.deepEqual(legal, ['content.caseLawBrief', 'judgments.relevance']);
});

test('a non-legal site does not list them; a legal site lists everything', () => {
  const all = list('site-x').length;
  const goodfor = listFor('site-x', { legal: false });
  assert.equal(goodfor.hiddenLegal, 2);
  assert.equal(goodfor.prompts.length, all - 2);
  assert.ok(goodfor.prompts.every((p) => !p.legalOnly));
  assert.ok(goodfor.prompts.some((p) => p.key === 'research.legalVerify'), 'GoodFor keeps its own food-law fact-checker');
  const firm = listFor('site-x', { legal: true });
  assert.equal(firm.hiddenLegal, 0);
  assert.equal(firm.prompts.length, all);
});
