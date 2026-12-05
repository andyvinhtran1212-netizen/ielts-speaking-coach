/**
 * frontend/tests/admin-reading-l1-l2-actions.test.mjs
 *
 * admin-reading-l1-l2-actions — the admin reading content library gains
 * preview / edit / delete actions for standalone L1 Vocab + L2 Skill passages
 * (previously L3-test-only).
 *
 * Invariant under test: L1/L2 actions are STRICTLY slug-based (preview → the
 * student page by slug; delete → the slug endpoint), never the L3 test_id
 * path. This preserves the #363 404-safety separation (L3 = test_id, L1/L2 =
 * slug, never crossed).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { READING_LIBRARY_LABEL, normalizeDeleteAck } from '../lib/admin-reading-content-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const router = read('backend/routers/admin_reading.py');


describe('A/B/C — L1/L2 & L3 delete ACK separation (UI flows executed in tests/react/admin-reading-w4c.test.tsx)', () => {
  test('library labels preserve strict L1/L2 vs L3 separation', () => {
    assert.equal(READING_LIBRARY_LABEL.l1_vocab, 'L1 Vocab');
    assert.equal(READING_LIBRARY_LABEL.l2_skill, 'L2 Skill');
    assert.equal(READING_LIBRARY_LABEL.l3_test, 'L3 Test');
  });

  test('normalizeDeleteAck enforces slug match for L1/L2 and test_id match for L3 archived/deleted', () => {
    assert.deepEqual(normalizeDeleteAck({ action: 'deleted', slug: 'p1' }, { library: 'l1_vocab', slug: 'p1' }), { action: 'deleted', attemptsPreserved: 0 });
    assert.equal(normalizeDeleteAck({ action: 'archived', slug: 'p1' }, { library: 'l1_vocab', slug: 'p1' }), null);
    assert.deepEqual(normalizeDeleteAck({ action: 'archived', test_id: 't1', attempts_preserved: 4 }, { library: 'l3_test', slug: 't1' }), { action: 'archived', attemptsPreserved: 4 });
  });
});


describe('D — backend passage delete endpoint', () => {
  test('DELETE /passages/{slug} exists and requires admin', () => {
    assert.match(router, /@router\.delete\("\/passages\/\{slug\}"\)/);
    assert.match(router, /admin_delete_reading_passage[\s\S]{0,1200}await require_admin/);
  });

  test('hard delete only for L1/L2; L3 slug → 409 (keeps #363 separation)', () => {
    assert.match(
      router,
      /admin_delete_reading_passage[\s\S]{0,2000}library"\) not in \("l1_vocab", "l2_skill"\)[\s\S]{0,200}409/,
    );
    // hard delete on the resolved PK, returning action: deleted
    assert.match(
      router,
      /admin_delete_reading_passage[\s\S]{0,2400}\.delete\(\)[\s\S]{0,500}"action":\s*"deleted"/,
    );
  });

  test('404 when the slug is unknown', () => {
    assert.match(router, /admin_delete_reading_passage[\s\S]{0,1600}if not res\.data:[\s\S]{0,80}404/);
  });
});
