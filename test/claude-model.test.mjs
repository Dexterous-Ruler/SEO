// The Claude model the dashboard calls, and the request fields each model accepts. Sonnet 4.5
// was retired on 2026-11-30 (every AI feature then failed with a 404), and from Opus 4.7 on a
// temperature is a 400.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODEL, modelFields } from '../backend-api/claude.js';

test('the default model is not the retired Sonnet 4.5', () => {
  assert.doesNotMatch(MODEL, /^claude-sonnet-4-5/);
});

test('each model gets only the request fields it accepts', () => {
  assert.deepEqual(modelFields('claude-sonnet-5-5', 0.3), { thinking: { type: 'between_tools' }, output_config: { effort: 'high' }, fallbacks: 'default' });
  assert.deepEqual(modelFields('claude-haiku-4-5-20251001', 0), { temperature: 0 });
  assert.deepEqual(modelFields('claude-sonnet-4-6', 0.4), { temperature: 0.4 });
  assert.deepEqual(modelFields('claude-opus-4-8', 0.3), {}, 'Opus 4.8 (offered in Admin) rejects a temperature');
  assert.deepEqual(modelFields('claude-haiku-4-5-20251001', null), {});
});
