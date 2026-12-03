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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

// LEGACYJS-0075 W4c: admin-reading.js is deleted; L1/L2 actions live in
// app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx
// and lib/admin-reading-content-model.mjs.
const client = read('frontend/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx');
const model = read('frontend/lib/admin-reading-content-model.mjs');
const router = read('backend/routers/admin_reading.py');


describe('A — L1/L2 row actions (Next library table)', () => {
  test('L1/L2 rows get actions outside the l3_test branch (not the L3 test path)', () => {
    assert.match(client, /row\.library === 'l3_test' \? <><a href=\{readingPreviewHref\(row\.slug,\s*null,\s*context\)\}/);
    assert.match(model, /READING_LIBRARY_LABEL[\s\S]{0,80}l1_vocab[\s\S]{0,80}l2_skill/);
  });

  test('preview opens the STUDENT page by slug (L1 → vocab, L2 → skill)', () => {
    assert.match(client, /row\.library === 'l1_vocab' \? `\/reading\/vocab\/\$\{encodeURIComponent\(row\.slug\)\}` : `\/reading\/skill\/\$\{encodeURIComponent\(row\.slug\)\}`/);
    assert.match(client, />Xem bài</);
  });

  test('edit + delete buttons target the row (slug for L1/L2, test_id for L3)', () => {
    assert.match(client, />Sửa</);
    assert.match(client, /setAction\(\{ kind: 'delete', row \}\)\}>Xóa</);
  });
});


describe('B — handlers (dispatch + edit + delete)', () => {
  test('action modal dispatches delete / exam / lock handlers', () => {
    assert.match(client, /const runAction = async \(\)/);
    assert.match(client, /action\.kind === 'exam'/);
    assert.match(client, /action\.kind === 'lock'/);
    assert.match(client, /\} else \{[\s\S]{0,200}normalizeDeleteAck/);
  });

  test('edit = re-import: reveals the import panel + names slug/test_id (no inline editor)', () => {
    assert.match(client, /document\.querySelector\('\.arc-import'\)\?\.scrollIntoView/);
    assert.match(client, /import lại file cùng \$\{row\.library === 'l3_test' \? 'test_id' : 'slug'\}/);
    assert.doesNotMatch(client, /window\.api\.put\b|window\.api\[['"]put['"]\]/);
  });

  test('delete confirms via modal, then DELETEs the slug endpoint for L1/L2', () => {
    assert.match(client, /action\.kind === 'delete' \? 'Xóa nội dung\?'/);
    assert.match(client, /Passage và câu hỏi L1\/L2 sẽ bị xóa vật lý; có thể phục hồi bằng re-import\./);
    assert.match(client, /row\.library === 'l3_test' \? `\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(row\.slug\)\}` : `\/admin\/reading\/content\/passages\/\$\{encodeURIComponent\(row\.slug\)\}`/);
  });

  test('delete surfaces errors safely and requires canonical readback verification', () => {
    assert.match(client, /await findCanonical\(row\.library as Exclude<Library, ''>,\s*row\.slug\)/);
    assert.match(client, /catch \(error\) \{ setBanner\(\{ kind: 'error', text: messageOf\(error\) \}\); \}/);
  });
});


describe('C — L3 actions unchanged (no regression)', () => {
  test('L3 delete still uses the attempt-safe test_id endpoint (library-gated)', () => {
    assert.match(client, /row\.library === 'l3_test' \? `\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(row\.slug\)\}`/);
    assert.match(model, /if \(item\.library === 'l3_test'\)[\s\S]{0,120}\['deleted', 'archived'\]/);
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
