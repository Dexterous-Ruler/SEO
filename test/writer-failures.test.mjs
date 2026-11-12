// Writer-failure watch: reading a failed n8n run and deciding what to record on its Article Writer row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordIdOf, draftOf, failureOf, airtableTargetOf, planRowUpdate, londonTime } from '../backend-api/writer-failures.js';

const BASE = { value: 'appRMHSgGt4uSE19n' }, TABLE = { value: 'tblVTpv8JG5lZRiF2' };
const out = (json) => [{ data: { main: [[{ json }]] } }];
const outMany = (list) => [{ data: { main: [list.map((json) => ({ json }))] } }];
const fail = (error) => [{ error }];
const BOT_PAGE = '<!DOCTYPE html><html><head><title>Bot Verification</title></head><form id="lsrecaptcha-form"></form></html>';
const DENIED = '<html><body>403 Forbidden Access to this resource on the server is denied!</body></html>';
const exec = (nodes, runData, error, extra = {}) => ({ id: '9192', mode: 'webhook', stoppedAt: '2026-11-11T12:05:30.000Z', workflowData: { name: 'AI-WRITER-Fast ILA', nodes }, data: { resultData: { runData, error, lastNodeExecuted: error && error.node && error.node.name } }, ...extra });
const FIELDS_FULL = [{ name: 'Status', options: ['Not Started', 'Write Article', 'Article Complete', 'Send to Article Writer', 'Gate Failed'].map((name) => ({ name })) }, { name: 'Verification Notes' }, { name: 'WordPress URL' }];
const FIELDS_PLAIN = [{ name: 'Status', options: ['Not Started', 'Write Article', 'Article Complete', 'Send to Article Writer'].map((name) => ({ name })) }, { name: 'WordPress URL' }];

// Fast ILA, 11 Nov: the hosting refused the very first WordPress request.
const fastIla = exec([
  { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} },
  { name: 'Airtable Get Article Data', type: 'n8n-nodes-base.airtable', parameters: { base: BASE, table: TABLE } },
  { name: 'Previous Posts', type: 'n8n-nodes-base.airtable', parameters: { operation: 'search', base: BASE, table: TABLE } },
  { name: 'Wordpress make post', type: 'n8n-nodes-base.wordpress', parameters: {} },
  { name: 'Airtable', type: 'n8n-nodes-base.airtable', parameters: { operation: 'update', base: BASE, table: TABLE } },
], {
  Webhook: out({ query: { recordID: 'recwMB0JK4FDBha3u' } }),
  'Previous Posts': outMany([{ id: 'recAAAAAAAAAAAAAA' }, { id: 'recBBBBBBBBBBBBBB' }]),
  'Wordpress make post': fail({ message: 'Forbidden - perhaps check your credentials?', description: BOT_PAGE }),
}, { message: 'Forbidden - perhaps check your credentials?', description: BOT_PAGE, node: { name: 'Wordpress make post' } });

test('reads a blocked run: the right row, no draft, a hosting block, the right table', () => {
  assert.equal(recordIdOf(fastIla), 'recwMB0JK4FDBha3u', 'the trigger\'s record, not a "Previous Posts" row');
  assert.equal(draftOf(fastIla), null);
  const f = failureOf(fastIla);
  assert.equal(f.node, 'Wordpress make post');
  assert.equal(f.hosting, true);
  assert.equal(f.gateStop, false);
  assert.deepEqual(airtableTargetOf(fastIla), { baseId: 'appRMHSgGt4uSE19n', tableId: 'tblVTpv8JG5lZRiF2' });
});

