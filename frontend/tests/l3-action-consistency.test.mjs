/**
 * frontend/tests/l3-action-consistency.test.mjs
 *
 * l3-action-consistency — L3 Full Tests are as findable/manageable as L1/L2.
 *
 * Root cause (confirmed): on "Tất cả" the list endpoint returned raw L3
 * PASSAGE rows (3/test, preview-only by the footgun guard); genuine test rows
 * with Sửa/Xoá lived only on the "L3 Full Test" tab. Fix (Option A — grouping):
 * the backend groups L3 into ONE normalised test row per test (slug = test_id)
 * in EVERY view, so the frontend gives L3 the same preview + edit + delete as
 * L1/L2, gated on it.library — unambiguous and 404-safe (the L3 key is always
 * the test_id, never a passage slug; #363).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

// LEGACYJS-0075 W4c: admin-reading.js is deleted; L1/L2/L3 row actions & modal
// behavior are executed in tests/react/admin-reading-w4c.test.tsx.
import { normalizeDeleteAck } from '../lib/admin-reading-content-model.mjs';
import { readingPreviewHref } from '../lib/admin-reading-preview-model.mjs';

const router = read('backend/routers/admin_reading.py');


describe('backend — "Tất cả" groups L3 into test rows', () => {
  test('normaliser maps a reading_tests row to slug = test_id', () => {
    assert.match(router, /def _normalise_l3_test_row/);
    assert.match(router, /"slug":\s*r\.get\("test_id"\)/);
    assert.match(router, /"library":\s*"l3_test"/);
  });

  test('no-filter view excludes raw L3 passages and splices in the test rows', () => {
    assert.match(router, /\.neq\(\s*"library",\s*"l3_test"\s*\)/);
    assert.match(router, /_l3_test_rows\(status, fetch_count - 1\)/);
    // merged + sorted by recency so L1/L2/L3 interleave by updated_at
    assert.match(router, /merged\.sort\([\s\S]{0,80}updated_at/);
  });

  test('the L3 tab still lists reading_tests (one row per test)', () => {
    assert.match(router, /if library == "l3_test":[\s\S]{0,200}table\("reading_tests"\)/);
  });
});


describe('frontend — L3 vs L1/L2 action models (React DOM verified in admin-reading-w4c.test.tsx)', () => {
  test('readingPreviewHref and normalizeDeleteAck key L3 on test_id (row.slug) and L1/L2 on slug (#363)', () => {
    assert.equal(readingPreviewHref('AVR-L3-1', null, { library: 'l3_test', page: 1 }), '/admin/reading/preview?test_id=AVR-L3-1&from=reading-content&library=l3_test');
    assert.deepEqual(normalizeDeleteAck({ action: 'archived', test_id: 'AVR-L3-1', attempts_preserved: 2 }, { library: 'l3_test', slug: 'AVR-L3-1' }), { action: 'archived', attemptsPreserved: 2 });
    assert.deepEqual(normalizeDeleteAck({ action: 'deleted', slug: 'vocab-1' }, { library: 'l1_vocab', slug: 'vocab-1' }), { action: 'deleted', attemptsPreserved: 0 });
  });
});
