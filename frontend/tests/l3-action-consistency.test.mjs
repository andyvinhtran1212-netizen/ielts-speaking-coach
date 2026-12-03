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

// LEGACYJS-0075 W4c: admin-reading.js is deleted; L1/L2/L3 row actions live
// in app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx.
const listClient = read('frontend/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx');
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


describe('frontend — L3 gets the same 3 actions as L1/L2, gated on library', () => {
  test('L3 row → preview + Sửa + Xoá, gated on row.library (not the active tab)', () => {
    const blockStart = listClient.indexOf("row.library === 'l3_test' ?");
    const blockEnd = listClient.indexOf("onClick={() => { document.querySelector('.arc-import')", blockStart);
    const block = listClient.slice(blockStart, blockEnd);
    assert.ok(blockStart > -1 && block.length > 0, 'L3 action block precedes shared Sửa/Xóa');
    assert.match(block, /readingPreviewHref\(row\.slug,\s*null,\s*context\)/);
    assert.match(block, />Xem trước</);
    assert.match(listClient.slice(blockEnd, blockEnd + 600), />Sửa</);
    assert.match(listClient.slice(blockEnd, blockEnd + 600), />Xóa</);
  });

  test('L3 actions all key on row.slug (= test_id) — 404-safe (#363)', () => {
    assert.match(listClient, /readingPreviewHref\(row\.slug,\s*null,\s*context\)/);
    assert.match(listClient, /row\.library === 'l3_test' \? `\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(row\.slug\)\}` : `\/admin\/reading\/content\/passages\/\$\{encodeURIComponent\(row\.slug\)\}`/);
    assert.ok(!/parent_test_id/.test(listClient));
  });

  test('L1/L2 actions unchanged (preview-by-slug + edit + delete)', () => {
    assert.match(listClient, /row\.library === 'l1_vocab' \? `\/reading\/vocab\/\$\{encodeURIComponent\(row\.slug\)\}` : `\/reading\/skill\/\$\{encodeURIComponent\(row\.slug\)\}`/);
    assert.match(listClient, /import lại file cùng \$\{row\.library === 'l3_test' \? 'test_id' : 'slug'\}/);
    assert.match(listClient, /\/admin\/reading\/content\/passages\/\$\{encodeURIComponent\(row\.slug\)\}/);
  });
});
