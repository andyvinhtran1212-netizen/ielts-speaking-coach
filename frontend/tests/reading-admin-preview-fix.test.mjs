/**
 * frontend/tests/reading-admin-preview-fix.test.mjs
 *
 * Sentinels for two coupled admin-reading fixes:
 *   Item 1 — preview 404: the library preview/delete buttons must render only
 *            for genuine reading_tests rows (where slug === test_id), gated on
 *            the active filter — NOT on the per-row library, which also matches
 *            L3 *passage* rows (library='l3_test', slug=<passage-slug>) in the
 *            unfiltered view and previously passed the passage slug as test_id
 *            → 404.
 *   Item 2 — the diagram/flow image manager is folded INTO the per-test preview
 *            (was a standalone "type a test_id" panel on /admin/reading/content).
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

let listClient, previewClient, previewModel, previewHtml, contentHtml;
before(() => {
  // LEGACYJS-0075 W4c: admin-reading.js and admin-reading-preview.js are
  // deleted; Next owners live in (authed-admin-reading-content) and
  // (authed-admin-reading-preview).
  listClient    = read('frontend/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx');
  previewClient = read('frontend/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview.tsx');
  previewModel  = read('frontend/lib/admin-reading-preview-model.mjs');
  previewHtml   = read('frontend/pages/admin/reading/preview.html');
  contentHtml   = read('frontend/pages/admin/reading/content.html');
});


describe('Item 1 — preview link never passes a passage slug as test_id', () => {
  test('L3 actions gated on row.library (now safe: L3 is a test row everywhere)', () => {
    assert.match(
      listClient,
      /row\.library === 'l3_test' \? <><a href=\{readingPreviewHref\(row\.slug,\s*null,\s*context\)\}/,
    );
    assert.ok(!/parent_test_id/.test(listClient),
      'parent_test_id no longer needed (no L3 passage rows to resolve)');
  });

  test('preview link uses the test_id (row.slug) — never a passage slug (#363)', () => {
    assert.match(listClient, /readingPreviewHref\(row\.slug,\s*null,\s*context\)/);
    assert.match(previewModel, /const query = new URLSearchParams\(\{\s*test_id:\s*textOf\(testId\)\s*\}\)/);
  });

  test('preview client reads the admin test endpoint (works on drafts) by test_id', () => {
    assert.match(previewClient, /\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(testId\)\}/);
    assert.ok(!/\/api\/reading\/test\//.test(previewClient));
  });
});


describe('Item 2 — diagram/flow image manager folded into the preview', () => {
  test('preview renders inline upload/delete controls per diagram/flow block (keyed by question.id)', () => {
    assert.match(previewClient, /const canManageImage = Boolean\(role\?\.lead && question\.id\)/);
    assert.match(previewModel, /READING_DIAGRAM_TYPES = new Set\(\['diagram_label_completion',\s*'flow_chart_completion'\]\)/);
    assert.match(previewClient, /onUpload\(question,\s*file\)/);
  });

  test('preview calls the existing 20.14f-α upload + delete endpoints', () => {
    assert.match(previewClient, /window\.api\.upload<unknown>\(`\/admin\/reading\/questions\/\$\{encodeURIComponent\(question\.id\)\}\/upload-diagram-image`/);
    assert.match(previewClient, /window\.api\.delete<unknown>\(`\/admin\/reading\/questions\/\$\{encodeURIComponent\(question\.id\)\}\/diagram-image`\)/);
  });

  test('preview re-fetches the test after upload/delete (signed preview refreshes)', () => {
    assert.match(previewClient, /const load = useCallback/);
    assert.match(previewClient, /const refreshed = await load\(false\)/);
  });

  test('preview.html fixture links admin-reading.css (reuses .ar-diagram-* styles)', () => {
    assert.match(previewHtml, /css\/admin-reading\.css/);
  });

  test('standalone "type a test_id" diagram manager absent from content.html + Next list', () => {
    assert.doesNotMatch(contentHtml, /id="ar-diagram-test-id"/);
    assert.ok(!/loadDiagrams/.test(listClient), 'standalone loadDiagrams() absent');
    assert.ok(!/ar-diagram-test-id/.test(listClient), 'standalone diagram wiring absent');
  });
});