test('nothing reached WordPress → Gate Failed + a plain-English note (Not Started where there is no Gate Failed)', () => {
  const p = planRowUpdate({ failure: failureOf(fastIla), draft: null, row: { Status: 'Write Article' }, fields: FIELDS_FULL, host: 'fast-ila.co.uk', execId: 9192, when: '2026-11-11 12:05' });
  assert.equal(p.fields.Status, 'Gate Failed');
  assert.match(p.fields['Verification Notes'], /THE WEBSITE BLOCKED THE WRITER \(2026-11-11 12:05\)/);
  assert.match(p.fields['Verification Notes'], /fast-ila\.co\.uk's hosting/);
  assert.match(p.fields['Verification Notes'], /set Status to "Write Article"/);
  assert.equal(p.fields['WordPress URL'], undefined);
  assert.equal(p.needsNotesColumn, false);
  const plain = planRowUpdate({ failure: failureOf(fastIla), draft: null, row: { Status: 'Write Article' }, fields: FIELDS_PLAIN, host: 'go-visa.co.uk', execId: 1, when: 'x' });
  assert.equal(plain.fields.Status, 'Not Started');
  assert.equal(plain.needsNotesColumn, true);
});

// GoodFor recipe: the draft was created, then a later WordPress call was refused.
const recipe = exec([
  { name: 'When Executed by Another Workflow', type: 'n8n-nodes-base.executeWorkflowTrigger', parameters: {} },
  { name: 'Get Recent Posts', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://goodfor.app/wp-json/wp/v2/posts?per_page=20' } },
  { name: 'Publish Recipe', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://goodfor.app/wp-json/wp/v2/recipe' } },
  { name: 'Upload Dish Image', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://goodfor.app/wp-json/wp/v2/media' } },
  { name: 'Update record', type: 'n8n-nodes-base.airtable', parameters: { operation: 'update', base: { value: 'appsBjU4woFpYdc7H' }, table: TABLE } },
], {
  'When Executed by Another Workflow': out({ id: 'recWp4y2uyGGJa1QF', Title: 'Shepherd\'s Pie' }),
  'Get Recent Posts': outMany([{ id: 11, type: 'post', status: 'publish', link: 'https://goodfor.app/old-post/' }]),
  'Publish Recipe': out({ id: 3173, type: 'recipe', status: 'draft', link: 'https://goodfor.app/?post_type=recipe&p=3173' }),
  'Upload Dish Image': fail({ message: 'Forbidden - perhaps check your credentials?', description: DENIED }),
}, { message: 'Forbidden - perhaps check your credentials?', node: { name: 'Upload Dish Image' } }, { mode: 'integrated' });

test('a draft created before the failure is found (not posts the writer only read, not media)', () => {
  assert.equal(recordIdOf(recipe), 'recWp4y2uyGGJa1QF');
  assert.deepEqual(draftOf(recipe), { node: 'Publish Recipe', id: 3173, type: 'recipe', status: 'draft', link: 'https://goodfor.app/?post_type=recipe&p=3173' });
  assert.equal(failureOf(recipe).hosting, true, 'the plain LiteSpeed 403 page counts too');
  const p = planRowUpdate({ failure: failureOf(recipe), draft: draftOf(recipe), row: { Status: 'Write Article' }, fields: FIELDS_FULL, host: 'goodfor.app', execId: 9186, when: 'w' });
  assert.equal(p.fields.Status, 'Article Complete');
  assert.equal(p.fields['WordPress URL'], 'https://goodfor.app/?post_type=recipe&p=3173');
  assert.match(p.fields['Verification Notes'], /DRAFT CREATED, BUT THE WRITER DIDN'T FINISH/);
  assert.match(p.fields['Verification Notes'], /recipe #3173/);
});

test('a re-run that fails on a row that already has a draft goes back to Article Complete, link kept', () => {
  const p = planRowUpdate({ failure: failureOf(fastIla), draft: null, row: { Status: 'Write Article', 'WordPress URL': 'https://goodfor.app/?p=1' }, fields: FIELDS_FULL, host: 'goodfor.app', execId: 2, when: 'w' });
  assert.equal(p.fields.Status, 'Article Complete');
  assert.equal(p.fields['WordPress URL'], undefined, 'the existing link is left as it is');
  assert.match(p.fields['Verification Notes'], /RE-RUN DIDN'T FINISH/);
});

test('leaves alone: the publish gate\'s own stop, and rows no longer on "Write Article"', () => {
  const gate = exec([{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} }], { Webhook: out({ query: { recordID: 'recwFDbwAKmOPp5p4' } }) }, { message: 'PUBLISH GATE FAILED for "Sugar"', node: { name: 'Stop - Gate Failed' } });
  assert.equal(failureOf(gate).gateStop, true);
  assert.ok(planRowUpdate({ failure: failureOf(gate), draft: null, row: { Status: 'Write Article' }, fields: FIELDS_FULL, host: 'h', execId: 1, when: 'w' }).skip);
  assert.ok(planRowUpdate({ failure: failureOf(fastIla), draft: null, row: { Status: 'Gate Failed' }, fields: FIELDS_FULL, host: 'h', execId: 1, when: 'w' }).skip);
  assert.ok(planRowUpdate({ failure: failureOf(fastIla), draft: null, row: { Status: 'Article Complete' }, fields: FIELDS_FULL, host: 'h', execId: 1, when: 'w' }).skip);
});

test('an ordinary error (not the hosting) is explained with its step and message', () => {
  const ai = exec([{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} }], { Webhook: out({ query: { recordID: 'rec3uDZUJuI3A1TgQ' } }) }, { message: 'The service is receiving too many requests from you', node: { name: 'Write Main Body' } });
  const f = failureOf(ai);
  assert.equal(f.hosting, false);
  const p = planRowUpdate({ failure: f, draft: null, row: { Status: 'Write Article' }, fields: FIELDS_FULL, host: 'fast-ila.co.uk', execId: 7, when: 'w' });
  assert.equal(p.fields.Status, 'Gate Failed');
  assert.match(p.fields['Verification Notes'], /THE WRITER STOPPED WITH AN ERROR/);
  assert.match(p.fields['Verification Notes'], /"Write Main Body": The service is receiving too many requests/);
});

test('no trigger record → no row (never guessed from an Airtable search)', () => {
  const x = exec([{ name: 'Previous Posts', type: 'n8n-nodes-base.airtable', parameters: { operation: 'search' } }], { 'Previous Posts': outMany([{ id: 'recAAAAAAAAAAAAAA' }]) }, { message: 'x', node: { name: 'y' } });
  assert.equal(recordIdOf(x), null);
});

test('times are written in UK time', () => {
  assert.equal(londonTime('2026-11-11T12:05:30Z'), '2026-11-11 12:05');
  assert.equal(londonTime('2026-07-01T12:00:00Z'), '2026-07-01 13:00');
});
