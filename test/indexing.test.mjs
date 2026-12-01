// Indexing (indexing.js): Google's answers said the way Karim can act on them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainReason, plainGoogleError } from '../backend-api/indexing.js';

test("Google's Indexing API errors become the step to take", () => {
  assert.match(plainGoogleError('Web Search Indexing API has not been used in project 123 before or it is disabled. Enable it by visiting …'), /switched off in the Google Cloud project/);
  assert.match(plainGoogleError('Permission denied. Failed to verify the URL ownership.'), /not an Owner/);
  assert.match(plainGoogleError('Request had insufficient authentication scopes.'), /Reconnect Google/);
  assert.match(plainGoogleError('Quota exceeded for quota metric'), /daily limit/);
  assert.equal(plainGoogleError('Something new'), 'Something new');
});

test('why a page is not indexed, from its URL Inspection result', () => {
  assert.equal(plainReason({ indexed: true }), 'Indexed');
  assert.equal(plainReason({ indexed: false, coverage: 'URL is unknown to Google' }), 'Google has not found this page yet');
  assert.match(plainReason({ indexed: false, coverage: 'Discovered - currently not indexed' }), /not crawled it yet/);
  assert.match(plainReason({ indexed: false, coverage: 'Crawled - currently not indexed' }), /chose not to index/);
  assert.match(plainReason({ indexed: false, fetch: 'ACCESS_FORBIDDEN', coverage: 'Blocked due to access forbidden (403)' }), /hosting firewall/);
  assert.match(plainReason({ indexed: false, indexing: 'BLOCKED_BY_META_TAG', coverage: "Excluded by ‘noindex’ tag" }), /noindex/);
  assert.equal(plainReason(null), 'Not checked yet');
});
